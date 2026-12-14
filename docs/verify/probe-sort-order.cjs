// 排序方向实证：近处高斯是否盖住远处高斯（back-to-front 才正确）。
// 夹具：S0 近(橙) 大、S1 中(米) 偏移、S2 远(蓝) 与 S0 同轴 ⇒ S0 应盖住 S2。
// 读渲染画面中心的像素颜色：橙 ⇒ 近的在前（正确）；蓝 ⇒ 远的在前（顺序反了）。
// usage: node docs/verify/probe-sort-order.cjs [url] [model]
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
    let out = null;
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', e => errors.push('pageerror: ' + String(e).slice(0, 250)));
        page.on('console', m => { if (m.type() === 'error' && !/^\[step\]/.test(m.text())) errors.push('console: ' + m.text().slice(0, 200)); });

        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);
        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }])
                .catch(e => console.error('[step] import-reject ' + String(e).slice(0, 200)));
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 600000, polling: 500 });
        await sleep(4000);

        const result = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const splat = scene.getElementsByType('splat')[0];
            const data = splat.splatData;
            const g = (p) => data.getProp(p);
            const xs = g('x'), ys = g('y'), zs = g('z');
            const wt = splat.entity.getWorldTransform().data;
            const numSplats = data.numSplats;

            // 每个高斯的世界中心 + 视深度（clip.w）+ 颜色
            const cam = scene.camera.camera;
            const V = cam.viewMatrix.data, P = cam.projectionMatrix.data;
            const info = [];
            for (let i = 0; i < numSplats; i++) {
                const lx = xs[i], ly = ys[i], lz = zs[i];
                const wx = wt[0] * lx + wt[4] * ly + wt[8] * lz + wt[12];
                const wy = wt[1] * lx + wt[5] * ly + wt[9] * lz + wt[13];
                const wz = wt[2] * lx + wt[6] * ly + wt[10] * lz + wt[14];
                const vx = V[0] * wx + V[4] * wy + V[8] * wz + V[12];
                const vy = V[1] * wx + V[5] * wy + V[9] * wz + V[13];
                const vz = V[2] * wx + V[6] * wy + V[10] * wz + V[14];
                const cw = P[3] * vx + P[7] * vy + P[11] * vz + P[15];
                const cx = ((P[0] * vx + P[4] * vy + P[8] * vz + P[12]) / cw * 0.5 + 0.5) * scene.targetSize.width;
                const cy = (1 - ((P[1] * vx + P[5] * vy + P[9] * vz + P[13]) / cw * 0.5 + 0.5)) * scene.targetSize.height;
                const dc = g('f_dc_0')[i], dg = g('f_dc_1')[i], db = g('f_dc_2')[i];
                info.push({ i, cw: +cw.toFixed(3), cx: +cx.toFixed(1), cy: +cy.toFixed(1), color: [dc, dg, db].map(v => +v.toFixed(3)) });
            }
            info.sort((a, b) => a.cw - b.cw);
            return { info, unified: globalThis.__SPLATROOM_UNIFIED__ };
        });

        // 截屏 + 读中心像素（离中心最近的两个球的重叠区）
        const shotB64 = await page.screenshot({ encoding: 'base64' });
        const px = await page.evaluate(async (b64, targets) => {
            const img = new Image();
            img.src = 'data:image/png;base64,' + b64;
            await new Promise(r => { img.onload = r; });
            const cv = document.createElement('canvas');
            cv.width = img.width; cv.height = img.height;
            const ctx = cv.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const out = [];
            for (const t of targets) {
                const x = Math.round(t.cx), y = Math.round(t.cy);
                if (x < 0 || y < 0 || x >= cv.width || y >= cv.height) { out.push({ ...t, pixel: null }); continue; }
                const d = ctx.getImageData(x, y, 1, 1).data;
                out.push({ ...t, pixel: [d[0], d[1], d[2]] });
            }
            return out;
        }, shotB64, result.info);

        out = { result: { unified: result.unified, info: result.info }, pixels: px, errors: errors.slice(0, 6), failed: 0 };
    } catch (err) {
        out = { fatal: String(err).slice(0, 600), errors: errors.slice(0, 6), failed: 1 };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 1));
})();
