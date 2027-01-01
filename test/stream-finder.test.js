// End-to-end tests for stream discovery against a local fixture site.
// The fixtures live on 127.0.0.1, so the SSRF guard has to be off for this run.
process.env.DISABLE_SSRF_PROTECTION = 'true';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('assert');
const http = require('http');
const express = require('express');
const { findStreams, FinderError } = require('../lib/stream-finder');
const extractRouter = require('../routes/extract');

// --- Fixtures ---

// A faststart-shaped MP4 head: ftyp, then a v0 tkhd declaring 1280x720.
function fakeMp4(width, height) {
    const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('ftypisom'), Buffer.alloc(4)]);
    const tkhd = Buffer.alloc(92);
    tkhd.writeUInt32BE(92, 0);
    tkhd.write('tkhd', 4, 'latin1');
    tkhd.writeUInt32BE(width << 16, 8 + 76);
    tkhd.writeUInt32BE(height << 16, 8 + 80);
    return Buffer.concat([ftyp, tkhd, Buffer.alloc(2048)]);
}
const MP4 = fakeMp4(1280, 720);

const MASTER = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720',
    'v/720/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
    'v/360/index.m3u8',
    ''
].join('\n');
const SUBBED_MASTER = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="subs/en.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Español",LANGUAGE="es",URI="subs/es.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,SUBTITLES="subs"',
    'v/720/index.m3u8',
    ''
].join('\n');
// Periscope/X's shape: a 4K rendition in H.264, which no cast receiver decodes.
const UHD_H264_MASTER = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=16000000,RESOLUTION=3840x2160,CODECS="avc1.640033,mp4a.40.2"',
    'v/2160/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
    'v/1080/index.m3u8',
    ''
].join('\n');
const MEDIA = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg1.ts\n#EXT-X-ENDLIST\n';

const pages = {
    '/pages/sub/relative.html': '<video src="clip.mp4"></video>',
    '/pages/json.html': '<script>var cfg = {"sources":[{"file":"BASE\\/master.m3u8?token=x"}]};</script>',
    '/pages/iframe-outer.html': '<h1>Show</h1><iframe src="/embed/middle.html"></iframe>',
    '/embed/middle.html': '<iframe src="inner.html"></iframe>',
    '/embed/inner.html': '<script>player.setup({ file: "/master.m3u8?token=x" });</script>',
    '/pages/og-embed.html': '<meta property="og:video" content="BASE/embed/inner.html"><meta property="og:video:type" content="text/html">',
    '/pages/mixed.html': `<title>Mixed bag</title>
        <video src="/ads/preroll.mp4"></video>
        <script>
            var a = "BASE/master.m3u8?token=x";
            var b = "BASE/v/720/index.m3u8";
            var c = "BASE/media/dead.mp4";
        </script>`,
    '/pages/script.html': '<script src="/js/player-config.js"></script>',
    '/pages/nothing.html': '<div id="app"></div><script>boot()</script>',
    '/pages/soft404.html': '<video src="/media/html.mp4"></video><video src="/media/dead.mp4"></video>',
    // The shape of the reported outage: a page that loads fine and offers one
    // stream URL that the CDN refuses to everyone.
    '/pages/refused.html': '<video src="/refused.m3u8"></video>',
    '/pages/extensionless.html': '<video><source src="/api/stream/7" type="application/x-mpegURL"></video>',
    '/pages/sniff.html': '<video src="/api/progressive/9"></video>',
    '/pages/tracks.html': `<video src="/media/clip.mp4">
        <track kind="subtitles" src="subs/en.vtt" srclang="en" label="English">
        <track kind="captions" src="/subs/de.vtt" srclang="de" label="Deutsch">
        <track kind="chapters" src="/subs/chapters.vtt" srclang="en">
    </video>`
};

let base;
const server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    const html = (body) => {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<!doctype html><html><body>${body.replaceAll('BASE', base)}</body></html>`);
    };
    const mp4 = () => {
        res.writeHead(206, {
            'Content-Type': 'video/mp4',
            'Content-Range': `bytes 0-${MP4.length - 1}/${MP4.length * 1000}`
        });
        res.end(MP4);
    };

    if (pages[path]) return html(pages[path]);
    if (path === '/master.m3u8') {
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        return res.end(MASTER);
    }
    if (path === '/subbed/master.m3u8') {
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        return res.end(SUBBED_MASTER);
    }
    if (path === '/uhd/master.m3u8') {
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        return res.end(UHD_H264_MASTER);
    }
    if (/^\/v\/\d+\/index\.m3u8$/.test(path)) return res.end(MEDIA);
    // Referer-sensitive pair: one CDN that refuses any Referer, one that
    // refuses everything (as lb12.strmd.st did, for every path and client).
    if (path === '/refuses-referer.m3u8') {
        if (req.headers.referer) {
            res.statusCode = 403;
            return res.end('no hotlinking');
        }
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        return res.end(MASTER);
    }
    if (path === '/shared.m3u8') {
        if (req.headers.referer !== `${base}/second-player`) res.writeHead(403);
        return res.end(MASTER);
    }
    if (path === '/fake.m3u8') {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        return res.end('{"error":"expired"}');
    }
    if (path === '/refused.m3u8') {
        res.statusCode = 403;
        return res.end('forbidden');
    }
    if (path === '/api/stream/7') {
        res.setHeader('Content-Type', 'text/plain');
        return res.end(MASTER);
    }
    if (path === '/api/progressive/9') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(MP4);
    }
    if (path.endsWith('clip.mp4') || path === '/ads/preroll.mp4') return mp4();
    if (path === '/media/html.mp4') return html('<h1>Not found</h1>');
    if (path === '/js/player-config.js') {
        res.setHeader('Content-Type', 'application/javascript');
        return res.end('window.PLAYER = { hls: "/master.m3u8?token=x" };');
    }
    if (path === '/pages/blocked.html') {
        res.statusCode = 403;
        return res.end('Access denied');
    }
    if (path === '/redirect') {
        res.writeHead(302, { Location: '/pages/sub/relative.html' });
        return res.end();
    }
    if (path === '/slow.html') return; // never answers
    res.statusCode = 404;
    res.end('not found');
});

const noBrowser = { browser: false };

async function expectFinderError(promise, status) {
    try {
        await promise;
    } catch (err) {
        assert.ok(err instanceof FinderError, `expected FinderError, got ${err}`);
        assert.strictEqual(err.status, status, err.message);
        return err;
    }
    assert.fail(`expected FinderError ${status}`);
}

// --- Subtitles ---

test('subtitle renditions in an HLS master are listed for the receiver to pick', async () => {
    const { videos } = await findStreams(`${base}/subbed/master.m3u8`, noBrowser);
    assert.deepStrictEqual(videos[0].subtitles, [
        { source: 'manifest', language: 'en', label: 'English' },
        { source: 'manifest', language: 'es', label: 'Español' }
    ]);
});

test('<track> subtitles and captions on a page come with its video; chapters do not', async () => {
    const { videos } = await findStreams(`${base}/pages/tracks.html`, noBrowser);
    assert.strictEqual(videos[0].type, 'mp4');
    assert.deepStrictEqual(videos[0].subtitles, [
        { source: 'page', url: `${base}/pages/subs/en.vtt`, language: 'en', label: 'English' },
        { source: 'page', url: `${base}/subs/de.vtt`, language: 'de', label: 'Deutsch (CC)' }
    ]);
});

test('a video without subtitles has no subtitles field', async () => {
    const { videos } = await findStreams(`${base}/master.m3u8?token=x`, noBrowser);
    assert.strictEqual(videos[0].subtitles, undefined);
});

// --- Direct URLs ---

test('a direct playlist URL with a query string is recognised and its qualities listed', async () => {
    const { videos } = await findStreams(`${base}/master.m3u8?token=x`, noBrowser);
    assert.strictEqual(videos.length, 1);
    assert.strictEqual(videos[0].type, 'hls');
    assert.strictEqual(videos[0].source, 'direct');
    assert.deepStrictEqual(videos[0].qualities.map(q => q.label), ['720p', '360p']);
    assert.strictEqual(videos[0].resolution, '720p');
});

test('a 4K H.264 variant is listed but marked as not for Chromecast', async () => {
    const { videos } = await findStreams(`${base}/uhd/master.m3u8`, noBrowser);
    assert.deepStrictEqual(
        videos[0].qualities.map(q => [q.label, q.chromecast]),
        [['2160p', false], ['1080p', true]]
    );
});

test('an extensionless URL is identified by sniffing the response', async () => {
    const { videos } = await findStreams(`${base}/api/stream/7`, noBrowser);
    assert.strictEqual(videos[0].type, 'hls');
    assert.strictEqual(videos[0].url, `${base}/api/stream/7`);
});

test('a candidate that only refuses the Referer is kept, probed bare', async () => {
    const { videos } = await findStreams(`${base}/refuses-referer.m3u8`, noBrowser);
    assert.strictEqual(videos[0].url, `${base}/refuses-referer.m3u8`);
    assert.strictEqual(videos[0].type, 'hls');
    assert.deepStrictEqual(videos[0].qualities.map(q => q.label), ['720p', '360p']);
});

test('a candidate refused with and without the Referer is dead, not offered', async () => {
    // The proxy would send the same two requests and get the same refusals, so
    // offering this would only cast a URL that cannot play.
    await expectFinderError(findStreams(`${base}/pages/refused.html`, noBrowser), 404);
});

// --- Page scanning ---

test('relative sources resolve against the page directory', async () => {
    const { videos } = await findStreams(`${base}/pages/sub/relative.html`, noBrowser);
    assert.strictEqual(videos[0].url, `${base}/pages/sub/clip.mp4`);
    assert.strictEqual(videos[0].resolution, '720p', 'read from the MP4 header');
    assert.strictEqual(videos[0].size, MP4.length * 1000, 'total size from Content-Range');
});

test('relative sources resolve against the final URL after a redirect', async () => {
    const { videos } = await findStreams(`${base}/redirect`, noBrowser);
    assert.strictEqual(videos[0].url, `${base}/pages/sub/clip.mp4`);
});

test('JSON-escaped URLs in inline scripts are found', async () => {
    const { videos } = await findStreams(`${base}/pages/json.html`, noBrowser);
    assert.strictEqual(videos[0].url, `${base}/master.m3u8?token=x`);
});

test('a typed extensionless <source> is found and passed through as HLS', async () => {
    const { videos } = await findStreams(`${base}/pages/extensionless.html`, noBrowser);
    assert.strictEqual(videos[0].url, `${base}/api/stream/7`);
    assert.strictEqual(videos[0].type, 'hls');
});

test('an untyped extensionless <video> is identified by probing', async () => {
    const { videos } = await findStreams(`${base}/pages/sniff.html`, noBrowser);
    assert.strictEqual(videos[0].type, 'mp4');
});

test('ranks the master first, prunes its variant, drops dead links', async () => {
    const { videos, title } = await findStreams(`${base}/pages/mixed.html`, noBrowser);
    assert.strictEqual(title, 'Mixed bag');
    assert.deepStrictEqual(videos.map(v => v.url), [
        `${base}/master.m3u8?token=x`,
        `${base}/ads/preroll.mp4`
    ]);
});

// --- Embeds and scripts ---

test('follows a chain of iframes; the referer is the frame that holds the player', async () => {
    const { videos } = await findStreams(`${base}/pages/iframe-outer.html`, noBrowser);
    assert.strictEqual(videos[0].url, `${base}/master.m3u8?token=x`);
    assert.strictEqual(videos[0].referer, `${base}/embed/inner.html`);
});

test('an HTML og:video is followed as an embed', async () => {
    const { videos } = await findStreams(`${base}/pages/og-embed.html`, noBrowser);
    assert.strictEqual(videos[0].url, `${base}/master.m3u8?token=x`);
    assert.ok(!videos.some(v => v.url.endsWith('inner.html')), 'the embed page itself is not a stream');
});

test('external player scripts are searched', async () => {
    const { videos } = await findStreams(`${base}/pages/script.html`, noBrowser);
    assert.strictEqual(videos[0].url, `${base}/master.m3u8?token=x`);
    assert.strictEqual(videos[0].source, 'script');
});

// --- Browser fallback ---

test('a script-only page falls back to the browser, whose results are probed', async () => {
    let calledWith = null;
    const browser = async (url) => {
        calledWith = url;
        return [
            { url: `${base}/master.m3u8?token=x`, referer: `${base}/embed/inner.html` },
            { url: `${base}/media/dead.mp4` }
        ];
    };
    const { videos } = await findStreams(`${base}/pages/nothing.html`, { browser });
    assert.strictEqual(calledWith, `${base}/pages/nothing.html`);
    assert.deepStrictEqual(videos.map(v => v.url), [`${base}/master.m3u8?token=x`]);
    assert.strictEqual(videos[0].referer, `${base}/embed/inner.html`);
    assert.strictEqual(videos[0].source, 'network');
});

test('a bot-blocked page (403) goes to the browser instead of failing', async () => {
    let called = false;
    const browser = async () => {
        called = true;
        return [{ url: `${base}/pages/sub/clip.mp4` }];
    };
    const { videos } = await findStreams(`${base}/pages/blocked.html`, { browser });
    assert.ok(called);
    assert.strictEqual(videos[0].type, 'mp4');
});

test('a stream the browser saw but that refuses us is reported as such, not as missing', async () => {
    const browser = async () => [{ url: `${base}/refused.m3u8`, referer: `${base}/embed/inner.html` }];
    const err = await expectFinderError(findStreams(`${base}/pages/nothing.html`, { browser }), 502);
    assert.match(err.message, /only serves it to the browser/);
});

test('a browser result that is simply gone is still no video found', async () => {
    const browser = async () => [{ url: `${base}/media/dead.mp4` }];
    const err = await expectFinderError(findStreams(`${base}/pages/nothing.html`, { browser }), 404);
    assert.match(err.message, /No video found/);
});

test('a page that refuses to run in the browser says so, not that it has no video', async () => {
    const browser = async (url, { onBlocked }) => {
        onBlocked('its player says "SANDBOX DETECTED"');
        return null;
    };
    const err = await expectFinderError(findStreams(`${base}/pages/nothing.html`, { browser }), 502);
    assert.match(err.message, /blocks automated browsers \(its player says "SANDBOX DETECTED"\)/);
});

test('a server label from the browser reaches the video', async () => {
    const browser = async () => [{ url: `${base}/master.m3u8?token=x`, label: 'Direct 2' }];
    const { videos } = await findStreams(`${base}/pages/nothing.html`, { browser });
    assert.strictEqual(videos[0].label, 'Direct 2');
});

test('the browser is not started when the static pass found a stream', async () => {
    const browser = async () => assert.fail('browser should not run');
    await findStreams(`${base}/pages/json.html`, { browser });
});

// --- Failures ---

test('a missing page is a 404 with a clear message', async () => {
    const err = await expectFinderError(findStreams(`${base}/pages/missing.html`, noBrowser), 404);
    assert.match(err.message, /404/);
});

test('only dead or HTML "videos" means no video found', async () => {
    await expectFinderError(findStreams(`${base}/pages/soft404.html`, noBrowser), 404);
});

test('a bot-blocked page with no browser reports the refusal', async () => {
    const err = await expectFinderError(findStreams(`${base}/pages/blocked.html`, noBrowser), 502);
    assert.match(err.message, /403/);
});

test('aborting stops the search promptly', async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 100);
    await expectFinderError(findStreams(`${base}/slow.html`, { ...noBrowser, signal: controller.signal }), 499);
    assert.ok(Date.now() - started < 2000, 'did not wait for the page timeout');
});

test('progress is reported as the search escalates', async () => {
    const steps = [];
    await findStreams(`${base}/pages/iframe-outer.html`, { ...noBrowser, onProgress: s => steps.push(s) });
    assert.ok(steps.some(s => /Fetching page/.test(s)), steps.join(' | '));
    assert.ok(steps.some(s => /embedded player/.test(s)), steps.join(' | '));
    assert.ok(steps.some(s => /Checking \d+ stream/.test(s)), steps.join(' | '));
});

// --- HTTP API ---

function postExtract(appPort, body, accept) {
    return new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request({
            host: '127.0.0.1',
            port: appPort,
            path: '/api/extract',
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...(accept ? { Accept: accept } : {}) }
        }, (res) => {
            let data = '';
            res.on('data', c => (data += c));
            res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], data }));
        });
        req.on('error', reject);
        req.end(payload);
    });
}

test('the API streams NDJSON progress, then the result', async () => {
    const app = express();
    app.use(express.json());
    app.use(extractRouter);
    const api = app.listen(0, '127.0.0.1');
    await new Promise(r => api.once('listening', r));
    try {
        const res = await postExtract(api.address().port, { url: `${base}/pages/json.html` }, 'application/x-ndjson');
        assert.match(res.type, /ndjson/);
        const lines = res.data.trim().split('\n').map(l => JSON.parse(l));
        assert.ok(lines.length >= 2 && lines[0].progress, res.data);
        assert.strictEqual(lines.at(-1).videos[0].url, `${base}/master.m3u8?token=x`);

        const plain = await postExtract(api.address().port, { url: `${base}/pages/missing.html` });
        assert.strictEqual(plain.status, 404);
        assert.match(JSON.parse(plain.data).error, /404/);

        const bad = await postExtract(api.address().port, { url: 'ftp://example.com/x' });
        assert.strictEqual(bad.status, 400);
    } finally {
        api.close();
    }
});

// --- Site resolvers ---

// Points YTDLP_PATH at a script that prints `stdout` (and exits with `code`),
// for as long as the test runs.
function fakeYtDlp(t, { stdout = '', code = 0 } = {}) {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homecast-finder-'));
    const script = path.join(dir, 'yt-dlp');
    fs.writeFileSync(path.join(dir, 'out.json'), stdout);
    fs.writeFileSync(script, `#!/bin/sh\ncat "${dir}/out.json"\nexit ${code}\n`, { mode: 0o755 });
    const previous = process.env.YTDLP_PATH;
    process.env.YTDLP_PATH = script;
    t.after(() => {
        if (previous === undefined) delete process.env.YTDLP_PATH;
        else process.env.YTDLP_PATH = previous;
        fs.rmSync(dir, { recursive: true, force: true });
    });
}

test('a YouTube page is resolved by yt-dlp, its streams probed like any other', async (t) => {
    fakeYtDlp(t, {
        stdout: JSON.stringify({
            title: 'A video',
            thumbnail: 'https://i.ytimg.com/vi/x/maxresdefault.jpg',
            is_live: false,
            formats: [{ protocol: 'm3u8_native', manifest_url: `${base}/master.m3u8`, url: `${base}/v/720/index.m3u8` }]
        })
    });
    const result = await findStreams('https://www.youtube.com/watch?v=aqz-KE-bpKQ', noBrowser);
    assert.strictEqual(result.title, 'A video');
    assert.strictEqual(result.thumbnail, 'https://i.ytimg.com/vi/x/maxresdefault.jpg');
    assert.deepStrictEqual(result.videos.map(v => [v.url, v.type]), [[`${base}/master.m3u8`, 'hls']]);
    assert.deepStrictEqual(result.videos[0].qualities.map(q => q.label), ['720p', '360p']);
});

test('a site resolver\'s refusal becomes the finder\'s answer', async (t) => {
    fakeYtDlp(t, { code: 1 });
    process.env.YTDLP_PATH = '/nonexistent/yt-dlp';
    const missing = await expectFinderError(findStreams('https://youtu.be/aqz-KE-bpKQ', noBrowser), 501);
    assert.match(missing.message, /needs yt-dlp/);
});

test('a resolved stream that won\'t load is reported, not passed on', async (t) => {
    fakeYtDlp(t, { stdout: JSON.stringify({ formats: [{ protocol: 'm3u8_native', manifest_url: `${base}/refused.m3u8` }] }) });
    const err = await expectFinderError(findStreams('https://youtu.be/aqz-KE-bpKQ', noBrowser), 502);
    assert.match(err.message, /wouldn't load/);
});

before(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => extractRouter.clearExtractCache());

after(() => {
    server.closeAllConnections();
    server.close();
});

test('dead markup and a lazy iframe with a broken first level still lead to both working sources', async () => {
    pages['/multi'] = '<video src="/media/dead.mp4"></video><iframe src="about:blank" data-src="/bad-frame"></iframe>';
    pages['/bad-frame'] = '<video src="/media/html.mp4"></video><iframe src="/embed/inner.html"></iframe><iframe src="/media/clip.mp4"></iframe>';
    const { videos } = await findStreams(`${base}/multi`, noBrowser);
    assert.deepStrictEqual(videos.map(v => v.type).sort(), ['hls', 'mp4']);
    assert.strictEqual(videos.find(v => v.type === 'hls').referer, `${base}/embed/inner.html`);
});

test('a playable preroll does not hide a stream in an external player script', async () => {
    pages['/preview'] = '<video src="/ads/preroll.mp4"></video><script src="/js/player-config.js"></script>';
    const { videos } = await findStreams(`${base}/preview`, noBrowser);
    assert.deepStrictEqual(videos.map(v => v.type), ['hls', 'mp4']);
});

test('two players sharing a URL keep the working frame referer and yield one stream', async () => {
    pages['/shared'] = '<iframe src="/first-player"></iframe><iframe src="/second-player"></iframe>';
    pages['/first-player'] = pages['/second-player'] = '<video src="/shared.m3u8"></video>';
    const { videos } = await findStreams(`${base}/shared`, noBrowser);
    assert.strictEqual(videos.length, 1);
    assert.strictEqual(videos[0].referer, `${base}/second-player`);
});

test('an error labelled as HLS and a real preroll still let the browser find the main stream', async () => {
    pages['/dynamic'] = '<video src="/fake.m3u8"></video><video src="/ads/preroll.mp4"></video><script>start()</script>';
    const browser = async () => [{ url: `${base}/master.m3u8`, type: 'hls' }];
    const { videos } = await findStreams(`${base}/dynamic`, { browser });
    assert.deepStrictEqual(videos.map(v => v.url), [`${base}/master.m3u8`, `${base}/ads/preroll.mp4`]);
});
