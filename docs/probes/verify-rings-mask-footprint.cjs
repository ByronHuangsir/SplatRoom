// 环模式**套索（alpha 掩码）框选**：投影椭圆盖住笔迹、但中心在笔迹外的高斯必须被选中。
//
// 2026-10-24：套索/多边形在环模式下原来走 pickRect（CPU 中心点+3×3），大高斯中心在圈外就整片漏。
// 现在改走 pickRectFootprint + region.contains（精确笔迹判定），本探针验证"中心圈外、椭圆盖圈内"那批被选中。
//
// 做法：用 select.byMask 传一个"涂满某矩形"的 canvas（等价于在环模式画一个套索圈住该矩形），
// 独立解算（复用 rect 探针的 classify）分 A/B/C 三类，断言 A ∪ B 被选中、C 抽样不选。
//
// usage: node docs/probes/verify-rings-mask-footprint.cjs [--model=xxx.ply] [--fr=0.35]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched, cleanupOrphanBrowsers } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const MODEL = arg('model', 'splat_dec300k.ply');
const FR = parseFloat(arg('fr', '0.35'));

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
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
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

        await page.evaluate((fr) => {
            const sc = window.scene;
            sc.events.fire('camera.setMode', 'rings');
            sc.events.fire('tool.lassoSelection');
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            sc.events.fire('selection.splats', splat);
            const cam = sc.camera;
            cam.focus({ focalPoint: cam.focalPoint, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * fr, speed: 0 });
            cam.setAzimElev(305, -17, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        }, FR);
        await sleep(2500);

        // 页面侧：独立投影 + 三类集合（与 rect 探针同一套数学）
        await page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const n = data.numSplats;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const s0 = data.getProp('scale_0'), s1 = data.getProp('scale_1'), s2 = data.getProp('scale_2');
            const r0 = data.getProp('rot_0'), r1 = data.getProp('rot_1'), r2 = data.getProp('rot_2'), r3 = data.getProp('rot_3');
            const st = data.getProp('state');
            const cam = sc.camera;
            const { width: W, height: H } = sc.targetSize;
            const proj = Array.from(cam.camera.projectionMatrix.data);
            const vm = Array.from(cam.camera.viewMatrix.data);
            const world = splat.entity.getWorldTransform().data;
            const near = cam.near;
            const focal = 0.5 * H * proj[5];
            const vp = (() => {
                const o = new Array(16).fill(0);
                for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
                    let v = 0;
                    for (let k = 0; k < 4; k++) v += proj[k * 4 + r] * vm[c * 4 + k];
                    o[c * 4 + r] = v;
                }
                return o;
            })();
            const maxR = new Float32Array(n);
            for (let i = 0; i < n; i++) {
                const a = Math.exp(s0[i]), b = Math.exp(s1[i]), c = Math.exp(s2[i]);
                maxR[i] = 2 * (a > b ? (a > c ? a : c) : (b > c ? b : c));
            }
            // ===== 引擎口径椭圆参数 + alpha 语义（与实现 selectVisibleCover 同源）=====
            const op = data.getProp('opacity');
            const PICK_CLIP = 0.3, E4 = Math.exp(-4);
            const sg = (v) => 1 / (1 + Math.exp(-v));
            const aMaxOf = (i) => {
                if (!op) return 1;
                const o2 = sg(op[i]);
                if (!(o2 > PICK_CLIP)) return 0;
                return -Math.log(Math.min(1, (PICK_CLIP / o2) * (1 - E4) + E4)) / 4;
            };
            const ringOkOf = (i) => !op || sg(op[i]) >= PICK_CLIP;
            // 引擎口径：1σ 主轴投影 → 协方差对角 +0.3 → 特征分解（l2 钳 0.1）→ rA/rB = 2√(2λ)
            const engEllipse = (id, projPt) => {
                const lx = xs[id], ly = ys[id], lz = zs[id];
                const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                const c0 = projPt(px, py, pz);
                if (!c0) return null;
                let qw = r0[id], qx = r1[id], qy = r2[id], qz = r3[id];
                const qn = Math.hypot(qw, qx, qy, qz) || 1;
                qw /= qn; qx /= qn; qy /= qn; qz /= qn;
                const rotV = (ax3, ay3, az3) => {
                    const tx = 2 * (qy * az3 - qz * ay3), ty = 2 * (qz * ax3 - qx * az3), tz = 2 * (qx * ay3 - qy * ax3);
                    return { x: ax3 + qw * tx + (qy * tz - qz * ty), y: ay3 + qw * ty + (qz * tx - qx * tz), z: az3 + qw * tz + (qx * ty - qy * tx) };
                };
                const sc1 = [Math.exp(s0[id]), Math.exp(s1[id]), Math.exp(s2[id])];
                const bas = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
                let a11 = 0, a12 = 0, a22 = 0;
                for (let k2 = 0; k2 < 3; k2++) {
                    const d = rotV(bas[k2][0], bas[k2][1], bas[k2][2]);
                    const e = projPt(px + d.x * sc1[k2], py + d.y * sc1[k2], pz + d.z * sc1[k2]);
                    if (!e) return null;
                    const vx = e.x - c0.x, vy = e.y - c0.y;
                    a11 += vx * vx; a12 += vx * vy; a22 += vy * vy;
                }
                const aP = a11 + 0.3, cP = a22 + 0.3, bP = a12;
                const tr = aP + cP, dif = Math.sqrt(Math.max(0, (aP - cP) * (aP - cP) / 4 + bP * bP));
                const l1 = tr / 2 + dif, l2 = Math.max(tr / 2 - dif, 0.1);
                let ax1, ay1;
                if (Math.abs(bP) > 1e-12) { ax1 = l1 - cP; ay1 = bP; }
                else if (aP >= cP) { ax1 = 1; ay1 = 0; }
                else { ax1 = 0; ay1 = 1; }
                const an = Math.hypot(ax1, ay1) || 1;
                ax1 /= an; ay1 /= an;
                return { cx: c0.x, cy: c0.y, ax: ax1, ay: ay1, bx: -ay1, by: ax1, rA: 2 * Math.sqrt(2 * l1), rB: 2 * Math.sqrt(2 * l2) };
            };
            window.__mask = {
                n, W, H,
                // 三类集合：A 中心在矩形内 / B 中心在矩形外但 2σ 最大轴圆盖住矩形 / C 都不
                classify(px0, py0, pw, ph) {
                    const x1 = px0 + pw, y1 = py0 + ph;
                    const A = [], B = [], C = [];
                    for (let i = 0; i < n; i++) {
                        if (st && (st[i] & 6)) continue;
                        const lx = xs[i], ly = ys[i], lz = zs[i];
                        const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                        const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                        const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                        const cw = vp[3] * px + vp[7] * py + vp[11] * pz + vp[15];
                        if (!(cw > near) || cw < Math.max(near, 0.01) * 5) continue;   // 贴脸退化高斯排除
                        const sx = ((vp[0] * px + vp[4] * py + vp[8] * pz + vp[12]) / cw * 0.5 + 0.5) * W;
                        const sy = (1 - ((vp[1] * px + vp[5] * py + vp[9] * pz + vp[13]) / cw * 0.5 + 0.5)) * H;
                        {   // 罩屏幕布排除（与实现同源）
                            const d3 = 1.2 * Math.hypot(W, H);
                            if (sx < -d3 || sx > W + d3 || sy < -d3 || sy > H + d3) continue;
                        }
                        const rPx = maxR[i] * focal / cw;
                        const inBox = sx >= px0 && sx < x1 && sy >= py0 && sy < y1;
                        if (inBox) { A.push(i); continue; }
                        const ddx = sx < px0 ? px0 - sx : (sx > x1 ? sx - x1 : 0);
                        const ddy = sy < py0 ? py0 - sy : (sy > y1 ? sy - y1 : 0);
                        if (rPx > 0 && ddx * ddx + ddy * ddy <= rPx * rPx) B.push(i);
                        else C.push(i);
                    }
                    return { A, B, C };
                },
                // 真值：矩形内采样像素上"最靠前"的高斯（2σ 覆盖该像素、深度最小）—— 看得见的表面
                frontOwners(px0, py0, pw, ph, k) {
                    const nx = Math.max(2, Math.round(Math.sqrt(k)));
                    const ny = Math.max(2, Math.round(k / nx));
                    const sxList = [], syList = [];
                    for (let j = 0; j < ny; j++) for (let i2 = 0; i2 < nx; i2++) {
                        sxList.push(px0 + ((i2 + 0.5) / nx) * pw);
                        syList.push(py0 + ((j + 0.5) / ny) * ph);
                    }
                    const m = sxList.length;
                    const minD = new Float64Array(m).fill(Infinity);
                    const owner = new Int32Array(m).fill(-1);
                    for (let s = 0; s < n; s++) {
                        if (st && (st[s] & 6)) continue;
                        const lx = xs[s], ly = ys[s], lz = zs[s];
                        const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                        const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                        const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                        const cw = vp[3] * px + vp[7] * py + vp[11] * pz + vp[15];
                        if (!(cw > near) || cw < Math.max(near, 0.01) * 5) continue;   // 贴脸退化高斯排除
                        const sx = ((vp[0] * px + vp[4] * py + vp[8] * pz + vp[12]) / cw * 0.5 + 0.5) * W;
                        const sy = (1 - ((vp[1] * px + vp[5] * py + vp[9] * pz + vp[13]) / cw * 0.5 + 0.5)) * H;
                        {   // 罩屏幕布排除（与实现同源）
                            const d3 = 1.2 * Math.hypot(W, H);
                            if (sx < -d3 || sx > W + d3 || sy < -d3 || sy > H + d3) continue;
                        }
                        // 引擎口径 + alpha 语义（与实现同源）
                        const ell = engEllipse(s, (ax4, ay4, az4) => {
                            const c4 = vp[3] * ax4 + vp[7] * ay4 + vp[11] * az4 + vp[15];
                            if (!(c4 > near)) return null;
                            return {
                                x: ((vp[0] * ax4 + vp[4] * ay4 + vp[8] * az4 + vp[12]) / c4 * 0.5 + 0.5) * W,
                                y: (1 - ((vp[1] * ax4 + vp[5] * ay4 + vp[9] * az4 + vp[13]) / c4 * 0.5 + 0.5)) * H
                            };
                        });
                        if (!ell) continue;
                        const aM = aMaxOf(s);
                        const rOk = ringOkOf(s);
                        if (aM <= 0 && !rOk) continue;
                        for (let i2 = 0; i2 < m; i2++) {
                            if (!(cw < minD[i2])) continue;
                            const ddx = sxList[i2] - ell.cx;
                            const ddy = syList[i2] - ell.cy;
                            const u2 = (ddx * ell.ax + ddy * ell.ay) / ell.rA;
                            const v2 = (ddx * ell.bx + ddy * ell.by) / ell.rB;
                            const n2 = u2 * u2 + v2 * v2;
                            const band = Math.min(0.9, Math.max(0.04, 3.2 / Math.max(ell.rA, 1e-6)));
                            // 与实现同语义：核心（n²≤aM）∪ 环线（n²∈[1-band,1]）
                            if (n2 <= aM || (n2 >= 1 - band && n2 <= 1)) {
                                minD[i2] = cw;
                                owner[i2] = s;
                            }
                        }
                    }
                    const owners = Array.from(new Set(Array.from(owner).filter((v) => v >= 0)));
                    let outside = 0;
                    for (const id of owners) {
                        const lx = xs[id], ly = ys[id], lz = zs[id];
                        const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                        const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                        const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                        const cw = vp[3] * px + vp[7] * py + vp[11] * pz + vp[15];
                        const sx = ((vp[0] * px + vp[4] * py + vp[8] * pz + vp[12]) / cw * 0.5 + 0.5) * W;
                        const sy = (1 - ((vp[1] * px + vp[5] * py + vp[9] * pz + vp[13]) / cw * 0.5 + 0.5)) * H;
                        if (sx < px0 || sx >= px0 + pw || sy < py0 || sy >= py0 + ph) outside++;
                    }
                    return { owners, samples: m, outside };
                },
                // 该高斯的 2√2σ 椭圆（核心 A≤aMax 或外椭圆）是否真的碰矩形（与实现 ringThrough 同源）
                ellipseTouches(id, px0, py0, pw, ph) {
                    const projPt = (ax2, ay2, az2) => {
                        const c2 = vp[3] * ax2 + vp[7] * ay2 + vp[11] * az2 + vp[15];
                        if (!(c2 > near)) return null;
                        return {
                            x: ((vp[0] * ax2 + vp[4] * ay2 + vp[8] * az2 + vp[12]) / c2 * 0.5 + 0.5) * W,
                            y: (1 - ((vp[1] * ax2 + vp[5] * ay2 + vp[9] * az2 + vp[13]) / c2 * 0.5 + 0.5)) * H
                        };
                    };
                    const ell = engEllipse(id, projPt);
                    if (!ell) return true;
                    const x1r = px0 + pw, y1r = py0 + ph;
                    const qx2 = Math.max(px0, Math.min(x1r, ell.cx));
                    const qy2 = Math.max(py0, Math.min(y1r, ell.cy));
                    const dx = qx2 - ell.cx, dy = qy2 - ell.cy;
                    const u = (dx * ell.ax + dy * ell.ay) / Math.max(ell.rA, 1e-6);
                    const v = (dx * ell.bx + dy * ell.by) / Math.max(ell.rB, 1e-6);
                    if (u * u + v * v <= 1) return true;
                    return ell.cx >= px0 && ell.cx <= x1r && ell.cy >= py0 && ell.cy <= y1r;
                }
            };
        });

        // 套索圈住一个矩形区域（用 select.byMask 传涂满的 canvas）
        const RECT = { x: 700, y: 330, w: 120, h: 100 };
        const result = await page.evaluate(async (r) => {
            const sc = window.scene;
            const { width: W, height: H } = sc.targetSize;
            // 构造一个涂满该矩形的 canvas（等价于套索圈住它）
            const canvas = document.createElement('canvas');
            canvas.width = W;
            canvas.height = H;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#f60';
            // fillRect 右/下是开区间，多涂 1px 对齐 rect bounds 的闭区间语义（真实套索无此精确边界问题）
            ctx.fillRect(r.x, r.y, r.w + 1, r.h + 1);
            sc.events.fire('select.none');
            await new Promise(r2 => setTimeout(r2, 100));
            const t0 = performance.now();
            await sc.events.invoke('select.byMask', 'set', canvas, ctx);
            const dt = performance.now() - t0;
            await new Promise(r2 => setTimeout(r2, 400));
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const stArr = splat.splatData.getProp('state');
            const sel = [];
            for (let i = 0; i < stArr.length; i++) if (stArr[i] & 1) sel.push(i);
            return { sel, dt };
        }, RECT);

        const { A, B, C } = await page.evaluate((r) => window.__mask.classify(r.x, r.y, r.w, r.h), RECT);
        const truth = await page.evaluate((r) => window.__mask.frontOwners(r.x, r.y, r.w, r.h, 900), RECT);
        const selSet = new Set(result.sel);

        console.log(`  套索圈 ${RECT.w}×${RECT.h}：中心圈内 ${A.length}，覆盖档（中心圈外盖圈内）${B.length}，无关 ${C.length}`);
        console.log(`  选中 ${result.sel.length} 个（耗时 ${result.dt.toFixed(0)}ms）；真值前表面 ${truth.owners.length} 个，其中中心圈外 ${truth.outside} 个`);

        // 断言 ①：框内每个采样像素上"最靠前"的高斯都被选中（看得见的表面不漏）
        let miss1 = 0;
        for (const id of truth.owners) if (!selSet.has(id)) miss1++;
        check('① 圈内每个采样像素上最靠前的高斯都被选中（看得见的表面不漏）', miss1 === 0, `漏 ${miss1}/${truth.owners.length}`);

        // 断言 ②：其中"中心在圈外、只靠投影盖住圈内"的那批也被选中（修复核心）
        // 用 classify 的 B 集合 ∩ 真值 owners 判"中心圈外但看得见"这批
        const Bset = new Set(B);
        let outsideOwners = 0, outsideMiss = 0;
        for (const id of truth.owners) {
            if (Bset.has(id)) {
                outsideOwners++;
                if (!selSet.has(id)) outsideMiss++;
            }
        }
        check(`② "中心在圈外、但投影盖住圈内"的前表面高斯也被选中（修复核心）`, outsideMiss === 0, `漏 ${outsideMiss}/${outsideOwners}`);

        // 断言 ③：C 抽样中"2√2σ 椭圆也不碰圈"却被选中的才算真误选（2√2σ 椭圆比 2σ 圆大，
        // 圆不碰但椭圆碰属正常命中）
        let badC = 0;
        const sampleC = C.filter((_, i2) => i2 % 200 === 0).slice(0, 4000);
        for (const id of sampleC) {
            if (!selSet.has(id)) continue;
            const touch = await page.evaluate((i2, r) => window.__mask.ellipseTouches(i2, r.x, r.y, r.w, r.h), id, RECT);
            if (!touch) badC++;
        }
        check('③ 投影与圈完全不相交的高斯不被选中（抽样，2√2σ 椭圆口径）', badC === 0, `误选 ${badC}/${sampleC.length}`);

        console.log(`\nfailed = ${failed}`);
        await page.close();
    } finally {
        await browser.close();
        cleanupOrphanBrowsers();
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
