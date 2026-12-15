// 真实模型程序化诊断：量化"空白处框选，选中的是下方高斯"。
// 全屏框选后，对每个选中的高斯算 raster 椭圆屏幕投影（中心 + 半轴）；
// 再框选屏幕顶部 1/4（最可能空白），看选中的高斯投影是否落在框外（下方）。
// usage: node docs/verify/verify-gs-diag.cjs [url] [model] [rotDeg]
const puppeteer = require('puppeteer-core');
const path = require('path');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const TARGET = process.argv[2] || 'http://localhost:3000/';
const MODEL = process.argv[3] || 'gs.ply';
const ROT = Number(process.argv[4] || 90);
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
        page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('[step]')) errors.push('console: ' + m.text().slice(0, 200)); });

        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);
        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 1500000, polling: 1000 });
        await sleep(5000);

        const result = await page.evaluate(async (rotDeg) => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const splat = scene.getElementsByType('splat')[0];
            const state = splat.splatData.getProp('state');
            const g = (p) => splat.splatData.getProp(p);
            const total = splat.splatData.numSplats;
            const xs = g('x'), ys = g('y'), zs = g('z');
            const s0 = g('scale_0'), s1 = g('scale_1'), s2 = g('scale_2');
            const r0 = g('rot_0'), r1 = g('rot_1'), r2 = g('rot_2'), r3 = g('rot_3');

            scene.events.fire('selection', splat);
            await sleep2(800);
            splat.entity.setLocalEulerAngles(rotDeg, 0, 0);
            await sleep2(2000);
            scene.events.fire('camera.focus');
            await sleep2(6000);
            scene.events.fire('camera.setMode', 'rings');
            scene.events.fire('selection.setUseDepth', true);
            await sleep2(3000);

            const cam = scene.camera.camera;
            const V = cam.viewMatrix.data;
            const P = cam.projectionMatrix.data;
            const { width: tw, height: th } = scene.targetSize;
            const wt = splat.entity.getWorldTransform().data;
            const vmin = Math.min(1024, Math.min(tw, th));

            // 对单个 splat 算 raster 椭圆投影（与 src/splat/splat-ellipse2d.ts 同源）
            const ellipseOf = (i) => {
                const wx = wt[0] * xs[i] + wt[4] * ys[i] + wt[8] * zs[i] + wt[12];
                const wy = wt[1] * xs[i] + wt[5] * ys[i] + wt[9] * zs[i] + wt[13];
                const wz = wt[2] * xs[i] + wt[6] * ys[i] + wt[10] * zs[i] + wt[14];
                const vx = V[0] * wx + V[4] * wy + V[8] * wz + V[12];
                const vy = V[1] * wx + V[5] * wy + V[9] * wz + V[13];
                const vz = V[2] * wx + V[6] * wy + V[10] * wz + V[14];
                if (vz > 0) return null;
                const vzc = Math.min(vz, -0.001);
                const J1 = (tw * P[0]) / vzc;
                const qn = Math.hypot(r0[i], r1[i], r2[i], r3[i]) || 1;
                const nw = r0[i] / qn, nx = r1[i] / qn, ny = r2[i] / qn, nz = r3[i] / qn;
                const rot = (rx, ry, rz) => {
                    const tx = 2 * (ny * rz - nz * ry), ty = 2 * (nz * rx - nx * rz), tz = 2 * (nx * ry - ny * rx);
                    return [rx + nw * tx + (ny * tz - nz * ty), ry + nw * ty + (nz * tx - nx * tz), rz + nw * tz + (nx * ty - ny * tx)];
                };
                const sgv = [Math.exp(s0[i]), Math.exp(s1[i]), Math.exp(s2[i])];
                const w0 = [V[0], V[4], V[8]], w1 = [V[1], V[5], V[9]];
                const p0 = rot(...w0).map((v, k) => v * sgv[k]);
                const p1 = rot(...w1).map((v, k) => v * sgv[k]);
                const J12 = J1 * J1;
                const aU = J12 * (p0[0] ** 2 + p0[1] ** 2 + p0[2] ** 2) + 0.3;
                const bU = J12 * (p0[0] * p1[0] + p0[1] * p1[1] + p0[2] * p1[2]);
                const cU = J12 * (p1[0] ** 2 + p1[1] ** 2 + p1[2] ** 2) + 0.3;
                const bb = -bU;
                const mid = 0.5 * (aU + cU), rad = Math.hypot(0.5 * (aU - cU), bb);
                const l1 = mid + rad, l2 = Math.max(mid - rad, 0.1);
                const rA = 2 * Math.min(Math.sqrt(2 * l1), vmin);
                const rB = 2 * Math.min(Math.sqrt(2 * l2), vmin);
                // 中心
                const m = [];
                for (let c2 = 0; c2 < 4; c2++) for (let rr = 0; rr < 4; rr++) {
                    let acc = 0;
                    for (let k = 0; k < 4; k++) acc += P[k * 4 + rr] * V[c2 * 4 + k];
                    m[c2 * 4 + rr] = acc;
                }
                const cw = m[3] * wx + m[7] * wy + m[11] * wz + m[15];
                const cx = ((m[0] * wx + m[4] * wy + m[8] * wz + m[12]) / cw * 0.5 + 0.5) * tw;
                const cy = (1 - ((m[1] * wx + m[5] * wy + m[9] * wz + m[13]) / cw * 0.5 + 0.5)) * th;
                let ex = bb, ey = l1 - aU; const en = Math.hypot(ex, ey) || 1; ex /= en; ey /= en;
                const halfUp = Math.sqrt((rA * ey) ** 2 + (rB * ex) ** 2);
                return { cx, cy, rA, rB, dirX: ex, dirY: ey, halfUp };
            };

            const selectedIds = () => {
                const arr = [];
                for (let i = 0; i < total; i++) if ((state[i] & 1) !== 0) arr.push(i);
                return arr;
            };
            const count = () => selectedIds().length;
            const rectSel = async (x0, y0, x1, y1) => {
                scene.events.fire('selection.resetRange');
                await sleep2(1000);
                await scene.events.invoke('select.rect', 'set', { start: { x: x0 / tw, y: y0 / th }, end: { x: x1 / tw, y: y1 / th } });
                await sleep2(8000);
                return selectedIds();
            };

            // 全屏框选
            const fullIds = await rectSel(0, 0, tw, th);
            const fullProj = fullIds.map(i => ellipseOf(i)).filter(Boolean);
            const fullY = fullProj.map(p => p.cy);
            const fullYmin = Math.min(...fullY), fullYmax = Math.max(...fullY);
            const fullYmed = fullY.sort((a, b) => a - b)[Math.floor(fullY.length / 2)];

            // 多区域框选扫描（窄带视角下，找"空白框选选中窄带高斯"）
            const bands = [];
            const bandRects = [
                ["top", 0, 0.25 * th],
                ["mid-upper", 0.25 * th, 0.44 * th],
                ["band", 0.44 * th, 0.62 * th],
                ["bottom", 0.62 * th, th]
            ];
            for (const [name, y0, y1] of bandRects) {
                const ids = await rectSel(0, y0, tw, y1);
                let outside = 0, outsideSample = [];
                for (const i of ids) {
                    const p = ellipseOf(i);
                    if (!p) continue;
                    const above = (p.cy + p.halfUp) < y0;
                    const below = (p.cy - p.halfUp) > y1;
                    if (above || below) {
                        outside++;
                        if (outsideSample.length < 5) outsideSample.push({ cy: +p.cy.toFixed(1), halfUp: +p.halfUp.toFixed(1), dir: above ? "above" : "below" });
                    }
                }
                bands.push({ name, y0: +y0.toFixed(0), y1: +y1.toFixed(0), select: ids.length, outside, outsideSample });
            }
            return {
                total,
                fullSelect: fullIds.length,
                fullY: { min: +fullYmin.toFixed(1), med: +fullYmed.toFixed(1), max: +fullYmax.toFixed(1) },
                                bands,
                mode: scene.events.invoke('camera.mode')
            };
        }, ROT);

        const shot = path.join(__dirname, '..', '..', '_tmp', 'gs-diag-shot.png');
        await page.screenshot({ path: shot });

        out = { result, shot, errors: errors.slice(0, 8), failed: 0 };
    } catch (err) {
        out = { fatal: String(err).slice(0, 500), errors: errors.slice(0, 8), failed: 1 };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 2));
    if (out.failed > 0) process.exitCode = 1;
})();
