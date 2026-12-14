// 校验 view.setBands 是否真的生效（2026-10-21）
// 之前三轮 "bands=3/1/0" 得到**逐位相同**的统计量，必须确认是"SH 无影响"还是"设置没生效"。
// 做法：fire 后回读 splat 资源的 shBands，并对比截图。
const puppeteer = require('puppeteer-core');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const stats = (buf) => {
    const img = decodePng(buf);
    const { width: w, height: h, channels: ch, data } = img;
    let s = 0, n = 0;
    const lums = [];
    for (let y = 0; y < h; y += 2) {
        for (let x = 0; x < w; x += 2) {
            const o = (y * w + x) * ch;
            const l = 0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2];
            lums.push(l); s += l; n++;
        }
    }
    lums.sort((a, b) => a - b);
    const q = (p) => lums[Math.min(lums.length - 1, Math.floor(lums.length * p))];
    return { mean: s / n, p50: q(0.5), p90: q(0.9) };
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
        await sleep(8000);
        await page.evaluate(() => {
            const sc = window.scene;
            const cam = sc.camera;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            cam.focus({ focalPoint: cam.focalPoint, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * 0.35, speed: 0 });
            cam.setAzimElev(130, -15, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        });
        await sleep(2500);

        const read = () => page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            let bands = null;
            try { bands = splat.splatData && splat.splatData.getProp('f_rest_0') ? 'has f_rest' : 'no f_rest'; } catch (e) {}
            let shBands = null;
            try { shBands = splat.splatData ? splat.splatData.shBands : null; } catch (e) {}
            let evBands = null;
            try { evBands = sc.events.invoke('view.bands'); } catch (e) {}
            return { bands, shBands, evBands, nrest: splat.splatData ? splat.splatData.numRestProps : null };
        });

        const clip = { x: 300, y: 80, width: 940, height: 700 };
        for (const b of [3, 0, 3]) {
            await page.evaluate((v) => {
                window.scene.events.fire('view.setBands', v);
                window.scene.forceRender = true;
            }, b);
            await sleep(800);
            await page.evaluate(() => { window.scene.forceRender = true; });
            await sleep(300);
            const info = await read();
            const st = stats(await page.screenshot({ clip, encoding: 'binary' }));
            console.log(`fire setBands(${b}) -> 回读 ${JSON.stringify(info)}  mean ${st.mean.toFixed(2)} p50 ${st.p50} p90 ${st.p90}`);
        }
        await page.close();
    } finally {
        await browser.close();
    }
})();
