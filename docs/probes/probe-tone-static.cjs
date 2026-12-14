// 静止机位的时间稳定性：相机完全不动，连拍 N 张算 p50/p90/mean 的离散度。
// 目的：验证"同一机位、相邻帧色调不同"（时间抖动）是否真实存在 —— 这是用户看到
// "突然色调变化"的直接候选（若静止也在抖，说明不是视角相关、也不是拖拽降级）。
//
// usage: node docs/probes/probe-tone-static.cjs [--fr=0.35] [--az=150] [--elev=-15] [--n=30]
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
const N = parseInt(arg('n', '30'), 10);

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
    let s = 0;
    for (const l of lums) s += l;
    return { mean: s / lums.length, p50: q(0.5), p90: q(0.9), p95: q(0.95) };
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
        const rows = [];
        for (let i = 0; i < N; i++) {
            // 交替强制一次渲染与原样截图，检查"是否需要显式渲染"影响
            if (i % 2 === 1) {
                await page.evaluate(() => { window.scene.forceRender = true; });
            }
            const buf = await page.screenshot({ clip, encoding: 'binary' });
            rows.push({ i, ...stats(buf) });
            await sleep(120);
        }
        console.log(`静止机位（fr ${FR}, az ${AZ}, elev ${ELEV}）连拍 ${N} 张：`);
        console.log('i    mean   p50   p90   p95');
        for (const r of rows) {
            console.log(String(r.i).padStart(2), r.mean.toFixed(1).padStart(6), r.p50.toFixed(0).padStart(5), r.p90.toFixed(0).padStart(5), r.p95.toFixed(0).padStart(5));
        }
        const calc = (k) => {
            const v = rows.map(r => r[k]);
            const m = v.reduce((a, b) => a + b, 0) / v.length;
            const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length);
            return { min: Math.min(...v), max: Math.max(...v), mean: m, sd };
        };
        console.log('\n离散度:');
        for (const k of ['mean', 'p50', 'p90', 'p95']) {
            const s = calc(k);
            console.log(`  ${k}: min ${s.min.toFixed(1)} max ${s.max.toFixed(1)} mean ${s.mean.toFixed(1)} sd ${s.sd.toFixed(2)} 峰峰 ${(s.max - s.min).toFixed(1)}`);
        }
        await page.close();
    } finally {
        await browser.close();
    }
})();
