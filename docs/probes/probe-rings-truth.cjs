// 环模式单击"透到后面"——用主线的 GPU id pass 当真值（2026-10-22）
//
// 为什么用主线：统一通路的 `pickRect`/`readDepths` 走的是 CPU 版（`cpu-pick.ts`，**中心点**判定），
// 只有"中心落在该像素"的高斯才会写 id —— 拿它当"看得见的表面"会误判（大高斯的边缘像素根本没记录）。
// 主线的 GPU pick pass 是**逐片元**写的（quad 覆盖 + 前表面），这才是"这个像素上最前的是谁"的真值。
//
// 流程：主线（?gpu=webgl2&unified=0）加载同一个模型 → 环模式 → 同一批点击点上：
//   ① GPU id pass 给出该像素的**前表面 id**（真值）与该 id 的深度 t
//   ② 用实现同款数学算"最近 2σ 椭球命中"（= 环模式单击会选的那个）
//   ③ 若 ②的 t 比 ①的 t 大 5% 以上 ⇒ **穿透**（选了更深的）
//
// usage: node docs/probes/probe-rings-truth.cjs [--model=splat_dec300k.ply] [--fr=0.35] [--n=10]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched, cleanupOrphanBrowsers } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const MODEL = arg('model', 'splat_dec300k.ply');
const FR = parseFloat(arg('fr', '0.35'));
const N = parseInt(arg('n', '10'), 10);
const URL = arg('url', 'http://localhost:3100/?gpu=webgl2&unified=0');

(async () => {
    cleanupOrphanBrowsers();
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 1800000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2500);
        await page.evaluate(async (model) => {
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            const buf = await fetch('./' + model).then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: model, contents: new File([buf], model) }]);
        }, MODEL);
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 900000 });
        await sleep(5000);

        const info = await page.evaluate((fr) => {
            const sc = window.scene;
            sc.events.fire('camera.setMode', 'rings');
            sc.events.fire('tool.rectSelection');
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            sc.events.fire('selection.splats', splat);
            const cam = sc.camera;
            cam.focus({ focalPoint: cam.focalPoint, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * fr, speed: 0 });
            cam.setAzimElev(305, -17, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
            return { mode: sc.events.invoke('camera.mode'), numSplats: splat.numSplats, unified: !!globalThis.__SPLATROOM_UNIFIED__ };
        }, FR);
        console.log('URL =', URL);
        console.log('模式 =', info.mode, '| 高斯数 =', info.numSplats, '| unified =', info.unified);
        await sleep(2500);

        // 装数学工具
        await page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const n = data.numSplats;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const r0 = data.getProp('rot_0'), r1 = data.getProp('rot_1'), r2 = data.getProp('rot_2'), r3 = data.getProp('rot_3');
            const s0 = data.getProp('scale_0'), s1 = data.getProp('scale_1'), s2 = data.getProp('scale_2');
            const st = data.getProp('state');
            const mx = new Float32Array(n);
            const ex3 = new Float32Array(n * 3);
            for (let i = 0; i < n; i++) {
                const a = Math.exp(s0[i]), b = Math.exp(s1[i]), c = Math.exp(s2[i]);
                ex3[i * 3] = a; ex3[i * 3 + 1] = b; ex3[i * 3 + 2] = c;
                mx[i] = a > b ? (a > c ? a : c) : (b > c ? b : c);
            }
            const mul4 = (A, B) => {
                const out = new Array(16).fill(0);
                for (let c = 0; c < 4; c++) {
                    for (let r = 0; r < 4; r++) {
                        let v = 0;
                        for (let k = 0; k < 4; k++) v += A[k * 4 + r] * B[c * 4 + k];
                        out[c * 4 + r] = v;
                    }
                }
                return out;
            };
            window.__tp = {
                splat, n, data,
                ray(cx, cy) {
                    const { width: W, height: H } = sc.targetSize;
                    const cam = sc.camera;
                    const proj = Array.from(cam.camera.projectionMatrix.data);
                    const viewM = Array.from(cam.camera.viewMatrix.data);
                    const vp = mul4(proj, viewM);
                    const ndcX = (cx / W) * 2 - 1;
                    const ndcY = 1 - (cy / H) * 2;
                    const dv = { x: ndcX / proj[0], y: ndcY / proj[5], z: -1 };
                    const q = cam.mainCamera.getRotation();
                    const dw = q.transformVector(dv, { x: 0, y: 0, z: 0 });
                    const dn = Math.hypot(dw.x, dw.y, dw.z) || 1;
                    const p = cam.mainCamera.getPosition();
                    return {
                        W, H, proj, vp, cx, cy, focalPx: 0.5 * H * proj[5], near: cam.near,
                        o: { x: p.x, y: p.y, z: p.z },
                        d: { x: dw.x / dn, y: dw.y / dn, z: dw.z / dn },
                        world: splat.entity.getWorldTransform().data
                    };
                },
                footprintRatio(i, R) {
                    const w = R.world, vp = R.vp;
                    const lx = xs[i], ly = ys[i], lz = zs[i];
                    const px = w[0] * lx + w[4] * ly + w[8] * lz + w[12];
                    const py = w[1] * lx + w[5] * ly + w[9] * lz + w[13];
                    const pz = w[2] * lx + w[6] * ly + w[10] * lz + w[14];
                    const cw = vp[3] * px + vp[7] * py + vp[11] * pz + vp[15];
                    if (!(cw > R.near)) return Infinity;
                    const sx = Math.floor(((vp[0] * px + vp[4] * py + vp[8] * pz + vp[12]) / cw * 0.5 + 0.5) * R.W);
                    const sy = Math.floor((1 - ((vp[1] * px + vp[5] * py + vp[9] * pz + vp[13]) / cw * 0.5 + 0.5)) * R.H);
                    const ddx = sx - R.cx, ddy = sy - R.cy;
                    const rPx = 2 * mx[i] * R.focalPx / cw;
                    return rPx > 1e-6 ? Math.hypot(ddx, ddy) / rPx : Infinity;
                },
                tOf(i, R) {
                    if (st && (st[i] & 6)) return Infinity;
                    const w = R.world, vp = R.vp;
                    const lx = xs[i], ly = ys[i], lz = zs[i];
                    const px = w[0] * lx + w[4] * ly + w[8] * lz + w[12];
                    const py = w[1] * lx + w[5] * ly + w[9] * lz + w[13];
                    const pz = w[2] * lx + w[6] * ly + w[10] * lz + w[14];
                    const cw = vp[3] * px + vp[7] * py + vp[11] * pz + vp[15];
                    if (cw <= R.near) return Infinity;
                    const sx = Math.floor(((vp[0] * px + vp[4] * py + vp[8] * pz + vp[12]) / cw * 0.5 + 0.5) * R.W);
                    const sy = Math.floor((1 - ((vp[1] * px + vp[5] * py + vp[9] * pz + vp[13]) / cw * 0.5 + 0.5)) * R.H);
                    const ddx = sx - R.cx, ddy = sy - R.cy;
                    const rPx = 2 * mx[i] * R.focalPx / cw;
                    if (ddx * ddx + ddy * ddy > rPx * rPx) return Infinity;
                    let qw = r0[i], qx = r1[i], qy = r2[i], qz = r3[i];
                    const qn = Math.hypot(qw, qx, qy, qz) || 1;
                    qw /= qn; qx /= qn; qy /= qn; qz /= qn;
                    const ex = ex3[i * 3], ey = ex3[i * 3 + 1], ez = ex3[i * 3 + 2];
                    const vx0 = R.o.x - px, vy0 = R.o.y - py, vz0 = R.o.z - pz;
                    const uxvX = qy * vz0 - qz * vy0, uxvY = qz * vx0 - qx * vz0, uxvZ = qx * vy0 - qy * vx0;
                    const uxuX = qy * uxvZ - qz * uxvY, uxuY = qz * uxvX - qx * uxvZ, uxuZ = qx * uxvY - qy * uxvX;
                    const oLx = (vx0 - 2 * qw * uxvX + 2 * uxuX) / ex;
                    const oLy = (vy0 - 2 * qw * uxvY + 2 * uxuY) / ey;
                    const oLz = (vz0 - 2 * qw * uxvZ + 2 * uxuZ) / ez;
                    const dx = R.d.x, dy = R.d.y, dz = R.d.z;
                    const dxvX = qy * dz - qz * dy, dxvY = qz * dx - qx * dz, dxvZ = qx * dy - qy * dx;
                    const dxuX = qy * dxvZ - qz * dxvY, dxuY = qz * dxvX - qx * dxvZ, dxuZ = qx * dxvY - qy * dxvX;
                    const dLx = (dx - 2 * qw * dxvX + 2 * dxuX) / ex;
                    const dLy = (dy - 2 * qw * dxvY + 2 * dxuY) / ey;
                    const dLz = (dz - 2 * qw * dxvZ + 2 * dxuZ) / ez;
                    const a = dLx * dLx + dLy * dLy + dLz * dLz;
                    if (!(a > 1e-20)) return Infinity;
                    const b = oLx * dLx + oLy * dLy + oLz * dLz;
                    const c = oLx * oLx + oLy * oLy + oLz * oLz - 4;
                    const disc = b * b - a * c;
                    if (disc < 0) return Infinity;
                    const sq = Math.sqrt(disc);
                    let t = (-b - sq) / a;
                    if (t < 0) t = (-b + sq) / a;
                    return t < 0 ? Infinity : t;
                }
            };
        });

        const probeAt = (cx, cy) => page.evaluate(async (cx, cy) => {
            const sc = window.scene;
            const P = window.__tp;
            const R = P.ray(cx, cy);
            const { W, H } = { W: R.W, H: R.H };

            // ① GPU id pass：该像素的前表面（真值）
            let gpuId = -1;
            try {
                sc.camera.pickPrep(P.splat, 'set');
                const pick = await sc.camera.pickRect(cx / W, cy / H, 1 / W, 1 / H);
                const v = Array.from(pick).find(x => x !== 0xFFFFFFFF && x >= 0 && x < P.n);
                if (v !== undefined) gpuId = v;
            } catch (e) { /* 忽略 */ }

            // ①b 点击周围 11×11 的**前表面 id 集合**（新实现就是拿它当候选）
            let frontIds = [];
            try {
                sc.camera.pickPrep(P.splat, 'set');
                const pick = await sc.camera.pickRect((cx - 5) / W, (cy - 5) / H, 11 / W, 11 / H);
                frontIds = Array.from(new Set(Array.from(pick).filter(v => v !== 0xFFFFFFFF && v >= 0 && v < P.n)));
            } catch (e) { /* 忽略 */ }

            // ② 最近 2σ 椭球命中（= 环模式单击会选的）
            let mathId = -1, bestT = Infinity, hits = 0;
            for (let i = 0; i < P.n; i++) {
                const t = P.tOf(i, R);
                if (!Number.isFinite(t)) continue;
                hits++;
                if (t < bestT) { bestT = t; mathId = i; }
            }

            // ②b 新逻辑：只在候选集合里判定（严格椭圆 → 足迹最贴近 → 都没有就回退全局）
            let candId = -1, candTier = 'none', candT = Infinity;
            let candBestT = Infinity, candRimId = -1, candRimRatio = Infinity;
            for (const i of frontIds) {
                const t = P.tOf(i, R);
                if (Number.isFinite(t) && t < candBestT) { candBestT = t; candId = i; }
                // 足迹贴近度
                const ratio = P.footprintRatio(i, R);
                if (ratio <= 1.25 && ratio < candRimRatio) { candRimRatio = ratio; candRimId = i; }
            }
            if (candId >= 0) { candTier = 'ellipse'; candT = candBestT; }
            else if (candRimId >= 0) { candTier = 'rim'; candId = candRimId; candT = Infinity; }
            else { candTier = 'global'; candId = mathId; candT = bestT; }

            const gpuT = gpuId >= 0 ? P.tOf(gpuId, R) : Infinity;
            // 真值 id 的 t 可能不是"命中"（它不在椭圆内也不算），退化用中心距离比较
            const centerDist = (i) => {
                if (i < 0) return Infinity;
                const w = R.world;
                const xs = P.data.getProp('x'), ys = P.data.getProp('y'), zs = P.data.getProp('z');
                const lx = xs[i], ly = ys[i], lz = zs[i];
                const px = w[0] * lx + w[4] * ly + w[8] * lz + w[12];
                const py = w[1] * lx + w[5] * ly + w[9] * lz + w[13];
                const pz = w[2] * lx + w[6] * ly + w[10] * lz + w[14];
                return Math.hypot(px - R.o.x, py - R.o.y, pz - R.o.z);
            };
            return {
                gpuId, gpuT, gpuCenterDist: centerDist(gpuId),
                mathId, mathT: bestT, mathCenterDist: centerDist(mathId), hits,
                candId, candTier, candT, candCenterDist: centerDist(candId),
                frontCount: frontIds.length,
                sameId: gpuId >= 0 && gpuId === mathId,
                candSameGpu: gpuId >= 0 && gpuId === candId
            };
        }, cx, cy);

        const pts = [];
        const vw = 1280, vh = 800;
        for (let i = 0; i < N; i++) {
            const a = (i / N) * Math.PI * 2;
            const r = 0.09 + 0.13 * ((i % 3) / 2);
            pts.push({ x: Math.round(vw * (0.56 + r * Math.cos(a))), y: Math.round(vh * (0.52 + r * 1.2 * Math.sin(a))) });
        }

        const fmt = (v) => (Number.isFinite(v) ? v.toFixed(4) : '∞');
        let same = 0, deeper = 0, newDeeper = 0, candSame = 0, total = 0;
        for (const p of pts) {
            const r = await probeAt(p.x, p.y);
            total++;
            if (r.sameId) same++;
            // 穿透：椭球命中的那个比 GPU 前表面的中心距还远 5% 以上
            const isDeeper = Number.isFinite(r.gpuCenterDist) && r.mathCenterDist > r.gpuCenterDist * 1.05;
            if (isDeeper) deeper++;
            if (Number.isFinite(r.gpuCenterDist) && r.candCenterDist > r.gpuCenterDist * 1.05) newDeeper++;
            if (r.candSameGpu) candSame++;
            const candDeeper = Number.isFinite(r.gpuCenterDist) && r.candCenterDist > r.gpuCenterDist * 1.05;
            console.log(`(${p.x},${p.y}) GPU 前表面 #${r.gpuId}(距 ${fmt(r.gpuCenterDist)}) | ` +
                `旧(全局) #${r.mathId}(距 ${fmt(r.mathCenterDist)}) | 新(${r.candTier}) #${r.candId}(距 ${fmt(r.candCenterDist)}) | ` +
                `候选 ${r.frontCount}${candDeeper ? '  ← 新逻辑仍更靠后' : ''}`);
        }

        console.log(`\nA. 旧逻辑(全局最近) == GPU 前表面: ${same}/${total}`);
        console.log(`B. 旧逻辑比 GPU 前表面更靠后（>5%）: ${deeper}/${total}`);
        console.log(`C. 新逻辑(候选内) 比 GPU 前表面更靠后（>5%）: ${newDeeper}/${total}`);
        console.log(`D. 新逻辑 == GPU 前表面: ${candSame}/${total}`);
        await page.close();
    } finally {
        await browser.close();
        cleanupOrphanBrowsers();
    }
})();
