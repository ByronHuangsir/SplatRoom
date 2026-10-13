// 共面地板夹具上的 ±Y 顶视排序诊断（2026-10-12）
//
// 夹具：docs/probes/gen-coplanar-floor-ply.cjs —— 100 万个**严格共面**（y=0）的蓝色高斯（地板）
//       + 20 万个 y=-3 的红色高斯（地下层），两者都不透明。
//
// 两个判据：
//   A. **正确性**：从 +Y 俯视 ⇒ 地板在前、地下在后 ⇒ 画面应几乎纯蓝；红占比高 = 排序切入。
//      从 -Y 仰视 ⇒ 反之应几乎纯红。
//   B. **稳定性**：同一位姿、同一投影，用不同历史路径到达 ⇒ 画面必须逐位相同。不同 = 依赖历史。
//
// usage: node docs/probes/probe-coplanar-pole.cjs "<baseUrl>" [model] [--both]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const BASE = process.argv[2] || 'http://localhost:3621';
const MODEL = process.argv[3] || 'floor1m.ply';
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
        executablePath: EDGE, headless: 'new', protocolTimeout: 1800000,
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
            await page.evaluate(() => { globalThis.__SPLATROOM_TIER_LOD__ = false; globalThis.__SPLATROOM_MOTION_QUALITY__ = false; globalThis.__SPLATROOM_MOTION_CONTRIBUTION__ = false; globalThis.__SPLATROOM_MIN_PIXEL_SIZE__ = false; });
            await page.evaluate((m) => {
                fetch('./' + m).then(r => r.arrayBuffer()).then(buf => window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }])).catch(() => { });
            }, MODEL);
            { const t0 = Date.now(); let n = 0; while (Date.now() - t0 < 300000) { await sleep(2000); n = await page.evaluate(() => window.scene.getElementsByType('splat').length).catch(() => 0); if (n > 0) break; } step(`${gpu} splats=${n}`); if (!n) { await page.close(); continue; } }
            await sleep(8000);

            const res = await page.evaluate(async (o) => {
                const scene = window.scene, cam = scene.camera;
                globalThis.__SPLATROOM_TIER_LOD__ = false;
                globalThis.__SPLATROOM_MOTION_QUALITY__ = false;
                globalThis.__SPLATROOM_MOTION_CONTRIBUTION__ = false;
                globalThis.__SPLATROOM_MIN_PIXEL_SIZE__ = false;
                const grab = async () => {
                    const d = await scene.events.invoke('render.offscreen', o.w, o.h);
                    const p = new Uint8ClampedArray(d.buffer ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d);
                    const acc = new Array(o.gw * o.gh).fill(0), cnt = new Array(o.gw * o.gh).fill(0);
                    let lit = 0, reddish = 0, bluish = 0, sr = 0, sg = 0, sb = 0;
                    for (let y = 0; y < o.h; y++) for (let x = 0; x < o.w; x++) {
                        const q = (y * o.w + x) * 4;
                        const g = Math.min(o.gh - 1, (y * o.gh / o.h) | 0) * o.gw + Math.min(o.gw - 1, (x * o.gw / o.w) | 0);
                        acc[g] += 0.2126 * p[q] + 0.7152 * p[q + 1] + 0.0722 * p[q + 2];
                        cnt[g]++;
                        const r = p[q], gg = p[q + 1], b = p[q + 2];
                        if (r + gg + b > 24) {
                            lit++; sr += r; sg += gg; sb += b;
                            if (r > b + 12) reddish++;               // 地下层（红）露出
                            else if (b > r + 12) bluish++;            // 地板（蓝）
                        }
                    }
                    return {
                        grid: acc.map((v, i) => +(v / Math.max(1, cnt[i])).toFixed(3)),
                        lit: +(lit / (o.w * o.h) * 100).toFixed(1),
                        redPct: +(reddish / Math.max(1, lit) * 100).toFixed(1),
                        bluePct: +(bluish / Math.max(1, lit) * 100).toFixed(1),
                        meanRGB: [+(sr / Math.max(1, lit)).toFixed(1), +(sg / Math.max(1, lit)).toFixed(1), +(sb / Math.max(1, lit)).toFixed(1)]
                    };
                };
                const pose = async (azim, elev, ortho, settle = 1600) => {
                    if (typeof cam.setAzimElev === 'function') cam.setAzimElev(azim, elev);
                    else { cam.azim = azim; cam.elevation = elev; }
                    cam.ortho = !!ortho;
                    cam.onUpdate(0);
                    scene.forceRender = true;
                    await new Promise(r => setTimeout(r, settle));
                };
                const camPos = () => {
                    try {
                        const e = cam.entity || scene.cameraEntity;
                        const p = (e && e.getPosition) ? e.getPosition() : (cam.getPosition ? cam.getPosition() : null);
                        return p ? { x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2) } : null;
                    } catch (e2) { return null; }
                };
                const out = { top: {}, bottom: {}, facts: {}, camAt: {} };
                try { const gd = scene.app.graphicsDevice; out.facts.isWebGPU = !!gd.isWebGPU; } catch (e) { }
                try { out.facts.currentRenderer = scene.app.scene.gsplat ? scene.app.scene.gsplat.currentRenderer : null; } catch (e) { }

                // ---- 俯视（相机在 +Y）：应几乎纯蓝 ----
                await pose(0, 0, false, 1200);
                await pose(0, 90, false, 2400);
                out.camAt.elev90 = camPos();
                out.top.p1 = await grab();
                await pose(30, 84, false, 1400);
                await pose(0, 90, false, 2400);
                out.top.p2 = await grab();
                await pose(-60, 50, false, 1400);
                await pose(70, 88, false, 1400);
                await pose(0, 90, false, 2400);
                out.top.p3 = await grab();
                // ---- 仰视（相机在 -Y）：应几乎纯红 ----
                await pose(0, 0, false, 1200);
                await pose(0, -90, false, 2400);
                out.camAt.elevN90 = camPos();
                out.bottom.p1 = await grab();
                await pose(30, -84, false, 1400);
                await pose(0, -90, false, 2400);
                out.bottom.p2 = await grab();
                return out;
            }, { w: W, h: H, gw: GW, gh: GH });

            const t = res.top, b = res.bottom;
            step(`[${gpu}] facts=${JSON.stringify(res.facts)} camAt=${JSON.stringify(res.camAt)}`);
            step(`[${gpu}] ★俯视(+Y, 应蓝) p1: lit=${t.p1.lit}% red=${t.p1.redPct}% blue=${t.p1.bluePct}% rgb=${JSON.stringify(t.p1.meanRGB)}`);
            step(`[${gpu}]   俯视稳定性 p1_vs_p2=${JSON.stringify(gridDiff(t.p1.grid, t.p2.grid))} p1_vs_p3=${JSON.stringify(gridDiff(t.p1.grid, t.p3.grid))}`);
            step(`[${gpu}]   俯视 p2: red=${t.p2.redPct}% blue=${t.p2.bluePct}% / p3: red=${t.p3.redPct}% blue=${t.p3.bluePct}%`);
            step(`[${gpu}] ★仰视(-Y, 应红) p1: lit=${b.p1.lit}% red=${b.p1.redPct}% blue=${b.p1.bluePct}% rgb=${JSON.stringify(b.p1.meanRGB)}`);
            step(`[${gpu}]   仰视稳定性 p1_vs_p2=${JSON.stringify(gridDiff(b.p1.grid, b.p2.grid))}`);
            step(`[${gpu}]   仰视 p2: red=${b.p2.redPct}% blue=${b.p2.bluePct}%`);
            await page.close();
        }
    } catch (e) {
        console.log('FATAL ' + String(e).slice(0, 400));
    } finally {
        await browser.close();
    }
})();
