// 反向测量：条带 mask 的全部 id，用我的投影算 (sx, sy, R)。
// 若存在 mask 行 my-sx ∈ 条带外（或 R 出深度窗）⇒ 管线映射与我不同，用样本拟合差异；
// 若全部落在条带内 ⇒ 管线 ⊆ 我的集合，但"我的 36 个不在管线里"⇒ 管线多了一条我看不到的过滤。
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
                        for (let i = 0; i < mask.length; i++) if (mask[i] === 255) globalThis.__maskIds.push(i);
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
            const camPos = cam.mainCamera.getPosition();
            const vd = cam.mainCamera.getRotation().transformVector({ x: 0, y: 0, z: -1 }, { x: 0, y: 0, z: 0 });
            const { width: W, height: H } = sc.targetSize;
            const myProj = (id) => {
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
                const R = (px - camPos.x) * vd.x + (py - camPos.y) * vd.y + (pz - camPos.z) * vd.z;
                return { sx: (cx / cw2 * 0.5 + 0.5) * W, sy: (0.5 - (cy / cw2) * 0.5) * H, R, cw: cw2 };
            };

            // 条带
            sc.events.fire('select.none');
            await new Promise(r => setTimeout(r, 150));
            globalThis.__maskIds = [];
            await sc.events.invoke('select.rect', 'set', {
                start: { x: 40 / W, y: 20 / H }, end: { x: 300 / W, y: 150 / H }
            });
            await new Promise(r => setTimeout(r, 900));
            const ids = (globalThis.__maskIds || []).slice();
            sc.events.fire('select.none');

            // 抽样 300 个（均匀跨 index 空间），算 my 投影
            const stride = Math.max(1, Math.floor(ids.length / 300));
            let outSide = 0, inSide = 0;
            const outliers = [];
            let sxMin = Infinity, sxMax = -Infinity, syMin = Infinity, syMax = -Infinity, rMin = Infinity, rMax = -Infinity;
            for (let k = 0; k < ids.length; k += stride) {
                const p = myProj(ids[k]);
                if (!p) { outSide++; outliers.push({ id: ids[k], behind: true }); continue; }
                sxMin = Math.min(sxMin, p.sx); sxMax = Math.max(sxMax, p.sx);
                syMin = Math.min(syMin, p.sy); syMax = Math.max(syMax, p.sy);
                rMin = Math.min(rMin, p.R); rMax = Math.max(rMax, p.R);
                if (p.sx < 40 || p.sx > 300 || p.sy < 20 || p.sy > 150) {
                    outSide++;
                    if (outliers.length < 15) outliers.push({ id: ids[k], sx: +p.sx.toFixed(1), sy: +p.sy.toFixed(1), R: +p.R.toFixed(4) });
                } else inSide++;
            }
            return {
                maskCount: ids.length,
                sampled: inSide + outSide,
                inside: inSide, outside: outSide,
                mySxRange: [+sxMin.toFixed(1), +sxMax.toFixed(1)],
                mySyRange: [+syMin.toFixed(1), +syMax.toFixed(1)],
                myRRange: [+rMin.toFixed(4), +rMax.toFixed(4)],
                outliers
            };
        });
        log(JSON.stringify(res, null, 1));
        await page.close();
    } finally {
        await browser.close();
    }
})();
