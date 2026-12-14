// 微步方位角扫描（0.1°）：判断"色调"是角度的**平滑函数**还是**陡峭/带跳变**的函数。
// 前置事实（probe-tone-static）：固定机位连拍 sd = 0.00 ⇒ 渲染是确定性的，本扫描可复现。
// 同时对比"网格开/关"，排除网格对整体亮度的贡献。
//
// usage: node docs/probes/probe-az-micro.cjs [--fr=0.35] [--az0=150] [--az1=152] [--step=0.1] [--grid=1]
const puppeteer = require('puppeteer-core');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const FR = parseFloat(arg('fr', '0.35'));
const AZ0 = parseFloat(arg('az0', '150'));
const AZ1 = parseFloat(arg('az1', '152'));
const STEP = parseFloat(arg('step', '0.1'));
const ELEV = parseFloat(arg('elev', '-15'));
const GRID = arg('grid', '1') === '1';
const MCBASE = arg('mcbase', null);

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
    let s = 0, lit = 0;
    for (const l of lums) { s += l; if (l > 20) lit++; }
    return { mean: s / lums.length, p50: q(0.5), p90: q(0.9), p95: q(0.95), lit: lit / lums.length * 100 };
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
        await page.evaluate((grid) => {
            try { window.scene.events.fire('grid.setVisible', grid); } catch (e) {}
        }, GRID);
        if (MCBASE !== null) {
            await page.evaluate((v) => {
                window.scene.motionQuality.contributionBase = v;
                window.scene.forceRender = true;
            }, parseFloat(MCBASE));
        }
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
        }, FR, AZ0, ELEV);
        await sleep(3000);

        const clip = { x: 300, y: 80, width: 940, height: 700 };
        const rows = [];
        const n = Math.round((AZ1 - AZ0) / STEP);
        for (let i = 0; i <= n; i++) {
            const az = AZ0 + i * STEP;
            await page.evaluate((a, elev) => {
                const cam = window.scene.camera;
                cam.setAzimElev(a, elev, 0);
                if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
                window.scene.forceRender = true;
            }, az, ELEV);
            await sleep(180);
            const buf = await page.screenshot({ clip, encoding: 'binary' });
            rows.push({ az: +az.toFixed(2), ...stats(buf) });
        }
        console.log(`微步扫描 az ${AZ0}→${AZ1} step ${STEP}（网格 ${GRID ? '开' : '关'}）fr=${FR} elev=${ELEV}`);
        console.log('azim    mean   p50   p90   p95   lit%');
        let maxJump = 0, maxAt = 0;
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            let flag = '';
            if (i > 0) {
                const d = r.mean - rows[i - 1].mean;
                if (Math.abs(d) > maxJump) { maxJump = Math.abs(d); maxAt = r.az; }
                if (Math.abs(d) > 2) flag = `  Δmean=${d.toFixed(1)}`;
            }
            console.log(r.az.toFixed(2).padStart(6), r.mean.toFixed(1).padStart(6), r.p50.toFixed(0).padStart(5),
                r.p90.toFixed(0).padStart(5), r.p95.toFixed(0).padStart(5), r.lit.toFixed(1).padStart(5), flag);
        }
        // 敏感度：1° 窗口与 3.5° 窗口的最大 p90 变化（模拟快拖每帧 1-3.6°）
        let m1 = 0, m35 = 0, at1 = 0;
        for (let i = 0; i < rows.length; i++) {
            if (i + 2 < rows.length) {
                const d = Math.abs(rows[i + 2].p90 - rows[i].p90);
                if (d > m1) { m1 = d; at1 = rows[i].az; }
            }
            if (i + 7 < rows.length) m35 = Math.max(m35, Math.abs(rows[i + 7].p90 - rows[i].p90));
        }
        const mcNow = await page.evaluate(() => window.scene.app.scene.gsplat ? window.scene.app.scene.gsplat.minContribution : null);
        console.log(`\n实际 minContribution=${mcNow} | 1° 窗口 max Δp90 ${m1.toFixed(1)} @az ${at1.toFixed(1)} | 3.5° 窗口 max Δp90 ${m35.toFixed(1)}`);
        const means = rows.map(r => r.mean);
        console.log(`\n范围 mean ${Math.min(...means).toFixed(1)} ~ ${Math.max(...means).toFixed(1)}（${(Math.max(...means) - Math.min(...means)).toFixed(1)}），单步最大跳变 ${maxJump.toFixed(1)} @ az ${maxAt.toFixed(2)}`);
        await page.close();
    } finally {
        await browser.close();
    }
})();
