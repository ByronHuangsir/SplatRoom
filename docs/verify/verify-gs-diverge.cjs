// 逐像素对账：框选用户截图中的天空区域 → 对选中高斯同时测
//  A) 渲染环真实覆盖（截图黄色像素 = 选中高斯的环）
//  B) CPU 判定椭圆（复刻 splat-ellipse2d 雅可比法）
// 两者 bbox 对比 + 是否触及框 ⇒ 量化分歧。
// usage: node docs/verify/verify-gs-diverge.cjs [url] [model] [rotDeg]
const puppeteer = require('puppeteer-core');
const path = require('path');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const TARGET = process.argv[2] || 'http://localhost:3000/';
const MODEL = process.argv[3] || 'gs.ply';
const ROT = Number(process.argv[4] || 90);
// 用户截图（1080x560）里框的位置比例：x 0.50~0.60, y 0.107~0.205
const BOX = { x0: 0.50, y0: 0.107, x1: 0.60, y1: 0.205 };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
        protocolTimeout: 3600000
    });
    const errors = [];
    let out = null;
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', e => errors.push('pageerror: ' + String(e).slice(0, 250)));
        page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('[step]')) { errors.push('console: ' + m.text().slice(0, 200)); console.error('[console-error] ' + m.text().slice(0, 200)); } });

        console.error("[step] goto");
        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        console.error("[step] wait-scene");
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);

        console.error("[step] import-begin");
        const importMs = Date.now();
        await page.evaluate(async (m) => {
            console.error('[step] fetching');
            const buf = await (await fetch('./' + m)).arrayBuffer();
            console.error('[step] fetch-done size=' + buf.byteLength + ', invoking import');
            await Promise.race([
                window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]),
                new Promise((_, rej) => setTimeout(() => rej(new Error('import timeout 420s')), 420000))
            ]);
            console.error('[step] import invoke resolved');
        }, MODEL);
        console.error("[step] import-done", importMs);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 600000, polling: 1000 });
        await sleep(5000);

        console.error("[step] main-eval");
        const result = await page.evaluate(async (rotDeg, box) => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const splat = scene.getElementsByType('splat')[0];
            const data = splat.splatData;
            const total = data.numSplats;
            const state = data.getProp('state');
            const selIds = () => { const r = []; for (let i = 0; i < total; i++) if ((state[i] & 1) !== 0) r.push(i); return r; };

            scene.events.fire('selection', splat);
            await sleep2(800);
            splat.entity.setLocalEulerAngles(rotDeg, 0, 0);
            await sleep2(2000);
            console.error("[step] rotated, focusing");
            scene.events.fire('camera.focus');
            await sleep2(6000);
            scene.events.fire('camera.setMode', 'rings');
            scene.events.fire('selection.setUseDepth', true);
            await sleep2(3000);

            // ===== 框选用户区域 =====
            scene.events.fire('selection.resetRange');
            await sleep2(1000);
            console.error("[step] rect-select");
            await scene.events.invoke('select.rect', 'set', {
                start: { x: 0.2, y: 0.44 }, end: { x: 0.9, y: 0.62 }
            });
            await sleep2(8000);
            const ids = selIds();

            const { width: tw, height: th } = scene.targetSize;
            const cam = scene.camera.camera;
            const proj = cam.projectionMatrix.data;
            const view = cam.viewMatrix.data;
            const wt = splat.entity.getWorldTransform().data;

            // ===== CPU 椭圆（复刻 splat-ellipse2d / 引擎 raster 雅可比法）=====
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const s0 = data.getProp('scale_0'), s1 = data.getProp('scale_1'), s2 = data.getProp('scale_2');
            const r0 = data.getProp('rot_0'), r1 = data.getProp('rot_1'), r2 = data.getProp('rot_2'), r3 = data.getProp('rot_3');
            // 世界变换矩阵（3x3 + 平移）
            const M = [wt[0], wt[1], wt[2], wt[4], wt[5], wt[6], wt[8], wt[9], wt[10]];
            const T = [wt[12], wt[13], wt[14]];
            const w2s = (wx, wy, wz, out) => {
                // view（视图矩阵，行主？PlayCanvas 列主 → data[0..3] 第一列）
                const vx = view[0] * wx + view[4] * wy + view[8] * wz + view[12];
                const vy = view[1] * wx + view[5] * wy + view[9] * wz + view[13];
                const vz = view[2] * wx + view[6] * wy + view[10] * wz + view[14];
                const cx = proj[0] * vx + proj[4] * vy + proj[8] * vz + proj[12];
                const cy = proj[1] * vx + proj[5] * vy + proj[9] * vz + proj[13];
                const cw = proj[3] * vx + proj[7] * vy + proj[11] * vz + proj[15];
                if (!(cw > 1e-6)) return false;
                out[0] = (cx / cw * 0.5 + 0.5) * tw;
                out[1] = (0.5 - cy / cw * 0.5) * th;
                out[2] = cw;
                return true;
            };
            const p0 = [0, 0, 0], p1 = [0, 0, 0];
            const rot = (i) => [r0[i], r1[i], r2[i], r3[i]];   // (x,y,z,w)
            const qrot = (q, v) => {
                const [qx, qy, qz, qw] = q;
                const tx = 2 * (qy * v[2] - qz * v[1]);
                const ty = 2 * (qz * v[0] - qx * v[2]);
                const tz = 2 * (qx * v[1] - qy * v[0]);
                return [v[0] + qw * tx + (qy * tz - qz * ty), v[1] + qw * ty + (qz * tx - qx * tz), v[2] + qw * tz + (qx * ty - qy * tx)];
            };
            const ellipseOf = (i) => {
                // 世界中心
                const lx = xs[i], ly = ys[i], lz = zs[i];
                const wx = M[0] * lx + M[1] * ly + M[2] * lz + T[0];
                const wy = M[3] * lx + M[4] * ly + M[5] * lz + T[1];
                const wz = M[6] * lx + M[7] * ly + M[8] * lz + T[2];
                if (!w2s(wx, wy, wz, p0)) return null;
                // 雅可比法（同 splat-ellipse2d）：三轴端点投影 → 2D 协方差
                const q = rot(i);
                const sc = [Math.exp(s0[i]), Math.exp(s1[i]), Math.exp(s2[i])];
                let cxx = 0, cxy = 0, cyy = 0, ok = true;
                for (let k = 0; k < 3; k++) {
                    const b = [[1, 0, 0], [0, 1, 0], [0, 0, 1]][k];
                    const d = qrot(q, b);
                    // 局部轴 → 世界
                    const dxw = M[0] * d[0] + M[1] * d[1] + M[2] * d[2];
                    const dyw = M[3] * d[0] + M[4] * d[1] + M[5] * d[2];
                    const dzw = M[6] * d[0] + M[7] * d[1] + M[8] * d[2];
                    if (!w2s(wx + dxw * sc[k], wy + dyw * sc[k], wz + dzw * sc[k], p1)) { ok = false; break; }
                    const vx = p1[0] - p0[0], vy = p1[1] - p0[1];
                    cxx += vx * vx; cxy += vx * vy; cyy += vy * vy;
                }
                if (!ok) return null;
                const aP = cxx + 0.3, cP = cyy + 0.3, bP = cxy;
                const tr = aP + cP;
                const dif = Math.sqrt(Math.max(0, (aP - cP) * (aP - cP) / 4 + bP * bP));
                const l1 = tr / 2 + dif, l2 = Math.max(tr / 2 - dif, 0.1);
                let ex = bP, ey = l1 - cP;
                const en = Math.hypot(ex, ey) || 1; ex /= en; ey /= en;
                const vmin = Math.min(1024, Math.min(tw, th));
                const rA = 2 * Math.min(Math.sqrt(2 * l1), vmin);
                const rB = 2 * Math.min(Math.sqrt(2 * l2), vmin);
                // 竖直上半轴
                const halfUp = Math.sqrt((rA * ey) ** 2 + (rB * ex) ** 2);
                const halfDn = halfUp;
                const halfR = Math.sqrt((rA * ex) ** 2 + (rB * ey) ** 2);
                return { cx: p0[0], cy: p0[1], rA, rB, halfUp, halfR, cw: p0[2], sig: [sc[0], sc[1], sc[2]].map(v => +v.toFixed(2)) };
            };

            const cpu = ids.map(i => {
                const e = ellipseOf(i);
                if (!e) return { id: i, projFail: true };
                return {
                    id: i, cx: +e.cx.toFixed(1), cy: +e.cy.toFixed(1),
                    rA: +e.rA.toFixed(1), rB: +e.rB.toFixed(1),
                    top: +(e.cy - e.halfUp).toFixed(1), bot: +(e.cy + e.halfUp).toFixed(1),
                    left: +(e.cx - e.halfR).toFixed(1), right: +(e.cx + e.halfR).toFixed(1),
                    cw: +e.cw.toFixed(3), sig: e.sig
                };
            });
            // CPU 椭圆是否触及框（像素）
            const bx0 = box.x0 * tw, bx1 = box.x1 * tw, by0 = box.y0 * th, by1 = box.y1 * th;
            const cpuTouch = cpu.map(c => c.projFail ? null : (c.right >= bx0 && c.left <= bx1 && c.bot >= by0 && c.top <= by1));

            return { total, selected: ids.length, ids: ids.slice(0, 20), cpu, cpuTouch, box: { bx0: +bx0.toFixed(0), bx1: +bx1.toFixed(0), by0: +by0.toFixed(0), by1: +by1.toFixed(0) }, tw, th };
        }, ROT, BOX);

        // ===== 截图黄色像素分析（渲染环真实覆盖）=====
        console.error("[step] eval-done, screenshot");
        const shotB64 = await page.screenshot({ encoding: 'base64' });
        const gpu = await page.evaluate(async (b64, box) => {
            const img = new Image();
            img.src = 'data:image/png;base64,' + b64;
            await new Promise(r => { img.onload = r; });
            const cv = document.createElement('canvas');
            cv.width = img.width; cv.height = img.height;
            const ctx = cv.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
            const W = cv.width, H = cv.height;
            // 黄色高亮环：r、g 高，b 低
            let minX = W, minY = H, maxX = -1, maxY = -1, cnt = 0;
            const bx0 = box.x0 * W, bx1 = box.x1 * W, by0 = box.y0 * H, by1 = box.y1 * H;
            let inBox = 0;
            for (let y = 0; y < H; y += 2) {
                for (let x = 0; x < W; x += 2) {
                    const o = (y * W + x) * 4;
                    const r = d[o], g = d[o + 1], b = d[o + 2];
                    if (r > 180 && g > 170 && b < 130) {
                        cnt++;
                        if (x < minX) minX = x; if (x > maxX) maxX = x;
                        if (y < minY) minY = y; if (y > maxY) maxY = y;
                        if (x >= bx0 && x <= bx1 && y >= by0 && y <= by1) inBox++;
                    }
                }
            }
            return { W, H, yellowCnt: cnt, bbox: maxX < 0 ? null : { minX, minY, maxX, maxY }, inBox };
        }, shotB64, BOX);

        const shot = path.join(__dirname, '..', '..', '_tmp', 'gs-diverge-shot.png');
        await page.screenshot({ path: shot });

        out = { importMs, result, gpu, shot, errors: errors.slice(0, 6), failed: 0 };
    } catch (err) {
        out = { fatal: String(err).slice(0, 500), errors: errors.slice(0, 6), failed: 1 };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 2));
    if (out.failed > 0) process.exitCode = 1;
})();
