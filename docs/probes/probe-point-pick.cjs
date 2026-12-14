// 排查①：选择工具"点高斯环没反应"——量化探针。
//
// 已知机制（代码走读）：单击选择（rect 工具点一下 → `select.point`）走的是**解析掩码**：
// 只有**高斯中心**投影落进以点击为圆心的 7×7 px（slack=3）方框才算命中
// （src/splat/selection-core.ts regionFromSpec 'point' + selectRangeCore）。
// 它完全不看高斯的投影椭圆 —— 画面上一个像素明明被大椭圆盖住，只要中心不在 7×7 框内就选不中。
// 高斯环（细长/大椭圆、中心稀疏的结构）正是最坏情况。
//
// 本探针在真实模型上量化：
//   A. 全屏逐像素算"到最近投影高斯中心的距离"（切比雪夫/欧氏两张图），
//      统计 dead 像素率：slack=3 方框规则 vs cpuPickNearest 半径 6 规则 vs 半径 12。
//   B. 端到端：在环上取 24 个采样点真实调 `select.point`，统计"选中 0 个高斯"的比例。
//
// usage: node docs/probes/probe-point-pick.cjs [--url=http://localhost:3100/?gpu=webgpu]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const path = require('path');
const fs = require('fs');

const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';
const arg = (n, d) => { const h = process.argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const APP_URL = arg('url', 'http://localhost:3100/?gpu=webgpu');
const OUT_DIR = path.join(ROOT, arg('outDir', '_tmp/point-pick'));
const MODEL = 'splat_38000.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

fs.mkdirSync(OUT_DIR, { recursive: true });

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
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 600000 });
        await sleep(8000);

        // 关掉交互期杠杆，保证拾取几何与画面稳定；关网格
        await page.evaluate(() => {
            try { globalThis.__SPLATROOM_MOTION_QUALITY__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_BROWSE_BUDGET__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_TIER_LOD__ = false; } catch (e) {}
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
        });

        // ---- A：逐像素"到最近高斯中心的距离" ----
        log('投影全部高斯中心并建距离图…');
        const dist = await page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const cam = sc.camera;
            const { width, height } = sc.targetSize;
            // unified 通路下 entity.gsplat 为 null ⇒ 用 splatData 的 x/y/z 列（模型局部坐标，
            // 与 cpu-pick / selection-core 同源，两条通路一致）
            const data = splat.splatData;
            const cx = data.getProp('x'), cy = data.getProp('y'), cz = data.getProp('z');
            const n = data.numSplats;

            // 投影矩阵：proj * view * world（与 splat-pick.ts 同口径）
            const proj = cam.camera.camera.projectionMatrix.data;
            const view = cam.camera.camera.viewMatrix.data;
            const world = splat.entity.getWorldTransform().data;
            const m = new Float64Array(16);
            // world * view 先乘（列主序）：tmp = view * world
            const mul = (a, b, out) => {
                for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
                    out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
                }
            };
            const tmp = new Float64Array(16);
            mul(view, world, tmp);
            mul(proj, tmp, m);

            // 中心像素栅格
            const W = width, H = height;
            const covered = new Uint8Array(W * H);
            let behind = 0, offscreen = 0;
            for (let i = 0; i < n; i++) {
                const x = cx[i], y = cy[i], z = cz[i];
                const vx = world[0] * x + world[4] * y + world[8] * z + world[12];
                const vy = world[1] * x + world[5] * y + world[9] * z + world[13];
                const vz = world[2] * x + world[6] * y + world[10] * z + world[14];
                const cw = m[3] * vx + m[7] * vy + m[11] * vz + m[15];
                if (!(cw > 1e-6)) { behind++; continue; }
                const ndcX = (m[0] * vx + m[4] * vy + m[8] * vz + m[12]) / cw;
                const ndcY = (m[1] * vx + m[5] * vy + m[9] * vz + m[13]) / cw;
                if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1) { offscreen++; continue; }
                const sx = Math.min(W - 1, Math.max(0, Math.floor((ndcX * 0.5 + 0.5) * W)));
                const sy = Math.min(H - 1, Math.max(0, Math.floor((0.5 - ndcY * 0.5) * H)));
                covered[sy * W + sx] = 1;
            }

            // 两趟 chamfer 距离变换（切比雪夫距离的 3-4 近似；够用）
            const INF = 65535;
            const d = new Uint16Array(W * H).fill(INF);
            for (let p = 0; p < W * H; p++) if (covered[p]) d[p] = 0;
            for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
                const p = y * W + x; if (d[p] === 0) continue;
                let v = d[p];
                if (x > 0) v = Math.min(v, d[p - 1] + 1);
                if (y > 0) v = Math.min(v, d[p - W] + 1);
                if (x > 0 && y > 0) v = Math.min(v, d[p - W - 1] + 1);
                if (x < W - 1 && y > 0) v = Math.min(v, d[p - W + 1] + 1);
                d[p] = v;
            }
            for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
                const p = y * W + x; if (d[p] === 0) continue;
                let v = d[p];
                if (x < W - 1) v = Math.min(v, d[p + 1] + 1);
                if (y < H - 1) v = Math.min(v, d[p + W] + 1);
                if (x < W - 1 && y < H - 1) v = Math.min(v, d[p + W + 1] + 1);
                if (x > 0 && y < H - 1) v = Math.min(v, d[p + W - 1] + 1);
                d[p] = v;
            }
            return { d: Array.from(d), W, H, n, behind, offscreen };
        });

        const { d, W, H, n } = dist;
        // 只统计"画面里有内容"的邻域（否则满屏背景稀释数字）：内容掩码 = 距离 ≤ 50px
        const CONTENT_R = 50;
        let contentPx = 0, dead3 = 0, dead6 = 0, dead12 = 0;
        let maxDist = 0, sumDist = 0;
        for (let p = 0; p < W * H; p++) {
            if (d[p] > CONTENT_R) continue;
            contentPx++;
            sumDist += d[p];
            if (d[p] > maxDist) maxDist = d[p];
            if (d[p] > 3) dead3++;     // select.point 的 7×7 方框（切比雪夫半径 3）
            if (d[p] > 6) dead6++;     // unified 单像素拾取 cpuPickNearest 半径 6
            if (d[p] > 12) dead12++;   // 假设的放宽档
        }
        log(`\n模型 ${n} 点，画面 ${W}×${H}；内容区（距最近中心 ≤${CONTENT_R}px）共 ${contentPx} px`);
        log(`中心到像素的平均距离 ${(sumDist / contentPx).toFixed(2)} px，最远 ${maxDist} px`);
        const pct = (a) => (a / contentPx * 100).toFixed(1) + '%';
        log(`【select.point 规则 7×7 方框】点击落空(无中心在框内)的像素占比: ${pct(dead3)}`);
        log(`【cpuPickNearest 半径 6】落空占比: ${pct(dead6)}`);
        log(`【放宽到半径 12】落空占比: ${pct(dead12)}`);

        // 存距离图可视化
        const pngPseudo = Buffer.from(JSON.stringify({ W, H, d })).toString('base64');
        fs.writeFileSync(path.join(OUT_DIR, 'center-dist.json.b64'), pngPseudo);

        // ---- B：端到端点击实测 ----
        log('\n端到端 select.point 实测（内容区内网格取样）…');
        const clicks = await page.evaluate(async (distObj) => {
            const { d, W, H } = distObj;
            const sc = window.scene;
            const out = [];
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const state = splat.splatData.getProp('state');

            const countSelected = () => {
                let c = 0;
                for (let i = 0; i < state.length; i++) if (state[i] & 1) c++;
                return c;
            };

            // 网格取样：内容区内每 160px 取一点，最多 24 个
            const pts = [];
            for (let y = 40; y < H - 40 && pts.length < 48; y += 160) {
                for (let x = 40; x < W - 40 && pts.length < 48; x += 160) {
                    const p = y * W + x;
                    if (d[p] <= 50) pts.push({ x, y, distToCenter: d[p] });
                }
            }
            // 按距中心远近分两桶各取前 12 个
            pts.sort((a, b) => a.distToCenter - b.distToCenter);
            const near = pts.slice(0, 12), far = pts.slice(-12).reverse();

            for (const bucket of [{ name: 'center-dense', list: near }, { name: 'center-sparse', list: far }]) {
                let hits = 0, misses = 0;
                const rows = [];
                for (const pt of bucket.list) {
                    // 清空选择
                    sc.events.fire('select.none');
                    await new Promise(r => setTimeout(r, 120));
                    const before = countSelected();
                    await sc.events.invoke('select.point', 'set', { x: pt.x / W, y: pt.y / H });
                    await new Promise(r => setTimeout(r, 400));
                    const sel = countSelected() - before;
                    if (sel > 0) hits++; else misses++;
                    rows.push({ x: pt.x, y: pt.y, distToCenter: pt.distToCenter, selected: sel });
                }
                out.push({ bucket: bucket.name, hits, misses, rows });
            }
            sc.events.fire('select.none');
            return out;
        }, { d, W, H });

        for (const b of clicks) {
            log(`\n[${b.bucket}] 命中 ${b.hits}/${b.hits + b.misses}`);
            for (const r of b.rows) log(`  click(${r.x},${r.y}) 距最近中心=${r.distToCenter}px → 选中 ${r.selected} 个`);
        }

        log('\nJSON ' + JSON.stringify({
            model: { numSplats: n, W, H },
            deadPx: { contentPx, slack3: +pct(dead3), r6: +pct(dead6), r12: +pct(dead12), avgDist: +(sumDist / contentPx).toFixed(2), maxDist },
            e2e: clicks.map(b => ({ bucket: b.bucket, hits: b.hits, total: b.hits + b.misses })),
            errs: errs.slice(0, 3)
        }));
        await page.close();
    } finally {
        await browser.close();
    }
})();
