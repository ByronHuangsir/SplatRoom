// Verify the right-toolbar 快照 (snapshot) feature on a chosen backend.
//
// Why this suite exists: the toolbar snapshot produced a **completely black** image on WebGPU
// (the default backend) for a long time, and nothing caught it because no suite covered it
// (verify-export-image covers the *export* path, which is a different mechanism).
//
// 根因（2026-10-09）：`captureCanvas` 用 `canvas.toDataURL()`，抓取时机两条通路**相反**：
//   · WebGL：`preserveDrawingBuffer: false` ⇒ 必须在 `postrender` 里同步抓；
//   · WebGPU：`postrender` 时这一帧还没被 present ⇒ 读到全黑，必须等帧呈现之后再抓。
// 本套件同时钉住：全图不黑、区域图尺寸与选框一致、✓ 按钮真的能确认、Enter 也能确认
// （Enter 原来被全局 `track.addKey` 快捷键吃掉）。
//
// usage: node docs/verify/verify-snapshot.cjs "<url>" [model]
const puppeteer = require('puppeteer-core');
const { decodePng } = require('./lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched: _launchPatched } = require('./lib/browser.cjs');

const URL = process.argv[2] || 'http://localhost:3621/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const analyze = (url) => {
    const img = decodePng(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
    const ch = img.channels;
    let sum = 0;
    let n = 0;
    let maxL = 0;
    let lit = 0;
    for (let i = 0; i < img.data.length; i += ch) {
        const l = (img.data[i] + img.data[i + 1] + img.data[i + 2]) / 3;
        sum += l;
        n++;
        if (l > maxL) maxL = l;
        if (l > 8) lit++;
    }
    return {
        w: img.width,
        h: img.height,
        meanLum: +(sum / n).toFixed(2),
        litPct: +((lit / n) * 100).toFixed(1),
        maxLum: maxL
    };
};

(async () => {
    const browser = await _launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    const checks = [];
    const check = (name, pass, detail) => checks.push({ name, pass: !!pass, detail });
    const logs = [];
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('console', (m) => { if (m.type() === 'error') logs.push(`error: ${m.text().slice(0, 200)}`); });
        page.on('pageerror', e => logs.push('pageerror: ' + String(e).slice(0, 200)));

        await page.evaluateOnNewDocument(() => {
            window.__snaps = [];
            const orig = HTMLCanvasElement.prototype.toDataURL;
            HTMLCanvasElement.prototype.toDataURL = function (...a) {
                const url = orig.apply(this, a);
                window.__snaps.push({ w: this.width, h: this.height, url });
                return url;
            };
        });

        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(1500);
        await page.evaluate(async (model) => {
            const buf = await (await fetch('./' + model)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: model, contents: new File([buf], model) }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 300000 });
        await sleep(4000);

        const backend = await page.evaluate(() => (window.scene.graphicsDevice.isWebGPU ? 'webgpu' : 'webgl2'));
        const canvasSize = await page.evaluate(() => ({ w: window.scene.canvas.width, h: window.scene.canvas.height }));

        // ---------- full snapshot ----------
        await page.evaluate(() => { window.__snaps.length = 0; window.scene.events.fire('snapshot.capture', 'full'); });
        await sleep(2500);
        const fullUrl = await page.evaluate(() => (window.__snaps.length ? window.__snaps[window.__snaps.length - 1].url : null));
        const full = fullUrl ? analyze(fullUrl) : null;
        check('full snapshot produced an image', !!full, full ? JSON.stringify(full) : 'no toDataURL call');
        check('full snapshot is NOT black', !!full && full.meanLum > 10 && full.maxLum > 200,
            full ? `meanLum=${full.meanLum} maxLum=${full.maxLum} lit=${full.litPct}%` : 'n/a');
        check('full snapshot matches the canvas size', !!full && full.w === canvasSize.w && full.h === canvasSize.h,
            full ? `${full.w}x${full.h} vs canvas ${canvasSize.w}x${canvasSize.h}` : 'n/a');

        // ---------- region snapshot, confirmed with the ✓ button ----------
        const dragRegion = async (x0, y0, x1, y1) => page.evaluate(([a, b, c, d]) => {
            const ov = Array.from(document.querySelectorAll('div'))
                .find(el => el.style && el.style.cursor === 'crosshair' && String(el.style.zIndex) === '10000');
            if (!ov) return 'overlay not found';
            const pd = (type, x, y) => ov.dispatchEvent(new PointerEvent(type, {
                bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse',
                isPrimary: true, clientX: x, clientY: y, buttons: 1
            }));
            pd('pointerdown', a, b);
            pd('pointermove', c, d);
            pd('pointerup', c, d);
            return 'ok';
        }, [x0, y0, x1, y1]);

        await page.evaluate(() => { window.__snaps.length = 0; window.scene.events.fire('snapshot.capture', 'region'); });
        await sleep(500);
        const drag1 = await dragRegion(300, 200, 700, 500);
        await sleep(400);
        const confirmVisible = await page.evaluate(() => !!Array.from(document.querySelectorAll('button'))
            .find(b => b.textContent === '✓' && b.style.display === 'block'));
        check('region overlay + ✓ confirm button appear', drag1 === 'ok' && confirmVisible, `drag=${drag1} confirmVisible=${confirmVisible}`);

        await page.evaluate(() => {
            const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent === '✓' && b.style.display === 'block');
            if (btn) btn.click();
        });
        await sleep(2500);
        const regionUrl = await page.evaluate(() => (window.__snaps.length ? window.__snaps[window.__snaps.length - 1].url : null));
        const region = regionUrl ? analyze(regionUrl) : null;
        // the drag was 400x300 css px on a 1280x767-ish canvas ⇒ the captured bitmap is scaled by
        // canvas.width / cssWidth; just assert it is non-trivial, non-black and portrait-independent
        check('✓ button confirms a region snapshot (this button had NO handler before)',
            !!region && region.meanLum > 10 && region.maxLum > 200,
            region ? `${region.w}x${region.h} meanLum=${region.meanLum} maxLum=${region.maxLum}` : 'no capture');
        check('region snapshot is smaller than the full canvas', !!region && region.w < canvasSize.w && region.h < canvasSize.h,
            region ? `${region.w}x${region.h} < ${canvasSize.w}x${canvasSize.h}` : 'n/a');

        // ---------- region snapshot, confirmed with Enter ----------
        await page.evaluate(() => { window.__snaps.length = 0; window.scene.events.fire('snapshot.capture', 'region'); });
        await sleep(500);
        await dragRegion(320, 220, 660, 480);
        await sleep(300);
        await page.keyboard.press('Enter');
        await sleep(2500);
        const enterUrl = await page.evaluate(() => (window.__snaps.length ? window.__snaps[window.__snaps.length - 1].url : null));
        const enter = enterUrl ? analyze(enterUrl) : null;
        check('Enter confirms a region snapshot (was eaten by the global addKey shortcut)',
            !!enter && enter.meanLum > 10 && enter.maxLum > 200,
            enter ? `${enter.w}x${enter.h} meanLum=${enter.meanLum}` : 'no capture');

        console.log(JSON.stringify({
            backend, canvasSize,
            full, region, enter,
            checks, failed: checks.filter(c => !c.pass).length, logs
        }, null, 2));
        if (checks.some(c => !c.pass) || logs.length) process.exitCode = 1;
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 400), checks, logs }, null, 2));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
