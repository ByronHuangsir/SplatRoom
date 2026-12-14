// LOD 代理层切换的画面指纹：基线 → applyLod(0)（35% 代理）→ 回到全分辨率。
// 判据：p99 基本不变、p50 显著下降、litPct 下降 ⇒ 与用户录屏的"突然色调变化"同指纹
//（录屏实测：p99 237→231，p50 167→106，-37%）。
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
    const lums = [];
    for (let y = Math.floor(h * 0.1); y < h * 0.9; y++) {
        for (let x = Math.floor(w * 0.2); x < w * 0.95; x++) {
            const o = (y * w + x) * ch;
            lums.push(0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]);
        }
    }
    lums.sort((a, b) => a - b);
    const q = (p) => +lums[Math.floor(lums.length * p)].toFixed(1);
    return {
        mean: +(lums.reduce((a, v) => a + v, 0) / lums.length).toFixed(1),
        p99: q(0.99), p95: q(0.95), p50: q(0.5),
        litPct: +(lums.filter(v => v > 20).length / lums.length * 100).toFixed(1)
    };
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
            const p = path.join(ROOT, '_tmp', `lod-${name}.png`);
            await page.screenshot({ path: p, clip: rect });
            return analyze(p);
        };

        const base = await shot('full');
        log(`全分辨率: mean=${base.mean} p99=${base.p99} p95=${base.p95} p50=${base.p50} lit=${base.litPct}%`);

        // 构建代理层（等同浏览态按需构建）
        log('构建 LOD 代理层…');
        const built = await page.evaluate(async () => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            await window.scene.events.invoke('lod.generateForSplat', splat);
            return { assets: splat.lodAssets ? splat.lodAssets.map(a => a.numSplats) : [] };
        });
        log('代理层: ' + JSON.stringify(built));
        await sleep(1500);

        // 切到最粗代理层
        await page.evaluate(async () => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            await splat.applyLod(0);
            const cam = window.scene.camera;
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        });
        await sleep(1800);
        const lod0 = await shot('lod0');
        log(`代理层:   mean=${lod0.mean} p99=${lod0.p99} p95=${lod0.p95} p50=${lod0.p50} lit=${lod0.litPct}%`);

        // 切回全分辨率
        await page.evaluate(async () => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            await splat.applyLod(-1);
            const cam = window.scene.camera;
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        });
        await sleep(1800);
        const back = await shot('back');
        log(`回全分辨: mean=${back.mean} p99=${back.p99} p95=${back.p95} p50=${back.p50} lit=${back.litPct}%`);

        log('\n判据对照（用户录屏：p99 237→231 −2.5%，p50 167→106 −37%）');
        const d = (a, b) => +(((b / a) - 1) * 100).toFixed(1);
        log(`  代理层 vs 全分辨率：p99 ${d(base.p99, lod0.p99)}%  p95 ${d(base.p95, lod0.p95)}%  p50 ${d(base.p50, lod0.p50)}%  lit ${d(base.litPct, lod0.litPct)}%  mean ${d(base.mean, lod0.mean)}%`);
        await page.close();
    } finally {
        await browser.close();
    }
})();
