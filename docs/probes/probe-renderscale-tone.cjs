// 分辨率降级的画面指纹（2026-10-21）
//
// 背景：视频里"运动中偏暗、停止后变亮"的指纹是 —— mean +7、p50 +4、p90 +18、p95 +21
// （暗端/背景不变）。本探针在**固定机位**强制 targetSizeOverride = 0.7 / 0.5（交互期降级的
// 两档，见 core/motion-quality.ts），看是否复现同一指纹。
// 若复现 ⇒ 用户看到的"色调突变"= 交互期分辨率降级在毛发类模型上的观感后果。
//
// usage: node docs/probes/probe-renderscale-tone.cjs [--fr=0.35] [--az=150] [--elev=-15]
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
        console.log(`固定机位 fr=${FR} az=${AZ} elev=${ELEV}，强制渲染分辨率`);
        console.log('scale  实际target    mean   p50   p90   p95');
        const rows = [];
        for (const s of [1, 0.7, 0.5, 1]) {
            const info = await page.evaluate((scale) => {
                const sc = window.scene;
                const cam = sc.camera;
                if (scale >= 1) {
                    cam.targetSizeOverride = null;
                } else {
                    const base = sc.targetSize;
                    cam.targetSizeOverride = {
                        width: Math.max(1, Math.round(base.width * scale)),
                        height: Math.max(1, Math.round(base.height * scale))
                    };
                }
                cam.rebuildRenderTargets();
                window.scene.forceRender = true;
                return `${sc.targetSize.width}x${sc.targetSize.height} -> ovr ${cam.targetSizeOverride ? cam.targetSizeOverride.width + 'x' + cam.targetSizeOverride.height : 'none'}`;
            }, s);
            await sleep(700);
            await page.evaluate(() => { window.scene.forceRender = true; });
            await sleep(300);
            const buf = await page.screenshot({ clip, encoding: 'binary' });
            const st = stats(buf);
            rows.push({ s, ...st });
            console.log(String(s).padStart(5), info.padEnd(22), st.mean.toFixed(1).padStart(6),
                st.p50.toFixed(0).padStart(5), st.p90.toFixed(0).padStart(5), st.p95.toFixed(0).padStart(5));
        }
        const base = rows[0];
        console.log('\n相对全分辨率（1.0）的变化：');
        for (const r of rows.slice(1)) {
            console.log(`  scale=${r.s}: Δmean=${(r.mean - base.mean).toFixed(1)}  Δp50=${(r.p50 - base.p50).toFixed(0)}  Δp90=${(r.p90 - base.p90).toFixed(0)}  Δp95=${(r.p95 - base.p95).toFixed(0)}`);
        }
        console.log('\n视频里的运动态 vs 静止态（参考）：Δmean≈-7  Δp50≈-4  Δp90≈-18  Δp95≈-21');
        await page.close();
    } finally {
        await browser.close();
    }
})();
