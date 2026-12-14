// minPixelSize 真实敏感度（2026-10-21）
//
// ⚠️ 为什么必须重测：旧探针（probe-mps-tone.cjs）直接改 `scene.gsplat.minPixelSize`，
// 但 scene.onPreRender **每帧**都会 `applyMinPixelSize(observeMinPixelSize())` 覆盖回去
// ⇒ 旧结论"四档画面逐项相同 = 统一通路不吃这个参数"是**方法错误**造成的假阴性。
//
// 正确做法：走文档化的逃生门 `window.__SPLATROOM_MIN_PIXEL_SIZE__`（observeMinPixelSize 会读它），
// 在**固定机位**下逐档截图对比。这一档正是"运动时 2 / 静止时 1"会切换的量。
//
// usage: node docs/probes/probe-mps-sensitivity.cjs [--fr=0.35] [--az=150] [--elev=-15]
const puppeteer = require('puppeteer-core');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const FR = parseFloat(arg('fr', '0.35'));
const AZ = parseFloat(arg('az', '150'));
const ELEV = parseFloat(arg('elev', '-15'));

const stats = (buf) => {
    const img = decodePng(buf);
    const { width: w, height: h, channels: ch, data } = img;
    const lums = [];
    for (let y = 0; y < h; y += 2) {
        for (let x = 0; x < w; x += 2) {
            const o = (y * w + x) * ch;
            lums.push(0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]);
        }
    }
    lums.sort((a, b) => a - b);
    const q = (p) => lums[Math.min(lums.length - 1, Math.floor(lums.length * p))];
    let s = 0, lit = 0;
    for (const l of lums) { s += l; if (l > 20) lit++; }
    return { mean: s / lums.length, p50: q(0.5), p90: q(0.9), p95: q(0.95), lit: lit / lums.length * 100 };
};

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(() => { try { window.scene.events.fire('grid.setVisible', true); } catch (e) {} });
        await page.evaluate(async () => {
            const buf = await fetch('./splat_38000.ply').then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: 'splat_38000.ply', contents: new File([buf], 'splat_38000.ply') }]);
        });
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 600000 });
        await sleep(10000);
        await page.evaluate((fr, az, elev) => {
            const sc = window.scene;
            const cam = sc.camera;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            cam.focus({ focalPoint: cam.focalPoint, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * fr, speed: 0 });
            cam.setAzimElev(az, elev, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        }, FR, AZ, ELEV);
        await sleep(3000);

        const clip = { x: 300, y: 80, width: 940, height: 700 };
        console.log(`固定机位 fr=${FR} az=${AZ} elev=${ELEV}，逐档改 __SPLATROOM_MIN_PIXEL_SIZE__`);
        console.log('mps   读回  mean   p50   p90   p95   lit%');
        const rows = [];
        for (const v of [1, 2, 3, 4, 6, 8]) {
            await page.evaluate((val) => {
                globalThis.__SPLATROOM_MIN_PIXEL_SIZE__ = val;
                // 立刻点火一帧，让 applyMinPixelSize 落地
                window.scene.forceRender = true;
            }, v);
            await sleep(700);
            await page.evaluate(() => { window.scene.forceRender = true; });
            await sleep(400);
            const readback = await page.evaluate(() => {
                const g = window.scene.app.scene.gsplat;
                return g ? g.minPixelSize : null;
            });
            const buf = await page.screenshot({ clip, encoding: 'binary' });
            const s = stats(buf);
            rows.push({ v, readback, ...s });
            console.log(String(v).padStart(3), String(readback).padStart(6), s.mean.toFixed(1).padStart(6),
                s.p50.toFixed(0).padStart(5), s.p90.toFixed(0).padStart(5), s.p95.toFixed(0).padStart(5), s.lit.toFixed(1).padStart(5));
        }
        const base = rows[0];
        console.log('\n相对 mps=1 的变化：');
        for (const r of rows.slice(1)) {
            console.log(`  mps=${r.v}: Δmean=${(r.mean - base.mean).toFixed(1)}  Δp50=${(r.p50 - base.p50).toFixed(0)}  Δp90=${(r.p90 - base.p90).toFixed(0)}  lit% ${(r.lit - base.lit).toFixed(2)}`);
        }
        await page.close();
    } finally {
        await browser.close();
    }
})();
