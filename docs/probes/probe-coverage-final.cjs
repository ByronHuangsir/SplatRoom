// 修正版统计（无双重变换）：距离场 + 死点率 + 死点处的最近中心距离。
// 结论目标：单击选择 = "7×7 框内必须有高斯中心"，可见表面像素被"中心在框外的大椭圆"覆盖时
// 必然落空 —— 量化这种像素在内容区里的占比（默认取景 + 近景取景）。
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(() => {
            try { globalThis.__SPLATROOM_MOTION_QUALITY__ = false; } catch (e) {}
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
        });
        await page.evaluate(async () => {
            const buf = await fetch('./splat_38000.ply').then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: 'splat_38000.ply', contents: new File([buf], 'splat_38000.ply') }]);
        });
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 600000 });
        await sleep(10000);

        const measure = () => page.evaluate(async () => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const state = data.getProp('state');
            const n = data.numSplats;
            const cam = sc.camera;
            // 正确投影：world 手动变换局部坐标 → view → proj（world 只应用一次）
            const proj = cam.camera.projectionMatrix.data;
            const view = cam.camera.viewMatrix.data;
            const world = splat.entity.getWorldTransform().data;
            const { width: W, height: H } = sc.targetSize;
            const covered = new Uint8Array(W * H);
            for (let i = 0; i < n; i++) {
                if ((state[i] & 6) !== 0) continue;
                const lx = xs[i], ly = ys[i], lz = zs[i];
                const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                const vx = view[0] * px + view[4] * py + view[8] * pz + view[12];
                const vy = view[1] * px + view[5] * py + view[9] * pz + view[13];
                const vz = view[2] * px + view[6] * py + view[10] * pz + view[14];
                const cw = proj[3] * vx + proj[7] * vy + proj[11] * vz + proj[15];
                if (!(cw > 0)) continue;
                const cx = proj[0] * vx + proj[4] * vy + proj[8] * vz + proj[12];
                const cy = proj[1] * vx + proj[5] * vy + proj[9] * vz + proj[13];
                const ndcX = cx / cw, ndcY = cy / cw;
                if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1) continue;
                const sx = Math.floor((ndcX * 0.5 + 0.5) * W);
                const sy = Math.floor((0.5 - ndcY * 0.5) * H);
                if (sx >= 0 && sx < W && sy >= 0 && sy < H) covered[sy * W + sx] = 1;
            }
            // 两趟 chamfer（切比雪夫近似）
            const INF = 65535;
            const d = new Uint16Array(W * H).fill(INF);
            for (let p = 0; p < W * H; p++) if (covered[p]) d[p] = 0;
            for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
                const p = y * W + x; if (d[p] === 0) continue;
                let v = d[p];
                if (x > 0) v = Math.min(v, d[p - 1] + 1);
                if (y > 0) v = Math.min(v, d[p - W] + 1);
                if (x > 0 && y > 0) v = Math.min(v, d[p - W - 1] + 1);
                if (x < W - 1 && y > 0) v = Math.min(v, d[p - W + 1] + 1);
                d[p] = v;
            }
            for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
                const p = y * W + x; if (d[p] === 0) continue;
                let v = d[p];
                if (x < W - 1) v = Math.min(v, d[p + 1] + 1);
                if (y < H - 1) v = Math.min(v, d[p + W] + 1);
                if (x < W - 1 && y < H - 1) v = Math.min(v, d[p + W + 1] + 1);
                if (x > 0 && y < H - 1) v = Math.min(v, d[p + W - 1] + 1);
                d[p] = v;
            }
            const stats = {};
            for (const R of [30, 50]) {
                let content = 0, dead3 = 0, dead6 = 0, dead12 = 0, sum = 0, mx = 0;
                for (let p = 0; p < W * H; p++) {
                    if (d[p] > R) continue;
                    content++;
                    sum += d[p];
                    if (d[p] > mx) mx = d[p];
                    if (d[p] > 3) dead3++;
                    if (d[p] > 6) dead6++;
                    if (d[p] > 12) dead12++;
                }
                stats['R' + R] = {
                    content,
                    avgDist: +(sum / content).toFixed(2),
                    maxDist: mx,
                    dead3: +(dead3 / content * 100).toFixed(1),
                    dead6: +(dead6 / content * 100).toFixed(1),
                    dead12: +(dead12 / content * 100).toFixed(1)
                };
            }
            // 死点处最近中心距离
            const nearAt = (px, py) => {
                let best = Infinity;
                for (let y = Math.max(0, py - 40); y <= Math.min(H - 1, py + 40); y++) {
                    for (let x = Math.max(0, px - 40); x <= Math.min(W - 1, px + 40); x++) {
                        if (covered[y * W + x]) {
                            const dd = Math.max(Math.abs(x - px), Math.abs(y - py));
                            if (dd < best) best = dd;
                        }
                    }
                }
                return best === Infinity ? null : best;
            };
            return { stats, dead: { p60x40: nearAt(60, 40), p160x135: nearAt(160, 135), p660x40: nearAt(660, 40) }, W, H };
        });

        const r1 = await measure();
        log('默认取景: ' + JSON.stringify(r1.stats));
        log('死点最近中心距离: ' + JSON.stringify(r1.dead));

        // 近景
        await page.evaluate(() => {
            const cam = window.scene.camera;
            const fp = cam.focalPoint;
            cam.focus({ focalPoint: fp, radius: 0.3, speed: 0 });
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        });
        await sleep(2500);
        const r2 = await measure();
        log('近景取景: ' + JSON.stringify(r2.stats));
        log('\nJSON ' + JSON.stringify({ default: r1, closeup: r2 }));
        await page.close();
    } finally {
        await browser.close();
    }
})();
