// End-to-end export validation for every data format offered by File > Export:
//   PLY, compressed PLY, SPLAT, SOG, SPZ v4, SPZ v3, Viewer HTML, Viewer ZIP.
//
// For each format the app's real `scene.write` path is exercised with an
// in-memory FileSystemWritableFileStream, then the raw bytes are checked:
//   - signature / header / expected size;
//   - binary formats are imported back into a fresh scene and the point count
//     must match the source;
//   - both viewer outputs are opened in a browser and must show a canvas.
// ZIP payloads (SOG, packaged viewer) are parsed and their entries inspected.
//
// usage: node docs/verify/verify-export-formats.cjs [url] [model]
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const TARGET = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const REPO = path.resolve(__dirname, '..', '..');
const DIST = path.join(REPO, 'dist');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Minimal ZIP reader (central directory based) so the test does not depend on
// any browser-side library. Mirrors the parser in verify-viewer-stream.cjs.
const parseZip = (buf) => {
    let eocd = -1;
    const lowest = Math.max(0, buf.length - 22 - 65535);
    for (let i = buf.length - 22; i >= lowest; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('no EOCD');
    const count = buf.readUInt16LE(eocd + 10);
    let off = buf.readUInt32LE(eocd + 16);
    const entries = [];
    for (let i = 0; i < count; i++) {
        if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error(`bad central directory header at ${off}`);
        const method = buf.readUInt16LE(off + 10);
        const compSize = buf.readUInt32LE(off + 20);
        const uncompSize = buf.readUInt32LE(off + 24);
        const nameLen = buf.readUInt16LE(off + 28);
        const extraLen = buf.readUInt16LE(off + 30);
        const commentLen = buf.readUInt16LE(off + 32);
        const localOff = buf.readUInt32LE(off + 42);
        const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
        const lnameLen = buf.readUInt16LE(localOff + 26);
        const lextraLen = buf.readUInt16LE(localOff + 28);
        const dataStart = localOff + 30 + lnameLen + lextraLen;
        const raw = buf.subarray(dataStart, dataStart + compSize);
        const data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw);
        if (data.length !== uncompSize) throw new Error(`ZIP size mismatch for ${name}`);
        entries.push({ name, data, method, size: data.length });
        off += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
};

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
        protocolTimeout: 1800000
    });
    const errors = [];
    const checks = [];
    const check = (name, pass, detail) => checks.push({ name, pass: !!pass, detail: String(detail ?? '') });
    const tempFiles = [];
    let phase = 'load';
    let out = null;
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${phase}] console: ` + m.text().slice(0, 220)); });
        page.on('pageerror', (e) => errors.push(`[${phase}] pageerror: ` + String(e).slice(0, 220)));

        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);

        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 300000, polling: 300 });
        await sleep(2500);
        phase = 'source-import';

        const source = await page.evaluate(() => {
            const splat = window.scene.getElementsByType('splat')[0];
            return { name: splat.name, numSplats: splat.splatData.numSplats };
        });

        phase = 'export';
        const exported = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const popups = [];
            const origShowPopup = scene.events.functions.get('showPopup');
            scene.events.functions.set('showPopup', (opts) => {
                popups.push({ type: opts?.type, header: opts?.header, message: String(opts?.message ?? '').slice(0, 240) });
                return undefined;
            });

            const makeCapture = () => {
                const chunks = [];
                let size = 0;
                let closeCount = 0;
                return {
                    seek: async () => {},
                    write: async (d) => {
                        const u8 = d instanceof Uint8Array ? d : new Uint8Array(d);
                        chunks.push(u8.slice());
                        size += u8.byteLength;
                    },
                    truncate: async () => {},
                    close: async () => { closeCount++; },
                    abort: async () => {},
                    bytes: () => size,
                    closeCount: () => closeCount,
                    concat: () => {
                        const all = new Uint8Array(size);
                        let off = 0;
                        for (const c of chunks) { all.set(c, off); off += c.byteLength; }
                        return all;
                    }
                };
            };
            const toB64 = (bytes) => {
                let binary = '';
                const STEP = 3 * 8192;
                for (let i = 0; i < bytes.length; i += STEP) {
                    binary += String.fromCharCode(...bytes.subarray(i, i + STEP));
                }
                return btoa(binary);
            };

            const experienceSettings = {
                version: 2,
                tonemapping: 'none',
                highPrecisionRendering: false,
                background: { color: [0, 0, 0] },
                postEffectSettings: {
                    sharpness: { enabled: false, amount: 0 },
                    bloom: { enabled: false, intensity: 1, blurLevel: 2 },
                    grading: { enabled: false, brightness: 1, contrast: 1, saturation: 1, tint: [1, 1, 1] },
                    vignette: { enabled: false, intensity: 0.5, inner: 0.3, outer: 0.75, curvature: 1 },
                    fringing: { enabled: false, intensity: 0.5 }
                },
                animTracks: [],
                cameras: [],
                annotations: [],
                startMode: 'default'
            };
            const common = { splatIdx: 'all', serializeSettings: { maxSHBands: 3 } };
            const cases = [
                ['ply', 'ply', { ...common, filename: 'export-test.ply', serializeSettings: { maxSHBands: 3 }, compressedPly: false }],
                ['compressedPly', 'compressedPly', { ...common, filename: 'export-test.compressed.ply' }],
                ['splat', 'splat', { filename: 'export-test.splat', splatIdx: 'all', serializeSettings: {} }],
                ['sog', 'sog', { ...common, filename: 'export-test.sog', sogIterations: 10 }],
                ['spz-v4', 'spz', { ...common, filename: 'export-test-v4.spz', spzVersion: 4 }],
                ['spz-v3', 'spz', { ...common, filename: 'export-test-v3.spz', spzVersion: 3 }],
                ['viewer-html', 'htmlViewer', { ...common, filename: 'export-test.html', viewerExportSettings: { type: 'html', experienceSettings } }],
                ['viewer-zip', 'packageViewer', { ...common, filename: 'export-test.zip', viewerExportSettings: { type: 'zip', experienceSettings } }]
            ];
            const out = [];
            for (const [name, fileType, options] of cases) {
                const cap = makeCapture();
                const t0 = performance.now();
                let error = null;
                try {
                    await Promise.race([
                        scene.events.invoke('scene.write', fileType, options, cap),
                        sleep2(180000).then(() => { throw new Error('export timed out'); })
                    ]);
                } catch (e) {
                    error = String(e).slice(0, 400);
                }
                const bytes = cap.concat();
                out.push({
                    name, fileType, error,
                    ms: Math.round(performance.now() - t0),
                    size: bytes.length,
                    closeCount: cap.closeCount(),
                    base64: toB64(bytes)
                });
            }
            scene.events.functions.set('showPopup', origShowPopup);
            return { popups, exports: out };
        });

        if (exported.popups.length) {
            check('no export error popups', false, JSON.stringify(exported.popups));
        }
        const caps = {};
        for (const e of exported.exports) {
            caps[e.name] = {
                ...e,
                bytes: Buffer.from(e.base64, 'base64')
            };
        }

        // ---- format structure checks ----
        const textOf = (buf, n = 8192) => buf.subarray(0, Math.min(n, buf.length)).toString('utf8');
        const ply = caps['ply'];
        const plyHead = textOf(ply.bytes);
        const plyCount = /element vertex (\d+)/.exec(plyHead);
        check('PLY export succeeds with a binary PLY header',
            !ply.error && ply.bytes.length > 0 && /^ply\r?\n/.test(plyHead) &&
            plyHead.includes('format binary_little_endian') && plyHead.includes('end_header') &&
            !!plyCount && Number(plyCount[1]) === source.numSplats,
            `bytes=${ply.bytes.length} vertices=${plyCount ? plyCount[1] : '?'} source=${source.numSplats}`);

        const cply = caps['compressedPly'];
        const cplyHead = textOf(cply.bytes);
        check('compressed PLY export succeeds with a chunked PLY header',
            !cply.error && cply.bytes.length > 0 && /^ply\r?\n/.test(cplyHead) &&
            cplyHead.includes('element chunk') && cplyHead.includes('end_header'),
            `bytes=${cply.bytes.length} header=${JSON.stringify(cplyHead.split(/\r?\n/).slice(0, 4))}`);

        const splat = caps['splat'];
        check('SPLAT export has exactly 32 bytes per gaussian',
            !splat.error && splat.bytes.length > 0 &&
            splat.bytes.length === source.numSplats * 32,
            `bytes=${splat.bytes.length} expected=${source.numSplats * 32}`);

        const sog = caps['sog'];
        let sogEntries = null;
        let sogZipError = null;
        try { sogEntries = parseZip(sog.bytes); } catch (e) { sogZipError = String(e).slice(0, 200); }
        check('SOG export is a readable ZIP containing meta.json and image entries',
            !sog.error && !!sogEntries && sogEntries.length > 0 &&
            sogEntries.some(e => e.name.endsWith('meta.json')) &&
            sogEntries.some(e => e.name.endsWith('.webp')),
            sogZipError ? `zip error: ${sogZipError}` : `entries=${sogEntries ? sogEntries.map(e => e.name).join(', ') : '?'}`);

        const spz4 = caps['spz-v4'];
        const spz4Magic = spz4.bytes.subarray(0, 4).toString('ascii');
        const spz4Version = spz4.bytes.length >= 8 ? spz4.bytes.readUInt32LE(4) : -1;
        check('SPZ v4 export has the NGSP header and version 4',
            !spz4.error && spz4Magic === 'NGSP' && spz4Version === 4,
            `magic=${JSON.stringify(spz4Magic)} version=${spz4Version} bytes=${spz4.bytes.length}`);

        const spz3 = caps['spz-v3'];
        let spz3Head = null;
        let spz3Error = null;
        try { spz3Head = zlib.gunzipSync(spz3.bytes); } catch (e) { spz3Error = String(e).slice(0, 200); }
        const spz3Magic = spz3Head ? spz3Head.subarray(0, 4).toString('ascii') : '';
        const spz3Version = spz3Head && spz3Head.length >= 8 ? spz3Head.readUInt32LE(4) : -1;
        check('SPZ v3 export is gzip-compressed and contains an NGSP v3 payload',
            !spz3.error && !!spz3Head && spz3Magic === 'NGSP' && spz3Version === 3,
            spz3Error ? `gunzip error: ${spz3Error}` : `compressed=${spz3.bytes.length} decoded=${spz3Head.length} magic=${JSON.stringify(spz3Magic)} version=${spz3Version}`);

        const html = caps['viewer-html'];
        const htmlHead = html.bytes.subarray(0, 4096).toString('utf8');
        const htmlText = html.bytes.toString('utf8');
        check('Viewer HTML export is a real HTML document with the viewer bootstrap',
            !html.error && /^<!doctype html>/i.test(htmlHead) && htmlText.includes('sse-bootstrap') &&
            htmlText.includes('data:application/octet-stream;base64,') &&
            !htmlText.includes('SPLATROOM_SOG_PAYLOAD_PLACEHOLDER'),
            `bytes=${html.bytes.length} head=${JSON.stringify(htmlHead.slice(0, 80))}`);

        const vzip = caps['viewer-zip'];
        let vzipEntries = null;
        let vzipError = null;
        try { vzipEntries = parseZip(vzip.bytes); } catch (e) { vzipError = String(e).slice(0, 200); }
        const vzipNames = vzipEntries ? vzipEntries.map(e => e.name) : [];
        check('Viewer ZIP export is a readable ZIP with the packaged viewer files',
            !vzip.error && !!vzipEntries && vzipEntries.length > 0 &&
            vzipNames.some(n => n.endsWith('index.html')) && vzipNames.some(n => n.endsWith('.sog')),
            vzipError ? `zip error: ${vzipError}` : `entries=${vzipNames.join(', ')}`);

        // ---- round-trip imports ----
        if (exported.popups.length === 0) {
            phase = 'roundtrip';
            const importItems = ['ply', 'compressedPly', 'splat', 'sog', 'spz-v4', 'spz-v3'].map((name) => ({
                name,
                filename: {
                    ply: 'export-test.ply',
                    compressedPly: 'export-test.compressed.ply',
                    splat: 'export-test.splat',
                    sog: 'export-test.sog',
                    'spz-v4': 'export-test-v4.spz',
                    'spz-v3': 'export-test-v3.spz'
                }[name],
                base64: caps[name].base64
            }));
            const roundtrip = await page.evaluate(async (items) => {
                const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
                const scene = window.scene;
                const decode = (b64) => {
                    const binary = atob(b64);
                    const bytes = new Uint8Array(binary.length);
                    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                    return bytes;
                };
                const results = [];
                const popups = [];
                const origShowPopup = scene.events.functions.get('showPopup');
                scene.events.functions.set('showPopup', (opts) => {
                    popups.push({ type: opts?.type, header: opts?.header, message: String(opts?.message ?? '').slice(0, 240) });
                    return undefined;
                });
                for (const item of items) {
                    scene.events.fire('scene.clear');
                    for (let i = 0; i < 40 && scene.getElementsByType('splat').length > 0; i++) await sleep2(100);
                    let error = null;
                    try {
                        await scene.events.invoke('import', [{
                            filename: item.filename,
                            contents: new File([decode(item.base64)], item.filename)
                        }]);
                    } catch (e) {
                        error = String(e).slice(0, 400);
                    }
                    let splat = null;
                    for (let i = 0; i < 160; i++) {
                        await sleep2(250);
                        splat = scene.getElementsByType('splat')[0];
                        if (splat?.splatData?.numSplats > 0) break;
                    }
                    results.push({ name: item.name, error, count: splat?.splatData?.numSplats ?? 0, splatName: splat?.name ?? null });
                    scene.events.fire('scene.clear');
                    await sleep2(250);
                }
                scene.events.functions.set('showPopup', origShowPopup);
                return { results, popups };
            }, importItems);
            for (const r of roundtrip.results) {
                check(`round-trip import of ${r.name} restores ${source.numSplats} gaussians`,
                    !r.error && r.count === source.numSplats,
                    `count=${r.count} expected=${source.numSplats} name=${r.splatName} error=${r.error ?? 'none'}`);
            }
            check('no error popups during round-trip imports',
                roundtrip.popups.length === 0,
                JSON.stringify(roundtrip.popups));
        }

        // ---- viewer outputs actually open ----
        phase = 'viewer-html';
        const openViewer = async (filePath, htmlBytes, cleanupDir = null, openDirectory = false) => {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            fs.writeFileSync(filePath, htmlBytes);
            // serve's clean-URL redirect turns ".../index.html" into ".../index"
            // (no trailing slash), which makes relative viewer assets resolve one
            // level too high. Open the directory with a trailing slash instead so
            // the packaged viewer's "./index.js" resolves correctly.
            const rel = openDirectory
                ? path.relative(DIST, path.dirname(filePath)).split(path.sep).join('/') + '/'
                : path.relative(DIST, filePath).split(path.sep).join('/');
            const base = new URL('.', TARGET).href;
            const target = new URL(rel, base).href;
            const p = await browser.newPage();
            await p.setViewport({ width: 1280, height: 800 });
            const pageErrors = [];
            const consoleErrors = [];
            p.on('pageerror', e => pageErrors.push(String(e).slice(0, 220)));
            p.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 220)); });
            let state = { error: null };
            try {
                await p.goto(target, { waitUntil: 'domcontentloaded', timeout: 90000 });
                await sleep(10000);
                state = await p.evaluate(() => ({
                    error: null,
                    canvas: !!document.querySelector('canvas'),
                    canvasSize: (() => {
                        const c = document.querySelector('canvas');
                        return c ? [c.width, c.height] : null;
                    })(),
                    title: document.title
                }));
            } catch (e) {
                state = { error: String(e).slice(0, 300) };
            } finally {
                await p.close();
                try { fs.unlinkSync(filePath); } catch { /* ignore */ }
                if (cleanupDir) { try { fs.rmSync(cleanupDir, { recursive: true, force: true }); } catch { /* ignore */ } }
            }
            return { target, ...state, pageErrors, consoleErrors };
        };

        const htmlFile = path.join(DIST, '_verify-export-formats-viewer.html');
        const openedHtml = await openViewer(htmlFile, html.bytes);
        check('Viewer HTML opens in a browser and creates the viewer canvas',
            !openedHtml.error && openedHtml.canvas === true && openedHtml.pageErrors.length === 0,
            JSON.stringify(openedHtml));

        phase = 'viewer-zip';
        let openedZip = { canvas: false, error: 'no valid zip' };
        if (vzipEntries) {
            const htmlEntry = vzipEntries.find(e => e.name.endsWith('index.html'));
            if (htmlEntry) {
                const zipDir = path.join(DIST, '_verify-export-formats-viewer-zip');
                // Extract every entry next to the HTML so the viewer can load its
                // relative CSS/JS/SOG siblings.
                for (const entry of vzipEntries) {
                    const rel = entry.name.replace(/\\/g, '/').replace(/^\.\//, '');
                    if (!rel || rel.includes('..') || path.isAbsolute(rel)) continue;
                    const outPath = path.join(zipDir, rel);
                    fs.mkdirSync(path.dirname(outPath), { recursive: true });
                    fs.writeFileSync(outPath, entry.data);
                }
                const htmlRel = htmlEntry.name.replace(/\\/g, '/').replace(/^\.\//, '');
                const htmlPath = path.join(zipDir, htmlRel);
                openedZip = await openViewer(htmlPath, fs.readFileSync(htmlPath), zipDir, true);
                // openViewer deleted just the HTML file; the directory cleanup below
                // is handled by the explicit rmSync after this block.
                try { fs.rmSync(zipDir, { recursive: true, force: true }); } catch { /* ignore */ }
            }
        }
        check('Viewer ZIP extracts and opens with a working viewer canvas',
            openedZip.canvas === true && (!openedZip.pageErrors || openedZip.pageErrors.length === 0),
            JSON.stringify(openedZip));

        check('no console/page errors in the editor',
            errors.length === 0,
            errors.slice(0, 5).join(' | '));

        out = {
            source,
            exports: exported.exports.map(e => ({
                name: e.name, fileType: e.fileType, error: e.error, ms: e.ms, size: e.size, closeCount: e.closeCount
            })),
            checks,
            failed: checks.filter(c => !c.pass).length,
            errors
        };
    } catch (e) {
        out = { fatal: String(e && e.stack || e).slice(0, 1000), checks, failed: checks.filter(c => !c.pass).length + 1, errors };
    } finally {
        for (const temp of tempFiles) {
            try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 2));
    if (out.failed > 0) process.exitCode = 1;
})();
