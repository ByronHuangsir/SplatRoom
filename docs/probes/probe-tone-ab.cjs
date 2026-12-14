// 色调 A/B 探针：SplatRoom vs SuperSplat(3.3.0) 同夹具同位姿对比
//
// 两侧都是 PlayCanvas 系（SplatRoom fork 自 SuperSplat），window.scene 结构相似：
//   - 导入：events.invoke('import', [{filename, contents: File}])
//   - 相机：scene.camera.setAzimElev(azim, elev) / fov setter
// 读像素用 puppeteer screenshot（对 WebGPU canvas 也可靠），Node 端 png.cjs 解码，
// 用"直方图峰值"做与布局无关的色阶提取。
//
// usage: node docs/probes/probe-tone-ab.cjs <plyUrlPath> [--shotDir=_tmp]

const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const path = require('path');
const fs = require('fs');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const step = (s) => { console.log(s); };
const arg = (n, d) => { const h = process.argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };

const PLY_NAME = process.argv[2] || 'tonechart.ply';
const PLY_PATH = path.join('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/dist', PLY_NAME);
const SHOT_DIR = arg('shotDir', '_tmp');
const MIN_CONTR = parseFloat(arg('minContr', 'NaN'));   // SplatRoom 侧：静止 minContribution 基线（NaN=不动）
const SH_C0 = 0.28209479177387814;
const STEPS = [16, 32, 64, 96, 128, 160, 192, 224];

// 读取 PNG：中心区分位统计（避开两侧不同的 UI 面板）+ 全局直方图峰
const analyze = (pngPath) => {
    const img = decodePng(fs.readFileSync(pngPath));
    const { width: w, height: h, channels: ch, data } = img;

    // ---- 中心区（x 25%~75%, y 15%~85%）：UI 差异会污染统计，只取画面中心 ----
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
    const mean = +(lums.reduce((a, v) => a + v, 0) / lums.length).toFixed(1);
    const lit = lums.filter(v => v > 20).length;
    const quantile = {
        mean,
        litPct: +(lit / lums.length * 100).toFixed(1),
        p10: q(0.10), p25: q(0.25), p50: q(0.50), p75: q(0.75), p90: q(0.90), p99: q(0.99)
    };

    const n = w * h;
    // 亮度直方图（256 bins）
    const hist = new Array(256).fill(0);
    for (let i = 0; i < n; i++) {
        const o = i * ch;
        const lum = Math.round(0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]);
        hist[lum]++;
    }
    // 找峰：局部极大且计数显著
    const total = n;
    const thr = total * 0.001; // 0.1% 像素
    const peaks = [];
    for (let i = 2; i < 254; i++) {
        if (hist[i] >= thr && hist[i] >= hist[i - 1] && hist[i] >= hist[i + 1] && hist[i] > hist[i - 2] && hist[i] > hist[i + 2]) {
            peaks.push({ lum: i, pct: +(hist[i] / total * 100).toFixed(2) });
        }
    }
    // 合并相邻峰（间隔<=2）
    const merged = [];
    for (const p of peaks) {
        const last = merged[merged.length - 1];
        if (last && p.lum - last.lum <= 2) {
            if (p.pct > last.pct) { last.lum = p.lum; last.pct = p.pct; }
        } else merged.push({ ...p });
    }
    return { w, h, merged, quantile };
};

(async () => {
    const targets = [
        { name: 'splatroom', url: 'http://localhost:3621/?gpu=webgpu' },
        { name: 'supersplat', url: 'http://localhost:61734/' }
    ];

    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        protocolTimeout: 600000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });

    try {
        for (const t of targets) {
            step(`\n=========== ${t.name} (${t.url}) ===========`);
            const page = await browser.newPage();
            await page.setViewport({ width: 1280, height: 800 });
            const errs = [];
            page.on('pageerror', (e) => errs.push(String(e).slice(0, 150)));

            await page.goto(t.url, { waitUntil: 'domcontentloaded', timeout: 120000 });
            await page.waitForFunction('!!window.scene', { timeout: 120000 });
            await sleep(2500);

            // 关闭 SplatRoom 的运动降级（SuperSplat 没有这些全局开关，无副作用）
            await page.evaluate(() => {
                try {
                    globalThis.__SPLATROOM_TIER_LOD__ = false;
                    globalThis.__SPLATROOM_MOTION_QUALITY__ = false;
                    globalThis.__SPLATROOM_MOTION_CONTRIBUTION__ = false;
                } catch (e) {}
            });

            const TARGET_ABS_DIST = 14.0;   // 两侧都逼近到这个绝对距离 ⇒ 排除取景差异

            // 导入（页面内 fetch，避免大 buffer 走 CDP 序列化超时）
            await page.evaluate(async (name, mc) => {
                // SplatRoom 侧判定实验：把静止贡献基线改成 mc（SuperSplat 静止=0）
                try {
                    const mq = window.scene.motionQuality;
                    if (mq && Number.isFinite(mc)) {
                        mq.contributionBase = mc;
                        mq.contributionCeiling = mc;
                    }
                } catch (e) {}
                const buf = await fetch('./' + name).then(r => r.arrayBuffer());
                const file = new File([buf], name);
                await window.scene.events.invoke('import', [{ filename: name, contents: file }]);
            }, PLY_NAME, MIN_CONTR);
            await sleep(9000);

            // 关网格：网格线穿过画面中心会污染分位统计（两侧都关）
            await page.evaluate(() => {
                try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
                try { window.scene.events.fire('grid.setPlanes', []); } catch (e) {}
                try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
            });
            await sleep(1200);

            // 对齐相机与 fov（迭代逼近**绝对距离**，排除 sceneRadius/fit 差异带来的取景差）
            const camInfo = await page.evaluate(async (targetD) => {
                const cam = window.scene.camera;
                const out = {};
                try { cam.fov = 75; } catch (e) { out.fovErr = String(e).slice(0, 80); }
                const getPos = () => {
                    const c = cam.mainCamera || cam.camera;
                    const p = c && c.getPosition ? c.getPosition() : null;
                    return p ? [p.x, p.y, p.z] : null;
                };
                const absDist = (p) => p ? Math.hypot(p[0], p[1], p[2]) : null;
                const focus = (() => { try { return cam.focalPoint ? cam.focalPoint : [0, 0, 0]; } catch (e) { return [0, 0, 0]; } })();
                try {
                    // damping=0 立即生效
                    if (typeof cam.setAzimElev === 'function') cam.setAzimElev(30, 0, 0);
                    if (typeof cam.setDistance === 'function') cam.setDistance(1.0, 0);
                    if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
                } catch (e) { out.camErr = String(e).slice(0, 80); }
                await new Promise(r => setTimeout(r, 1500));

                // 迭代逼近绝对距离（4 次）
                let normDist = 1.0;
                const distToTarget = () => {
                    const p = getPos();
                    if (!p) return null;
                    const f = Array.isArray(focus) ? focus : [focus.x, focus.y, focus.z];
                    return Math.hypot(p[0] - f[0], p[1] - f[1], p[2] - f[2]);
                };
                for (let i = 0; i < 4 && typeof cam.setDistance === 'function'; i++) {
                    const cur = distToTarget();
                    if (!cur || cur < 1e-3) break;
                    normDist = normDist * targetD / cur;
                    cam.setDistance(normDist, 0);
                    if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
                    await new Promise(r => setTimeout(r, 400));
                }
                if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
                await new Promise(r => setTimeout(r, 800));
                try {
                    const c = cam.mainCamera || cam.camera;
                    const cc = c && c.camera ? c.camera : c;
                    out.fov = cc && cc.fov !== undefined ? cc.fov : null;
                    out.tm = cc && cc.toneMapping !== undefined ? cc.toneMapping : null;
                    out.pos = getPos() ? getPos().map(v => +v.toFixed(2)) : null;
                    out.absDist = +distToTarget().toFixed(2);
                } catch (e) { out.readErr = String(e).slice(0, 80); }
                return out;
            }, TARGET_ABS_DIST);
            step(`  cam = ${JSON.stringify(camInfo)}`);
            await sleep(2000);

            // 截画布区域
            const rect = await page.evaluate(() => {
                const c = document.querySelector('canvas');
                if (!c) return null;
                const r = c.getBoundingClientRect();
                return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height };
            });
            const shotPath = path.join('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0', SHOT_DIR, `ab-${t.name}.png`);
            await page.screenshot({ path: shotPath, clip: rect || undefined });
            step(`  screenshot -> ${shotPath}`);

            // 分析
            const a = analyze(shotPath);
            step(`  画面 ${a.w}x${a.h}  中心区分位: ${JSON.stringify(a.quantile)}`);
            step(`  直方图峰（亮度|占比）:`);
            step('    ' + a.merged.map(p => `${p.lum}(${p.pct}%)`).join('  '));

            // 与目标色阶匹配
            const found = a.merged.filter(p => p.pct >= 0.5).map(p => p.lum);
            const matched = STEPS.filter(s => found.some(f => Math.abs(f - s) <= 3));
            const expected = STEPS.map(s => Math.round(s * (2 / 3))); // alpha=0.5 叠两层 ≈ 0.75 有效
            const matchedT = expected.filter(s => found.some(f => Math.abs(f - s) <= 4));
            step(`  alpha=1 目标 [${STEPS.join(',')}]  命中 ${matched.length}/8: [${matched.join(',')}]`);
            step(`  半透明目标(≈2/3) [${expected.join(',')}]  命中 ${matchedT.length}/8`);

            if (errs.length) step('  pageerrors: ' + errs.slice(0, 3).join(' | '));
            await page.close();
        }
    } catch (e) {
        step('FATAL: ' + String(e).slice(0, 400));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
