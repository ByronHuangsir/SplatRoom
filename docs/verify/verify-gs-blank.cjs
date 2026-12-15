// 真实模型（gs.ply）+ 绕 X +90°：框选窄带上方空白区，量化"框外选中"。
// usage: node docs/verify/verify-gs-blank.cjs [url] [model] [rotDeg]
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
                let ex = bb, ey = l1 - aU; const en = Math.hypot(ex, ey) || 1; ex /= en; ey /= en;
                const halfUp = Math.sqrt((rA * ey) ** 2 + (rB * ex) ** 2);
                const m = [];
                for (let c2 = 0; c2 < 4; c2++) for (let rr = 0; rr < 4; rr++) {
                    let acc = 0;
                    for (let k = 0; k < 4; k++) acc += P[k * 4 + rr] * V[c2 * 4 + k];
                    m[c2 * 4 + rr] = acc;
                }
                const cw = m[3] * wx + m[7] * wy + m[11] * wz + m[15];
                const cx = ((m[0] * wx + m[4] * wy + m[8] * wz + m[12]) / cw * 0.5 + 0.5) * tw;
                const cy = (1 - ((m[1] * wx + m[5] * wy + m[9] * wz + m[13]) / cw * 0.5 + 0.5)) * th;
                return { cx, cy, rA, rB, dirX: ex, dirY: ey, halfUp };
            };

            const selectedIds = () => { const a = []; for (let i = 0; i < total; i++) if ((state[i] & 1) !== 0) a.push(i); return a; };
            const rectSel = async (x0, y0, x1, y1) => {
                scene.events.fire('selection.resetRange');
                await sleep2(1000);
                await scene.events.invoke('select.rect', 'set', { start: { x: x0 / tw, y: y0 / th }, end: { x: x1 / tw, y: y1 / th } });
                await sleep2(9000);
                return selectedIds();
            };

            // 全屏框选（基准）
            const fullIds = await rectSel(0, 0, tw, th);
            const fullProj = fullIds.map(i => ellipseOf(i)).filter(Boolean);
            const fullY = fullProj.map(p => p.cy).sort((a, b) => a - b);
            const fullYmin = fullY[0], fullYmax = fullY[fullY.length - 1];

            // 窄带上方空白框选：y 从 fullYmin 往上（在窄带上方留一块空白）
            const blankY1 = Math.max(10, Math.floor(fullYmin - 30));
            const blankIds = await rectSel(0, 0, tw, blankY1);
            const blankProj = blankIds.map(i => ellipseOf(i)).filter(Boolean);
            // 框外选中：椭圆竖直范围与 [0, blankY1] 不相交（完全在下方）
            const outside = blankProj.filter(p => (p.cy - p.halfUp) > blankY1).length;
            const blankY = blankProj.map(p => p.cy);

            return {
                total,
                fullSelect: fullIds.length,
                fullY: { min: +fullYmin.toFixed(1), max: +fullYmax.toFixed(1) },
                blankRect: { y0: 0, y1: blankY1 },
                blankSelect: blankIds.length,
                blankOutside: outside,
                blankYminmax: blankY.length ? [+Math.min(...blankY).toFixed(1), +Math.max(...blankY).toFixed(1)] : null,
                blankSample: blankIds.slice(0, 10).map(i => { const p = ellipseOf(i); return p ? { cy: +p.cy.toFixed(1), halfUp: +p.halfUp.toFixed(1), top: +(p.cy - p.halfUp).toFixed(1) } : null; }),
                mode: scene.events.invoke('camera.mode')
            };
        }, ROT);

        const shot = path.join(__dirname, '..', '..', '_tmp', 'gs-blank-shot.png');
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
