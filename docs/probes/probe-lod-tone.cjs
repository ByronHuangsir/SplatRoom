// LOD 代理层对画面的影响（色调 / 覆盖率）
//
// 背景：用户报"色调偏暗 + 半透明"。默认渲染我们复现正常，所以差异一定来自某个会换掉
// 渲染数据的状态。LOD 代理层同时改了两件事：
//   ① 纯 stride 抽样到 35% / 10%（点变少 ⇒ 覆盖不足 ⇒ 背景透出）
//   ② 只留 14 列渲染必需列，**丢掉全部 45 列 f_rest（SH3）**（视角相关颜色 ⇒ 高光/饱和度丢失）
// 本探针把这两件事的代价单独量出来：同机位渲染 full / 35% / 10%，比 mean / litPct / 分位。
//
// 模型由 `_tmp/make-lod-ply.cjs` 按 src/lod/lod.ts 的同一公式生成。
//
// usage: node docs/probes/probe-lod-tone.cjs [--url=...] [--shotDir=_tmp]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const path = require('path');
const fs = require('fs');

const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';
const arg = (n, d) => { const h = process.argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const APP_URL = arg('url', 'http://localhost:3100/?gpu=webgpu');
const SHOT_DIR = arg('shotDir', '_tmp');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

const analyze = (pngPath) => {
    const img = decodePng(fs.readFileSync(pngPath));
    const { width: w, height: h, channels: ch, data } = img;
    const x0 = Math.floor(w * 0.25), x1 = Math.floor(w * 0.75);
    const y0 = Math.floor(h * 0.15), y1 = Math.floor(h * 0.85);
    const lums = [];
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const o = (y * w + x) * ch;
            lums.push(0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]);
        }
    }
    lums.sort((a, b) => a - b);
    const q = (p) => +lums[Math.min(lums.length - 1, Math.floor(lums.length * p))].toFixed(1);
    return {
        mean: +(lums.reduce((a, v) => a + v, 0) / lums.length).toFixed(1),
        litPct: +(lums.filter(v => v > 20).length / lums.length * 100).toFixed(1),
        p50: q(0.5), p75: q(0.75), p90: q(0.9), p99: q(0.99)
    };
};

const shot = async (page, name) => {
    const rect = await page.evaluate(() => {
        const c = document.querySelector('canvas');
        if (!c) return null;
        const r = c.getBoundingClientRect();
        return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height };
    });
    const p = path.join(ROOT, SHOT_DIR, `lodtone-${name}.png`);
    await page.screenshot({ path: p, clip: rect || undefined });
    return p;
};

// 一个模型 = 一个干净页面（避免叠加遮挡），机位由外部给定
const runModel = async (browser, model, focalPoint, radius, tag) => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    const errs = [];
    page.on('pageerror', e => errs.push(String(e).slice(0, 160)));
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.waitForFunction('!!window.scene', { timeout: 120000 });
    await sleep(2000);
    await page.evaluate(() => {
        try {
            globalThis.__SPLATROOM_TIER_LOD__ = false;          // 不让运行时自动切层
            globalThis.__SPLATROOM_BROWSE_BUDGET__ = false;     // 不让帧预算推粗 LOD
            globalThis.__SPLATROOM_MOTION_QUALITY__ = false;
            globalThis.__SPLATROOM_MOTION_CONTRIBUTION__ = false;
        } catch (e) {}
    });

    await page.evaluate(async (m) => {
        const buf = await fetch('./' + m).then(r => r.arrayBuffer());
        await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
    }, model);
    await sleep(12000);

    await page.evaluate(() => {
        try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
        try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
    });

    const info = await page.evaluate(async (f, d) => {
        const cam = window.scene.camera;
        const fp = cam.focalPoint;
        fp.set(f[0], f[1], f[2]);
        cam.focus({ focalPoint: fp, radius: d, speed: 0 });
        cam.setAzimElev(0, -15, 0);
        if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        await new Promise(r => setTimeout(r, 800));
        const els = [];
        window.scene.forEachElement(e => els.push(e));
        const splat = els.find(e => e.numSplats !== undefined);
        return { numSplats: splat ? splat.numSplats : null, hasState: !!splat?.splatData?.getProp?.('state') };
    }, focalPoint, radius);
    await sleep(2200);

    const p = await shot(page, tag);
    const a = analyze(p);
    await page.close();
    return { ...info, ...a, errs: errs.slice(0, 2) };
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
        // 先用 full 定机位（focalPoint 三个文件同坐标系，直接复用）
        const probe = await browser.newPage();
        await probe.setViewport({ width: 1280, height: 800 });
        await probe.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await probe.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await probe.evaluate(() => { try { globalThis.__SPLATROOM_TIER_LOD__ = false; } catch (e) {} });
        await probe.evaluate(async () => {
            const buf = await fetch('./realsub.ply').then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: 'realsub.ply', contents: new File([buf], 'realsub.ply') }]);
        });
        await sleep(14000);
        const anchor = await probe.evaluate(() => {
            const cam = window.scene.camera;
            const els = [];
            window.scene.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const fp = cam.focalPoint;
            return {
                fp: [+fp.x.toFixed(4), +fp.y.toFixed(4), +fp.z.toFixed(4)],
                framing: +(splat.framingRadius ? splat.framingRadius() : 0).toFixed(3),
                conc60: +(splat.concentrationRadius ? splat.concentrationRadius(0.6) : 0).toFixed(3),
                sceneRadius: +(cam.sceneRadius || 0).toFixed(3)
            };
        });
        await probe.close();
        log('机位锚点: ' + JSON.stringify(anchor));

        const cases = [
            { model: 'realsub.ply', tag: 'full' },
            { model: 'lod35.ply', tag: 'lod35' },
            { model: 'lod10.ply', tag: 'lod10' }
        ];
        // 两档距离：近景（用户截图那档，dist/半径 ≈ 4）× 中景
        const dists = [
            { name: 'near', d: +(anchor.framing * 0.30).toFixed(3) },
            { name: 'mid', d: +(anchor.framing * 0.50).toFixed(3) }
        ];

        const rows = [];
        for (const dd of dists) {
            for (const c of cases) {
                const r = await runModel(browser, c.model, anchor.fp, dd.d, `${c.tag}-${dd.name}`);
                rows.push({ dist: dd.name, distVal: dd.d, case: c.tag, ...r });
                log(`  ${dd.name}(${dd.d}) ${c.tag.padEnd(6)} splats=${r.numSplats} ` +
                    `mean=${r.mean} litPct=${r.litPct} p50=${r.p50} p90=${r.p90} p99=${r.p99}` +
                    (r.errs.length ? ` errs=${r.errs.join('|')}` : ''));
            }
        }

        log('\n--- 相对全分辨率的降幅 ---');
        for (const dd of dists) {
            const base = rows.find(r => r.dist === dd.name && r.case === 'full');
            for (const c of ['lod35', 'lod10']) {
                const r = rows.find(x => x.dist === dd.name && x.case === c);
                log(`  ${dd.name} ${c}: mean ${base.mean} → ${r.mean} (${((r.mean / base.mean - 1) * 100).toFixed(1)}%)  ` +
                    `litPct ${base.litPct} → ${r.litPct} (${((r.litPct / base.litPct - 1) * 100).toFixed(1)}%)`);
            }
        }
        log('\nJSON ' + JSON.stringify({ anchor, rows }));
    } finally {
        await browser.close();
    }
})();
