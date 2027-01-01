const axios = require('axios');
const { httpAgent, httpsAgent, USER_AGENT } = require('./utils');
const { validateProxyUrl, safeRequestOptions } = require('./security');
const { isTwitchUrl, resolveTwitchStream } = require('./twitch');
const { isXBroadcastUrl, broadcastIdFromUrl, resolveXBroadcast, postIdFromUrl, broadcastsInPost } = require('./x-broadcast');
const { isSpacexLaunchUrl, fetchLaunchWebcasts } = require('./spacex');
const { isKickUrl, resolveKick } = require('./kick');
const { isDailymotionUrl, resolveDailymotion } = require('./dailymotion');
const { isRumbleVideoUrl, resolveRumble, isRumbleEmbed, rumbleStreams } = require('./rumble');
const { isNasaLiveUrl, resolveNasaLive } = require('./nasa');
const { isYouTubeUrl, resolveYouTube } = require('./youtube');
const scan = require('./media-scan');
const { describeMpd } = require('./dash');
const { isReceiverDecodable, parseHlsAudio } = require('./proxy');
const transcoder = require('./transcode');
const { parseHlsSubtitles } = require('./subtitles');

// Finds the castable streams behind a URL. Escalates from cheap to expensive
// and stops at the first rung that turns something up:
//
//   1. the URL is itself a stream (by extension, or by sniffing the response)
//   2. the page's markup, inline scripts and JSON
//   3. embedded players (iframes), breadth-first, a few levels deep
//   4. the page's external scripts
//   5. a headless browser, watching the network while the page runs
//
// Every candidate is then probed in parallel: dead links are dropped, HLS
// masters report their qualities, MP4s their resolution. The survivors come
// back best first.

const PAGE_MAX_BYTES = 3 * 1024 * 1024;
const PLAYLIST_MAX_BYTES = 512 * 1024;
const MPD_MAX_BYTES = 2 * 1024 * 1024; // SegmentTimelines on long recordings run large
const SCRIPT_MAX_BYTES = 1536 * 1024;
const PROBE_BYTES = 64 * 1024;

const PAGE_TIMEOUT_MS = 10000;
const EMBED_TIMEOUT_MS = 6000;
const PROBE_TIMEOUT_MS = 5000;

const MAX_EMBED_DEPTH = 3;
const MAX_EMBEDS_PER_LEVEL = 6;
const MAX_SCRIPTS = 4;
const MAX_PROBES = 10;
const MAX_RESULTS = 12;
const CONCURRENCY = 4;

// Statuses that usually mean "not for bots" rather than "not here" — worth a
// real browser's attempt.
const BOT_BLOCK_STATUSES = new Set([401, 403, 406, 429, 503]);

const BROWSER_HEADERS = {
    'User-Agent': USER_AGENT,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9'
};

class FinderError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

// --- Fetching ---

// Read at most `maxBytes` of a response stream, then hang up.
function readCapped(stream, maxBytes) {
    return new Promise((resolve) => {
        const chunks = [];
        let total = 0;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            resolve(Buffer.concat(chunks, Math.min(total, maxBytes)));
        };
        stream.on('data', (chunk) => {
            chunks.push(chunk);
            total += chunk.length;
            if (total >= maxBytes) {
                finish();
                stream.destroy();
            }
        });
        stream.on('end', finish);
        stream.on('close', finish);
        stream.on('error', finish);
    });
}

// GET a URL through the SSRF guard. Never throws for HTTP or network failures:
// returns { ok, status, contentType, finalUrl, body, error }. Media bodies are
// cut short — only their first bytes are needed to identify them.
async function fetchResource(url, { referer, signal, maxBytes = PAGE_MAX_BYTES, timeout = PAGE_TIMEOUT_MS, range } = {}) {
    const validation = await validateProxyUrl(url);
    if (!validation.valid) {
        return { ok: false, status: 0, blocked: true, error: validation.reason, finalUrl: url, body: Buffer.alloc(0) };
    }

    const headers = { ...BROWSER_HEADERS };
    if (referer) headers.Referer = referer;
    if (range) headers.Range = range;

    try {
        const response = await axios({
            method: 'get',
            url,
            headers,
            responseType: 'stream',
            timeout,
            signal,
            maxRedirects: 5,
            httpAgent,
            httpsAgent,
            ...safeRequestOptions,
            validateStatus: () => true
        });
        const contentType = String(response.headers['content-type'] || '');
        const isVideo = /^video\/|octet-stream|multipart\/x-mixed-replace/i.test(contentType);
        const body = await readCapped(response.data, isVideo ? Math.min(maxBytes, PROBE_BYTES) : maxBytes);
        return {
            ok: response.status >= 200 && response.status < 300,
            status: response.status,
            contentType,
            headers: response.headers,
            finalUrl: response.request?.res?.responseUrl || url,
            body
        };
    } catch (err) {
        if (signal?.aborted) throw new FinderError(499, 'Cancelled');
        return { ok: false, status: 0, error: err.message, finalUrl: url, body: Buffer.alloc(0) };
    }
}

// Run `fn` over `items` with at most `limit` in flight, preserving order.
async function mapLimit(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i], i);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

// --- Discovery rungs ---

function withContext(candidates, referer, depth) {
    return candidates.map(c => ({ ...c, referer, depth }));
}

// Follow iframes breadth-first; stop when a level yields working media.
// The referer for a hit is the frame it was found in — that is what its own
// player would have sent.
async function followEmbeds(startEmbeds, pageUrl, visited, ctx) {
    let frontier = startEmbeds.map(url => ({ url, referer: pageUrl }));
    const found = [];

    for (let depth = 1; depth <= MAX_EMBED_DEPTH && frontier.length > 0; depth++) {
        const level = frontier.filter(e => !visited.has(e.url)).slice(0, MAX_EMBEDS_PER_LEVEL);
        if (level.length === 0) break;
        level.forEach(e => visited.add(e.url));
        ctx.progress(`Checking ${level.length} embedded player${level.length > 1 ? 's' : ''}…`);

        const scanned = await mapLimit(level, CONCURRENCY, async (embed) => {
            const res = await fetchResource(embed.url, { referer: embed.referer, signal: ctx.signal, timeout: EMBED_TIMEOUT_MS });
            if (!res.ok) return null;
            const frameUrl = res.finalUrl;
            const type = scan.sniffType(res.contentType, res.body);
            if (type) return { candidates: [{ url: frameUrl, type, source: 'video-tag', referer: embed.referer, depth }], embeds: [] };
            const doc = scan.scanDocument(res.body.toString('utf8'), frameUrl);
            return {
                candidates: withContext(doc.candidates, frameUrl, depth),
                embeds: doc.embeds.map(url => ({ url, referer: frameUrl }))
            };
        });

        const levelVideos = await enrich(scanned.filter(Boolean).flatMap(s => s.candidates), ctx);
        found.push(...levelVideos);
        if (hasPrimary(found)) break;
        frontier = scanned.filter(Boolean).flatMap(s => s.embeds);
    }
    return found;
}

// Library bundles never hold a page's video URL; skip them to save the fetch.
const LIBRARY_SCRIPT_RE = /jquery|bootstrap|googletagmanager|google-analytics|gtag|analytics|recaptcha|polyfill|cookie|consent|gpt\.js|adsbygoogle|facebook|twitter|fontawesome|modernizr|lodash|sentry|hotjar|segment|intercom|zendesk/i;
const PLAYER_SCRIPT_RE = /player|video|embed|stream|source|config|media|watch|live/i;

async function scanScripts(scriptUrls, pageUrl, ctx) {
    const picked = scriptUrls
        .filter(u => !LIBRARY_SCRIPT_RE.test(u))
        .sort((a, b) => PLAYER_SCRIPT_RE.test(b) - PLAYER_SCRIPT_RE.test(a))
        .slice(0, MAX_SCRIPTS);
    if (picked.length === 0) return { candidates: [], embeds: [] };

    ctx.progress('Searching page scripts…');
    const scanned = await mapLimit(picked, CONCURRENCY, async (scriptUrl) => {
        const res = await fetchResource(scriptUrl, { referer: pageUrl, signal: ctx.signal, maxBytes: SCRIPT_MAX_BYTES, timeout: EMBED_TIMEOUT_MS });
        if (!res.ok) return { candidates: [], embeds: [] };
        const text = res.body.toString('utf8');
        return {
            // URLs in a script resolve against the page that runs it.
            candidates: scan.scanText(text, pageUrl).map(c => ({ ...c, source: 'script' })),
            embeds: scan.scanScriptEmbeds(text, pageUrl).filter(u => !scan.isIgnoredEmbed(u))
        };
    });
    return {
        candidates: withContext(scanned.flatMap(s => s.candidates), pageUrl, 0),
        embeds: [...new Set(scanned.flatMap(s => s.embeds))]
    };
}

// An X broadcast's player is an app with nothing to scan; X's API names the
// playlist instead. Resolves each distinct broadcast among `urls`, and those
// that posts among them link to.
async function resolveBroadcasts(urls, ctx) {
    const posts = [...new Set(urls.map(postIdFromUrl).filter(Boolean))].slice(0, MAX_EMBEDS_PER_LEVEL);
    if (posts.length > 0) ctx.progress('Looking up the X post…');
    const linked = (await mapLimit(posts, CONCURRENCY, id => broadcastsInPost(id, { signal: ctx.signal }))).flat();
    if (ctx.signal?.aborted) throw new FinderError(499, 'Cancelled');
    const ids = [...new Set([...urls, ...linked].map(broadcastIdFromUrl).filter(Boolean))].slice(0, MAX_EMBEDS_PER_LEVEL);
    if (ids.length === 0) return { candidates: [], title: null, thumbnail: null, failure: null };
    ctx.progress('Asking X for the broadcast…');
    const resolved = await mapLimit(ids, CONCURRENCY, id => resolveXBroadcast(id));
    if (ctx.signal?.aborted) throw new FinderError(499, 'Cancelled');
    const ok = resolved.filter(r => r.status === 'ok');
    return {
        candidates: ok.map(r => ({ url: r.url, type: 'hls', source: 'direct', referer: r.referer, depth: 0, live: r.live })),
        title: ok[0]?.title || null,
        thumbnail: ok[0]?.thumbnail || null,
        failure: ok.length === 0 ? resolved[0] : null
    };
}

let browserExtractor = null;
function getBrowserExtractor() {
    if (browserExtractor !== null) return browserExtractor;
    try {
        browserExtractor = require('./browser').extractWithBrowser;
    } catch {
        console.log('[Extract] Playwright not available, browser fallback disabled');
        browserExtractor = undefined;
    }
    return browserExtractor;
}

async function scanWithBrowser(pageUrl, ctx) {
    const extract = ctx.browser === false ? undefined : (ctx.browser || getBrowserExtractor());
    if (!extract) return [];
    ctx.progress('Rendering the page in a headless browser…');
    const found = await extract(pageUrl, { signal: ctx.signal, onBlocked: (reason) => { ctx.blocked = reason; } });
    if (ctx.signal?.aborted) throw new FinderError(499, 'Cancelled');
    return (found || []).map(v => ({
        url: v.url,
        type: v.type || scan.typeFromUrl(v.url),
        source: v.source || 'network',
        referer: v.referer || pageUrl,
        depth: 0,
        ...(v.label ? { label: v.label } : {})
    }));
}

// --- Enrichment ---

// Fetch just enough of a candidate to confirm it is alive and what it is.
// Mutates and returns the candidate; `dead: true` marks one to drop.
async function probeCandidate(c, ctx) {
    if (c.type === 'mjpeg') return c; // unsupported; nothing to learn

    const isManifest = c.type === 'hls' || c.type === 'dash';
    const probe = (referer) => fetchResource(c.url, {
        referer,
        signal: ctx.signal,
        timeout: PROBE_TIMEOUT_MS,
        maxBytes: c.type === 'dash' ? MPD_MAX_BYTES : (isManifest ? PLAYLIST_MAX_BYTES : PROBE_BYTES),
        range: isManifest ? undefined : `bytes=0-${PROBE_BYTES - 1}`
    });

    let res = await probe(c.referer);

    // A refusal may only mean this CDN dislikes the Referer, and the proxy
    // answers 401/403 by retrying without it — so make the same retry here
    // rather than hoping the proxy will get through. If the bare request is
    // refused as well then the proxy is refused too: the cast would fail on
    // the TV, which is worse than reporting no video found.
    if ((res.status === 401 || res.status === 403) && c.referer) {
        res = await probe(null);
    }

    if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410 || res.blocked) {
        c.dead = true;
        c.refused = res.status === 401 || res.status === 403;
        return c;
    }
    if (!res.ok) {
        c.unverified = true; // Keep timeouts and rate limits behind working alternatives.
        return c;
    }
    if (!res.body.length || scan.isHtmlResponse('', res.body)) {
        c.dead = true;
        return c;
    }

    const sniffed = scan.sniffType(res.contentType, res.body);
    if (!sniffed) {
        // An HTML error page where a video was promised.
        if (scan.isHtmlResponse(res.contentType, res.body) || !c.type || isManifest) c.dead = true;
        else c.unverified = true;
        return c;
    }
    c.type = sniffed;

    if (sniffed === 'hls') {
        const text = res.body.toString('utf8');
        if (!text.trimStart().startsWith('#EXTM3U')) {
            c.dead = true;
            return c;
        }
        const base = res.finalUrl || c.url;
        // `chromecast: false` marks a variant only an Apple TV or LG TV can play
        // (4K H.264, which Periscope/X offer): the page leaves it out for Chromecasts.
        c.qualities = scan.parseHlsVariants(text, base).map(({ value, label, height, bandwidth, codecs }) =>
            ({ value, label, height, bandwidth, chromecast: isReceiverDecodable({ height, codecs }) }));
        if (/#EXT-X-STREAM-INF/i.test(text)) c.variantUrls = scan.playlistChildUrls(text, base);
        c.manifestSubtitles = parseHlsSubtitles(text);
        c.audioTracks = parseHlsAudio(text);
        if (c.qualities.length > 0) {
            c.height = c.qualities[0].height;
            c.resolution = c.qualities[0].label;
        } else {
            const dims = text.match(/RESOLUTION=(\d+)x(\d+)/i);
            if (dims) c.resolution = scan.resolutionLabel(+dims[1], +dims[2]);
        }
        return c;
    }

    if (sniffed === 'dash') {
        const mpd = describeMpd(res.body.toString('utf8'));
        if (!mpd) {
            c.dead = true;
            return c;
        }
        c.qualities = mpd.qualities;
        c.manifestSubtitles = mpd.subtitles;
        c.audioTracks = mpd.audio;
        c.live = mpd.live;
        if (mpd.qualities.length > 0) {
            c.height = mpd.qualities[0].height;
            c.resolution = mpd.qualities[0].label;
        }
        if (mpd.drm) c.unsupportedReason = 'This DASH stream is DRM-protected';
        return c;
    }

    if (sniffed === 'mp4') {
        const dims = scan.parseMp4Dimensions(res.body);
        if (dims) {
            c.height = Math.min(dims.width, dims.height);
            c.resolution = scan.resolutionLabel(dims.width, dims.height);
        }
    }
    const total = String(res.headers?.['content-range'] || '').match(/\/(\d+)$/);
    const size = total ? parseInt(total[1], 10) : (res.status === 200 ? parseInt(res.headers?.['content-length'] || '0', 10) : 0);
    if (size > 0) c.size = size;
    return c;
}

// Best-effort resolution from the URL, for candidates the probe couldn't read.
const COMMON_HEIGHTS = new Set([144, 240, 360, 480, 540, 576, 720, 1080, 1440, 2160]);
function resolutionFromUrl(url) {
    const p = url.match(/(?:^|[^a-z0-9])(\d{3,4})p(?![a-z])/i);
    if (p && COMMON_HEIGHTS.has(+p[1])) return p[1] === '2160' ? '4K' : `${p[1]}p`;
    const wh = url.match(/(?:^|[^0-9])(\d{3,4})x(\d{3,4})(?![0-9])/);
    if (wh) return scan.resolutionLabel(+wh[1], +wh[2]);
    return null;
}

// Keep the first (best-sourced) sighting of each URL.
function dedupe(candidates) {
    const unique = new Map();
    for (const c of candidates) {
        if (!unique.has(c.url)) unique.set(c.url, c);
    }
    return [...unique.values()];
}

function finalize(candidates) {
    return scan.rankCandidates(scan.pruneCandidates(dedupe(candidates))).slice(0, MAX_RESULTS);
}

// Probe the most promising candidates in parallel and keep the live ones.
async function enrich(candidates, ctx) {
    const ranked = scan.rankCandidates(dedupe(candidates)).slice(0, MAX_PROBES);
    if (ranked.length === 0) return [];
    ctx.progress(`Checking ${ranked.length} stream${ranked.length > 1 ? 's' : ''}…`);
    const probed = await mapLimit(ranked, CONCURRENCY + 2, async c => {
        const result = await probeCandidate(c, ctx);
        if (!result.refused) return result;
        // Two players may name the same stream but only one frame is its
        // accepted Referer. Try one other observed context before dropping it.
        const other = candidates.find(v => v.url === c.url && v.referer && v.referer !== c.referer);
        return other ? probeCandidate(other, ctx) : result;
    });
    if (probed.some(c => c.refused)) ctx.refused = true;
    const alive = probed.filter(c => !c.dead && c.type);
    for (const c of alive) {
        if (!c.resolution) c.resolution = resolutionFromUrl(c.url);
    }
    return finalize(alive);
}

function hasPrimary(candidates) {
    return candidates.some(c => scan.isCastable(c) && !scan.isSecondary(c));
}

function toVideo(c) {
    const reason = c.unsupportedReason || scan.UNSUPPORTED_REASONS[c.type];
    const video = {
        url: c.url,
        referer: c.referer,
        type: c.type,
        resolution: c.resolution || null,
        // A variant only an Apple TV plays can still reach a Chromecast
        // converted to HEVC, when this server has an encoder for it.
        qualities: (c.qualities || []).map(q =>
            (q.chromecast === false && transcoder.isAvailable() ? { ...q, convertible: true } : q)),
        source: c.source,
        unsupported: Boolean(reason)
    };
    if (reason) video.reason = reason;
    // The page's own name for this stream: the server button that plays it.
    if (c.label) video.label = c.label;
    if (c.size) video.size = c.size;
    // Page <track> files are cast as sideloaded tracks (they carry a URL);
    // manifest renditions are picked on the receiver by language and name.
    const subtitles = [
        ...(c.subtitles || []).map(({ url, language, label, original }) => ({ source: 'page', url, language, label, ...(original ? { original } : {}) })),
        ...(c.manifestSubtitles || []).map(({ language, label }) => ({ source: 'manifest', language, label }))
    ];
    if (subtitles.length > 0) video.subtitles = subtitles;
    // Audio in more than one language, picked when casting (the proxy keeps
    // the one picked: selectAudio, rewriteMpd).
    const audio = c.audioTracks || [];
    if (new Set(audio.map(a => (a.language || '').toLowerCase())).size > 1) video.audioTracks = audio;
    if (c.live !== undefined) video.live = c.live;
    return video;
}

// --- Entry point ---

// Sites whose pages don't name their stream but whose APIs do. Each resolver
// answers { status: 'ok', url | streams, type, referer, live, title,
// thumbnail }, { status: 'page', url, title, thumbnail } for a page to scan in
// the given one's place, or { status, message } when there is nothing to play.
// `scanOnError`: the page names its stream too, so an API that fails (Kick's
// sits behind Cloudflare) leaves the ordinary scan to try.
const SITE_RESOLVERS = [
    { matches: isKickUrl, resolve: resolveKick, progress: 'Asking Kick for the stream…', scanOnError: true },
    { matches: isDailymotionUrl, resolve: resolveDailymotion, progress: 'Asking Dailymotion for the stream…' },
    { matches: isRumbleVideoUrl, resolve: resolveRumble, progress: 'Looking up the Rumble player…' },
    { matches: isNasaLiveUrl, resolve: resolveNasaLive, progress: 'Asking NASA+ what\'s on…' },
    { matches: isYouTubeUrl, resolve: resolveYouTube, progress: 'Asking yt-dlp for the YouTube stream…' }
];

const SITE_FAILURE_STATUS = { offline: 404, unavailable: 501 };

// A site resolver's streams as candidates to probe.
function resolvedCandidates(resolved) {
    const streams = resolved.streams || [{ url: resolved.url, type: resolved.type }];
    // Subtitle files the site's API named (YouTube's captions), sideloaded
    // like a page's <track>s.
    return streams.map(({ url, type }) => ({
        url, type, source: 'direct', referer: resolved.referer, depth: 0, live: resolved.live, subtitles: resolved.subtitles
    }));
}

// Returns { videos, title, thumbnail }. Throws FinderError with an HTTP-ish status when
// nothing castable can be found. Options:
//   signal      AbortSignal — stops all fetching (and the browser) when aborted
//   onProgress  called with short human-readable status lines
//   browser     override the headless-browser extractor (false disables it)
async function findStreams(pageUrl, { signal, onProgress, browser } = {}) {
    const ctx = {
        signal,
        browser,
        progress: (msg) => {
            if (onProgress && !signal?.aborted) onProgress(msg);
        }
    };

    if (isTwitchUrl(pageUrl)) {
        ctx.progress('Asking Twitch for the stream…');
        const twitch = await resolveTwitchStream(pageUrl);
        if (twitch.status !== 'ok') {
            throw new FinderError(twitch.status === 'offline' ? 404 : 502, twitch.message);
        }
        const videos = await enrich([{ url: twitch.url, type: 'hls', source: 'direct', referer: twitch.referer, depth: 0 }], ctx);
        return { videos: videos.map(toVideo), title: null, thumbnail: null };
    }

    // A post that links a broadcast plays the broadcast; any other post is
    // scanned like a page.
    if (isXBroadcastUrl(pageUrl) || postIdFromUrl(pageUrl)) {
        const broadcast = await resolveBroadcasts([pageUrl], ctx);
        if (broadcast.failure) {
            throw new FinderError(broadcast.failure.status === 'offline' ? 404 : 502, broadcast.failure.message);
        }
        if (broadcast.candidates.length > 0) {
            const videos = await enrich(broadcast.candidates, ctx);
            return { videos: videos.map(toVideo), title: broadcast.title, thumbnail: broadcast.thumbnail };
        }
    }

    let title = null;
    let thumbnail = null;

    const site = SITE_RESOLVERS.find(r => r.matches(pageUrl));
    if (site) {
        ctx.progress(site.progress);
        const resolved = await site.resolve(pageUrl, { signal });
        if (signal?.aborted) throw new FinderError(499, 'Cancelled');
        if (resolved.status === 'page') {
            pageUrl = resolved.url;
            title = resolved.title;
            thumbnail = resolved.thumbnail;
        } else if (resolved.status === 'error' && site.scanOnError) {
            ctx.progress('Reading the page instead…');
        } else if (resolved.status !== 'ok') {
            throw new FinderError(SITE_FAILURE_STATUS[resolved.status] || 502, resolved.message);
        } else {
            const videos = await enrich(resolvedCandidates(resolved), ctx);
            if (videos.length === 0) throw new FinderError(502, 'Found the stream, but it wouldn\'t load');
            return { videos: videos.map(toVideo), title: resolved.title, thumbnail: resolved.thumbnail };
        }
    }

    // A launch page's webcast lives in its mission record, not its markup.
    // Nothing there yet (no webcast announced, or one we can't resolve):
    // carry on as for any page.
    if (isSpacexLaunchUrl(pageUrl)) {
        ctx.progress('Looking up the launch webcast…');
        const launch = await fetchLaunchWebcasts(pageUrl, { signal });
        if (signal?.aborted) throw new FinderError(499, 'Cancelled');
        const broadcast = launch ? await resolveBroadcasts(launch.webcasts, ctx) : null;
        if (broadcast?.candidates.length > 0) {
            const videos = await enrich(broadcast.candidates, ctx);
            if (videos.length > 0) {
                return { videos: videos.map(toVideo), title: launch.title || broadcast.title, thumbnail: broadcast.thumbnail };
            }
        }
        // Some launches are webcast on YouTube instead.
        const youtube = launch?.webcasts.find(isYouTubeUrl);
        if (youtube) {
            ctx.progress('Asking yt-dlp for the YouTube webcast…');
            const resolved = await resolveYouTube(youtube, { signal });
            if (signal?.aborted) throw new FinderError(499, 'Cancelled');
            if (resolved.status === 'ok') {
                const videos = await enrich(resolvedCandidates(resolved), ctx);
                if (videos.length > 0) {
                    return { videos: videos.map(toVideo), title: launch.title || resolved.title, thumbnail: resolved.thumbnail };
                }
            }
        }
    }

    // Rung 1: a URL that names a stream is checked directly. If it turns out
    // to be a page after all (/watch/movie.mp4), carry on as for any page.
    const urlType = scan.typeFromUrl(pageUrl);
    if (urlType) {
        const videos = await enrich([{ url: pageUrl, type: urlType, source: 'direct', referer: pageUrl, depth: 0 }], ctx);
        if (videos.length > 0) return { videos: videos.map(toVideo), title: null, thumbnail: null };
    }

    ctx.progress('Fetching page…');
    const page = await fetchResource(pageUrl, { signal });

    // Rung 1 again, for URLs that don't look like streams but are.
    const sniffed = page.ok ? scan.sniffType(page.contentType, page.body) : null;
    if (sniffed && !scan.isHtmlResponse('', page.body)) {
        const videos = await enrich([{ url: pageUrl, type: sniffed, source: 'direct', referer: pageUrl, depth: 0 }], ctx);
        if (!videos.length) throw new FinderError(502, 'Found the stream, but it would not load');
        return { videos: videos.map(toVideo), title: null, thumbnail: null };
    }

    let videos = [];
    const botBlocked = !page.ok && (page.status === 0 || BOT_BLOCK_STATUSES.has(page.status));

    if (!page.ok && !botBlocked) {
        throw new FinderError(page.status === 404 ? 404 : 502,
            page.status ? `The page returned HTTP ${page.status}` : `Could not load the page: ${page.error}`);
    }

    if (page.ok) {
        const html = page.body.toString('utf8');
        const base = page.finalUrl;
        const doc = scan.scanDocument(html, base);
        title ||= doc.title;
        thumbnail ||= doc.thumbnail;
        const found = withContext(doc.candidates, base, 0);

        const broadcast = await resolveBroadcasts(doc.embeds, ctx);
        found.push(...broadcast.candidates);
        title ||= broadcast.title;
        thumbnail ||= broadcast.thumbnail;

        // A dead URL or a working preview shouldn't hide the actual player.
        // Probe each batch once before deciding whether to keep searching.
        videos = await enrich(found, ctx);
        const visited = new Set([pageUrl, base, ...doc.embeds.filter(isXBroadcastUrl)]);
        if (!hasPrimary(videos) && doc.embeds.length > 0) {
            videos = finalize([...videos, ...await followEmbeds(doc.embeds, base, visited, ctx)]);
        }
        if (!hasPrimary(videos) && doc.scripts.length > 0) {
            const scripts = await scanScripts(doc.scripts, base, ctx);
            const broadcasts = await resolveBroadcasts(scripts.embeds, ctx);
            videos = finalize([...videos, ...await enrich([...scripts.candidates, ...broadcasts.candidates], ctx)]);
            if (!hasPrimary(videos) && scripts.embeds.length > 0) {
                videos = finalize([...videos, ...await followEmbeds(scripts.embeds, base, visited, ctx)]);
            }
        }
    }

    if (!hasPrimary(videos) && isRumbleEmbed(pageUrl)) {
        ctx.progress('Checking the Rumble player with yt-dlp…');
        const streams = await rumbleStreams(pageUrl, signal);
        if (signal?.aborted) throw new FinderError(499, 'Cancelled');
        const alternatives = await enrich(resolvedCandidates({ streams, referer: pageUrl }), ctx);
        videos = finalize([...alternatives, ...videos]);
    }

    // Rung 5: no main stream survived — let the page run. Also the answer to
    // a bot wall, which a real browser often gets past.
    const worthRendering = botBlocked || /<script/i.test(page.body.toString('utf8'));
    let renderedRefused = false;
    if (!hasPrimary(videos) && worthRendering) {
        const rendered = await scanWithBrowser(pageUrl, ctx);
        if (rendered.length > 0) {
            ctx.refused = false;
            videos = finalize([...await enrich(rendered, ctx), ...videos]);
            renderedRefused = ctx.refused;
        }
    }

    if (videos.length === 0) {
        // The browser watched the page play a stream that refuses us: its CDN
        // serves only the browser that opened the page (embed.st's strmd.st
        // does, for every other client and header set). The proxy and the TV
        // would be refused too, so there is nothing to cast.
        if (renderedRefused) {
            throw new FinderError(502, 'Found a stream, but the site only serves it to the browser that opened the page, so it can\'t be cast');
        }
        // The page saw an automated browser and wouldn't play (tim-streams,
        // strmfree, ppv.st's embeds, strmcrnr): say so, rather than that it
        // has no video.
        if (ctx.blocked) {
            throw new FinderError(502, `The site blocks automated browsers (${ctx.blocked}), so its stream can't be found`);
        }
        // The lite image ships without Playwright: say so, since rendering is
        // exactly what these pages may have needed.
        const browserMissing = worthRendering && ctx.browser === undefined && !getBrowserExtractor();
        const hint = browserMissing ? '. This HomeCast image has no headless browser; the full image may find it' : '';
        if (botBlocked) {
            throw new FinderError(502, `The site refused the request (HTTP ${page.status || 'error'}) and no video could be found${browserMissing ? '' : ' by rendering it'}${hint}`);
        }
        throw new FinderError(404, `No video found on this page${hint}`);
    }

    return { videos: videos.map(toVideo), title, thumbnail };
}

module.exports = { findStreams, FinderError, fetchResource, probeCandidate, resolutionFromUrl };
