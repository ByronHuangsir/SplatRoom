// 用户视角精确复现 + 逐像素对账：
//  · 模型绕 X +90°（面板确认）、fov 30°、俯视相机（elev -35）
//  · 框选天空（用户截图比例 x 0.50-0.60, y 0.107-0.205）
//  · 对每个选中高斯：CPU 椭圆（逐字复刻 raster 雅可比，modelView 口径）是否触及框
//  · 截图黄色像素（排除 UI 区）= 选中高斯渲染环真实覆盖
// usage: node docs/verify/verify-gs-view.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const path = require('path');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const TARGET = process.argv[2] || 'http://localhost:3000/';
const MODEL = process.argv[3] || 'gs.ply';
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
        page.on('console', m => {
            if (m.type() === 'error' && !/^\[step\]|^\[pev\]|^\[fetch|^\[import-|^\[cerr\]|^\[eval-|^\[dialog\]|^\[retry\]/.test(m.text())) {
                errors.push('console: ' + m.text().slice(0, 200));
            }
        });

        console.error('[step] goto');
        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);

        console.error('[step] import');
        const tryImport = async () => {
            await page.evaluate(async (m) => {
                try {
                    const resp = await fetch('./' + m);
                    if (!resp.ok) { console.error('[fetch-bad] ' + resp.status); return; }
                    const buf = await resp.arrayBuffer();
                    console.error('[fetch-ok] ' + buf.byteLength);
                    window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }])
                        .catch(e => console.error('[import-reject] ' + String(e).slice(0, 300)));
                } catch (e) {
                    console.error('[fetch-err] ' + String(e).slice(0, 300));
                }
            }, MODEL).catch(e => console.error('[eval-err] ' + String(e).slice(0, 300)));
        };
        await tryImport();
        // 轮询：若 8s 后无 splat 且有错误弹窗，点确定并重试一次
        const waitSplat = async (ms) => {
            const t0 = Date.now();
            while (Date.now() - t0 < ms) {
                const n = await page.evaluate("window.scene ? window.scene.getElementsByType('splat').length : -1").catch(() => -1);
                if (n > 0) return true;
                // 点掉错误弹窗
                const clicked = await page.evaluate(() => {
                    const btns = [...document.querySelectorAll('button')];
                    const ok = btns.find(b => /确定|OK|确认/.test(b.textContent || ''));
                    if (ok) { ok.click(); return true; }
                    return false;
                }).catch(() => false);
                if (clicked) console.error('[dialog] dismissed');
                await sleep(1500);
            }
            return false;
        };
        if (!(await waitSplat(60000))) {
            console.error('[step] first import failed, retry');
            await tryImport();
        }
        try {
            await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 300000, polling: 2000 });
        } catch (e) {
            const st = await page.evaluate("({ splats: window.scene ? window.scene.getElementsByType('splat').length : -1 })").catch(() => null);
            await page.screenshot({ path: path.join(__dirname, '..', '..', '_tmp', 'gs-view-stuck.png') }).catch(() => {});
            throw new Error('splat never appeared: ' + JSON.stringify(st));
        }
        await sleep(5000);
        console.error('[step] main-eval begin');

        const result = await page.evaluate(async (box) => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const splat = scene.getElementsByType('splat')[0];
            const data = splat.splatData;
            const total = data.numSplats;
            const state = data.getProp('state');
            const selIds = () => { const r = []; for (let i = 0; i < total; i++) if ((state[i] & 1) !== 0) r.push(i); return r; };

            scene.events.fire('selection', splat);
            await sleep2(800);
            splat.entity.setLocalEulerAngles(90, 0, 0);
            await sleep2(2000);
            scene.events.fire('camera.focus');
            await sleep2(6000);

            // 用户视角：fov 30、俯视 elev -35、拉近
            scene.events.fire('camera.setFov', 30);
            const cam = scene.camera;
            const ae = cam.azimElev;   // tween target 引用
            if (ae) { ae.azim = 0; ae.elev = -35; }
            const dt = cam.distanceTween;
            if (dt) { for (const s of [dt.value, dt.source, dt.target]) s.distance = s.distance * 0.3; }
            await sleep2(4000);
            scene.events.fire('camera.setMode', 'rings');
            scene.events.fire('selection.setUseDepth', true);
            // This probe measures yellow ring pixels, so explicitly show the
            // marker overlay (Markers is off by default, as in SuperSplat).
            scene.events.fire('camera.setOverlay', true);
            await sleep2(3000);
            console.error('[pev] rings on, rect-select begin');

            // ===== 框选天空 =====
            scene.events.fire('selection.resetRange');
            await sleep2(1000);
            await scene.events.invoke('select.rect', 'set', {
                start: { x: box.x0, y: box.y0 }, end: { x: box.x1, y: box.y1 }
            });
            await sleep2(8000);
            const ids = selIds();

            const { width: tw, height: th } = scene.targetSize;
            const pc = cam.camera;
            const proj = pc.projectionMatrix.data;
            const view = pc.viewMatrix.data;
            const wt = splat.entity.getWorldTransform().data;
            // modelView = view × world（列主序 4x4 乘法）
            const mul = (a, b) => {
                const r = new Array(16).fill(0);
                for (let c = 0; c < 4; c++) for (let rr = 0; rr < 4; rr++) {
                    let s = 0;
                    for (let k = 0; k < 4; k++) s += a[k * 4 + rr] * b[c * 4 + k];
                    r[c * 4 + rr] = s;
                }
                return r;
            };
            const mv = mul(view, wt);
            const proj00 = proj[0];

            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const s0 = data.getProp('scale_0'), s1 = data.getProp('scale_1'), s2 = data.getProp('scale_2');
            const r0 = data.getProp('rot_0'), r1 = data.getProp('rot_1'), r2 = data.getProp('rot_2'), r3 = data.getProp('rot_3');
            const op = data.getProp('opacity');
            const sig = (v) => 1 / (1 + Math.exp(-v));

            // ===== 逐字复刻 computeSplatEllipse2D（raster 雅可比 + minContribution）=====
            const ellipseOf = (i) => {
                const lx = xs[i], ly = ys[i], lz = zs[i];
                const vx = mv[0] * lx + mv[4] * ly + mv[8] * lz + mv[12];
                const vy = mv[1] * lx + mv[5] * ly + mv[9] * lz + mv[13];
                const vz = mv[2] * lx + mv[6] * ly + mv[10] * lz + mv[14];
                if (vz > 0) return null;
                const vzc = Math.min(vz, -0.001);
                const focal = tw * proj00;
                const J1 = focal / vzc;
                const J2x = -J1 / vzc * vx;
                const J2y = -J1 / vzc * vy;
                const w0x = mv[0], w0y = mv[4], w0z = mv[8];
                const w1x = mv[1], w1y = mv[5], w1z = mv[9];
                const w2x = mv[2], w2y = mv[6], w2z = mv[10];
                const qn = Math.hypot(r0[i], r1[i], r2[i], r3[i]) || 1;
                const nw = r0[i] / qn, nx = r1[i] / qn, ny = r2[i] / qn, nz = r3[i] / qn;
                const rot = (rx, ry, rz, out) => {
                    const tx = 2 * (ny * rz - nz * ry);
                    const ty = 2 * (nz * rx - nx * rz);
                    const tz = 2 * (nx * ry - ny * rx);
                    out[0] = rx + nw * tx + (ny * tz - nz * ty);
                    out[1] = ry + nw * ty + (nz * tx - nx * tz);
                    out[2] = rz + nw * tz + (nx * ty - ny * tx);
                };
                const sg0 = Math.exp(s0[i]), sg1 = Math.exp(s1[i]), sg2 = Math.exp(s2[i]);
                const t0 = [0, 0, 0], t1 = [0, 0, 0], t2 = [0, 0, 0];
                rot(w0x, w0y, w0z, t0); rot(w1x, w1y, w1z, t1); rot(w2x, w2y, w2z, t2);
                const p0x = sg0 * t0[0], p0y = sg1 * t0[1], p0z = sg2 * t0[2];
                const p1x = sg0 * t1[0], p1y = sg1 * t1[1], p1z = sg2 * t1[2];
                const J12 = J1 * J1;
                const aUp = J12 * (p0x * p0x + p0y * p0y + p0z * p0z) + 0.3;
                const bUp = J12 * (p0x * p1x + p0y * p1y + p0z * p1z);
                const cUp = J12 * (p1x * p1x + p1y * p1y + p1z * p1z) + 0.3;
                // minContribution（compute 版）
                const b0cx = sg0 * (J1 * t0[0] + J2x * t2[0]);
                const b0cy = sg1 * (J1 * t0[1] + J2x * t2[1]);
                const b0cz = sg2 * (J1 * t0[2] + J2x * t2[2]);
                const b1cx = sg0 * (J1 * t1[0] + J2y * t2[0]);
                const b1cy = sg1 * (J1 * t1[1] + J2y * t2[1]);
                const b1cz = sg2 * (J1 * t1[2] + J2y * t2[2]);
                const aC = b0cx * b0cx + b0cy * b0cy + b0cz * b0cz + 0.3;
                const bC = b0cx * b1cx + b0cy * b1cy + b0cz * b1cz;
                const cC = b1cx * b1cx + b1cy * b1cy + b1cz * b1cz + 0.3;
                const detC = aC * cC - bC * bC;
                if (detC <= 0) return null;
                const opa = op ? sig(op[i]) : 1;
                if (opa * 6.283185 * Math.sqrt(detC) < 3) return { culled: true };
                // 屏幕中心
                const cx = proj[0] * vx + proj[4] * vy + proj[8] * vz + proj[12];
                const cy = proj[1] * vx + proj[5] * vy + proj[9] * vz + proj[13];
                const cw = proj[3] * vx + proj[7] * vy + proj[11] * vz + proj[15];
                if (!(cw > 1e-6)) return { behind: true };
                const a = aUp, b = -bUp, c = cUp;
                const mid = 0.5 * (a + c);
                const rad = Math.hypot(0.5 * (a - c), b);
                const l1 = mid + rad, l2 = Math.max(mid - rad, 0.1);
                const vmin = Math.min(1024, Math.min(tw, th));
                const rA = 2 * Math.min(Math.sqrt(2 * l1), vmin);
                const rB = 2 * Math.min(Math.sqrt(2 * l2), vmin);
                let dx = b, dy = l1 - a;
                const dn = Math.hypot(dx, dy) || 1; dx /= dn; dy /= dn;
                const sx = (cx / cw * 0.5 + 0.5) * tw;
                const sy = (0.5 - cy / cw * 0.5) * th;
                // 竖直/水平半跨
                const halfUp = Math.sqrt((rA * dy) ** 2 + (rB * dx) ** 2);
                const halfR = Math.sqrt((rA * dx) ** 2 + (rB * dy) ** 2);
                return { cx: sx, cy: sy, rA, rB, top: sy - halfUp, bot: sy + halfUp, left: sx - halfR, right: sx + halfR, cw, sig: [sg0, sg1, sg2], opa };
            };

            const bx0 = box.x0 * tw, bx1 = box.x1 * tw, by0 = box.y0 * th, by1 = box.y1 * th;
            const cpu = ids.map(i => {
                const e = ellipseOf(i);
                if (!e) return { id: i, fail: true };
                if (e.culled) return { id: i, culled: true };
                if (e.behind) return { id: i, behind: true };
                const touch = e.right >= bx0 && e.left <= bx1 && e.bot >= by0 && e.top <= by1;
                return {
                    id: i, cx: +e.cx.toFixed(1), cy: +e.cy.toFixed(1),
                    rA: +e.rA.toFixed(1), rB: +e.rB.toFixed(1),
                    top: +e.top.toFixed(1), bot: +e.bot.toFixed(1),
                    left: +e.left.toFixed(1), right: +e.right.toFixed(1),
                    cw: +e.cw.toFixed(2), opa: +e.opa.toFixed(3),
                    sig: e.sig.map(v => +v.toFixed(2)), touchBox: touch
                };
            });
            const touchFalse = cpu.filter(c => c.touchBox === false).length;
            const touchTrue = cpu.filter(c => c.touchBox === true).length;
            // 明显越界：椭圆边界距框 > 3px（> CELL 格子采样 + ceil 取整的量级）才算"环外命中"bug；
            // 1~2px 的擦边是框选网格采样/取整的合理边界效应。
            const outDist = (c) => {
                let d = 0;
                if (c.left > bx1) d = Math.max(d, c.left - bx1);
                if (c.right < bx0) d = Math.max(d, bx0 - c.right);
                if (c.top > by1) d = Math.max(d, c.top - by1);
                if (c.bot < by0) d = Math.max(d, by0 - c.bot);
                return d;
            };
            const touchFalseFar = cpu.filter(c => c.touchBox === false && outDist(c) > 3).length;
            const touchFalseSample = cpu.filter(c => c.touchBox === false).slice(0, 5).map(c => ({ ...c, outDist: +outDist(c).toFixed(1) }));
            return {
                total, selected: ids.length, ids: ids.slice(0, 30), cpu: cpu.slice(0, 30),
                touchFalse, touchTrue, touchFalseFar, touchFalseSample,
                box: { bx0: +bx0.toFixed(0), bx1: +bx1.toFixed(0), by0: +by0.toFixed(0), by1: +by1.toFixed(0) },
                tw, th,
                camFov: pc.fov, azimElev: ae ? { azim: ae.azim, elev: ae.elev } : null
            };
        }, BOX);

        // ===== 黄色像素分析（排除 UI 区）=====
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
            // 视口区（排除左面板/右栏/底栏）
            const vx0 = 185, vx1 = W - 90, vy0 = 40, vy1 = H - 105;
            let minX = W, minY = H, maxX = -1, maxY = -1, cnt = 0;
            const bx0 = box.x0 * W, bx1 = box.x1 * W, by0 = box.y0 * H, by1 = box.y1 * H;
            let inBox = 0;
            for (let y = vy0; y < vy1; y += 2) {
                for (let x = vx0; x < vx1; x += 2) {
                    const o = (y * W + x) * 4;
                    const r = d[o], g = d[o + 1], b = d[o + 2];
                    if (r > 200 && g > 190 && b < 140) {
                        cnt++;
                        if (x < minX) minX = x; if (x > maxX) maxX = x;
                        if (y < minY) minY = y; if (y > maxY) maxY = y;
                        if (x >= bx0 && x <= bx1 && y >= by0 && y <= by1) inBox++;
                    }
                }
            }
            return { W, H, yellowCnt: cnt, bbox: maxX < 0 ? null : { minX, minY, maxX, maxY }, inBox };
        }, shotB64, BOX);

        const shot = path.join(__dirname, '..', '..', '_tmp', 'gs-view-shot.png');
        await page.screenshot({ path: shot });

        // ===== 断言（"选择 = 渲染显示"铁律）=====
        // ① 被框选命中的高斯，其判定椭圆（= 渲染环几何）必须触及框；"明显越界(>3px)仍命中" = bug。
        // ② 渲染端确实有选中高斯的环穿过框（黄环像素 inBox > 0），证明"判定 = 渲染"同源、不是 CPU 自嗨。
        const checks = [
            { name: '① 无"明显越界(>3px)"的环外命中', pass: result.touchFalseFar === 0, detail: `明显越界=${result.touchFalseFar} / selected=${result.selected}（擦边≤3px: ${result.touchFalse}）` },
            { name: '② 渲染环确实穿过框（黄环像素 inBox>0）', pass: gpu.inBox > 0, detail: `inBox=${gpu.inBox} yellowCnt=${gpu.yellowCnt}` },
            { name: '③ 无 console/page error', pass: errors.length === 0, detail: errors.slice(0, 3).join(' | ') }
        ];
        const failed = checks.filter(c => !c.pass).length;

        out = { result, gpu, shot, checks, errors: errors.slice(0, 6), failed };
    } catch (err) {
        out = { fatal: String(err).slice(0, 500), errors: errors.slice(0, 6), failed: 1 };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 2));
    if (out.failed > 0) process.exitCode = 1;
})();
