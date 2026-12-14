// 精细方位角扫描：2° 步进（250°→340°），逐帧算画面 mean/litPct，判断色调变化是平滑视角相关还是跳变；
// 再关 SH（view.bands = 0）重复，量化 SH 贡献。
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const fs = require('fs');
const path = require('path');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);
const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';
const FR = parseFloat(process.argv.find(a => a.startsWith('--fr='))?.slice(5) ?? '') || 1.5;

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
        await page.evaluate((fr) => {
            const sc = window.scene;
            sc.events.fire('camera.mode', 'rings');
            const cam = sc.camera;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            cam.focus({ focalPoint: cam.focalPoint, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * fr, speed: 0 });
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        }, FR);
        await sleep(2500);

        const shot = async (name) => {
            const rect = await page.evaluate(() => {
                const c = document.querySelector('canvas');
                const r = c.getBoundingClientRect();
                return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height };
            });
            const p = path.join(ROOT, '_tmp', `azfine-${name}.png`);
            await page.screenshot({ path: p, clip: rect });
            return analyze(p);
        };

        const sweep = async (tag, bands) => {
            if (bands !== null) {
                await page.evaluate((b) => { window.scene.events.fire('view.bands', b); }, bands);
                await sleep(1500);
            }
            const rows = [];
            for (let az = 290; az <= 335; az += 2) {
                await page.evaluate((az) => {
                    const cam = window.scene.camera;
                    cam.setAzimElev(az, -17, 0);
                    if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
                }, az);
                await sleep(450);
                const m = await shot(`${tag}-az${az}`);
                rows.push({ az, mean: m });
            }
            let maxJump = 0, at = 0;
            for (let i = 1; i < rows.length; i++) {
                const d = Math.abs(rows[i].mean - rows[i - 1].mean);
                if (d > maxJump) { maxJump = d; at = rows[i].az; }
            }
            const vs = rows.map(r => r.mean);
            log(`[${tag}] mean 范围 ${Math.min(...vs).toFixed(1)} ~ ${Math.max(...vs).toFixed(1)}，`
                + `最大相邻(2°)跳变 ${maxJump.toFixed(1)} @az=${at}`);
            log('  曲线: ' + rows.map(r => `${r.az}:${r.mean}`).join(' '));
            return rows;
        };

        await sweep('sh3', 3);
        await sweep('sh0', 0);
        await page.close();
    } finally {
        await browser.close();
    }
})();
