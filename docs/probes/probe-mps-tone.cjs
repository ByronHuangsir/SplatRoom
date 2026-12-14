// 量化 minPixelSize 1 vs 2 的画面差异（同机位、同姿态，只改这一个值）。
// 若差异 ~20-30%，就是用户"变换视角时突然色调变化"的机制：
// 运动中 = 2（多剔）、静止 = 1（少剔）⇒ 一动一停整体明暗切换。
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const fs = require('fs');
const path = require('path');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);
const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';

const analyze = (p) => {
    const img = decodePng(fs.readFileSync(p));
    const { width: w, height: h, channels: ch, data } = img;
    let s = 0, n = 0, lit = 0;
    for (let y = Math.floor(h * 0.1); y < h * 0.9; y += 2) {
        for (let x = Math.floor(w * 0.15); x < w * 0.95; x += 2) {
            const o = (y * w + x) * ch;
            const l = 0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2];
            s += l; n++;
            if (l > 20) lit++;
        }
    }
    return { mean: +(s / n).toFixed(1), litPct: +(lit / n * 100).toFixed(1) };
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
        await page.evaluate(() => {
            try { globalThis.__SPLATROOM_MOTION_QUALITY__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_BROWSE_BUDGET__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_TIER_LOD__ = false; } catch (e) {}
        });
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
        // 与用户录屏接近的机位：近景 + 环模式
        await page.evaluate(() => {
            const sc = window.scene;
            sc.events.fire('camera.mode', 'rings');
            const cam = sc.camera;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            cam.focus({ focalPoint: cam.focalPoint, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * 0.5, speed: 0 });
            cam.setAzimElev(305, -17, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        });
        await sleep(3000);

        const shot = async (name) => {
            const rect = await page.evaluate(() => {
                const c = document.querySelector('canvas');
                const r = c.getBoundingClientRect();
                return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height };
            });
            const p = path.join(ROOT, '_tmp', `mps-${name}.png`);
            await page.screenshot({ path: p, clip: rect });
            return analyze(p);
        };

        const results = {};
        for (const value of [1, 2, 3, 4]) {
            await page.evaluate((v) => { globalThis.__SPLATROOM_MIN_PIXEL_SIZE__ = v; }, value);
            await sleep(1200);
            // 强制一帧（静止时按需渲染）
            await page.evaluate(() => { if (window.scene.camera.onUpdate) window.scene.camera.onUpdate(0); });
            await sleep(600);
            const a = await shot(`v${value}`);
            results[`mps${value}`] = a;
            log(`minPixelSize=${value}: mean=${a.mean} litPct=${a.litPct}`);
        }
        log('\nJSON ' + JSON.stringify(results));
        await page.close();
    } finally {
        await browser.close();
    }
})();
