/* global document, getComputedStyle */
const { chromium } = require('playwright');
const { USER_AGENT } = require('./utils');
const { validateProxyUrl } = require('./security');
const scan = require('./media-scan');

// Headless-browser fallback for pages that only reveal their stream once
// their JavaScript runs. Watches every network request the page (and its
// frames) makes, nudges the player to start, and reports what it saw.

const NAVIGATION_TIMEOUT_MS = 15000;
const WATCH_BUDGET_MS = 12000;   // how long to watch after the DOM is ready
const PLAY_NUDGE_AFTER_MS = 1500; // give autoplay a chance before clicking
const GRACE_AFTER_HIT_MS = 1500;  // collect sibling playlists after the first hit
const IDLE_CLOSE_MS = 5 * 60 * 1000;

let browser = null;
let idleTimer = null;
let extractionQueue = Promise.resolve();

async function getBrowser() {
    clearTimeout(idleTimer);
    if (browser && browser.isConnected()) return browser;
    browser = await chromium.launch({ headless: true });
    return browser;
}

async function closeBrowser() {
    clearTimeout(idleTimer);
    if (browser) {
        const b = browser;
        browser = null;
        try { await b.close(); } catch { /* ignore */ }
    }
}

// Chromium holds a few hundred MB; don't keep it around between uses.
function scheduleIdleClose() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(closeBrowser, IDLE_CLOSE_MS);
    idleTimer.unref();
}

// Clean up browser on process exit
process.once('beforeExit', closeBrowser);

// Players and their big play buttons, most specific first. Generic class
// substrings like [class*="play"] are deliberately absent: they match
// "playlist" and "display" and click the page somewhere else entirely.
const PLAY_SELECTORS = [
    '.vjs-big-play-button',
    '.jw-icon-display',
    '.jw-display-icon-container',
    '.plyr__control--overlaid',
    '.fp-play',
    '.mejs__overlay-button',
    '.ytp-large-play-button',
    '.bmpui-ui-hugeplaybacktogglebutton',
    '.shaka-play-button',
    'button[aria-label*="play" i]',
    '[role="button"][aria-label*="play" i]',
    // The whole label, not text that merely contains it: has-text("WATCH")
    // also matched chat messages ("watching utd lose…") rendered as buttons.
    'button:text-matches("^\\s*(re)?watch(\\s+(now|live))?\\s*$", "i")',
    'a:text-matches("^\\s*(re)?watch(\\s+(now|live))?\\s*$", "i")',
    '.play-button',
    '.play-btn',
    '#play'
];

async function nudgePlayback(page) {
    for (const frame of page.frames()) {
        // Muted play() is allowed without a user gesture.
        await frame.evaluate(() => {
            document.querySelectorAll('video').forEach((v) => {
                // Never a decoy (see scanFrames): playing one fetches its
                // demo stream, which then passes for the page's.
                const style = getComputedStyle(v);
                const r = v.getBoundingClientRect();
                if (style.display !== 'none' && (style.visibility === 'hidden' || Number(style.opacity) === 0 ||
                    r.width <= 2 || r.height <= 2)) return;
                v.muted = true;
                const p = v.play();
                if (p && p.catch) p.catch(() => {});
            });
        }).catch(() => {});
    }

    for (const frame of page.frames()) {
        for (const selector of PLAY_SELECTORS) {
            const btn = frame.locator(selector).first();
            if (await btn.isVisible({ timeout: 200 }).catch(() => false)) {
                console.log(`[Browser] Clicking play control ${selector}`);
                await btn.click({ timeout: 2000 }).catch(() => {});
                return true;
            }
        }
    }
    return false;
}

// Media URLs visible in the rendered DOM of every frame.
//
// Some sites plant decoy <video> tags for scrapers: a 1x1, fully transparent
// element pointing at a public demo stream (sportsbite.org adds Mux's and
// Unified Streaming's test streams this way). No one can see or play such an
// element, so its sources are left out, from the DOM and the markup alike.
async function scanFrames(page) {
    const found = [];
    const allDecoys = [];
    for (const frame of page.frames().slice(0, 8)) {
        const frameUrl = frame.url();
        if (!/^https?:/.test(frameUrl)) continue;
        const { srcs, decoys } = await frame.evaluate(() => {
            const out = { srcs: [], decoys: [] };
            const isDecoy = (v) => {
                const style = getComputedStyle(v);
                if (style.display === 'none') return false; // a player not shown yet
                if (style.visibility === 'hidden' || Number(style.opacity) === 0) return true;
                const r = v.getBoundingClientRect();
                return r.width <= 2 || r.height <= 2;
            };
            document.querySelectorAll('video').forEach((v) => {
                const urls = [v.currentSrc, v.src, ...[...v.querySelectorAll('source')].map(s => s.src)]
                    .filter(s => s && !s.startsWith('blob:'));
                if (isDecoy(v)) out.decoys.push(...urls);
                else if (urls[0]) out.srcs.push(urls[0]);
            });
            return out;
        }).catch(() => ({ srcs: [], decoys: [] }));
        allDecoys.push(...decoys);
        const decoySet = new Set(decoys);
        srcs.filter(url => !decoySet.has(url))
            .forEach(url => found.push({ url, type: scan.typeFromUrl(url), source: 'video-tag', referer: frameUrl }));

        const html = await frame.content().catch(() => '');
        for (const c of scan.scanDocument(html, frameUrl).candidates) {
            if (!decoySet.has(c.url)) found.push({ ...c, referer: frameUrl });
        }
    }
    return { found, decoys: allDecoys };
}

// Whether `url` belongs to a decoy's stream: the decoy itself, or a variant
// playlist beside it (in case the page played it anyway).
function isDecoyStream(url, decoys) {
    return decoys.some((d) => {
        const dir = d.slice(0, d.lastIndexOf('/') + 1);
        return url === d || (dir.length > 'https://x/'.length && url.startsWith(dir));
    });
}

// Buttons that switch the page's player between alternative sources:
// "Direct 1", "Server [2]", "Link 3", "Mirror #4". Only controls that switch
// in place (buttons, tabs, links that go nowhere) — never a link to another
// page.
const SERVER_LABEL_RE = /^\s*(?:direct|server|link|source|stream|mirror|option|player|channel|feed)\s*[[#(]?\s*\d{1,2}\b/i;
const MAX_SERVERS = 6;
const SERVER_WATCH_MS = 6000;     // how long to wait for a switched-to server's stream
const SERVER_NUDGE_AFTER_MS = 2000;

// Visible server switches in the top-level page, in page order, one per name
// (responsive layouts render the row twice). Returns [{ name, active }] and
// marks each button with data-homecast-server so it can be clicked again.
async function findServerButtons(page) {
    return page.evaluate(({ source, max }) => {
        const re = new RegExp(source, 'i');
        const nameOf = (el) => {
            const title = (el.getAttribute('title') || el.getAttribute('aria-label') || '').trim();
            if (re.test(title)) return title;
            const text = (el.innerText || '').split('\n').map(s => s.trim()).find(Boolean) || '';
            return re.test(text) ? text.slice(0, 40) : null;
        };
        const switchesInPlace = (el) => {
            if (el.tagName !== 'A') return true;
            const href = (el.getAttribute('href') || '').trim();
            return href === '' || href.startsWith('#') || href.startsWith('javascript:');
        };
        const seen = new Map();
        for (const el of document.querySelectorAll('button, a, [role="tab"], [role="button"]')) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0 || !switchesInPlace(el)) continue;
            const name = nameOf(el);
            if (!name || seen.has(name)) continue;
            const active = el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-selected') === 'true' ||
                el.getAttribute('aria-current') === 'true' || /(^|[\s_-])(active|selected|current)\b/i.test(el.className || '');
            el.setAttribute('data-homecast-server', String(seen.size));
            seen.set(name, { name, active });
            if (seen.size >= max) break;
        }
        return [...seen.values()];
    }, { source: SERVER_LABEL_RE.source, max: MAX_SERVERS }).catch(() => []);
}

// Click through every other server so each one's stream is caught, not only
// the one the page plays first. `onSwitch(name)` names the server whose
// stream the next captures belong to; `hasNewHit()` says whether it has
// shown up; `onSettled()` runs once the watch for it is over. Popups (ad
// popunders on click) are closed as they open.
async function visitServers(page, { servers, onSwitch, hasNewHit, onSettled, signal }) {
    const closePopup = (popup) => { if (popup !== page) popup.close().catch(() => {}); };
    page.context().on('page', closePopup);
    const startUrl = page.url();
    try {
        for (let i = 0; i < servers.length; i++) {
            if (signal?.aborted) return;
            if (servers[i].active) continue;
            onSwitch(servers[i].name);
            console.log(`[Browser] Switching to server "${servers[i].name}"`);
            const clicked = await page.locator(`[data-homecast-server="${i}"]`).first()
                .click({ timeout: 2000 }).then(() => true, () => false);
            if (!clicked) continue;
            // A "server" that was really a link to somewhere else: stop here.
            if (page.url() !== startUrl) return;

            const started = Date.now();
            let nudged = false;
            let hitAt = null;
            while (!signal?.aborted && Date.now() - started < SERVER_WATCH_MS) {
                if (hasNewHit()) {
                    hitAt ??= Date.now();
                    if (Date.now() - hitAt >= GRACE_AFTER_HIT_MS) break;
                } else if (!nudged && Date.now() - started >= SERVER_NUDGE_AFTER_MS) {
                    nudged = true;
                    await nudgePlayback(page);
                }
                await page.waitForTimeout(250).catch(() => {});
            }
            await onSettled();
        }
    } finally {
        page.context().off('page', closePopup);
    }
}

// Players that refuse to run under automation say so on screen instead of
// playing: "SANDBOX DETECTED" (tim-streams.com), "Embed this stream without
// sandbox" (strmfree.pk), "Remove sandbox attributes on the iframe tag"
// (ppv.st's embeds). Others leave: disable-devtool sends the page to
// google.com (strmcrnr.st).
const REFUSAL_RE = /sandbox detected|without sandbox|remove sandbox|sandbox attributes?|devtools? (?:is |are )?(?:open|detected)|headless (?:browser )?detected|automation detected|bot detected/i;

// Why the page showed no stream, when it is because it saw an automated
// browser: a short reason, or null.
async function findRefusal(page, requestedUrl) {
    const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
    const finalHost = host(page.url());
    if (finalHost && finalHost !== host(requestedUrl) && /(^|\.)(google|bing|yahoo|duckduckgo)\.[a-z.]+$/.test(finalHost)) {
        return `it redirected to ${finalHost}`;
    }
    for (const frame of page.frames().slice(0, 8)) {
        // Read through a locator: it runs in Playwright's own isolated world,
        // which pages that tamper with globals to break frame.evaluate
        // (tim-streams' player does) can't reach.
        const text = await frame.locator('body').innerText({ timeout: 1000 }).catch(() => '');
        const match = text.match(REFUSAL_RE);
        if (match) return `its player says "${match[0]}"`;
    }
    return null;
}

// Returns [{ url, type, source, referer, label? }] or null. `onBlocked(reason)`
// hears when nothing was found because the page refused to run here.
// Extractions run one at a time so a burst of requests can't spawn a
// browser each.
function extractWithBrowser(url, { signal, onBlocked } = {}) {
    const task = extractionQueue.then(() => (signal?.aborted ? null : doExtract(url, signal, onBlocked))).catch((err) => {
        console.log(`[Browser] Extraction failed: ${err.message}`);
        return null;
    });
    extractionQueue = task.then(() => {}, () => {});
    return task;
}

async function doExtract(url, signal, onBlocked) {
    const b = await getBrowser();
    const context = await b.newContext({ userAgent: USER_AGENT, viewport: { width: 1280, height: 720 } });
    const onAbort = () => context.close().catch(() => {});
    signal?.addEventListener('abort', onAbort, { once: true });

    const captured = new Map();
    // A URL the page asked for is not evidence of a stream unless the answer
    // came back. Players request dead mirrors and refused links too, and the
    // request event fires either way — so without this a playlist the CDN
    // answered 403 gets reported as a found stream, cast, and fails on the TV
    // with nothing to show for it.
    const failed = new Set();
    // A URL that answered once has proved it is a stream; a player that
    // refetches a single-use token and gets refused afterwards must not lose
    // it. Only URLs that never answered are dropped.
    const succeeded = new Set();

    // The page's server switch whose stream is loading now ("Direct 2"), so
    // each stream can be named after the button that plays it.
    let currentServer = null;

    const capture = (mediaUrl, type, referer) => {
        const known = captured.get(mediaUrl);
        // Seen first in the markup (a page can name every server's URL in a
        // script): the request is better evidence, and says which server.
        if (known && known.source !== 'network' && currentServer) {
            captured.set(mediaUrl, { ...known, source: 'network', referer: referer || known.referer, label: currentServer });
            return;
        }
        if (!type || known || scan.isSegmentUrl(mediaUrl)) return;
        if (!/^https?:/.test(mediaUrl)) return;
        const entry = { url: mediaUrl, type, source: 'network', referer: referer || url };
        if (currentServer) entry.label = currentServer;
        captured.set(mediaUrl, entry);
    };

    const noteFailed = (mediaUrl) => {
        if (captured.has(mediaUrl) && !succeeded.has(mediaUrl)) failed.add(mediaUrl);
    };

    // The page runs inside our network: hold it to the same SSRF rules as
    // every other fetch, and skip the bytes that can't contain a stream URL.
    const hostVerdicts = new Map();
    await context.route('**/*', async (route) => {
        const request = route.request();
        const kind = request.resourceType();
        if (kind === 'image' || kind === 'font') return route.abort();
        let host;
        try {
            host = new URL(request.url()).host;
        } catch {
            return route.continue();
        }
        if (!/^https?:/.test(request.url())) return route.continue();
        if (!hostVerdicts.has(host)) {
            hostVerdicts.set(host, validateProxyUrl(request.url()).then(v => v.valid));
        }
        return (await hostVerdicts.get(host)) ? route.continue() : route.abort('blockedbyclient');
    });

    // A request is enough when the URL says what it is; the response's
    // Content-Type catches the ones that don't (/api/stream?id=42).
    context.on('request', (request) => {
        const reqUrl = request.url();
        capture(reqUrl, scan.typeFromUrl(reqUrl), request.headers()['referer']);
    });
    context.on('response', (response) => {
        const reqUrl = response.url();
        if (response.status() >= 400) return noteFailed(reqUrl);
        succeeded.add(reqUrl);
        if (captured.has(reqUrl)) return;
        const type = scan.typeFromMime(response.headers()['content-type']);
        if (type) capture(reqUrl, type, response.request().headers()['referer']);
    });
    // Aborted and never-answered requests are failures too.
    context.on('requestfailed', (request) => noteFailed(request.url()));

    // Only a URL that actually answered counts as a hit, so the watch keeps
    // running for a mirror that works instead of stopping on the dead one.
    const hasHit = () => [...captured.values()].some(c => scan.PLAYABLE_TYPES.has(c.type) && !failed.has(c.url));

    try {
        const page = await context.newPage();
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS })
            .catch(err => console.log(`[Browser] Navigation incomplete: ${err.message}`));

        const started = Date.now();
        let nudged = false;
        let firstHitAt = null;
        while (!signal?.aborted && Date.now() - started < WATCH_BUDGET_MS) {
            if (hasHit()) {
                firstHitAt ??= Date.now();
                if (Date.now() - firstHitAt >= GRACE_AFTER_HIT_MS) break;
            } else if (!nudged && Date.now() - started >= PLAY_NUDGE_AFTER_MS) {
                nudged = true;
                await nudgePlayback(page);
            }
            await page.waitForTimeout(250).catch(() => {});
        }

        // Streams in the rendered DOM (a <video>'s <source> the player hasn't
        // fetched yet). Those in a player's frame are named after `label`,
        // the server that frame belongs to.
        const decoys = new Set();
        const absorbFrames = async (label) => {
            const scanned = await scanFrames(page);
            scanned.decoys.forEach(d => decoys.add(d));
            for (const c of scanned.found) {
                if (captured.has(c.url) || !c.type) continue;
                captured.set(c.url, label && c.referer !== page.url() ? { ...c, label } : c);
            }
        };

        // A page that offers several servers ("Direct 1", "Direct 2", …)
        // only loads the one picked; click through the rest. Also when the
        // first gave nothing: a dead server is when the others matter most.
        const servers = signal?.aborted ? [] : await findServerButtons(page);
        if (servers.length > 1) {
            const active = servers.find(s => s.active) || servers[0];
            active.active = true;
            for (const c of captured.values()) c.label ??= active.name;
            await absorbFrames(active.name);
            let seenBefore = new Set();
            await visitServers(page, {
                servers,
                signal,
                onSwitch: (name) => {
                    currentServer = name;
                    seenBefore = new Set(captured.keys());
                },
                hasNewHit: () => [...captured.values()].some(c =>
                    !seenBefore.has(c.url) && scan.PLAYABLE_TYPES.has(c.type) && !failed.has(c.url)),
                onSettled: () => absorbFrames(currentServer)
            });
            currentServer = null;
        }

        if (!signal?.aborted) {
            await absorbFrames(null);
            for (const key of captured.keys()) {
                if (isDecoyStream(key, [...decoys])) captured.delete(key);
            }
            if (onBlocked && ![...captured.values()].some(c => !failed.has(c.url))) {
                const refusal = await findRefusal(page, url);
                if (refusal) onBlocked(refusal);
            }
        }
    } finally {
        signal?.removeEventListener('abort', onAbort);
        await context.close().catch(() => {});
        scheduleIdleClose();
    }

    const results = [...captured.values()].filter(c => !failed.has(c.url));
    console.log(`[Browser] Captured ${results.length} media URL(s) from ${url}`);
    return results.length > 0 ? results : null;
}

module.exports = { extractWithBrowser, closeBrowser };
