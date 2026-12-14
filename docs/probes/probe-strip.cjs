// 边缘条带测量：rect 选左边缘竖条 x∈[40..300], y∈[20..150]，
// 抓选中 id 用渲染矩阵投影 —— 若 renderSx 系统性 > 300（出条带右侧）⇒ 管线映射在边缘有偏移；
// 若 renderSx 都在条带内 ⇒ 管线映射与渲染一致，死点是"该像素确实没有可选项"之外的别的原因。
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
                        for (let i = 0; i < mask.length && globalThis.__maskIds.length < 60; i++) {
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
                return { sx: (cx / cw2 * 0.5 + 0.5) * W, sy: (0.5 - (cy / cw2) * 0.5) * H };
            };

            sc.events.fire('select.none');
            await new Promise(r => setTimeout(r, 200));
            globalThis.__lastMaskHits = -1;
            globalThis.__maskIds = [];
            await sc.events.invoke('select.rect', 'set', {
                start: { x: 40 / W, y: 20 / H }, end: { x: 300 / W, y: 150 / H }
            });
            await new Promise(r => setTimeout(r, 900));
            const ids = (globalThis.__maskIds || []).map(id => {
                const p = project(id);
                return p ? +p.sx.toFixed(1) : -1;
            }).filter(v => v >= 0).sort((a, b) => a - b);
            sc.events.fire('select.none');
            return {
                maskHits: globalThis.__lastMaskHits,
                sampleCount: ids.length,
                renderSxMin: ids.length ? ids[0] : null,
                renderSxMax: ids.length ? ids[ids.length - 1] : null,
                renderSx: ids
            };
        });
        log(JSON.stringify(res, null, 1));
        await page.close();
    } finally {
        await browser.close();
    }
})();
