// UI-level export smoke test: open the actual Export popup (the same path as
// File > Export), accept its defaults, and route the resulting bytes into an
// in-memory file handle. Verifies that each default ExportType reaches the
// right file type/extension and produces a valid signature.
//
// Non-default variants (compressed PLY, SPZ v3, Viewer ZIP) are covered by
// verify-export-formats.cjs, which calls the same scene.write path directly.
//
// usage: node docs/verify/verify-export-ui.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const TARGET = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
    let out = null;
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
        page.on('pageerror', (e) => errors.push('pageerror: ' + String(e).slice(0, 200)));
        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);
        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 300000, polling: 300 });
        await sleep(2500);

        const result = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const sourceCount = scene.getElementsByType('splat')[0]?.splatData?.numSplats ?? 0;

            const popups = [];
            const origShowPopup = scene.events.functions.get('showPopup');
            scene.events.functions.set('showPopup', (opts) => {
                popups.push({ type: opts?.type, header: opts?.header, message: String(opts?.message ?? '').slice(0, 240) });
                return undefined;
            });

            const makeCapture = () => {
                const chunks = [];
                let size = 0;
                let closed = 0;
                return {
                    seek: async () => {},
                    write: async (d) => {
                        const u8 = d instanceof Uint8Array ? d : new Uint8Array(d);
                        chunks.push(u8.slice());
                        size += u8.byteLength;
                    },
                    truncate: async () => {},
                    close: async () => { closed++; },
                    abort: async () => {},
                    bytes: () => size,
                    closed: () => closed,
                    concat: () => {
                        const all = new Uint8Array(size);
                        let o = 0;
                        for (const c of chunks) { all.set(c, o); o += c.byteLength; }
                        return all;
                    }
                };
            };

            const picked = [];
            window.showSaveFilePicker = async (opts) => {
                const cap = makeCapture();
                picked.push({ suggestedName: opts.suggestedName, types: opts.types, cap });
                return { createWritable: async () => cap };
            };

            const out = [];
            for (const type of ['ply', 'splat', 'sog', 'spz', 'viewer']) {
                const before = picked.length;
                let error = null;
                let pending = null;
                let popupOpened = false;
                try {
                    pending = scene.events.invoke('scene.export', type);
                    for (let i = 0; i < 100; i++) {
                        await sleep2(50);
                        const popup = document.getElementById('export-popup');
                        if (popup && !popup.classList.contains('pcui-hidden')) { popupOpened = true; break; }
                    }
                    if (!popupOpened) {
                        error = 'export popup did not open';
                    } else {
                        const footer = document.querySelector('#export-popup #footer');
                        const buttons = footer ? [...footer.querySelectorAll('button, .button')] : [];
                        if (!buttons.length) {
                            error = 'export popup has no buttons';
                        } else {
                            buttons[buttons.length - 1].click();
                        }
                    }
                    await Promise.race([
                        pending,
                        sleep2(90000).then(() => { throw new Error('export timed out'); })
                    ]);
                } catch (e) {
                    error = String(e).slice(0, 400);
                }
                await sleep2(200);
                const entry = picked.length > before ? picked[picked.length - 1] : null;
                const bytes = entry ? entry.cap.concat() : null;
                const text = bytes ? new TextDecoder().decode(bytes.subarray(0, Math.min(512, bytes.length))) : '';
                out.push({
                    type, error, popupOpened,
                    suggestedName: entry?.suggestedName ?? null,
                    bytes: bytes?.length ?? 0,
                    closed: entry?.cap.closed() ?? 0,
                    headHex: bytes ? Array.from(bytes.slice(0, 8)).map(b => b.toString(16).padStart(2, '0')).join(' ') : '',
                    headText: text.slice(0, 80)
                });
            }
            scene.events.functions.set('showPopup', origShowPopup);
            return { sourceCount, exports: out, popups };
        });

        const expectedExt = { ply: '.ply', splat: '.splat', sog: '.sog', spz: '.spz', viewer: '.html' };
        for (const e of result.exports) {
            const extOk = !!e.suggestedName && e.suggestedName.endsWith(expectedExt[e.type]);
            let sigOk = false;
            if (e.type === 'ply') sigOk = /^ply\r?\n/.test(e.headText);
            else if (e.type === 'splat') sigOk = e.bytes === result.sourceCount * 32;
            else if (e.type === 'sog') sigOk = e.headHex.startsWith('50 4b');
            else if (e.type === 'spz') sigOk = e.headText.startsWith('NGSP');
            else if (e.type === 'viewer') sigOk = /^<!doctype html>/i.test(e.headText);
            check(`File > Export default ${e.type} opens the popup, exports, and fits ${expectedExt[e.type]}`,
                e.popupOpened && e.error === null && extOk && sigOk && e.bytes > 0 && e.closed === 1,
                JSON.stringify(e));
        }
        check('no export error popups', result.popups.length === 0, JSON.stringify(result.popups));
        check('no console/page errors', errors.length === 0, errors.slice(0, 5).join(' | '));

        out = {
            sourceCount: result.sourceCount,
            exports: result.exports,
            checks,
            failed: checks.filter(c => !c.pass).length,
            errors
        };
    } catch (e) {
        out = { fatal: String(e && e.stack || e).slice(0, 1000), checks, failed: checks.filter(c => !c.pass).length + 1, errors };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 2));
    if (out.failed > 0) process.exitCode = 1;
})();
