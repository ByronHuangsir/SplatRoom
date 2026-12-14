// B（poseSnapshot 产物）vs mul(proj, view)（同一时刻手算）逐元素 diff。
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
        await page.evaluateOnNewDocument(() => {
            const OrigWorker = window.Worker;
            window.__selMsgs = [];
            window.Worker = function (url, opts) {
                const w = new OrigWorker(url, opts);
                const origPost = w.postMessage.bind(w);
                w.postMessage = (msg, tr) => {
                    try { if (msg && msg.type === 'select') window.__selMsgs.push(JSON.parse(JSON.stringify({ view: msg.view }, (k, v) => ArrayBuffer.isView(v) ? Array.from(v) : v))); } catch (e) {}
                    return origPost(msg, tr);
                };
                return w;
            };
            window.Worker.prototype = OrigWorker.prototype;
        });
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
        await sleep(8000);

        const res = await page.evaluate(async () => {
            const sc = window.scene;
            const cam = sc.camera;
            const mul = (a, b) => {
                const o = new Array(16);
                for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
                    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
                }
                return o;
            };
            const proj = Array.from(cam.camera.projectionMatrix.data);
            const view = Array.from(cam.camera.viewMatrix.data);
            const expect = mul(proj, view);
            const { width: W, height: H } = sc.targetSize;
            sc.events.fire('select.none');
            await new Promise(r => setTimeout(r, 150));
            globalThis.__selMsgs.length = 0;
            await sc.events.invoke('select.point', 'set', { x: 60 / W, y: 40 / H });
            await new Promise(r => setTimeout(r, 800));
            const B = (window.__selMsgs.pop() || {}).view;
            if (!B) return { error: 'no-msg' };
            const bp = B.viewProjection;
            const maxDiff = Math.max(...bp.map((v, i) => Math.abs(v - expect[i])));
            // 用 B 的矩阵 vs 用手算矩阵，对死点框重放（只投影一趟，数框内活中心）
            const data = (() => {
                const els = []; sc.forEachElement(e => els.push(e));
                const splat = els.find(e => e.numSplats !== undefined);
                return splat.splatData;
            })();
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const state = data.getProp('state');
            const n = data.numSplats;
            const world = B.worldTransform;
            const countBox = (m) => {
                let c = 0;
                for (let i = 0; i < n; i++) {
                    if ((state[i] & 6) !== 0) continue;
                    const lx = xs[i], ly = ys[i], lz = zs[i];
                    const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                    const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                    const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                    const cw = m[3] * px + m[7] * py + m[11] * pz + m[15];
                    if (!(cw > 0)) continue;
                    const ndcX = (m[0] * px + m[4] * py + m[8] * pz + m[12]) / cw;
                    const ndcY = (m[1] * px + m[5] * py + m[9] * pz + m[13]) / cw;
                    if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1) continue;
                    const sx = Math.floor((ndcX * 0.5 + 0.5) * W);
                    const sy = Math.floor((0.5 - ndcY * 0.5) * H);
                    if (Math.abs(sx - 60) <= 3 && Math.abs(sy - 40) <= 3) c++;
                }
                return c;
            };
            return {
                maxDiff_B_vs_expected: +maxDiff.toFixed(7),
                boxWithB: countBox(bp),
                boxWithExpected: countBox(expect),
                bProj: bp.slice(0, 8).map(v => +v.toFixed(5)),
                expProj: expect.slice(0, 8).map(v => +v.toFixed(5))
            };
        });
        log(JSON.stringify(res, null, 1));
        await page.close();
    } finally {
        await browser.close();
    }
})();
