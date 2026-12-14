// 数值取证：为什么 7×7 框内有 35 个活中心、select.point 却选中 0 个。
//
// 已排除：中心稀疏（框内 21–66 个活中心）、投影口径（与 selection-core 同式同矩阵）、
// SelectRangeOp（直接 applySelectionMask）。剩余唯一能清空掩码的过滤器是**深度窗口**：
// selectRangeCore 里 `distance < minDistance || distance > maxDistance → continue`。
// minDistance/maxDistance = rangeDistances(extent.min, extent.max, 0, 100, tails)，
// tails 只压中段，0/100 精确落在 extent.min/max ⇒ **extent 是唯一嫌疑**。
// extent 来自 viewExtentFromBound(splat.worldBound, camPos, viewDir)（O(1) 包围盒路径）。
//
// 本探针在失败点 (40,40) 与成功点 (640,400) 上对比：
//   · worldBound 的 center/halfExtents 与按同式算出的 [extent.min, extent.max]
//   · 该点 7×7 框内活中心的沿视轴距离分布（min/max）与全部活高斯（抽样）的距离范围
//   · 框内中心的 locked 计数（排除 STATE_LOCKED 假设）
//   · 一次失败点击后的 __selPhases（确认 worker 路径跑了哪些阶段）
//
// usage: node docs/probes/probe-pick-forensics.cjs [--url-base=http://localhost:3100]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const path = require('path');
const fs = require('fs');

const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';
const arg = (n, d) => { const h = process.argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const URL_BASE = arg('url-base', 'http://localhost:3100');
const MODEL = 'splat_38000.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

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
        await page.goto(`${URL_BASE}/?gpu=webgpu`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(() => {
            try { globalThis.__SPLATROOM_MOTION_QUALITY__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_BROWSE_BUDGET__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_TIER_LOD__ = false; } catch (e) {}
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
        });
        log('导入…');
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

        const forensics = await page.evaluate(async () => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const state = data.getProp('state');
            const n = data.numSplats;
            const cam = sc.camera;
            const { width: W, height: H } = sc.targetSize;
            const proj = cam.camera.camera.projectionMatrix.data;
            const view = cam.camera.camera.viewMatrix.data;
            const world = splat.entity.getWorldTransform().data;
            const mul = (a, b, out) => {
                for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
                    out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
                }
            };
            const tmp = new Float64Array(16), m = new Float64Array(16);
            mul(view, world, tmp); mul(proj, tmp, m);

            const camPos = cam.mainCamera.getPosition();
            const viewDir = cam.mainCamera.getRotation().transformVector({ x: 0, y: 0, z: -1 }, { x: 0, y: 0, z: 0 });

            const dist = (wx, wy, wz) =>
                (wx - camPos.x) * viewDir.x + (wy - camPos.y) * viewDir.y + (wz - camPos.z) * viewDir.z;

            // worldBound（结构与 viewExtentFromBound 同式）
            const wb = splat.worldBound;
            let boundExtent = null;
            if (wb && wb.halfExtents) {
                const half = wb.halfExtents;
                const lenSq = half.x * half.x + half.y * half.y + half.z * half.z;
                if (lenSq > 1e-12) {
                    const cx = wb.center.x - camPos.x, cy = wb.center.y - camPos.y, cz = wb.center.z - camPos.z;
                    const tCenter = cx * viewDir.x + cy * viewDir.y + cz * viewDir.z;
                    const radius = Math.abs(half.x * viewDir.x) + Math.abs(half.y * viewDir.y) + Math.abs(half.z * viewDir.z);
                    boundExtent = { min: tCenter - radius, max: tCenter + radius, tCenter, radius };
                }
            }

            // 全部活高斯沿视轴的距离范围（stride 抽样 50 万）
            const stride = Math.max(1, Math.floor(n / 500000));
            let dMin = Infinity, dMax = -Infinity;
            for (let i = 0; i < n; i += stride) {
                if ((state[i] & 4) !== 0) continue;
                const x = xs[i], y = ys[i], z = zs[i];
                const wx = world[0] * x + world[4] * y + world[8] * z + world[12];
                const wy = world[1] * x + world[5] * y + world[9] * z + world[13];
                const wz = world[2] * x + world[6] * y + world[10] * z + world[14];
                const d = dist(wx, wy, wz);
                if (d < dMin) dMin = d;
                if (d > dMax) dMax = d;
            }

            // —— 认真版：一趟投影缓存 sx/sy/dist（5M 点，约 200ms），再对每个探查点做框统计 ——
            const SX = new Int32Array(n), SY = new Int32Array(n), DW = new Float64Array(n);
            const VIS = new Uint8Array(n);
            for (let i = 0; i < n; i++) {
                const st = state[i];
                const x = xs[i], y = ys[i], z = zs[i];
                const wx = world[0] * x + world[4] * y + world[8] * z + world[12];
                const wy = world[1] * x + world[5] * y + world[9] * z + world[13];
                const wz = world[2] * x + world[6] * y + world[10] * z + world[14];
                const cw = m[3] * wx + m[7] * wy + m[11] * wz + m[15];
                if (!(cw > 1e-6)) continue;
                const ndcX = (m[0] * wx + m[4] * wy + m[8] * wz + m[12]) / cw;
                const ndcY = (m[1] * wx + m[5] * wy + m[9] * wz + m[13]) / cw;
                if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1) continue;
                SX[i] = Math.floor((ndcX * 0.5 + 0.5) * W);
                SY[i] = Math.floor((0.5 - ndcY * 0.5) * H);
                DW[i] = dist(wx, wy, wz);
                VIS[i] = 1;
            }
            const boxStat = (px, py) => {
                let live = 0, locked = 0, deletedInBox = 0;
                let bdMin = Infinity, bdMax = -Infinity;
                for (let i = 0; i < n; i++) {
                    if (!VIS[i]) continue;
                    if (Math.abs(SX[i] - px) <= 3 && Math.abs(SY[i] - py) <= 3) {
                        live++;
                        const st = state[i];
                        if ((st & 2) !== 0) locked++;
                        if ((st & 4) !== 0) deletedInBox++;
                        const d = DW[i];
                        if (d < bdMin) bdMin = d;
                        if (d > bdMax) bdMax = d;
                    }
                }
                return { live, locked, deletedInBox, bdMin: +bdMin.toFixed(4), bdMax: +bdMax.toFixed(4) };
            };

            const failPt = boxStat(40, 40);
            const okPt = boxStat(640, 400);

            // 端到端一次失败点击 + 阶段计时
            window.__selPhases = [];
            const countSelected = () => { let c = 0; for (let i = 0; i < n; i++) if (state[i] & 1) c++; return c; };
            sc.events.fire('select.none');
            await new Promise(r => setTimeout(r, 150));
            const before = countSelected();
            await sc.events.invoke('select.point', 'set', { x: 40 / W, y: 40 / H });
            await new Promise(r => setTimeout(r, 600));
            const selected = countSelected() - before;
            const phases = (window.__selPhases || []).slice();

            return {
                W, H,
                worldBound: wb ? { center: wb.center, half: wb.halfExtents } : null,
                boundExtent: boundExtent ? { min: +boundExtent.min.toFixed(4), max: +boundExtent.max.toFixed(4), tCenter: +boundExtent.tCenter.toFixed(4), radius: +boundExtent.radius.toFixed(4) } : null,
                sampledLiveDistRange: { min: +dMin.toFixed(4), max: +dMax.toFixed(4) },
                failPt, okPt, e2eSelected: selected, phases,
                camPos: { x: +camPos.x.toFixed(4), y: +camPos.y.toFixed(4), z: +camPos.z.toFixed(4) },
                viewDir
            };
        });

        log(JSON.stringify(forensics, null, 1));
        await page.close();
    } finally {
        await browser.close();
    }
})();
