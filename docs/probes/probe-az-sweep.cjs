// 排查②续：方位角扫描 —— 找"突然的色调变化"。
//
// 前置事实（probe-rotate-tone.cjs 实测）：本机（RTX 5090）上 5M 模型旋转时三个交互杠杆
// （贡献剔除 / 分辨率阶梯 / LOD 粗化）全程不触发 ⇒ 不是降级机制。
// 头号嫌疑：HANDOFF 0.5.2 的已知问题 K1 —— unified（WebGPU）通路在 zwzz 系列模型上
// "只画约一半"（39% vs 主线 71%），用户 10-05 就在同系列模型（zwzz-txl-q/splat_51000）上
// 报过"旋转会出现一部分消失/反方向出来"。
//
// 方法：同一机位、elev 固定，az 0..345 每 15° 渲染一帧，量 mean/litPct；
// unified（默认）与主线（?unified=0，WebGL2）各扫一遍，逐角度对比。
// 如果 unified 在某些角度出现主线没有的突然掉落 ⇒ K1 在这个模型上的表现，
// 也就是用户看到的"色调突然变化"。
//
// usage: node docs/probes/probe-az-sweep.cjs [--url-base=http://localhost:3100]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const path = require('path');
const fs = require('fs');

const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';
const arg = (n, d) => { const h = process.argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const URL_BASE = arg('url-base', 'http://localhost:3100');
const SHOT_DIR = path.join(ROOT, arg('shotDir', '_tmp/az-sweep'));
const MODEL = 'splat_38000.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

fs.mkdirSync(SHOT_DIR, { recursive: true });

const analyze = (pngPath) => {
    const img = decodePng(fs.readFileSync(pngPath));
    const { width: w, height: h, channels: ch, data } = img;
    const lums = [];
    for (let y = 0; y < h; y += 2) {
        for (let x = 0; x < w; x += 2) {
            const o = (y * w + x) * ch;
            lums.push(0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]);
        }
    }
    lums.sort((a, b) => a - b);
    const q = (p) => +lums[Math.min(lums.length - 1, Math.floor(lums.length * p))].toFixed(1);
    return {
        mean: +(lums.reduce((a, v) => a + v, 0) / lums.length).toFixed(1),
        litPct: +(lums.filter(v => v > 20).length / lums.length * 100).toFixed(1),
        p50: q(0.5), p90: q(0.9)
    };
};

const shot = async (page, name) => {
    const rect = await page.evaluate(() => {
        const c = document.querySelector('canvas');
        if (!c) return null;
        const r = c.getBoundingClientRect();
        return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height };
    });
    const p = path.join(SHOT_DIR, `${name}.png`);
    await page.screenshot({ path: p, clip: rect || undefined });
    return p;
};

const sweepPath = async (browser, unified) => {
    const url = `${URL_BASE}/?gpu=webgpu${unified ? '' : '&unified=0'}`;
    const tag = unified ? 'unified' : 'mainline';
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    const errs = [];
    page.on('pageerror', e => errs.push(String(e).slice(0, 160)));
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.waitForFunction('!!window.scene', { timeout: 120000 });
    await sleep(2000);
    await page.evaluate(() => {
        try { globalThis.__SPLATROOM_MOTION_QUALITY__ = false; } catch (e) {}
        try { globalThis.__SPLATROOM_BROWSE_BUDGET__ = false; } catch (e) {}
        try { globalThis.__SPLATROOM_TIER_LOD__ = false; } catch (e) {}
    });
    log(`[${tag}] 导入…`);
    await page.evaluate(async (m) => {
        const buf = await fetch('./' + m).then(r => r.arrayBuffer());
        await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
    }, MODEL);
    await page.waitForFunction(`(() => {
        const els = []; window.scene.forEachElement(e => els.push(e));
        const s = els.find(e => e.numSplats !== undefined);
        return !!s && s.numSplats > 0;
    })()`, { timeout: 600000 });
    await sleep(6000);
    await page.evaluate(() => {
        try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
        try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
    });

    const rows = [];
    for (let az = 0; az < 360; az += 15) {
        await page.evaluate((az) => {
            const cam = window.scene.camera;
            cam.setAzimElev(az, -15, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        }, az);
        await sleep(unified ? 1200 : 1200);
        const p = await shot(page, `${tag}-az${az}`);
        const a = analyze(p);
        rows.push({ az, ...a });
        log(`[${tag}] az=${String(az).padStart(3)}  mean=${String(a.mean).padStart(6)}  litPct=${String(a.litPct).padStart(6)}  p50=${a.p50}`);
    }
    await page.close();
    return { tag, rows, errs: errs.slice(0, 3) };
};

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const unifiedRes = await sweepPath(browser, true);
        const mainRes = await sweepPath(browser, false);

        log('\n--- 逐角度对比（unified vs 主线）---');
        log('az   unified.mean  main.mean  dMean%   unified.lit  main.lit  dLit%');
        for (let i = 0; i < unifiedRes.rows.length; i++) {
            const u = unifiedRes.rows[i], m = mainRes.rows[i];
            const dm = ((u.mean / m.mean - 1) * 100).toFixed(1);
            const dl = ((u.litPct / m.litPct - 1) * 100).toFixed(1);
            const flag = (Math.abs(u.mean / m.mean - 1) > 0.15 || Math.abs(u.litPct / m.litPct - 1) > 0.15) ? '  ← 差异大' : '';
            log(`${String(u.az).padStart(3)}  ${String(u.mean).padStart(12)}  ${String(m.mean).padStart(9)}  ${String(dm).padStart(6)}  ${String(u.litPct).padStart(11)}  ${String(m.litPct).padStart(8)}  ${String(dl).padStart(6)}${flag}`);
        }
        log('\nJSON ' + JSON.stringify({ unified: unifiedRes, mainline: mainRes }));
    } finally {
        await browser.close();
    }
})();
