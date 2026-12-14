// 色调突变复现：环模式 + 近景 + 连续旋转，100ms 采样所有"能整体改亮度"的状态。
// 同时每秒截一张图算 mean，把状态变化与亮度跳变对齐。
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
    let s = 0, n = 0;
    for (let y = Math.floor(h * 0.1); y < h * 0.9; y += 2) {
        for (let x = Math.floor(w * 0.15); x < w * 0.95; x += 2) {
            const o = (y * w + x) * ch;
            s += 0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2];
            n++;
        }
    }
    return +(s / n).toFixed(1);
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
            // 只关 LOD 构建，其余保持默认（要复现用户环境）
            try { window.scene.events.fire('grid.setVisible', true); } catch (e) {}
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

        // 环模式 + 近景
        await page.evaluate(() => {
            const sc = window.scene;
            sc.events.fire('camera.mode', 'rings');
            const cam = sc.camera;
            const fp = cam.focalPoint;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            cam.focus({ focalPoint: fp, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * 0.25, speed: 0 });
            cam.setAzimElev(0, -15, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        });
        await sleep(3000);

        const sampleState = () => page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const gsplat = sc.app.scene.gsplat;
            const cam = sc.camera.camera;
            return {
                az: +((window.scene.camera.azim ?? 0)).toFixed(1),
                mq: sc.motionQuality.engaged ? 1 : 0,
                mc: +(sc.motionQuality._contribution ?? 0).toFixed(1),
                mcApplied: +(sc._appliedMinContribution ?? -1).toFixed(1),
                mps: +(gsplat ? gsplat.minPixelSize : -1),
                mpsApplied: +(sc._appliedMinPixelSize ?? -1),
                rs: +sc.motionQuality.renderScale.toFixed(2),
                lod: splat ? splat.lodLevel : 0,
                lodAssets: splat ? (splat.lodAssets ? splat.lodAssets.length : 0) : 0,
                transp: +(splat ? splat.transparency : -1).toFixed(3),
                tone: cam.tonemapping,
                exposure: +(sc.app.scene?.exposure ?? -1),
                gamma: cam.gammaCorrection ? 1 : 0,
                srgb: cam.srgbRenderTarget ? 1 : 0,
                moving: sc.cameraMotion ? (sc.cameraMotion.moving ? 1 : 0) : -1
            };
        });

        const series = [];
        const start = Date.now();
        const sampler = (async () => {
            while (Date.now() - start < 40000) {
                const st = await sampleState();
                series.push({ t: Date.now() - start, ...st });
                await sleep(100);
            }
        })();
        // 40s 慢速旋转 0→360（每帧 setAzimElev，模拟用户拖拽）
        await page.evaluate(async () => {
            const cam = window.scene.camera;
            const t0 = performance.now();
            await new Promise((resolve) => {
                const step = () => {
                    const t = Math.min(1, (performance.now() - t0) / 40000);
                    cam.setAzimElev(t * 360, -18, 0);
                    if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
                    if (t < 1) requestAnimationFrame(step); else resolve();
                };
                requestAnimationFrame(step);
            });
        });
        await sampler;

        // 打印状态变化点
        log('状态变化（与前一采样不同）:');
        for (let i = 1; i < series.length; i++) {
            const a = series[i - 1], b = series[i];
            const diffs = [];
            for (const k of ['mq', 'mc', 'mcApplied', 'mps', 'mpsApplied', 'rs', 'lod', 'lodAssets', 'transp', 'tone', 'exposure', 'gamma', 'srgb', 'moving']) {
                if (a[k] !== b[k]) diffs.push(`${k}: ${a[k]} → ${b[k]}`);
            }
            if (diffs.length) {
                log(`  @${(b.t / 1000).toFixed(1)}s az=${b.az}  ${diffs.join(' | ')}`);
            }
        }
        log('\nJSON ' + JSON.stringify({ samples: series.length, first: series[0], last: series[series.length - 1] }));
        await page.close();
    } finally {
        await browser.close();
    }
})();
