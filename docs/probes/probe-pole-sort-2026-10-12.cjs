// ±Y 极点排序诊断（2026-10-12）
//
// 判据：**同一最终位姿 + 同一投影，走不同历史路径到达 ⇒ 画面必须逐位相同**。
// 只要不同 ⇒ 渲染依赖历史（陈旧复用 / 并列决胜不确定 / 键分辨率不足）。
//
// 同时抓运行期事实：isWebGPU、currentRenderer、numBits/bucketCount（判"键宽悬崖"）。
//
// usage: node docs/probes/probe-pole-sort-2026-10-12.cjs "<baseUrl>" [model]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const BASE = process.argv[2] || 'http://localhost:3621';
const MODEL = process.argv[3] || 'test-model.ply';
const W = 640, H = 360, GW = 160, GH = 90;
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
    try {
        for (const gpu of ['webgpu', 'webgl2']) {
            const page = await browser.newPage();
            await page.setViewport({ width: 1280, height: 800 });
            page.on('pageerror', e => step(`${gpu} pageerror: ` + String(e).slice(0, 160)));
            await page.goto(`${BASE}/?gpu=${gpu}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
            await page.waitForFunction('!!window.scene', { timeout: 120000 });
            await sleep(1500);
            await page.evaluate((m) => {
                fetch('./' + m).then(r => r.arrayBuffer()).then(buf => window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }])).catch(() => { });
            }, MODEL);
            { const t0 = Date.now(); let n = 0; while (Date.now() - t0 < 180000) { await sleep(1500); n = await page.evaluate(() => window.scene.getElementsByType('splat').length).catch(() => 0); if (n > 0) break; } step(`${gpu} splats=${n}`); if (!n) { await page.close(); continue; } }
            await sleep(4000);

            const res = await page.evaluate(async (o) => {
                const scene = window.scene, cam = scene.camera;
                globalThis.__SPLATROOM_MOTION_QUALITY__ = false;
                globalThis.__SPLATROOM_MOTION_CONTRIBUTION__ = false;
                globalThis.__SPLATROOM_MIN_PIXEL_SIZE__ = false;
                globalThis.__SPLATROOM_TIER_LOD__ = false;   // 排除 LOD 改点数的干扰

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
                const pose = async (azim, elev, ortho, settle = 1500) => {
                    if (typeof cam.setAzimElev === 'function') cam.setAzimElev(azim, elev);
                    else { cam.azim = azim; cam.elevation = elev; }
                    cam.ortho = !!ortho;
                    cam.onUpdate(0);
                    scene.forceRender = true;
                    await new Promise(r => setTimeout(r, settle));
                };

                // ---- 运行期事实 ----
                const facts = {};
                try {
                    const gd = scene.app.graphicsDevice;
                    facts.isWebGPU = !!gd.isWebGPU;
                    facts.backend = gd.isWebGPU ? 'webgpu' : (gd.isWebGL2 ? 'webgl2' : 'webgl1');
                } catch (e) { facts.backendErr = String(e).slice(0, 80); }
                try {
                    const gp = scene.app.scene.gsplat;
                    facts.currentRenderer = gp && gp.currentRenderer !== undefined ? gp.currentRenderer : null;
                    facts.unified = !!globalThis.__SPLATROOM_UNIFIED__;
                } catch (e) { }
                facts.numSplats = 0;
                try {
                    const ents = scene.getElementsByType('splat');
                    let total = 0;
                    for (const e of ents) { const s = e.gsplat && (e.gsplat.instance || e.gsplat.resource); if (s && s.numSplats) total += s.numSplats; }
                    facts.numSplats = total;
                } catch (e) { }
                if (facts.numSplats) {
                    const nb = Math.max(10, Math.min(20, Math.round(Math.log2(facts.numSplats / 4))));
                    facts.numBits = nb;
                    facts.roundedNumBits = Math.ceil(nb / 8) * 8;
                    facts.bucketCount = 1 << (Math.ceil(nb / 8) * 8);
                    facts.sortBits = facts.roundedNumBits + 8;
                }

                const out = { paths: {}, orthoSwitch: {}, roll: {} };

                // ---- A. 三条历史路径到达同一极点位姿 ----
                await pose(0, 0, false, 1200);
                await pose(0, -90, false, 2200);
                out.paths.p1_direct = await grab();
                await pose(30, -84, false, 1200);
                await pose(0, -90, false, 2200);
                out.paths.p2_via30 = await grab();
                await pose(-45, -60, false, 1200);
                await pose(45, -88, false, 1200);
                await pose(0, -90, false, 2200);
                out.paths.p3_viaSwing = await grab();
                // 第四条：绕一整圈回来（改变到达时的浮点状态）
                await pose(120, -70, false, 1200);
                await pose(240, -86, false, 1200);
                await pose(0, -90, false, 2200);
                out.paths.p4_viaLoop = await grab();

                // ---- B. 正交 / 透视切换（复用键里没有 projection）----
                await pose(0, -90, false, 1800);
                out.orthoSwitch.persp = await grab();
                await pose(0, -90, true, 1800);
                out.orthoSwitch.ortho = await grab();
                await pose(0, -90, false, 1800);
                out.orthoSwitch.backPersp = await grab();

                // ---- C. 极点处的纯 roll（只改 up；位置/朝向数学上不变）----
                // elev=-90 时 azim 变化 = 绕视线轴旋转 ⇒ 画面应当整体旋转。
                // 若画面逐位不变 ⇒ 复用键（不含 up）冻结了投影 ⇒ 确证 Patch 7 漏 up。
                await pose(0, -90, false, 1800);
                out.roll.a0 = await grab();
                await pose(37, -90, false, 1800);
                out.roll.a37 = await grab();
                await pose(0, -90, false, 1800);
                out.roll.back0 = await grab();

                // ---- D. 接近极点（elev=-89）----
                await pose(0, -89, false, 1800);
                out.roll.n89_a0 = await grab();
                await pose(37, -89, false, 1800);
                out.roll.n89_a37 = await grab();

                // ---- E. 侧视对照 ----
                await pose(0, 0, false, 1800);
                const sideA = await grab();
                await pose(37, 0, false, 1800);
                const sideB = await grab();
                await pose(0, 0, false, 1800);
                const sideBack = await grab();
                out.side = { a: sideA, b: sideB, back: sideBack };

                out.facts = facts;
                return out;
            }, { w: W, h: H, gw: GW, gh: GH });

            const p = res.paths, os = res.orthoSwitch, rl = res.roll, sd = res.side;
            step(`[${gpu}] facts = ${JSON.stringify(res.facts)}`);
            step(`[${gpu}] ★同极点不同历史: p1_vs_p2=${JSON.stringify(gridDiff(p.p1_direct, p.p2_via30))}`);
            step(`[${gpu}]                 p1_vs_p3=${JSON.stringify(gridDiff(p.p1_direct, p.p3_viaSwing))}`);
            step(`[${gpu}]                 p1_vs_p4=${JSON.stringify(gridDiff(p.p1_direct, p.p4_viaLoop))}`);
            step(`[${gpu}] ★正交切换: 透视vs正交=${JSON.stringify(gridDiff(os.persp, os.ortho))}  回到透视=${JSON.stringify(gridDiff(os.persp, os.backPersp))}`);
            step(`[${gpu}] ★极点纯roll: a0 vs a37=${JSON.stringify(gridDiff(rl.a0, rl.a37))}  回a0=${JSON.stringify(gridDiff(rl.a0, rl.back0))}`);
            step(`[${gpu}] ★近极点-89 roll: ${JSON.stringify(gridDiff(rl.n89_a0, rl.n89_a37))}`);
            step(`[${gpu}] 对照 侧视 roll: ${JSON.stringify(gridDiff(sd.a, sd.b))}  回位=${JSON.stringify(gridDiff(sd.a, sd.back))}`);
            await page.close();
        }
    } catch (e) {
        console.log('FATAL ' + String(e).slice(0, 400));
    } finally {
        await browser.close();
    }
})();
