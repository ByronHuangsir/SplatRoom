// SuperSplat 3.3.0 对照：同一模型、同样机位的**视角敏感度**（2026-10-21）
//
// 目的：判断"这个模型转 1° 画面亮度就变一大截"是**数据本身**还是**我们渲染管线的特性**。
// SplatRoom 是从 SuperSplat 分叉的，两边 API 形状相近（window.scene / camera.setAzimElev）。
//
// 前置：SuperSplat 3.3.0 dist 由 `npx serve _tmp/ss330/supersplat-3.3.0/dist -C -l 3400` 提供；
//       模型经 CORS 从 3100 的 dist 取。
//
// usage: node docs/probes/probe-ss-sensitivity.cjs [--az0=118] [--az1=142] [--step=0.5] [--fr=0.35]
const puppeteer = require('puppeteer-core');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const AZ0 = parseFloat(arg('az0', '118'));
const AZ1 = parseFloat(arg('az1', '142'));
const STEP = parseFloat(arg('step', '0.5'));
const FR = parseFloat(arg('fr', '0.35'));
const ELEV = parseFloat(arg('elev', '-15'));
const MODEL = arg('model', 'splat_dec300k.ply');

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
        page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)));
        await page.goto('http://localhost:3400/', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(3000);

        // 用事件总线导入（doc.load 是 SuperSplat 自己的入口：events.function('doc.load', file)）
        const dropped = await page.evaluate(async (model) => {
            const r = await fetch(`http://localhost:3100/${model}`);
            const buf = await r.arrayBuffer();
            const file = new File([buf], model, { type: 'application/octet-stream' });
            const ev = window.scene && window.scene.events;
            const out = { bytes: buf.byteLength, hasEvents: !!ev, hasInvoke: !!(ev && ev.invoke), ok: false, err: null };
            if (!ev) return out;
            try {
                out.ok = await ev.invoke('doc.load', file);
            } catch (e) {
                out.err = String(e).slice(0, 200);
            }
            return out;
        }, MODEL);
        console.log('导入:', JSON.stringify(dropped));

        await page.waitForFunction(`(() => {
            const sc = window.scene;
            if (!sc) return false;
            let n = 0;
            try { sc.forEachElement && sc.forEachElement((e) => { if (e.numSplats) n += e.numSplats; }); } catch (e) {}
            return n > 1000;
        })()`, { timeout: 600000 }).catch(() => console.log('⚠️ 等待导入超时'));
        await sleep(8000);

        const info = await page.evaluate(() => {
            const sc = window.scene;
            const out = { hasScene: !!sc, elements: [] };
            try {
                sc.forEachElement((e) => out.elements.push({ type: e.constructor && e.constructor.name, n: e.numSplats }));
            } catch (e) { out.err = String(e).slice(0, 120); }
            out.hasSetAzimElev = typeof (sc.camera && sc.camera.setAzimElev) === 'function';
            out.camProps = sc.camera ? Object.keys(sc.camera).slice(0, 20) : [];
            return out;
        });
        console.log('SS 场景:', JSON.stringify(info).slice(0, 600));

        // 机位：优先 setAzimElev；不行就直接写相机的 azim/elev 字段
        await page.evaluate((fr, az, elev) => {
            const sc = window.scene;
            const cam = sc.camera;
            let splat = null;
            sc.forEachElement((e) => { if (e.numSplats) splat = e; });
            const radius = (splat && splat.framingRadius ? splat.framingRadius() : 0.1) * fr;
            if (typeof cam.setAzimElev === 'function') {
                cam.setAzimElev(az, elev, 0);
            } else {
                cam.azim = az; cam.elevation = elev;
            }
            if (typeof cam.focus === 'function') cam.focus({ focalPoint: cam.focalPoint, radius, speed: 0 });
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        }, FR, AZ0, ELEV);
        await sleep(3000);

        const clip = { x: 300, y: 80, width: 940, height: 700 };
        const rows = [];
        for (let az = AZ0; az <= AZ1 + 1e-6; az += STEP) {
            await page.evaluate((a, elev) => {
                const cam = window.scene.camera;
                if (typeof cam.setAzimElev === 'function') cam.setAzimElev(a, elev, 0);
                else cam.azim = a;
                if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
                window.scene.forceRender = true;
            }, az, ELEV);
            await sleep(220);
            rows.push({ az: +az.toFixed(2), ...stats(await page.screenshot({ clip, encoding: 'binary' })) });
        }
        console.log('azim    mean   p50   p90   p95');
        for (const r of rows) {
            console.log(r.az.toFixed(1).padStart(6), r.mean.toFixed(1).padStart(6), r.p50.toFixed(0).padStart(5),
                r.p90.toFixed(0).padStart(5), r.p95.toFixed(0).padStart(5));
        }
        let m1 = 0, m35 = 0, at1 = 0;
        for (let i = 0; i < rows.length; i++) {
            if (i + 2 < rows.length) {
                const d = Math.abs(rows[i + 2].p90 - rows[i].p90);
                if (d > m1) { m1 = d; at1 = rows[i].az; }
            }
            if (i + 7 < rows.length) m35 = Math.max(m35, Math.abs(rows[i + 7].p90 - rows[i].p90));
        }
        const means = rows.map(r => r.mean);
        console.log(`\nSS330: mean 范围 ${Math.min(...means).toFixed(1)}~${Math.max(...means).toFixed(1)} | 1° 窗口 max Δp90 ${m1.toFixed(1)} @az ${at1.toFixed(1)} | 3.5° 窗口 max Δp90 ${m35.toFixed(1)}`);
        await page.close();
    } finally {
        await browser.close();
    }
})();
