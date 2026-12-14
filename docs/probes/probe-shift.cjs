// 量偏移：hook applySelectionMask 抓下成功点击选中的 id 样本，
// 用渲染相机矩阵把它们投影到屏幕 —— 若它们不在点击框内而是整体偏移 ⇒ 量出偏移向量；
// 再反推管线的等效投影差异（aspect/fov/平移）。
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
                    try { if (msg && msg.type === 'select') window.__selMsgs.push('ok'); } catch (e) {}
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
        await sleep(10000);

        const res = await page.evaluate(async () => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const proto = Object.getPrototypeOf(splat.state);
            for (const nm of Object.getOwnPropertyNames(proto)) {
                const d = Object.getOwnPropertyDescriptor(proto, nm);
                if (d && typeof d.value === 'function' && nm === 'applySelectionMask') {
                    const orig = d.value;
                    proto[nm] = async function (preMask, mask, managed, op) {
                        globalThis.__maskIds = [];
                        for (let i = 0; i < mask.length && globalThis.__maskIds.length < 40; i++) {
                            if (mask[i] === 255) globalThis.__maskIds.push(i);
                        }
                        let hits = 0;
                        for (let i = 0; i < mask.length; i++) if (mask[i] === 255) hits++;
                        globalThis.__lastMaskHits = hits;
                        return orig.call(this, preMask, mask, managed, op);
                    };
                    break;
                }
            }

            const cam = sc.camera;
            const data = splat.splatData;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const n = data.numSplats;
            const proj = Array.from(cam.camera.projectionMatrix.data);
            const view = Array.from(cam.camera.viewMatrix.data);
            const world = Array.from(splat.entity.getWorldTransform().data);
            const { width: W, height: H } = sc.targetSize;
            const project = (id) => {
                const lx = xs[id], ly = ys[id], lz = zs[id];
                const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                const cw = proj[3] * px + proj[7] * py + proj[11] * pz + proj[15];
                const vx = view[0] * px + view[4] * py + view[8] * pz + view[12];
                const vy = view[1] * px + view[5] * py + view[9] * pz + view[13];
                const vz = view[2] * px + view[6] * py + view[10] * pz + view[14];
                const cw2 = proj[3] * vx + proj[7] * vy + proj[11] * vz + proj[15];
                const cx = proj[0] * vx + proj[4] * vy + proj[8] * vz + proj[12];
                const cy = proj[1] * vx + proj[5] * vy + proj[9] * vz + proj[13];
                if (!(cw2 > 0)) return null;
                const ndcX = cx / cw2, ndcY = cy / cw2;
                return { sx: (ndcX * 0.5 + 0.5) * W, sy: (0.5 - ndcY * 0.5) * H };
            };

            const run = async (clickX, clickY) => {
                sc.events.fire('select.none');
                await new Promise(r => setTimeout(r, 150));
                globalThis.__lastMaskHits = -1;
                globalThis.__maskIds = [];
                await sc.events.invoke('select.point', 'set', { x: clickX / W, y: clickY / H });
                await new Promise(r => setTimeout(r, 700));
                const ids = (globalThis.__maskIds || []).map(id => {
                    const p = project(id);
                    return p ? { id, renderSx: +p.sx.toFixed(1), renderSy: +p.sy.toFixed(1), dx: +(p.sx - clickX).toFixed(1), dy: +(p.sy - clickY).toFixed(1) } : { id, behind: true };
                });
                return { click: [clickX, clickY], maskHits: globalThis.__lastMaskHits, sample: ids.slice(0, 12) };
            };

            const alive = await run(660, 40);
            const dead = await run(60, 40);
            sc.events.fire('select.none');
            return { alive, dead, W, H };
        });
        log(JSON.stringify(res, null, 1));
        await page.close();
    } finally {
        await browser.close();
    }
})();
