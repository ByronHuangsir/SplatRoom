// 顶视图排序/投影复用决定性实验
//
// 假设（来自补丁 7 的复用键）：复用条件只看"相机位置 + 朝向 + 视口 + worldState + 变换版本"，
// **不含投影/正交标志**。而补丁 7 跳过的 `sortAndProjectForCamera` 会**同时**重排并重投影
// （把屏幕位置/圆锥写进 projCache）。于是：**在同一位姿下切换正交/透视**（或任何不改位置/朝向
// 只改投影的变化）时，projCache 可能是**上一次投影**的陈旧数据 ⇒ 画面错乱，
// 且**怎么动 azim 都不恢复**（极点处 azim 不改变位置/朝向）—— 与用户现象"顶视图、动也不恢复"吻合。
//
// 判据（同一位姿、同一投影下比较"历史不同"的两张图）：
//   A = 极点 透视
//   B = 极点 正交（从 A 直接切过来）
//   C = 极点 正交（先抖到 elev=-89 再回到 -90，迫使复用键变化 ⇒ 全量重排+重投影）
//   ⇒ B 与 C 若不同 ⇒ 渲染依赖历史（陈旧复用）**确证**；B == C ⇒ 假设不成立。
// 对照组：侧视（elev 0）做同样的 B/C。
//
// usage: node probe-ortho-reuse.cjs "<baseUrl>" [model]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const BASE = process.argv[2] || 'http://localhost:3621';
const MODEL = process.argv[3] || 'user-6k-41900.ply';
const W = 960, H = 540, GW = 160, GH = 90;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const step = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
const gridDiff = (a, b) => {
    let sum = 0, max = 0, over = 0;
    for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); sum += d; if (d > max) max = d; if (d > 3) over++; }
    return { meanAbs: +(sum / a.length).toFixed(3), maxAbs: +max.toFixed(2), pctOver3: +((over / a.length) * 100).toFixed(1) };
};

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 1200000,
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    const out = { model: MODEL, gw: GW, gh: GH };
    try {
        for (const gpu of ['webgpu', 'webgl2']) {
            const page = await browser.newPage();
            await page.setViewport({ width: 1280, height: 800 });
            page.on('pageerror', e => step(`${gpu} pageerror: ` + String(e).slice(0, 140)));
            await page.goto(`${BASE}/?gpu=${gpu}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
            await page.waitForFunction('!!window.scene', { timeout: 120000 });
            await sleep(1500);
            // 预热小夹具（5M 作为首个导入会永久卡住）
            await page.evaluate(() => { fetch('./test-model.ply').then(r => r.arrayBuffer()).then(buf => window.scene.events.invoke('import', [{ filename: 'test-model.ply', contents: new File([buf], 'test-model.ply') }])).catch(() => { }); });
            await sleep(2500);
            await page.evaluate(() => { try { window.scene.getElementsByType('splat').forEach(e => { try { e.destroy(); } catch (x) { } }); } catch (e) { } });
            await sleep(2000);
            await page.evaluate((m) => { fetch('./' + m).then(r => r.arrayBuffer()).then(buf => window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }])).catch(() => { }); }, MODEL);
            { const t0 = Date.now(); let n = 0; while (Date.now() - t0 < 300000) { await sleep(2000); n = await page.evaluate(() => window.scene.getElementsByType('splat').length).catch(() => 0); if (n > 0) break; } step(`${gpu} splats=${n}`); if (!n) throw new Error(gpu + ' 导入失败'); }
            await sleep(5000);

            const res = await page.evaluate(async (o) => {
                const scene = window.scene, cam = scene.camera;
                window.__SPLATROOM_MOTION_QUALITY__ = false;
                const grid = () => {
                    const px = null;
                    return null;
                };
                const grab = async () => {
                    const d = await scene.events.invoke('render.offscreen', o.w, o.h);
                    const p = new Uint8ClampedArray(d.buffer ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d);
                    const acc = new Array(o.gw * o.gh).fill(0), cnt = new Array(o.gw * o.gh).fill(0);
                    for (let y = 0; y < o.h; y++) for (let x = 0; x < o.w; x++) {
                        const q = (y * o.w + x) * 4;
                        const g = Math.min(o.gh - 1, (y * o.gh / o.h) | 0) * o.gw + Math.min(o.gw - 1, (x * o.gw / o.w) | 0);
                        acc[g] += 0.2126 * p[q] + 0.7152 * p[q + 1] + 0.0722 * p[q + 2];
                        cnt[g]++;
                    }
                    return acc.map((v, i) => +(v / Math.max(1, cnt[i])).toFixed(3));
                };
                const setPose = async (azim, elev, ortho, settle = 1800) => {
                    if (typeof cam.setAzimElev === 'function') cam.setAzimElev(azim, elev);
                    cam.ortho = !!ortho;
                    cam.onUpdate(0);
                    scene.forceRender = true;
                    await new Promise(r => setTimeout(r, settle));
                };
                const reset = async () => { await setPose(0, 0, false, 1200); };
                const out = {};

                // ---- 极点（顶视）：A 透视 → B 正交 → C 正交（经抖动强制重排重投影）----
                await reset();
                await setPose(0, -90, false);   // A
                out.A_orthoFalse = await grab();
                await setPose(0, -90, true);    // B（同一位姿直接切正交 ⇒ 位置/朝向未变）
                out.B_orthoTrue = await grab();
                await setPose(0, -89, true, 1500);  // 抖动：改 elev ⇒ 位置/朝向变化 ⇒ 复用键变化
                await setPose(0, -90, true, 1800);  // C（回到完全相同的位姿与投影）
                out.C_orthoTrueAfterNudge = await grab();
                // D：再抖一次（验证 C 是否稳定，即"补一次干净排序后就不再变"）
                await setPose(0, -88, true, 1500);
                await setPose(0, -90, true, 1800);
                out.D_orthoTrueAfterNudge2 = await grab();

                // ---- 对照：侧视（elev 0）同样的 B/C ----
                await reset();
                await setPose(0, 0, false);
                out.sideA_orthoFalse = await grab();
                await setPose(0, 0, true);
                out.sideB_orthoTrue = await grab();
                await setPose(0, -6, true, 1500);
                await setPose(0, 0, true, 1800);
                out.sideC_orthoTrueAfterNudge = await grab();

                out.cam = { ortho: !!cam.ortho, elev: +cam.elevation.toFixed(2), azim: +cam.azim.toFixed(2) };
                // ===== 分箱权重方案对比（只需 WebGPU/统一通路）=====
                // 对每种方案测"极点稳定性"：同一位姿渲染两次，中间插入一次 elev 抖动（强制重排重投影）。
                out.weightModes = {};
                for (const mode of ['default', 'uniform', 'balanced']) {
                    globalThis.__SPLATROOM_SORT_WEIGHTS__ = mode === 'default' ? undefined : mode;
                    await setPose(0, 0, false, 1200);      // 离开极点，强制换 bin
                    await setPose(0, -90, true, 2000);
                    const m1 = await grab();
                    await setPose(0, -89, true, 1500);     // 抖动
                    await setPose(0, -90, true, 2000);
                    const m2 = await grab();
                    await setPose(30, -89.5, true, 1500);  // 再抖（不同方向）
                    await setPose(0, -90, true, 2000);
                    const m3 = await grab();
                    out.weightModes[mode] = { m1, m2, m3 };
                }
                globalThis.__SPLATROOM_SORT_WEIGHTS__ = undefined;
                return out;
            }, { w: W, h: H, gw: GW, gh: GH });
            const r = {
                gpu,
                A_vs_B: gridDiff(res.A_orthoFalse, res.B_orthoTrue),
                B_vs_C: gridDiff(res.B_orthoTrue, res.C_orthoTrueAfterNudge),
                C_vs_D: gridDiff(res.C_orthoTrueAfterNudge, res.D_orthoTrueAfterNudge2),
                sideA_vs_B: gridDiff(res.sideA_orthoFalse, res.sideB_orthoTrue),
                sideB_vs_C: gridDiff(res.sideB_orthoTrue, res.sideC_orthoTrueAfterNudge),
                weightModes: {}
            };
            if (res.weightModes) {
                for (const [mode, g] of Object.entries(res.weightModes)) {
                    r.weightModes[mode] = {
                        m1_vs_m2: gridDiff(g.m1, g.m2),
                        m2_vs_m3: gridDiff(g.m2, g.m3),
                        m1_vs_m3: gridDiff(g.m1, g.m3)
                    };
                    step(`[${gpu}] 权重 ${mode}: m1vs2=${JSON.stringify(r.weightModes[mode].m1_vs_m2)} m2vs3=${JSON.stringify(r.weightModes[mode].m2_vs_m3)} m1vs3=${JSON.stringify(r.weightModes[mode].m1_vs_m3)}`);
                }
            }
            out[gpu] = r;
            step(`[${gpu}] 极点 A(透视)vsB(正交) = ${JSON.stringify(r.A_vs_B)}`);
            step(`[${gpu}] ★极点 B(正交直切)vsC(抖动后正交) = ${JSON.stringify(r.B_vs_C)}  ← 差异大 ⇒ 渲染依赖历史(陈旧复用)`)
            step(`[${gpu}] 极点 C vs D（再来一次抖动） = ${JSON.stringify(r.C_vs_D)}`)
            step(`[${gpu}] 对照 侧视 A vs B = ${JSON.stringify(r.sideA_vs_B)} / B vs C = ${JSON.stringify(r.sideB_vs_C)}`);
            await page.close();
        }
        console.log(JSON.stringify({ summary: Object.fromEntries(Object.entries(out).filter(([k]) => k === 'webgpu' || k === 'webgl2')) }, null, 2));
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 400), ...out }, null, 2));
    } finally {
        await browser.close();
    }
})();
