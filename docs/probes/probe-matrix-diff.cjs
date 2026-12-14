// 矩阵对比：poseSnapshot（管线用）vs 同一时刻直接读的相机矩阵。
// A = 点击前读、B = msg.view.viewProjection（管线在 invoke 内部捕获）、C = 点击后读。
// 若 A==C 但 B≠A ⇒ poseSnapshot 读的不是这个矩阵源（有别的来源/被别的状态覆盖）。
// 若 A≠C ⇒ 相机仍在动画。
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        protocolTimeout: 900000,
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
                    try {
                        if (msg && msg.type === 'select') {
                            window.__selMsgs.push(JSON.parse(JSON.stringify({ view: msg.view }, (k, v) => ArrayBuffer.isView(v) ? Array.from(v) : v)));
                        }
                    } catch (e) {}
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
            const readM = () => ({
                proj: Array.from(cam.camera.projectionMatrix.data).map(v => +v.toFixed(6)),
                view: Array.from(cam.camera.viewMatrix.data).map(v => +v.toFixed(6))
            });
            const A = readM();
            const { width: W, height: H } = sc.targetSize;
            sc.events.fire('select.none');
            await new Promise(r => setTimeout(r, 150));
            globalThis.__selMsgs.length = 0;
            await sc.events.invoke('select.point', 'set', { x: 60 / W, y: 40 / H });
            await new Promise(r => setTimeout(r, 800));
            const C = readM();
            const B = (window.__selMsgs.pop() || {}).view;
            const diff = (u, v) => Math.max(...u.map((x, i) => Math.abs(x - v[i])));
            // 由投影矩阵反推 fov/aspect：proj[0]=f/aspect? PlayCanvas: proj[5]=f, proj[0]=f/aspect
            const fovInfo = (p) => {
                const f = p[5];
                const fovY = 2 * Math.atan(1 / f) * 180 / Math.PI;
                const aspect = f / p[0];
                return { fovY: +fovY.toFixed(2), aspect: +aspect.toFixed(4) };
            };
            const maxDiffAC = Math.max(diff(A.proj, C.proj), diff(A.view, C.view));
            const maxDiffAB = B ? Math.max(diff(A.proj, B.viewProjection.slice(0, 16)), diff(A.view, B.viewProjection.slice(16))) : -1;
            // B 的 view 平移分量（第 13-15 元素 = 相机位置）
            return {
                maxDiff_AC: +maxDiffAC.toFixed(6),
                maxDiff_AB: +maxDiffAB.toFixed(6),
                fovA: fovInfo(A.proj),
                fovB: B ? fovInfo(B.viewProjection.slice(0, 16)) : null,
                viewTransA: A.view.slice(12, 15).map(v => +v.toFixed(4)),
                viewTransB: B ? B.viewProjection.slice(16 + 12, 16 + 15).map(v => +v.toFixed(4)) : null,
                camPos: (() => { const p = cam.mainCamera.getPosition(); return { x: +p.x.toFixed(4), y: +p.y.toFixed(4), z: +p.z.toFixed(4) }; })(),
                focalPoint: (() => { const f = cam.focalPoint; return { x: +f.x.toFixed(4), y: +f.y.toFixed(4), z: +f.z.toFixed(4) }; })(),
                distance: +(cam.distance ?? -1).toFixed(4),
                hasMsg: !!B
            };
        });
        log(JSON.stringify(res, null, 1));
        await page.close();
    } finally {
        await browser.close();
    }
})();
