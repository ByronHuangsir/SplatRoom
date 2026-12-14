// 排查②：旋转模型时"突然的色调变化"——归因探针。
//
// 模型：dist/splat_38000.ply（~5.3M 点，B 档）。B 档 + 高配机的运行时策略里有**三个**
// 只在交互期生效的杠杆，都会在旋转中/停手瞬间改变画面：
//   ① motion-quality 贡献剔除（minContribution 3 → ×2/50ms → 上限 1500）
//   ② motion-quality 分辨率阶梯（renderScale 1 → 0.7 → 0.5）
//   ③ browse-budget LOD 粗化（切 35% 代理层；**只在相机静止时执行**，表现为停手后突然变化）
// 本探针对同一机位做 4 轮旋转，逐轮关掉杠杆，比较"旋转中 / 停手后"与基线的 mean/litPct 差，
// 找出哪个杠杆贡献了用户看到的色调突变。
//
// usage: node docs/probes/probe-rotate-tone.cjs [--url=http://localhost:3100/?gpu=webgpu] [--shotDir=_tmp/rotate-tone]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const path = require('path');
const fs = require('fs');

const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';
const arg = (n, d) => { const h = process.argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const APP_URL = arg('url', 'http://localhost:3100/?gpu=webgpu');
const SHOT_DIR = path.join(ROOT, arg('shotDir', '_tmp/rotate-tone'));
const MODEL = 'splat_38000.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

fs.mkdirSync(SHOT_DIR, { recursive: true });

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

// 运行时状态快照：三个杠杆的当前位置
const sampleState = (page) => page.evaluate(() => {
    const sc = window.scene;
    const mq = sc.motionQuality;
    const els = [];
    sc.forEachElement(e => els.push(e));
    const splat = els.find(e => e.numSplats !== undefined);
    return {
        mqEngaged: mq.engaged,
        mqLevel: mq.level,
        mqRenderScale: +mq.renderScale.toFixed(2),
        mqContribution: +(mq._contribution ?? -1).toFixed(1),
        mqCeiling: mq.contributionCeiling,
        bbCoarseness: sc.browseBudget ? sc.browseBudget.coarseness : -1,
        lodLevel: splat ? splat.lodLevel : null,
        lodAssets: splat ? (splat.lodAssets ? splat.lodAssets.length : 0) : null
    };
});

// 在页面里用 rAF 连续旋转 azim（speed=0 直接设，模拟用户拖拽），periodMs 内从 a0 到 a1
const rotate = (page, a0, a1, periodMs, elev) => page.evaluate(async (a0, a1, periodMs, elev) => {
    const cam = window.scene.camera;
    const t0 = performance.now();
    await new Promise((resolve) => {
        const step = () => {
            const t = Math.min(1, (performance.now() - t0) / periodMs);
            const az = a0 + (a1 - a0) * t;
            cam.setAzimElev(az, elev, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
            if (t < 1) requestAnimationFrame(step); else resolve();
        };
        requestAnimationFrame(step);
    });
}, a0, a1, periodMs, elev);

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });

    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        const errs = [];
        page.on('pageerror', e => errs.push(String(e).slice(0, 200)));
        await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);

        log('导入模型…');
        await page.evaluate(async (m) => {
            const buf = await fetch('./' + m).then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        // 等导入 + 首帧稳定
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 600000 });
        await sleep(8000);

        // 关网格、定机位（用导入后的默认焦点，只设方位角/仰角）
        await page.evaluate(() => {
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
            const cam = window.scene.camera;
            cam.setAzimElev(0, -15, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        });
        await sleep(3000);

        const modelInfo = await page.evaluate(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return { numSplats: s ? s.numSplats : null };
        });
        log('模型: ' + JSON.stringify(modelInfo));

        // 基线（静止、全杠杆开）
        const pBase = await shot(page, 'baseline');
        const aBase = analyze(pBase);
        log(`基线: mean=${aBase.mean} litPct=${aBase.litPct}`);

        const ELEV = -15;
        const runRotation = async (tag, sampleEveryMs) => {
            const samples = [];
            const start = Date.now();
            const sampler = (async () => {
                while (Date.now() - start < 6200) {
                    samples.push({ t: Date.now() - start, ...(await sampleState(page)) });
                    await sleep(sampleEveryMs);
                }
            })();
            await rotate(page, 0, 60, 6000, ELEV);
            await sampler;
            return samples;
        };

        const results = {};

        // ---- 轮 1：全部杠杆开（复现） ----
        log('\n[轮1] 全部杠杆开（复现用户场景）');
        let s = await runRotation('all-on', 400);
        const pMid1 = await shot(page, 'mid-all-on');
        const aMid1 = analyze(pMid1);
        await sleep(4000); // 停手、等 settle / LOD 静止切换
        const stateAfter1 = await sampleState(page);
        const pAfter1 = await shot(page, 'after-all-on');
        const aAfter1 = analyze(pAfter1);
        results['all-on'] = { mid: aMid1, after: aAfter1, stateAfter: stateAfter1, samples: s };
        log(`旋转中: mean=${aMid1.mean} litPct=${aMid1.litPct}  | 停手后: mean=${aAfter1.mean} litPct=${aAfter1.litPct}`);
        log(`停手后状态: ${JSON.stringify(stateAfter1)}`);
        log(`旋转中状态采样: ${JSON.stringify(s.filter((_, i) => i % 3 === 0))}`);

        // ---- 轮 2：关贡献剔除 ----
        log('\n[轮2] __SPLATROOM_MOTION_CONTRIBUTION__ = false');
        await page.evaluate(() => { globalThis.__SPLATROOM_MOTION_CONTRIBUTION__ = false; });
        await sleep(1000);
        s = await runRotation('no-mc', 400);
        const pMid2 = await shot(page, 'mid-no-mc');
        const aMid2 = analyze(pMid2);
        await sleep(4000);
        const stateAfter2 = await sampleState(page);
        results['no-mc'] = { mid: aMid2, stateAfter: stateAfter2 };
        log(`旋转中: mean=${aMid2.mean} litPct=${aMid2.litPct}`);
        log(`旋转中状态采样: ${JSON.stringify(s.filter((_, i) => i % 3 === 0))}`);

        // ---- 轮 3：关整个 motion-quality（只留 browse/LOD） ----
        log('\n[轮3] __SPLATROOM_MOTION_QUALITY__ = false');
        await page.evaluate(() => { globalThis.__SPLATROOM_MOTION_QUALITY__ = false; });
        await sleep(1000);
        s = await runRotation('no-mq', 400);
        const pMid3 = await shot(page, 'mid-no-mq');
        const aMid3 = analyze(pMid3);
        await sleep(4000);
        results['no-mq'] = { mid: aMid3 };
        log(`旋转中: mean=${aMid3.mean} litPct=${aMid3.litPct}`);

        // ---- 轮 4：连 browse-budget 也关（全干净基线的旋转） ----
        log('\n[轮4] __SPLATROOM_BROWSE_BUDGET__ = false（全部杠杆关闭）');
        await page.evaluate(() => { globalThis.__SPLATROOM_BROWSE_BUDGET__ = false; });
        await sleep(1000);
        s = await runRotation('all-off', 400);
        const pMid4 = await shot(page, 'mid-all-off');
        const aMid4 = analyze(pMid4);
        await sleep(4000);
        results['all-off'] = { mid: aMid4 };
        log(`旋转中: mean=${aMid4.mean} litPct=${aMid4.litPct}`);

        log('\n--- 汇总（基线 mean=' + aBase.mean + ' litPct=' + aBase.litPct + '）---');
        for (const k of ['all-on', 'no-mc', 'no-mq', 'all-off']) {
            const r = results[k];
            if (!r || !r.mid) continue;
            const dm = ((r.mid.mean / aBase.mean - 1) * 100).toFixed(1);
            const dl = ((r.mid.litPct / aBase.litPct - 1) * 100).toFixed(1);
            log(`${k.padEnd(8)} 旋转中 mean ${r.mid.mean} (${dm}%)  litPct ${r.mid.litPct} (${dl}%)` +
                (r.after ? `  | 停手后 mean ${r.after.mean} litPct ${r.after.litPct}` : ''));
        }
        log('\nJSON ' + JSON.stringify({ baseline: aBase, results, errs: errs.slice(0, 3) }));
        await page.close();
    } finally {
        await browser.close();
    }
})();
