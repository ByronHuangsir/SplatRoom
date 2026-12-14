// 色调标定探针：已知 sRGB 色阶进 → 实测像素出
//
// 判据（3DGS 标准语义）：SH 求值结果 == 要显示的 sRGB 值。
//   所以 alpha=1 的色块，输出像素应当 **等于** 目标 sRGB 值（±少量抗锯齿误差）。
//   偏离量就是我们的"色调偏差"，可以直接定量。
//
// 同时测 alpha=0.5 的半透明块，用来暴露**混合模式 / 预乘**层面的偏差：
//   期望 = alpha*color + (1-alpha)*background。若实测偏低 ⇒ 存在 alpha 二次衰减。
//
// usage: node docs/probes/probe-tone-chart.cjs "<baseUrl>" [model] [--gpu=webgpu|webgl2] [--shot=path]

const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const step = (s) => { console.log(s); };
const arg = (name, dflt) => {
    const hit = process.argv.find(a => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : dflt;
};

const BASE = process.argv[2] || 'http://localhost:3621';
const MODEL = process.argv[3] || 'tonechart.ply';
const GPU = arg('gpu', 'webgpu');
const SHOT = arg('shot', null);

const STEPS = [16, 32, 64, 96, 128, 160, 192, 224];

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        protocolTimeout: 600000,
        args: [
            '--no-sandbox', '--disable-setuid-sandbox',
            '--enable-unsafe-webgpu', '--enable-features=Vulkan',
            '--ignore-gpu-blocklist'
        ]
    });

    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });

        const url = `${BASE}/?gpu=${GPU}`;
        step(`# 色调标定  gpu=${GPU}  model=${MODEL}`);
        step(`  判据：alpha=1 色块的输出像素应 == 目标 sRGB 值\n`);

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2500);

        await page.evaluate((m) => {
            return fetch('./' + m).then(r => r.arrayBuffer()).then(buf => {
                window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
            });
        }, MODEL);
        await sleep(10000);

        const res = await page.evaluate(async (o) => {
            const scene = window.scene, cam = scene.camera;
            // 关掉所有会改画面的运动期降级，保证是稳态精确渲染
            globalThis.__SPLATROOM_TIER_LOD__ = false;
            globalThis.__SPLATROOM_MOTION_QUALITY__ = false;
            globalThis.__SPLATROOM_MOTION_CONTRIBUTION__ = false;

            // 俯视：相机在 +Y 朝下（本项目 elev=-90 ⇒ 相机 y>0，2026-10-12 实测确认）
            if (typeof cam.setAzimElev === 'function') cam.setAzimElev(0, -90);
            cam.onUpdate(0);
            await new Promise(r => setTimeout(r, 2500));

            const W = 800, H = 500;
            let d;
            try { d = await scene.events.invoke('render.offscreen', W, H); }
            catch (e) { return { err: 'render.offscreen: ' + String(e).slice(0, 160) }; }
            const p = new Uint8ClampedArray(d.buffer ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d);

            const at = (x, y) => { const q = (y * W + x) * 4; return [p[q], p[q + 1], p[q + 2]]; };

            // ---- 背景：取四角（色卡之外）----
            const corners = [at(4, 4), at(W - 5, 4), at(4, H - 5), at(W - 5, H - 5)];
            const bg = [0, 1, 2].map(c => +(corners.reduce((a, v) => a + v[c], 0) / 4).toFixed(1));

            // ---- 自动探测布局：沿水平方向扫，找灰阶分界 ----
            //  先取中间一行的水平剖面，看有多少个台阶
            const midRowA = Math.floor(H * 0.25);
            const midRowB = Math.floor(H * 0.75);
            const profile = (yy) => {
                const arr = [];
                for (let x = 0; x < W; x++) {
                    const c = at(x, yy);
                    arr.push(Math.round(0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]));
                }
                return arr;
            };
            const profA = profile(midRowA);
            const profB = profile(midRowB);

            // ---- 分块采样：水平 8 段 × 垂直 2 段 ----
            const sample = (x0, x1, y0, y1) => {
                let sr = 0, sg = 0, sb = 0, n = 0;
                for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
                    const c = at(x, y);
                    sr += c[0]; sg += c[1]; sb += c[2]; n++;
                }
                return [+(sr / n).toFixed(1), +(sg / n).toFixed(1), +(sb / n).toFixed(1)];
            };

            const NX = 8, NY = 2;
            const bands = [];
            for (let by = 0; by < NY; by++) {
                const y0 = Math.floor(H * (by + 0.5) / NY) - Math.floor(H / NY * 0.2);
                const y1 = y0 + Math.floor(H / NY * 0.4);
                const row = [];
                for (let bx = 0; bx < NX; bx++) {
                    const x0 = Math.floor(W * (bx + 0.5) / NX) - Math.floor(W / NX * 0.2);
                    const x1 = x0 + Math.floor(W / NX * 0.4);
                    row.push(sample(x0, x1, y0, y1));
                }
                bands.push(row);
            }

            // 也采样整行均值，便于判断哪一行是 alpha=1
            const rowMean = (yy0, yy1) => {
                let s = 0, n = 0;
                for (let y = yy0; y < yy1; y++) for (let x = 0; x < W; x++) {
                    const c = at(x, y); s += 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; n++;
                }
                return +(s / n).toFixed(1);
            };

            return {
                bg,
                bands,
                rowMeanTop: rowMean(0, Math.floor(H / 2)),
                rowMeanBottom: rowMean(Math.floor(H / 2), H),
                profA: profA.filter((_, i) => i % 8 === 0),
                profB: profB.filter((_, i) => i % 8 === 0),
                camY: (() => { try { return +cam.mainCamera.getPosition().y.toFixed(2); } catch (e) { return null; } })()
            };
        }, {});

        if (res.err) { step('ERR: ' + res.err); process.exitCode = 1; return; }

        step(`  相机 y = ${res.camY}  背景 RGB = ${JSON.stringify(res.bg)}`);
        step(`  上/下半屏平均亮度 = ${res.rowMeanTop} / ${res.rowMeanBottom}\n`);

        step('--- 实测色块（水平 8 段 × 垂直 2 段，值为 RGB 均值）---');
        for (let by = 0; by < res.bands.length; by++) {
            const row = res.bands[by];
            step(`  行${by}: ` + row.map(v => `[${v[0].toFixed(0)},${v[1].toFixed(0)},${v[2].toFixed(0)}]`).join(' '));
        }

        // ---- 与理论值对比 ----
        step('\n--- 偏差分析（目标 = 生成夹具时的 sRGB 值）---');
        step('  段   目标   实测(L)   偏差    相对');
        // alpha=1 的那一行：亮度跨度更大的那行（覆盖 16..224）
        const span = (row) => {
            const l = row.map(v => 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]);
            return Math.max(...l) - Math.min(...l);
        };
        const opaqueIdx = span(res.bands[0]) >= span(res.bands[1]) ? 0 : 1;
        const transIdx = 1 - opaqueIdx;
        const bgLum = 0.2126 * res.bg[0] + 0.7152 * res.bg[1] + 0.0722 * res.bg[2];
        step(`  （判定：行${opaqueIdx} 为 alpha=1，行${transIdx} 为 alpha=0.5；背景亮度=${bgLum.toFixed(1)}）\n`);

        let worstAbs = 0, worstAt = null;
        for (let i = 0; i < STEPS.length; i++) {
            const t = STEPS[i];
            const m = res.bands[opaqueIdx][i];
            const lum = 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
            const dev = lum - t;
            if (Math.abs(dev) > Math.abs(worstAbs)) { worstAbs = dev; worstAt = t; }
            step(`  ${String(i).padStart(2)}   ${String(t).padStart(4)}   ${lum.toFixed(1).padStart(7)}   ${dev >= 0 ? '+' : ''}${dev.toFixed(1).padStart(6)}   ${(dev / t * 100).toFixed(1).padStart(6)}%`);
        }

        step('\n--- alpha=0.5 行（暴露混合/预乘问题）---');
        step('  段   目标色   期望(0.5*色+0.5*背景)   实测    偏差');
        for (let i = 0; i < STEPS.length; i++) {
            const t = STEPS[i];
            const expect = 0.5 * t + 0.5 * bgLum;
            const m = res.bands[transIdx][i];
            const lum = 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
            step(`  ${String(i).padStart(2)}   ${String(t).padStart(4)}   ${expect.toFixed(1).padStart(10)}            ${lum.toFixed(1).padStart(7)}   ${(lum - expect >= 0 ? '+' : '') + (lum - expect).toFixed(1)}`);
        }

        step(`\n--- 结论 ---`);
        step(`  alpha=1 最大绝对偏差 = ${worstAbs.toFixed(1)}（发生在目标 ${worstAt}）`);
        if (Math.abs(worstAbs) < 4) step('  ⇒ 不透明路径基本准确，偏暗不来自 SH/gamma/tonemap');
        else step('  ⇒ 不透明路径就有系统性偏差，问题在颜色管线本身');

        if (SHOT) {
            await page.screenshot({ path: SHOT });
            step(`\n  截图已存：${SHOT}`);
        }
    } catch (e) {
        step('FATAL: ' + String(e).slice(0, 400));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
