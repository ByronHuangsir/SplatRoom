// 排序陈旧性判别（2026-10-21）
//
// 假设：相机**缓慢**移动时，排序器可能因"位移小于门槛"而**不重排**，复用旧顺序 ⇒ 背面
// 的白色绒雾被画到前面 ⇒ 画面像蒙了一层雾（暗部被抬亮、发丝间隙被填白）。快速移动越过门槛
// 才会拿到新顺序 ⇒ 画面变清。这正好解释用户"转动视角时突然的色调变化"（并且停手后**持续**
// 一段时间，直到下次排序落地）。
//
// 实验：同一个终点机位，用两条路径到达（渲染确定性已被 probe-tone-static 证明 sd=0）：
//   ① 慢路径：从 az0 以 0.25° 步进走到 az1（每步位移小于门槛，很可能不重排）；
//   ② 快路径：从 az0 直接跳到 az2（大位移，必然触发重排），再跳回 az1（又一次重排）。
// 若两路径在**同一机位**出图不同 ⇒ 旧顺序被复用 ⇒ 假设成立。
//
// usage: node docs/probes/probe-sort-staleness.cjs [--fr=0.35] [--az0=140] [--az1=150] [--elev=-15]
const puppeteer = require('puppeteer-core');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const fs = require('fs');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const FR = parseFloat(arg('fr', '0.35'));
const AZ0 = parseFloat(arg('az0', '140'));
const AZ1 = parseFloat(arg('az1', '150'));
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
        await page.evaluate(() => { try { window.scene.events.fire('grid.setVisible', false); } catch (e) {} });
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

        const go = async (az, settle = 260) => {
            await page.evaluate((a, elev) => {
                const cam = window.scene.camera;
                cam.setAzimElev(a, elev, 0);
                if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
                window.scene.forceRender = true;
            }, az, ELEV);
            await sleep(settle);
            await page.evaluate(() => { window.scene.forceRender = true; });
            await sleep(180);
        };
        const shot = async () => {
            const buf = await page.screenshot({ clip: { x: 300, y: 80, width: 940, height: 700 }, encoding: 'binary' });
            return stats(buf);
        };

        await page.evaluate((fr, az, elev) => {
            const sc = window.scene;
            const cam = sc.camera;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            cam.focus({ focalPoint: cam.focalPoint, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * fr, speed: 0 });
            cam.setAzimElev(az, elev, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        }, FR, AZ0, ELEV);
        await sleep(2500);

        // ① 慢路径：0.25° 步进 AZ0 → AZ1
        for (let az = AZ0; az <= AZ1 + 1e-6; az += 0.25) {
            await go(az, 90);
        }
        const slow = await shot();

        // ② 快路径：AZ0 → AZ1+20（大跳，必排序）→ AZ1（再排序）
        await go(AZ1 + 20, 400);
        await go(AZ1, 400);
        const fast = await shot();

        // ③ 反复回访：再走一次慢路径到 AZ1（看是否回到慢路径的值）
        await go(AZ0, 400);
        for (let az = AZ0; az <= AZ1 + 1e-6; az += 0.25) {
            await go(az, 90);
        }
        const slow2 = await shot();

        console.log(`终点机位 az=${AZ1}，两种到达方式（渲染确定性 sd=0，差异只能来自排序顺序）：`);
        console.log('路径        mean   p50   p90   p95');
        const show = (n, s) => console.log(n.padEnd(10), s.mean.toFixed(1).padStart(6), s.p50.toFixed(0).padStart(5), s.p90.toFixed(0).padStart(5), s.p95.toFixed(0).padStart(5));
        show('慢步进', slow);
        show('直跳', fast);
        show('慢步进#2', slow2);
        console.log(`\n慢 vs 快：Δmean=${(slow.mean - fast.mean).toFixed(1)}  Δp50=${(slow.p50 - fast.p50).toFixed(0)}  Δp90=${(slow.p90 - fast.p90).toFixed(0)}`);
        console.log(`慢 vs 慢#2（可复现性）：Δmean=${(slow.mean - slow2.mean).toFixed(1)}  Δp90=${(slow.p90 - slow2.p90).toFixed(0)}`);
        await page.close();
    } finally {
        await browser.close();
    }
})();
