// Regression for save error classification.
//
// The export catch used to treat any error message containing the letters
// "oom" as out-of-memory. That matched ordinary filenames/paths containing
// "SplatRoom"/"room" (and words like "zoom"/"bloom"), replacing the real save
// error with the friendly OOM advice ("use PLY/Splat") even when the user was
// already exporting PLY. The raw error must now be shown for such errors while
// a genuine allocation failure still gets the friendly memory message.
//
// usage: node docs/verify/verify-save-error.cjs [url] [model]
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
        page.on('pageerror', (e) => errors.push('pageerror: ' + String(e).slice(0, 300)));
        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);

        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 180000, polling: 300 });
        await sleep(2500);

        const result = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const popups = [];
            const originalPopup = scene.events.functions.get('showPopup');
            scene.events.functions.set('showPopup', (opts) => {
                popups.push(String(opts?.message ?? ''));
                return undefined;
            });
            const makeThrowingStream = (message) => ({
                seek: async () => {},
                write: async () => { throw new Error(message); },
                truncate: async () => {},
                close: async () => {},
                abort: async () => {}
            });
            const run = async (message) => {
                popups.length = 0;
                const options = {
                    filename: 'save-error-test.ply',
                    splatIdx: 'all',
                    serializeSettings: { maxSHBands: 3 }
                };
                let thrown = null;
                try {
                    await scene.events.invoke('scene.write', 'ply', options, makeThrowingStream(message));
                } catch (e) {
                    thrown = String(e);
                }
                await sleep2(100);
                return { message, popup: popups.length ? popups[0] : null, popupCount: popups.length, thrown };
            };
            const nonMemory = await run('ENOENT: no such file or directory, open C:\\Users\\me\\SplatRoom\\scene.ssproj');
            const genuine = await run('RangeError: Array buffer allocation failed');
            scene.events.functions.set('showPopup', originalPopup);
            return { nonMemory, genuine };
        });

        const nonMemory = result.nonMemory;
        const genuine = result.genuine;
        check('a path containing "SplatRoom" is not mislabeled as out-of-memory',
            !!nonMemory.popup &&
            nonMemory.popup.includes('SplatRoom') &&
            !nonMemory.popup.includes('PLY') &&
            !nonMemory.popup.includes('Array buffer allocation failed'),
            JSON.stringify(nonMemory));
        check('a genuine Array buffer allocation failure still gets the memory message',
            !!genuine.popup &&
            genuine.popup.includes('Array buffer allocation failed') &&
            genuine.popup.includes('PLY'),
            JSON.stringify(genuine));
        check('errors are surfaced as popups (not silently swallowed)',
            nonMemory.popupCount === 1 && genuine.popupCount === 1,
            `nonMemory=${nonMemory.popupCount} genuine=${genuine.popupCount}`);
        check('no unexpected page errors',
            errors.length === 0,
            errors.slice(0, 3).join(' | '));
        out = { result, checks, failed: checks.filter(c => !c.pass).length, errors };
    } catch (e) {
        out = { fatal: String(e && e.stack || e).slice(0, 1500), checks, failed: checks.filter(c => !c.pass).length + 1, errors };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 2));
    if (out.failed > 0) process.exitCode = 1;
})();
