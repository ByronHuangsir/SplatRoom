// 网格色带测量：网格开启，在多个机位统计画面中"轴线色带"像素占比。
// 强红 = r>150,g<90,b<90；强蓝 = b>150,r<90,g<90；白斑 = 三通道均>200（原点交叉）。
// 修复前（世界空间 2cm 固定线宽）近景应有大量色带；修复后（2px 封顶）应接近细线水平。
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const fs = require('fs');
const path = require('path');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';
const TAG = process.argv.find(a => a.startsWith('--tag='))?.slice(6) ?? 'run';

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
            // 网格保持开启（这是被测对象）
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

        const baseRadius = await page.evaluate(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            return splat.framingRadius ? splat.framingRadius() : 1;
        });

        const analyze = (pngPath) => {
            const img = decodePng(fs.readFileSync(pngPath));
            const { width: w, height: h, channels: ch, data } = img;
            let red = 0, blue = 0, white = 0, total = 0;
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const o = (y * w + x) * ch;
                    const r = data[o], g = data[o + 1], b = data[o + 2];
                    total++;
                    if (r > 150 && g < 90 && b < 90) red++;
                    else if (b > 150 && r < 90 && g < 90) blue++;
                    else if (r > 200 && g > 200 && b > 200) white++;
                }
            }
            return {
                redPct: +(red / total * 100).toFixed(2),
                bluePct: +(blue / total * 100).toFixed(2),
                whitePct: +(white / total * 100).toFixed(2)
            };
        };

        const shot = async (name) => {
            const rect = await page.evaluate(() => {
                const c = document.querySelector('canvas');
                const r = c.getBoundingClientRect();
                return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height };
            });
            const p = path.join(ROOT, '_tmp', `grid-${TAG}-${name}.png`);
            await page.screenshot({ path: p, clip: rect });
            return p;
        };

        const framings = [
            { tag: 'default', radius: baseRadius * 0.5 },
            { tag: 'close-012', radius: baseRadius * 0.12 },
            { tag: 'close-008', radius: baseRadius * 0.08 }
        ];
        const out = {};
        for (const f of framings) {
            await page.evaluate((r) => {
                const cam = window.scene.camera;
                const fp = cam.focalPoint;
                cam.focus({ focalPoint: fp, radius: r, speed: 0 });
                if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
            }, f.radius);
            await sleep(2500);
            // 三个方位角都测（色带随方位扫入扫出）
            let maxRed = 0, maxBlue = 0, maxWhite = 0;
            for (const az of [0, 45, 90, 225]) {
                await page.evaluate((az) => {
                    const cam = window.scene.camera;
                    cam.setAzimElev(az, -15, 0);
                    if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
                }, az);
                await sleep(900);
                const p = await shot(`${f.tag}-az${az}`);
                const a = analyze(p);
                maxRed = Math.max(maxRed, a.redPct);
                maxBlue = Math.max(maxBlue, a.bluePct);
                maxWhite = Math.max(maxWhite, a.whitePct);
                log(`  [${TAG}] ${f.tag} az=${az}: red=${a.redPct}% blue=${a.bluePct}% white=${a.whitePct}%`);
            }
            out[f.tag] = { maxRed, maxBlue, maxWhite };
        }
        log('JSON ' + JSON.stringify({ tag: TAG, summary: out }));
        await page.close();
    } finally {
        await browser.close();
    }
})();
