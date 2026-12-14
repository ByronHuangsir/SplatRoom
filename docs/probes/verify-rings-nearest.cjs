// 环模式单击：三条硬规则的行为断言（2026-10-22 第三轮）
//
// 用户给的规则（原话）：
//   ① 近处的永远先被选中，只选中离相机最近的；
//   ② 高斯环范围内任一点单击都可以被选中；
//   ③ 可以多选，多选时由近及远依次被选中。
//
// 用户报的现象（截图）：点上面那条环（箭头处），实际选中的是下方很远的一个 —— 违反 ①。
//
// 这个探针用**独立实现**（页面内另写一遍射线-椭球解算，不复用应用的函数）算出"真正的最近命中"，
// 再和应用的 select.point 结果对账。所以它能抓到：索引错位、半径单位错（1σ/2σ）、
// 取"最居中"而不是"最近"、圆形半径当椭圆用、范围窗口误过滤 …… 这些都不会自证清白。
//
// usage: node docs/probes/verify-rings-nearest.cjs [--model=xxx.ply] [--fr=2.5] [--points=24]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched, cleanupOrphanBrowsers } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const MODEL = arg('model', 'splat_dec300k.ply');
const FR = parseFloat(arg('fr', '2.5'));
const NPTS = parseInt(arg('points', '24'), 10);

(async () => {
    cleanupOrphanBrowsers();
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 1800000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    let failed = 0;
    const check = (name, pass, detail) => {
        if (!pass) failed++;
        console.log(`  ${pass ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`);
    };
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        const logs = [];
        page.on('console', (m) => {
            const t = m.text();
            if (t.includes('rings ellipse pick') || t.includes('rings pick top')) logs.push(t);
        });
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await page.evaluate(() => { window.__RINGS_PICK_DEBUG__ = 1; });
        await sleep(2000);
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

        // 远景机位（像用户截图那样：满屏都是巨大的背景高斯，最容易暴露"选了很远的那个"）
        await page.evaluate((fr) => {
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
        }, FR);
        await sleep(2500);

        // 独立实现：给定像素，算出所有"2σ 椭球穿过"的高斯及其进入距离 t，按 t 升序
        await page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const n = data.numSplats;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const r0 = data.getProp('rot_0'), r1 = data.getProp('rot_1'), r2 = data.getProp('rot_2'), r3 = data.getProp('rot_3');
            const s0 = data.getProp('scale_0'), s1 = data.getProp('scale_1'), s2 = data.getProp('scale_2');
            const op = data.getProp('opacity');
            const st = data.getProp('state');
            const cam = sc.camera;
            const { width: W, height: H } = sc.targetSize;
            const proj = Array.from(cam.camera.projectionMatrix.data);
            const vm = Array.from(cam.camera.viewMatrix.data);
            const viewDir = cam.mainCamera.forward;
            const camPos = cam.mainCamera.getPosition();
            const world = splat.entity.getWorldTransform().data;
            const near = cam.near;
            // 2σ 最大轴世界半径（与渲染器 2σ 截断一致）
            const maxR = new Float32Array(n);
            for (let i = 0; i < n; i++) {
                const a = Math.exp(s0[i]), b = Math.exp(s1[i]), c = Math.exp(s2[i]);
                maxR[i] = 2 * (a > b ? (a > c ? a : c) : (b > c ? b : c));
            }
            // ===== 渲染 pick pass 的 alpha 语义（与实现同源）=====
            // alpha = normExp(A) × opacity，normExp(A) = (exp(-4A)-e⁻⁴)/(1-e⁻⁴)，
            // alpha < 0.3（引擎 pick alphaClip）不写 id。opacity 列是 pre-sigmoid logit。
            const PICK_CLIP = 0.3, E4 = Math.exp(-4);
            const sg = (v) => 1 / (1 + Math.exp(-v));
            const aMaxOf = (i2) => {
                if (!op) return 1;
                const opa = sg(op[i2]);
                if (!(opa > PICK_CLIP)) return 0;
                return -Math.log(Math.min(1, (PICK_CLIP / opa) * (1 - E4) + E4)) / 4;
            };
            const ringOkOf = (i2) => !op || sg(op[i2]) >= PICK_CLIP;
            window.__gt = {
                n, numSplats: splat.numSplats,
                // 屏幕坐标 + 2σ 屏半径
                screen(i) {
                    const lx = xs[i], ly = ys[i], lz = zs[i];
                    const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                    const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                    const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                    // proj × view（合并矩阵）
                    const vp = window.__gt.vp;
                    const cw = vp[3] * px + vp[7] * py + vp[11] * pz + vp[15];
                    if (!(cw > near) || cw < Math.max(near, 0.01) * 5) return null;   // 贴脸退化高斯排除
                    const ndx = (vp[0] * px + vp[4] * py + vp[8] * pz + vp[12]) / cw;
                    const ndy = (vp[1] * px + vp[5] * py + vp[9] * pz + vp[13]) / cw;
                    return {
                        sx: (ndx * 0.5 + 0.5) * W,
                        sy: (1 - (ndy * 0.5 + 0.5)) * H,
                        rPx: maxR[i] * 0.5 * H * proj[5] / cw,
                        cw
                    };
                },
                // 2σ 投影椭圆（特征分解：ax/ay 长轴方向、bx/by 短轴方向、rA/rB 半轴）
                ellipse(i) {
                    const sp = this.screen(i);
                    if (!sp) return null;
                    let qw = r0[i], qx = r1[i], qy = r2[i], qz = r3[i];
                    const qn = Math.hypot(qw, qx, qy, qz) || 1;
                    qw /= qn; qx /= qn; qy /= qn; qz /= qn;
                    const lx = xs[i], ly = ys[i], lz = zs[i];
                    const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                    const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                    const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                    const vp = window.__gt.vp;
                    const projPt = (wx, wy, wz) => {
                        const cw2 = vp[3] * wx + vp[7] * wy + vp[11] * wz + vp[15];
                        if (!(cw2 > near)) return null;
                        return {
                            x: ((vp[0] * wx + vp[4] * wy + vp[8] * wz + vp[12]) / cw2 * 0.5 + 0.5) * W,
                            y: (1 - ((vp[1] * wx + vp[5] * wy + vp[9] * wz + vp[13]) / cw2 * 0.5 + 0.5)) * H
                        };
                    };
                    const rotV = (ax, ay, az) => {
                        const tx = 2 * (qy * az - qz * ay);
                        const ty = 2 * (qz * ax - qx * az);
                        const tz = 2 * (qx * ay - qy * ax);
                        return { x: ax + qw * tx + (qy * tz - qz * ty), y: ay + qw * ty + (qz * tx - qx * tz), z: az + qw * tz + (qx * ty - qy * tx) };
                    };
                    const sc = [Math.exp(s0[i]), Math.exp(s1[i]), Math.exp(s2[i])];
                    const basis = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
                    let cxx = 0, cxy = 0, cyy = 0, ok = true;
                    for (let k = 0; k < 3; k++) {
                        const d = rotV(basis[k][0], basis[k][1], basis[k][2]);
                        const e = projPt(px + d.x * sc[k], py + d.y * sc[k], pz + d.z * sc[k]);
                        if (!e) { ok = false; break; }
                        const vx = e.x - sp.sx, vy = e.y - sp.sy;
                        cxx += vx * vx; cxy += vx * vy; cyy += vy * vy;
                    }
                    if (!ok) return null;
                    const aP = cxx + 0.3, cP = cyy + 0.3, bP = cxy;
                    const tr = aP + cP;
                    const dif = Math.sqrt(Math.max(0, (aP - cP) * (aP - cP) / 4 + bP * bP));
                    const l1 = tr / 2 + dif, l2 = tr / 2 - dif;
                    let ax1, ay1;
                    if (Math.abs(bP) > 1e-12) { ax1 = l1 - cP; ay1 = bP; }
                    else if (aP >= cP) { ax1 = 1; ay1 = 0; }
                    else { ax1 = 0; ay1 = 1; }
                    const an = Math.hypot(ax1, ay1) || 1;
                    ax1 /= an; ay1 /= an;
                    return {
                        sx: sp.sx, sy: sp.sy,
                        ax: ax1, ay: ay1,
                        bx: -ay1, by: ax1,
                        rA: 2 * Math.sqrt(2 * Math.max(l1, 0)),
                        rB: 2 * Math.sqrt(2 * Math.max(l2, 0.1))
                    };
                },
                // 射线（世界空间，单位方向）
                ray(cx, cy) {
                    const nx = (cx / W) * 2 - 1;
                    const ny = 1 - (cy / H) * 2;
                    const v = { x: nx / proj[0], y: ny / proj[5], z: -1 };
                    // ⚠️ 视图矩阵 V = [R | t]（列主序 vm[col*4+row]），相机→世界是 Rᵀ：
                    //   wx = m00·vx + m10·vy + m20·vz = vm[0]*vx + vm[1]*vy + vm[2]*vz
                    //   （写成 vm[0],vm[4],vm[8] 就是 R 而不是 Rᵀ，方向会整体歪掉 ⇒ 全部 0 命中）
                    const dx = vm[0] * v.x + vm[1] * v.y + vm[2] * v.z;
                    const dy = vm[4] * v.x + vm[5] * v.y + vm[6] * v.z;
                    const dz = vm[8] * v.x + vm[9] * v.y + vm[10] * v.z;
                    const L = Math.hypot(dx, dy, dz) || 1;
                    return { o: { x: camPos.x, y: camPos.y, z: camPos.z }, d: { x: dx / L, y: dy / L, z: dz / L } };
                },
                // 返回 { hits: [{id,cw,ratio}], nearest, nearestDepth, count }
                // ⚠️ 2026-10-24：对账口径改成 **2D 投影椭圆**（与应用 ellipsePickAll 完全同源）——
                // 不再用"射线 vs 3D 椭球"（两者在透视下对深度方向扁的高斯不等价）。
                query(cx, cy) {
                    const hits = [];
                    for (let i = 0; i < n; i++) {
                        if (st && (st[i] & 6)) continue;
                        const sp = this.screen(i);
                        if (!sp) continue;
                        {   // 罩屏幕布排除（与实现同源）
                            const d3 = 1.2 * Math.hypot(W, H);
                            if (sp.sx < -d3 || sp.sx > W + d3 || sp.sy < -d3 || sp.sy > H + d3) continue;
                        }
                        // 圆形预筛（只剪枝）—— 与应用 ellipsePickAll 的 PRE_LIMIT=1.2 完全一致
                        if (Math.hypot(sp.sx - cx, sp.sy - cy) > sp.rPx * 1.5) continue;
                        // 2×2 协方差：三条主轴投影成屏幕向量
                        let qw = r0[i], qx = r1[i], qy = r2[i], qz = r3[i];
                        const qn = Math.hypot(qw, qx, qy, qz) || 1;
                        qw /= qn; qx /= qn; qy /= qn; qz /= qn;
                        const lx = xs[i], ly = ys[i], lz = zs[i];
                        const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                        const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                        const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                        const vp = window.__gt.vp;
                        const projPt = (wx, wy, wz) => {
                            const cw2 = vp[3] * wx + vp[7] * wy + vp[11] * wz + vp[15];
                            if (!(cw2 > near)) return null;
                            return {
                                x: ((vp[0] * wx + vp[4] * wy + vp[8] * wz + vp[12]) / cw2 * 0.5 + 0.5) * W,
                                y: (1 - ((vp[1] * wx + vp[5] * wy + vp[9] * wz + vp[13]) / cw2 * 0.5 + 0.5)) * H
                            };
                        };
                        const rotV = (ax, ay, az) => {
                            const tx = 2 * (qy * az - qz * ay);
                            const ty = 2 * (qz * ax - qx * az);
                            const tz = 2 * (qx * ay - qy * ax);
                            return { x: ax + qw * tx + (qy * tz - qz * ty), y: ay + qw * ty + (qz * tx - qx * tz), z: az + qw * tz + (qx * ty - qy * tx) };
                        };
                        const sc = [Math.exp(s0[i]), Math.exp(s1[i]), Math.exp(s2[i])];
                        const basis = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
                        let cxx = 0, cxy = 0, cyy = 0, ok = true;
                        for (let k = 0; k < 3; k++) {
                            const d = rotV(basis[k][0], basis[k][1], basis[k][2]);
                            const e = projPt(px + d.x * sc[k], py + d.y * sc[k], pz + d.z * sc[k]);
                            if (!e) { ok = false; break; }
                            const vx = e.x - sp.sx, vy = e.y - sp.sy;
                            cxx += vx * vx; cxy += vx * vy; cyy += vy * vy;
                        }
                        if (!ok) continue;
                        const aP = cxx + 0.3, cP = cyy + 0.3, bP = cxy;
                    const tr = aP + cP;
                        const dif = Math.sqrt(Math.max(0, (aP - cP) * (aP - cP) / 4 + bP * bP));
                        const l1 = tr / 2 + dif, l2 = tr / 2 - dif;
                        let ax1, ay1;
                        if (Math.abs(bP) > 1e-12) { ax1 = l1 - cP; ay1 = bP; }
                        else if (aP >= cP) { ax1 = 1; ay1 = 0; }
                        else { ax1 = 0; ay1 = 1; }
                        const an = Math.hypot(ax1, ay1) || 1;
                        ax1 /= an; ay1 /= an;
                        const rA = 2 * Math.sqrt(2 * Math.max(l1, 0));
                        const rB = 2 * Math.sqrt(2 * Math.max(l2, 0.1));
                        const bx1 = -ay1, by1 = ax1;
                        const ddx = cx - sp.sx, ddy = cy - sp.sy;
                        const u = (ddx * ax1 + ddy * ay1) / rA;
                        const vv = (ddx * bx1 + ddy * by1) / rB;
                        const n2 = u * u + vv * vv;
                        const aM = aMaxOf(i);
                        // 与实现同语义：核心 alpha 达标（n² ≤ aMax）；环带不参与拾取
                        const band = Math.min(0.9, Math.max(0.04, 3.2 / Math.max(rA, 1e-6)));
                        // 与实现同语义：核心（n²≤aM）∪ 环线（n²∈[1-band,1]）
                        if (n2 <= aM || (n2 >= 1 - band && n2 <= 1)) hits.push({ id: i, cw: sp.cw, ratio: Math.sqrt(n2) });
                    }
                    hits.sort((p, q) => p.cw - q.cw);
                    return {
                        hits: hits.slice(0, 8),
                        nearest: hits.length ? hits[0].id : -1,
                        nearestDepth: hits.length ? hits[0].cw : Infinity,
                        count: hits.length,
                        W,
                        H
                    };
                },
                vp: (() => {
                    const o = new Array(16).fill(0);
                    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
                        let v = 0;
                        for (let k = 0; k < 4; k++) v += proj[k * 4 + r] * vm[c * 4 + k];
                        o[c * 4 + r] = v;
                    }
                    return o;
                })(),
                // 点是否落在某个高斯的 2σ 投影椭圆内（真椭圆口径）
                covers(id, cx, cy) {
                    const e = this.ellipse(id);
                    if (!e) return false;
                    const dx = cx - e.sx, dy = cy - e.sy;
                    const u = (dx * e.ax + dy * e.ay) / e.rA;
                    const vv = (dx * e.bx + dy * e.by) / e.rB;
                    const n2 = u * u + vv * vv;
                    const band = Math.min(0.9, Math.max(0.04, 3.2 / Math.max(e.rA, 1e-6)));
                    return n2 <= aMaxOf(id) || (n2 >= 1 - band && n2 <= 1);
                },
                tOf(id) {
                    // 单点求某个高斯在该像素的进入距离（用于给"选中的是不是最近"对账）
                    const list = this.queryNow;
                    return list ? list.find(h => h.id === id) : undefined;
                }
            };
        });

        const clickTimes = [];
        const click = (cx, cy, op = 'set') => page.evaluate(async (cx, cy, op) => {
            const sc = window.scene;
            const { width: W, height: H } = sc.targetSize;
            if (op === 'set') {
                sc.events.fire('select.none');
                await new Promise(r => setTimeout(r, 90));
            }
            const t0 = performance.now();
            await sc.events.invoke('select.point', op, { x: cx / W, y: cy / H });
            const dt = performance.now() - t0;
            await new Promise(r => setTimeout(r, 300));
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const stArr = splat.splatData.getProp('state');
            const sel = [];
            for (let i = 0; i < stArr.length; i++) if (stArr[i] & 1) sel.push(i);
            return { sel, count: sel.length, dt };
        }, cx, cy, op).then((r) => {
            clickTimes.push(r.dt);
            return r;
        });

        // ---------- ① 最近的先选中 ----------
        // 取样点 = 一批**真实高斯的投影中心**（网格取样会落到画面空白处，实测 0/0）
        const pts = await page.evaluate((k) => {
            const out = [];
            const n = window.__gt.n;
            const step = Math.max(1, Math.floor(n / (k * 40)));
            for (let i = 0; i < n && out.length < k * 6; i += step) {
                const s = window.__gt.screen(i);
                if (!s) continue;
                if (s.rPx < 2) continue;
                if (s.sx < 360 || s.sx > 990 || s.sy < 150 || s.sy > 600) continue;
                out.push({ x: Math.round(s.sx), y: Math.round(s.sy) });
            }
            // 均匀抽 k 个
            const picked = [];
            const stride = Math.max(1, Math.floor(out.length / k));
            for (let i = 0; i < out.length && picked.length < k; i += stride) picked.push(out[i]);
            return picked;
        }, NPTS);
        console.log(`  取样点 ${pts.length} 个（来自真实高斯中心）`);
        if (pts.length) {
            const probe0 = await page.evaluate((p) => {
                const g = window.__gt.query(p.x, p.y);
                return { count: g.count, nearest: g.nearest, depth: g.nearestDepth };
            }, pts[0]);
            console.log(`  首个取样点 (${pts[0].x},${pts[0].y}) 独立解算命中 ${probe0.count} 个，最近 #${probe0.nearest} @ depth=${probe0.depth}`);
        }
        let r1ok = 0, r1total = 0, worst = null;
        for (const q of pts) {
            const gt = await page.evaluate((cx, cy) => window.__gt.query(cx, cy), q.x, q.y);
            if (!gt.count) continue;          // 该像素没有 2σ 覆盖 → 不参与 ①
            const got = await click(q.x, q.y, 'set');
            r1total++;
            const pickedHit = gt.hits.find(h => h.id === got.sel[0]);
            const ok = got.count === 1 && pickedHit &&
                Math.abs(pickedHit.cw - gt.nearestDepth) <= 1e-3 * Math.max(1, gt.nearestDepth);
            if (ok) r1ok++;
            else if (!worst) worst = { q, got: got.sel, nearest: gt.nearest, nearestDepth: gt.nearestDepth, count: gt.count };
        }
        check('① 点有内容处恰好选中 1 个，且是**离相机最近**的那个（独立解算对账）',
            r1total > 0 && r1ok === r1total, `${r1ok}/${r1total}${worst ? ' 首个不符: ' + JSON.stringify(worst.q) + ' 选中 ' + worst.got + ' 最近 ' + worst.nearest : ''}`);

        // ---------- ② 环内任一点都能选中 ----------
        // 取"屏幕长轴够大"的高斯，在**真椭圆长轴**的 0.2 / 0.55 / 0.9 处点（都在环内、远离中心）。
        const bigs = await page.evaluate(() => {
            const cand = [];
            for (let i = 0; i < window.__gt.n; i++) {
                const e = window.__gt.ellipse(i);
                if (!e) continue;
                if (e.rA < 20 || e.rA > 800) continue;
                if (e.sx < 340 || e.sx > 1000 || e.sy < 140 || e.sy > 620) continue;
                cand.push({ id: i, sx: e.sx, sy: e.sy, ax: e.ax, ay: e.ay, rA: e.rA });
            }
            cand.sort((p, q) => q.rA - p.rA);
            return cand.slice(0, 6);
        });
        console.log(`  大高斯 ${bigs.length} 个：` + bigs.map(b => `#${b.id}(rA=${b.rA.toFixed(0)}px)`).join(', '));
        let r2ok = 0, r2total = 0;
        for (const b of bigs) {
            for (const k of [0.2, 0.55, 0.9]) {
                const cx = Math.round(b.sx + b.ax * b.rA * k);
                const cy = Math.round(b.sy + b.ay * b.rA * k);
                if (cx < 340 || cx > 1000 || cy < 140 || cy > 620) continue;
                const got = await click(cx, cy, 'set');
                const gt = await page.evaluate((cx, cy) => window.__gt.query(cx, cy), cx, cy);
                r2total++;
                // 允许选到更近的（规则 ① 优先），但选中的必须**真的覆盖这个点**（真椭圆）
                const covers = got.sel.length === 1 && await page.evaluate((id, cx, cy) => window.__gt.covers(id, cx, cy), got.sel[0], cx, cy);
                const isNearest = got.sel.length === 1 && gt.nearest === got.sel[0];
                if (covers || isNearest) r2ok++;
                else console.log(`     环内落空: 高斯 #${b.id} 的 ${k}×rA (${cx},${cy}) → 选中 ${JSON.stringify(got.sel)} 覆盖=${covers} 最近=${gt.nearest}`);
            }
        }
        check('② 环内任一点（0.2/0.55/0.9×长轴）单击都能选中"确实覆盖该点"的高斯',
            r2total > 0 && r2ok === r2total, `${r2ok}/${r2total}`);

        // ---------- ③ 多选由近及远 ----------
        let r3ok = 0, r3total = 0, detail = [];
        for (const q of pts.slice(0, 6)) {
            const gt = await page.evaluate((cx, cy) => window.__gt.query(cx, cy), q.x, q.y);
            if (gt.count < 3) continue;
            r3total++;
            // 普通单击（最近）→ 连续加选，应当由近及远一格一格加上去
            const got = await click(q.x, q.y, 'set');
            const depths = [];
            for (let k = 0; k < Math.min(4, gt.count); k++) {
                const r = await click(q.x, q.y, 'add');
                depths.push(r.count);
            }
            const after = await page.evaluate(() => {
                const sc = window.scene;
                const els = []; sc.forEachElement(e => els.push(e));
                const splat = els.find(e => e.numSplats !== undefined);
                const stArr = splat.splatData.getProp('state');
                const sel = [];
                for (let i = 0; i < stArr.length; i++) if (stArr[i] & 1) sel.push(i);
                return sel;
            });
            // 选中的 id 集合必须**正好是**命中序列里由近及远的一段前缀 {0,1,…,k-1}
            // （⚠️ 别用 splat id 的数组顺序判 —— 那是索引序，不是点击序；上一版就在这儿误判）
            const pos = after.map((id) => gt.hits.findIndex(h => h.id === id)).filter(v => v >= 0);
            const sorted = [...pos].sort((a, b) => a - b);
            const isPrefix = sorted.length === pos.length && sorted.every((v, i2) => v === i2);
            if (isPrefix && after.length >= 2) r3ok++;
            else detail.push(`(${q.x},${q.y}) 选中 ${JSON.stringify(after)} 深度位置 ${JSON.stringify(pos)}`);
        }
        check('③ 加选由近及远依次选中（选中集合在命中序列里严格递深）',
            r3total > 0 && r3ok === r3total, `${r3ok}/${r3total}${detail.length ? '  ' + detail[0] : ''}`);

        const tiered = logs.filter(l => /rings ellipse pick \((ellipse|rim)\)/.test(l));
        check('④ 日志带 tier + 命中数 + 深度', tiered.length > 0, `${tiered.length} 条: ${tiered.slice(0, 2).join(' | ')}`);

        // 性能：单击耗时（一次全量扫描 + 命中排序）
        if (clickTimes.length) {
            const sorted = [...clickTimes].sort((a, b) => a - b);
            const avg = clickTimes.reduce((a, b) => a + b, 0) / clickTimes.length;
            const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
            console.log(`  单击耗时（${clickTimes.length} 次）：avg ${avg.toFixed(0)}ms  p95 ${p95.toFixed(0)}ms  max ${sorted[sorted.length - 1].toFixed(0)}ms`);
        }

        console.log(`\nfailed = ${failed}`);
        await page.close();
    } finally {
        await browser.close();
        cleanupOrphanBrowsers();
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
