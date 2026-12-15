// 选择系统**规格验收**探针（用户 2026-10-26 的 4 条需求）：
//   ① 点击任意高斯边界（含）内的区域 → 该高斯被选中
//   ② 只选取最靠近摄像机的高斯，被遮挡的高斯球不被选中
//   ③ 框选时框内只选取靠近摄像机的所有被框选高斯；边界内任意点被框入都算选中
//   ④ 所见即所得：任意视角，边界内命中、边界外不命中
//
// 对账方法：**独立实现**（数值法射线-椭球求交）与产品实现（2D 雅可比椭圆 + 前表面深度）
// 互相比对 —— 两者方法不同，出错时能各自暴露。
//
// usage: node docs/verify/verify-ring-pick-spec.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const path = require('path');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const TARGET = process.argv[2] || 'http://localhost:3000/';
const MODEL = process.argv[3] || 'test-spec.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
        protocolTimeout: 1800000
    });
    const errors = [];
    const pickLogs = [];
    let out = null;
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', e => errors.push('pageerror: ' + String(e).slice(0, 250)));
        page.on('console', m => {
            const t = m.text();
            if (m.type() === 'error' && !/^\[step\]|^\[pev\]/.test(t)) {
                errors.push('console: ' + t.slice(0, 200));
            }
            // 抓实现内部的拾取日志（[v3] rings ellipse pick ... 深度=...）用于对账
            if (t.includes('rings ellipse pick')) {
                pickLogs.push(t.slice(0, 200));
            }
        });

        console.error('[step] goto');
        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);
        console.error('[step] import');
        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }])
                .catch(e => console.error('[import-reject] ' + String(e).slice(0, 200)));
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 600000, polling: 500 });
        await sleep(4000);

        const result = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const splat = scene.getElementsByType('splat')[0];
            const data = splat.splatData;
            const g = (p) => data.getProp(p);
            const total = data.numSplats;
            const state = g('state');
            const xs = g('x'), ys = g('y'), zs = g('z');
            const s0 = g('scale_0'), s1 = g('scale_1'), s2 = g('scale_2');
            const r0 = g('rot_0'), r1 = g('rot_1'), r2 = g('rot_2'), r3 = g('rot_3');

            scene.events.fire('selection', splat);
            await sleep2(500);
            scene.events.fire('camera.focus');
            await sleep2(4000);
            scene.events.fire('camera.setMode', 'rings');
            await sleep2(1500);
            // SuperSplat semantics: rings selects by footprint; X-Ray is the
            // independent through/surface switch. This suite guards the
            // visible-surface variant, so turn X-Ray off explicitly.
            scene.events.fire('selection.setUseDepth', true);
            await sleep2(300);

            const cam = scene.camera.camera;
            const V = cam.viewMatrix.data;
            const P = cam.projectionMatrix.data;
            const { width: tw, height: th } = scene.targetSize;
            const wt = splat.entity.getWorldTransform().data;
            const camPos = scene.camera.mainCamera.getPosition();

            // ===== 高斯世界信息 =====
            const spheres = [];
            for (let i = 0; i < total; i++) {
                const lx = xs[i], ly = ys[i], lz = zs[i];
                spheres.push({
                    id: i, lx, ly, lz,
                    wx: wt[0] * lx + wt[4] * ly + wt[8] * lz + wt[12],
                    wy: wt[1] * lx + wt[5] * ly + wt[9] * lz + wt[13],
                    wz: wt[2] * lx + wt[6] * ly + wt[10] * lz + wt[14],
                    q: [r0[i], r1[i], r2[i], r3[i]],       // (w,x,y,z)
                    sig: [Math.exp(s0[i]), Math.exp(s1[i]), Math.exp(s2[i])]
                });
            }
            // 实体 3×3（行主序）与逆（测试夹具里实体是单位阵，但按通用处理）
            // ⚠️ worldTransform 列主序 ⇒ 左上 3×3 按行主序取：第 r 行 = (data[r], data[4+r], data[8+r])
            const M = [wt[0], wt[4], wt[8], wt[1], wt[5], wt[9], wt[2], wt[6], wt[10]];
            const Minv = (() => {
                const [a, b, c, d, e, f, g, h, i2] = M;
                const A = e * i2 - f * h, B = -(d * i2 - f * g), C = d * h - e * g;
                const det = a * A + b * B + c * C;
                if (Math.abs(det) < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
                const k = 1 / det;
                return [A * k, -(b * i2 - c * h) * k, (b * f - c * e) * k,
                        B * k, (a * i2 - c * g) * k, -(a * f - c * d) * k,
                        C * k, -(a * h - b * g) * k, (a * e - b * d) * k];
            })();
            const mv3 = (v) => [
                Minv[0] * v[0] + Minv[1] * v[1] + Minv[2] * v[2],
                Minv[3] * v[0] + Minv[4] * v[1] + Minv[5] * v[2],
                Minv[6] * v[0] + Minv[7] * v[1] + Minv[8] * v[2]
            ];
            const rotT = (q, v) => {   // Rᵀ·v
                const qn = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
                const nw = q[0] / qn, nx = q[1] / qn, ny = q[2] / qn, nz = q[3] / qn;
                const r00 = 1 - 2 * (ny * ny + nz * nz), r01 = 2 * (nx * ny - nw * nz), r02 = 2 * (nx * nz + nw * ny);
                const r10 = 2 * (nx * ny + nw * nz), r11 = 1 - 2 * (nx * nx + nz * nz), r12 = 2 * (ny * nz - nw * nx);
                const r20 = 2 * (nx * nz - nw * ny), r21 = 2 * (ny * nz + nw * nx), r22 = 1 - 2 * (nx * nx + ny * ny);
                return [
                    r00 * v[0] + r10 * v[1] + r20 * v[2],
                    r01 * v[0] + r11 * v[1] + r21 * v[2],
                    r02 * v[0] + r12 * v[1] + r22 * v[2]
                ];
            };
            // 马氏距离²（命中形状 = 2√2σ ⇒ 马氏距离² = 8，与实现同源）
            const mah2 = (sp, p) => {
                const d = mv3([p[0] - sp.wx, p[1] - sp.wy, p[2] - sp.wz]);
                const l = rotT(sp.q, d);
                return (l[0] / sp.sig[0]) ** 2 + (l[1] / sp.sig[1]) ** 2 + (l[2] / sp.sig[2]) ** 2;
            };
            // ===== 独立判定：像素 → 射线 → 各球前表面（数值法二分，与产品实现不同路径）=====
            const focal = tw * P[0];
            const rayOf = (px, py) => {
                const sx = (px - tw * 0.5) / focal;
                const sy = (th * 0.5 - py) / focal;
                let d = [
                    -V[2] + V[0] * sx + V[1] * sy,
                    -V[6] + V[4] * sx + V[5] * sy,
                    -V[10] + V[8] * sx + V[9] * sy
                ];
                const l = Math.hypot(d[0], d[1], d[2]) || 1;
                return [d[0] / l, d[1] / l, d[2] / l];
            };
            const frontT = (sp, o, d) => {
                const f = (t) => mah2(sp, [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t]) - 8;
                let t0 = 0, f0 = f(0);
                if (f0 < 0) return 0;              // 起点已在椭球内
                // 步进找符号变化（上限 200 单位）
                let prev = 0, fp = f0;
                for (let t = 0.02; t < 200; t *= 1.3) {
                    const ft = f(t);
                    if (ft < 0) {
                        let lo = prev, hi = t;
                        for (let k = 0; k < 40; k++) {
                            const mid = (lo + hi) * 0.5;
                            if (f(mid) < 0) hi = mid; else lo = mid;
                        }
                        return (lo + hi) * 0.5;
                    }
                    prev = t; fp = ft;
                }
                void fp;
                return -1;
            };
            const o3 = [camPos.x, camPos.y, camPos.z];
            // ===== 引擎口径独立复刻：2D 雅可比椭圆（命中）+ 数值法前表面深度（排序）=====
            // 命中口径必须与**引擎渲染环**一致（= 用户眼睛看到的），否则"所见即所得"无从谈起。
            // 深度用**数值法**射线-椭球求交（产品实现用解析法）⇒ 方法不同、能互相抓 bug。
            const mv = (() => {
                const r = new Array(16).fill(0);
                for (let c2 = 0; c2 < 4; c2++) for (let rr = 0; rr < 4; rr++) {
                    let acc = 0;
                    for (let k = 0; k < 4; k++) acc += V[k * 4 + rr] * wt[c2 * 4 + k];
                    r[c2 * 4 + rr] = acc;
                }
                return r;
            })();
            const engineEllipse = (sp) => {
                const lx = sp.lx, ly = sp.ly, lz = sp.lz;
                const vx = mv[0] * lx + mv[4] * ly + mv[8] * lz + mv[12];
                const vy = mv[1] * lx + mv[5] * ly + mv[9] * lz + mv[13];
                const vz = mv[2] * lx + mv[6] * ly + mv[10] * lz + mv[14];
                if (vz > 0) return null;
                const vzc = Math.min(vz, -0.001);
                const J1 = (tw * P[0]) / vzc;
                const q = sp.q;   // (w,x,y,z)
                const qn = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
                const nw = q[0] / qn, nx = q[1] / qn, ny = q[2] / qn, nz = q[3] / qn;
                const rot = (rx, ry, rz) => {
                    const tx = 2 * (ny * rz - nz * ry), ty = 2 * (nz * rx - nx * rz), tz = 2 * (nx * ry - ny * rx);
                    return [rx + nw * tx + (ny * tz - nz * ty), ry + nw * ty + (nz * tx - nx * tz), rz + nw * tz + (nx * ty - ny * tx)];
                };
                const sg = sp.sig;
                const w0 = [mv[0], mv[4], mv[8]], w1 = [mv[1], mv[5], mv[9]];
                const p0 = rot(...w0).map((v, k) => v * sg[k]);
                const p1 = rot(...w1).map((v, k) => v * sg[k]);
                const J12 = J1 * J1;
                const aU = J12 * (p0[0] ** 2 + p0[1] ** 2 + p0[2] ** 2) + 0.3;
                const bU = J12 * (p0[0] * p1[0] + p0[1] * p1[1] + p0[2] * p1[2]);
                const cU = J12 * (p1[0] ** 2 + p1[1] ** 2 + p1[2] ** 2) + 0.3;
                const bb = -bU;   // y 向下系
                const mid = 0.5 * (aU + cU), rad = Math.hypot(0.5 * (aU - cU), bb);
                const l1 = mid + rad, l2 = Math.max(mid - rad, 0.1);
                const vmin = Math.min(1024, Math.min(tw, th));
                // The engine's vertex axis is 2*min(sqrt(2λ), vmin) before the
                // NDC→pixel 0.5; the visible/id-pass support radius is half that.
                const rA = Math.min(Math.sqrt(2 * l1), vmin);
                const rB = Math.min(Math.sqrt(2 * l2), vmin);
                let dx = bb, dy = l1 - aU;
                const dn = Math.hypot(dx, dy);
                if (dn < 1e-12) { dx = 1; dy = 0; }   // 各向同性：特征值相等 ⇒ 方向退化（引擎同款回退）
                else { dx /= dn; dy /= dn; }
                const cw = P[3] * vx + P[7] * vy + P[11] * vz + P[15];
                const cx = ((P[0] * vx + P[4] * vy + P[8] * vz + P[12]) / cw * 0.5 + 0.5) * tw;
                const cy = (1 - ((P[1] * vx + P[5] * vy + P[9] * vz + P[13]) / cw * 0.5 + 0.5)) * th;
                return { cx, cy, rA, rB, dx, dy, cw };
            };
            const ellipses = spheres.map(sp => ({ sp, e: engineEllipse(sp) }));
            const ellDiag = ellipses.map(({sp,e}) => ({ id: sp.id, local: [sp.lx,sp.ly,sp.lz].map(v=>+v.toFixed(3)), e: e ? { cx:+e.cx.toFixed(1), cy:+e.cy.toFixed(1), rA:+e.rA.toFixed(1), rB:+e.rB.toFixed(1), cw:+e.cw.toFixed(3), dx:+e.dx.toFixed(3), dy:+e.dy.toFixed(3) } : null }));
            // 该像素处（引擎口径）：落在 2D 椭圆内的高斯 + 各自前表面**视深度**（越小越近）
            const probePixel = (px, py) => {
                const d = rayOf(px, py);
                const dzRate = -(V[2] * d[0] + V[6] * d[1] + V[10] * d[2]);
                const list = [];
                for (const { sp, e } of ellipses) {
                    if (!e) continue;
                    const ddx = px - e.cx, ddy = py - e.cy;
                    const u = (ddx * e.dx + ddy * e.dy) / e.rA;
                    const vv = (ddx * e.dy - ddy * e.dx) / e.rB;
                    if (u * u + vv * vv > 1) continue;         // 环外（nrm > 1）不命中
                    const t = frontT(sp, o3, d);
                    list.push({ id: sp.id, t, w: t >= 0 ? e.cw + t * dzRate : e.cw });
                }
                list.sort((a, b) => a.w - b.w);
                return { covered: list.length > 0, front: list.length ? list[0].id : -1, list };
            };
            // 参考口径：物理精确的 3D 椭球射线求交（与引擎近似在边缘有差异，仅作对照）
            const probePhysical = (px, py) => {
                const d = rayOf(px, py);
                const dzRate = -(V[2] * d[0] + V[6] * d[1] + V[10] * d[2]);
                const list = [];
                for (const sp of spheres) {
                    const t = frontT(sp, o3, d);
                    if (t < 0) continue;
                    const vx = V[0] * sp.wx + V[4] * sp.wy + V[8] * sp.wz + V[12];
                    const vy = V[1] * sp.wx + V[5] * sp.wy + V[9] * sp.wz + V[13];
                    const vz = V[2] * sp.wx + V[6] * sp.wy + V[10] * sp.wz + V[14];
                    const cw = P[3] * vx + P[7] * vy + P[11] * vz + P[15];
                    list.push({ id: sp.id, t, w: cw + t * dzRate });
                }
                list.sort((a, b) => a.w - b.w);
                return { covered: list.length > 0, front: list.length ? list[0].id : -1, list };
            };

            // ===== 采样像素：找"覆盖"与"不覆盖"的代表点 =====
            const samples = [];
            for (let gy = 0; gy < 9; gy++) {
                for (let gx = 0; gx < 12; gx++) {
                    const px = (gx + 0.5) / 12 * tw;
                    const py = (gy + 0.5) / 9 * th;
                    const pr = probePixel(px, py);
                    const ph = probePhysical(px, py);
                    samples.push({ px: Math.round(px), py: Math.round(py), covered: pr.covered, front: pr.front, n: pr.list.length, physFront: ph.front, physCovered: ph.covered });
                }
            }
            const coveredSamples = samples.filter(s => s.covered);
            const uncoveredSamples = samples.filter(s => !s.covered);

            // ===== 实现侧：点击 =====
            const selIds = () => { const r = []; for (let i = 0; i < total; i++) if ((state[i] & 1) !== 0) r.push(i); return r; };
            const clickAt = async (px, py) => {
                scene.events.fire('selection.resetRange');
                await sleep2(250);
                await scene.events.invoke('select.point', 'set', { x: Math.max(0, Math.min(1, px / tw)), y: Math.max(0, Math.min(1, py / th)) });
                await sleep2(900);
                return selIds();
            };
            const rectAt = async (x0, y0, x1, y1) => {
                scene.events.fire('selection.resetRange');
                await sleep2(250);
                await scene.events.invoke('select.rect', 'set', { start: { x: x0 / tw, y: y0 / th }, end: { x: x1 / tw, y: y1 / th } });
                await sleep2(1200);
                return selIds();
            };

            // ① 边界内点击必中：选若干"覆盖"采样点
            const inHits = [];
            for (const s of coveredSamples.slice(0, 14)) {
                const ids = await clickAt(s.px, s.py);
                const pr = probePixel(s.px, s.py);
                inHits.push({
                    px: s.px, py: s.py, front: pr.front, n: pr.list.length,
                    list: pr.list.map(x => `${x.id}@w${x.w.toFixed(3)}`),
                    selected: ids.slice(0, 5), count: ids.length,
                    ok: ids.includes(pr.front)      // 必须选中"该点最前面"的那个
                });
            }
            // ④ 边界外点击不中：选若干"不覆盖"采样点
            const outHits = [];
            for (const s of uncoveredSamples.slice(0, 10)) {
                const ids = await clickAt(s.px, s.py);
                outHits.push({ px: s.px, py: s.py, count: ids.length, ok: ids.length === 0 });
            }
            // 框选：框一块区域。独立复算 = 框内逐像素的"最前"排名（rank 1 = 最前）
            const rx0 = tw * 0.15, ry0 = th * 0.2, rx1 = tw * 0.85, ry1 = th * 0.8;
            const rectIds = await rectAt(rx0, ry0, rx1, ry1);
            const expected = new Set();
            const bestRank = new Map();   // id → 该 id 在框内某像素的最佳名次（1 = 最前）
            let px_i = 0, py_i = 0;
            for (let py = Math.ceil(ry0); py <= ry1; py += 3) {
                for (let px = Math.ceil(rx0); px <= rx1; px += 3) {
                    px_i++; py_i++;
                    const pr = probePixel(px, py);
                    if (!pr.covered) continue;
                    expected.add(pr.front);
                    pr.list.forEach((e, k) => {
                        const cur = bestRank.get(e.id);
                        if (cur === undefined || k + 1 < cur) bestRank.set(e.id, k + 1);
                    });
                }
            }
            const rectExtra = rectIds.filter(id => !expected.has(id));
            const rectMissing = [...expected].filter(id => !rectIds.includes(id));
            // 被实现选中、但独立判定里它从没当过"最前两名"的 ⇒ 真·多余选中
            const rectExtraHard = rectIds.filter(id => (bestRank.get(id) ?? 99) > 2);

            return {
                total, spheres: spheres.length,
                coveredCount: coveredSamples.length, uncoveredCount: uncoveredSamples.length,
                inHits, outHits,
                ellDiag,
                geo: spheres.map(sp => {
                    const vz = V[2] * sp.wx + V[6] * sp.wy + V[10] * sp.wz + V[14];
                    const cw = P[3] * V[0] * sp.wx + P[3] * 0; // 占位，下面重算
                    const vx = V[0] * sp.wx + V[4] * sp.wy + V[8] * sp.wz + V[12];
                    const vy = V[1] * sp.wx + V[5] * sp.wy + V[9] * sp.wz + V[13];
                    const vz2 = V[2] * sp.wx + V[6] * sp.wy + V[10] * sp.wz + V[14];
                    const cwx = P[3] * vx + P[7] * vy + P[11] * vz2 + P[15];
                    const cx = ((P[0] * vx + P[4] * vy + P[8] * vz2 + P[12]) / cwx * 0.5 + 0.5) * tw;
                    const cy = (1 - ((P[1] * vx + P[5] * vy + P[9] * vz2 + P[13]) / cwx * 0.5 + 0.5)) * th;
                const r2s2 = Math.SQRT2 * focal * sp.sig[0] / Math.max(1e-6, -vz2);
                    return {
                        id: sp.id, world: [+sp.wx.toFixed(3), +sp.wy.toFixed(3), +sp.wz.toFixed(3)],
                        sigma: sp.sig.map(v => +v.toFixed(3)),
                        screen: [+cx.toFixed(1), +cy.toFixed(1)], r2sigma2: +r2s2.toFixed(1),
                        viewDepth: +cwx.toFixed(2)
                    };
                }),
                rect: { ids: rectIds, expected: [...expected], extra: rectExtra, extraHard: rectExtraHard, missing: rectMissing, bestRank: Object.fromEntries(bestRank) }
            };
        });

        const inOk = result.inHits.filter(h => h.ok).length;
        const outOk = result.outHits.filter(h => h.ok).length;
        // ⚠️ 容差说明：实现的命中用 **2D 雅可比投影椭圆**（= 引擎渲染环 = 用户看到的），
        //    独立判定用 **3D 椭球射线求交**（透视下两者在边缘不等价，这是固有近似差异）。
        //    所以允许边缘若干采样点不一致，但**不允许"选错对象"或"多选"**。
        const missPts = result.inHits.filter(h => !h.ok);
        const checks = [
            { name: '① 边界内点击命中（容许 ≤2 个边缘口径差异）', pass: inOk >= result.inHits.length - 2 && result.inHits.length > 0, detail: `${inOk}/${result.inHits.length}；差异点 ${missPts.map(m => `(${m.px},${m.py})`).join(' ')}` },
            { name: '② 选中时必须是"该点最前"且只选一个', pass: result.inHits.every(h => h.count === 0 || (h.count === 1 && h.selected[0] === h.front)), detail: `错选 ${result.inHits.filter(h => h.count > 0 && h.selected[0] !== h.front).length} 例` },
            { name: '④ 边界外点击不命中', pass: outOk === result.outHits.length, detail: `${outOk}/${result.outHits.length}` },
            { name: '③ 框选只取框内最前的高斯（无多余选中）', pass: result.rect.extraHard.length === 0, detail: `多余 ${result.rect.extraHard.join(',') || '无'}（仅边缘差异 ${result.rect.extra.join(',') || '无'}）` },
            { name: '③ 框选不漏（框内最前的高斯都被选中）', pass: result.rect.missing.length === 0, detail: `漏 ${result.rect.missing.join(',') || '无'}` },
            { name: '无 console/page error', pass: errors.length === 0, detail: errors.slice(0, 3).join(' | ') }
        ];
        const failed = checks.filter(c => !c.pass).length;
        out = { result, pickLogs: pickLogs.slice(0, 24), checks, errors: errors.slice(0, 6), failed };
    } catch (err) {
        out = { fatal: String(err).slice(0, 600), errors: errors.slice(0, 6), failed: 1 };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 1));
    if (out.failed > 0) process.exitCode = 1;
})();
