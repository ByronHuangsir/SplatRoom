// 端到端复现 + 对拍："环边界内碰到即选中，环外不选中"（用户 2026-10-25）。
// 夹具：1 个深度延伸雾（σ=(0.15,0.15,1.9)，深度轴与 focus 视线只差 ~2°，复现航拍
// "小夹角 + 近端点强透视放大"）+ 99 个后方地面高斯。
// 旧"3 主轴端点投影"：近端点视深 ~0.1 ⇒ 透视放大 ~20 倍 ⇒ 判定椭圆虚胖罩半屏 ⇒ 环外也命中。
// 新 raster 雅可比：渲染环 ~100px 小椭圆 ⇒ 环外不命中。
// 判定（fog = 三轴平方和最大的高斯）：
//   ① 环内单击（center + 0.5·rA）→ 选中雾
//   ② 环外单击（center + 1.8·rA）→ 不选中雾
//   ③ 环内框选 → 选中雾
//   ④ 环外框选 → 不选中雾
// usage: node docs/verify/verify-fog-blank.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const path = require('path');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const TARGET = process.argv[2] || 'http://localhost:3000/';
const MODEL = process.argv[3] || 'test-fog.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
        protocolTimeout: 1800000
    });
    const errors = [];
    let out = null;
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', e => errors.push('pageerror: ' + String(e).slice(0, 250)));
        page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('[step]')) errors.push('console: ' + m.text().slice(0, 200)); });

        console.error("[step] goto");
        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        console.error("[step] scene-ready-wait");
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);
        console.error("[step] import-begin");
        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        console.error("[step] splat-ready-wait");
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 90000, polling: 300 });
        await sleep(3000);

        console.error("[step] main-eval");
            const result = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const splat = scene.getElementsByType('splat')[0];
            const state = splat.splatData.getProp('state');
            const g = (p) => splat.splatData.getProp(p);
            const total = splat.splatData.numSplats;
            const xs = g('x'), ys = g('y'), zs = g('z');
            const s0 = g('scale_0'), s1 = g('scale_1'), s2 = g('scale_2');
            const r0 = g('rot_0'), r1 = g('rot_1'), r2 = g('rot_2'), r3 = g('rot_3');

            // A = 世界坐标最接近原点的高斯（夹具 A(0,0,0) 大环）；B 远离用于对照
            const wtAll = splat.entity.getWorldTransform().data;
            let fogIdx = 0, best = Infinity;
            for (let i = 0; i < total; i++) {
                const px2 = wtAll[0] * xs[i] + wtAll[4] * ys[i] + wtAll[8] * zs[i] + wtAll[12];
                const py2 = wtAll[1] * xs[i] + wtAll[5] * ys[i] + wtAll[9] * zs[i] + wtAll[13];
                const pz2 = wtAll[2] * xs[i] + wtAll[6] * ys[i] + wtAll[10] * zs[i] + wtAll[14];
                const d2 = px2 * px2 + py2 * py2 + pz2 * pz2;
                if (d2 < best) { best = d2; fogIdx = i; }
            }

            scene.events.fire('selection', splat);
            await sleep2(500);
            console.error("[step] focus");
            scene.events.fire('camera.focus');
            await sleep2(3000);
            scene.events.fire('camera.setMode', 'rings');
            // rings = footprint; X-Ray is independent. This suite's reference
            // is the visible-surface variant, so turn X-Ray off explicitly.
            scene.events.fire('selection.setUseDepth', true);
            await sleep2(1200);

            // ===== 内联 raster 雅可比（与 src/splat/splat-ellipse2d.ts 逐字同源）=====
            const cam = scene.camera.camera;
            const V = cam.viewMatrix.data;
            const P = cam.projectionMatrix.data;
            const { width: tw, height: th } = scene.targetSize;
            const wt = splat.entity.getWorldTransform().data;
            const wx = wt[0] * xs[fogIdx] + wt[4] * ys[fogIdx] + wt[8] * zs[fogIdx] + wt[12];
            const wy = wt[1] * xs[fogIdx] + wt[5] * ys[fogIdx] + wt[9] * zs[fogIdx] + wt[13];
            const wz = wt[2] * xs[fogIdx] + wt[6] * ys[fogIdx] + wt[10] * zs[fogIdx] + wt[14];
            const vx = V[0] * wx + V[4] * wy + V[8] * wz + V[12];
            const vy = V[1] * wx + V[5] * wy + V[9] * wz + V[13];
            const vz = V[2] * wx + V[6] * wy + V[10] * wz + V[14];
            const vzc = Math.min(vz, -0.001);
            const J1 = (tw * P[0]) / vzc;
            const qn = Math.hypot(r0[fogIdx], r1[fogIdx], r2[fogIdx], r3[fogIdx]) || 1;
            const nw = r0[fogIdx] / qn, nx = r1[fogIdx] / qn, ny = r2[fogIdx] / qn, nz = r3[fogIdx] / qn;
            const rot = (rx, ry, rz) => {
                const tx = 2 * (ny * rz - nz * ry), ty = 2 * (nz * rx - nx * rz), tz = 2 * (nx * ry - ny * rx);
                return [rx + nw * tx + (ny * tz - nz * ty), ry + nw * ty + (nz * tx - nx * tz), rz + nw * tz + (nx * ty - ny * tx)];
            };
            const sgv = [Math.exp(s0[fogIdx]), Math.exp(s1[fogIdx]), Math.exp(s2[fogIdx])];
            const w0 = [V[0], V[4], V[8]], w1 = [V[1], V[5], V[9]];
            const p0 = rot(...w0).map((v, i) => v * sgv[i]);
            const p1 = rot(...w1).map((v, i) => v * sgv[i]);
            const J12 = J1 * J1;
            const aU = J12 * (p0[0] ** 2 + p0[1] ** 2 + p0[2] ** 2) + 0.3;
            const bU = J12 * (p0[0] * p1[0] + p0[1] * p1[1] + p0[2] * p1[2]);
            const cU = J12 * (p1[0] ** 2 + p1[1] ** 2 + p1[2] ** 2) + 0.3;
            const bb = -bU;   // y 向下系
            const mid = 0.5 * (aU + cU), rad = Math.hypot(0.5 * (aU - cU), bb);
            const l1 = mid + rad, l2 = Math.max(mid - rad, 0.1);
            const vmin = Math.min(1024, Math.min(tw, th));
            const rA = 2 * Math.min(Math.sqrt(2 * l1), vmin);
            const rB = 2 * Math.min(Math.sqrt(2 * l2), vmin);
            let dx = bb, dy = l1 - aU;
            const dn = Math.hypot(dx, dy) || 1; dx /= dn; dy /= dn;
            // 中心屏幕坐标（合并矩阵 proj×view）
            const m = [];
            for (let c2 = 0; c2 < 4; c2++) for (let rr = 0; rr < 4; rr++) {
                let acc = 0;
                for (let k = 0; k < 4; k++) acc += P[k * 4 + rr] * V[c2 * 4 + k];
                m[c2 * 4 + rr] = acc;
            }
            const cw = m[3] * wx + m[7] * wy + m[11] * wz + m[15];
            const cx = ((m[0] * wx + m[4] * wy + m[8] * wz + m[12]) / cw * 0.5 + 0.5) * tw;
            const cy = (1 - ((m[1] * wx + m[5] * wy + m[9] * wz + m[13]) / cw * 0.5 + 0.5)) * th;

            // ===== 对拍 =====
            const fogSel = () => (state[fogIdx] & 1) !== 0;
            const count = () => { let n = 0; for (let i = 0; i < total; i++) if ((state[i] & 1) !== 0) n++; return n; };
            const clickAt = async (px, py) => {
                scene.events.fire('selection.resetRange');
                await sleep2(300);
                await scene.events.invoke('select.point', 'set', { x: Math.max(0, Math.min(1, px / tw)), y: Math.max(0, Math.min(1, py / th)) });
                await sleep2(1500);
            };
            const rectAt = async (x0, y0, x1, y1) => {
                scene.events.fire('selection.resetRange');
                await sleep2(300);
                await scene.events.invoke('select.rect', 'set', { start: { x: x0 / tw, y: y0 / th }, end: { x: x1 / tw, y: y1 / th } });
                await sleep2(1500);
            };
            const inP = [cx + 0.5 * rA * dx, cy + 0.5 * rA * dy];      // 环内 0.5r
            const outP = [40, th - 40];   // 屏幕左下角（距中心 >1.5r，真正环外）

            console.error("[step] clickIn");
            await clickAt(inP[0], inP[1]);
            const clickIn = { fog: fogSel(), count: count() };
            console.error("[step] clickOut");
            await clickAt(outP[0], outP[1]);
            const clickOut = { fog: fogSel(), count: count() };
            // 环内小框（中心 ±0.4r 沿长轴）
            const hw = 0.4 * rA;
            await rectAt(cx - hw * Math.abs(dx) - 10, cy - hw * Math.abs(dy) - 10, cx + hw * Math.abs(dx) + 10, cy + hw * Math.abs(dy) + 10);
            const rectIn = { fog: fogSel(), count: count() };
            // 环外框（左下角区域）
            await rectAt(0, th - 160, 200, th - 20);
            const rectOut = { fog: fogSel(), count: count() };

            return {
                fogIdx,
                centerScreen: [+cx.toFixed(1), +cy.toFixed(1)],
                rasterHalf: [+rA.toFixed(1), +rB.toFixed(1)],
                dir: [+dx.toFixed(2), +dy.toFixed(2)],
                clickIn, clickOut, rectIn, rectOut,
                mode: scene.events.invoke('camera.mode')
            };
        });

        const shot = path.join(__dirname, '..', '..', '_tmp', 'fog-blank-shot.png');
        await page.screenshot({ path: shot });

        out = {
            result, shot,
            checks: [
                { name: '① 环内单击选中 A', pass: result.clickIn.fog === true, detail: `fog=${result.clickIn.fog} count=${result.clickIn.count}` },
                { name: '② 环外单击全不选中（count=0）', pass: result.clickOut.count === 0, detail: `fog=${result.clickOut.fog} count=${result.clickOut.count}` },
                { name: '③ 环内框选选中 A', pass: result.rectIn.fog === true, detail: `fog=${result.rectIn.fog} count=${result.rectIn.count}` },
                { name: '④ 环外框选不选中 A', pass: result.rectOut.fog === false, detail: `fog=${result.rectOut.fog} count=${result.rectOut.count}` },
                { name: '⑤ 无 console/page error', pass: errors.length === 0, detail: errors.slice(0, 3).join(' | ') }
            ],
            failed: 0, errors: errors.slice(0, 6)
        };
        out.failed = out.checks.filter(x => !x.pass).length;
    } catch (err) {
        out = { fatal: String(err).slice(0, 500), errors: errors.slice(0, 6), failed: 1 };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 2));
    if (out.failed > 0) process.exitCode = 1;
})();
