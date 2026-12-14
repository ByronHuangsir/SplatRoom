// 终极鉴别：同一会话内
//   1. rect 条带 [40..300]×[20..150] → 全量选中 id 集合
//   2. point 点击 (60,40) → maskHits
//   3. 已知 36 个"框内活中心" id（上次 state-cmp 探针测得的那批行号附近重新计算）是否在条带集合里
// 若在 ⇒ rect 能选中它们而 point 不能 ⇒ point 路径（spec/bounds/region）特有问题
// 若不在 ⇒ 管线对这些行的投影 sx/sy 不在条带内 ⇒ 投影循环与渲染映射不一致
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
                        globalThis.__maskIds = new Set();
                        for (let i = 0; i < mask.length; i++) if (mask[i] === 255) globalThis.__maskIds.add(i);
                        globalThis.__lastMaskHits = globalThis.__maskIds.size;
                        return orig.call(this, preMask, mask, managed, op);
                    };
                    break;
                }
            }

            const cam = sc.camera;
            const data = splat.splatData;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const state = data.getProp('state');
            const n = data.numSplats;
            const proj = Array.from(cam.camera.projectionMatrix.data);
            const view = Array.from(cam.camera.viewMatrix.data);
            const world = Array.from(splat.entity.getWorldTransform().data);
            const mul = (a, b, out) => {
                for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
                    out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
                }
            };
            const tmp = new Float64Array(16), m = new Float64Array(16);
            mul(view, world, tmp); mul(proj, tmp, m);
            const { width: W, height: H } = sc.targetSize;

            // 死点 (60,40) 的 7×7 框内活中心 id 集合（我的口径）
            const boxIds = [];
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
                if (Math.abs(sx - 60) <= 3 && Math.abs(sy - 40) <= 3) boxIds.push(i);
            }

            // rect 条带
            sc.events.fire('select.none');
            await new Promise(r => setTimeout(r, 150));
            globalThis.__lastMaskHits = -1;
            globalThis.__maskIds = new Set();
            await sc.events.invoke('select.rect', 'set', {
                start: { x: 40 / W, y: 20 / H }, end: { x: 300 / W, y: 150 / H }
            });
            await new Promise(r => setTimeout(r, 900));
            const strip = globalThis.__maskIds;
            const stripHits = globalThis.__lastMaskHits;
            const inStrip = boxIds.filter(id => strip.has(id));

            // point 点击（同点）
            sc.events.fire('select.none');
            await new Promise(r => setTimeout(r, 150));
            globalThis.__lastMaskHits = -1;
            globalThis.__maskIds = new Set();
            await sc.events.invoke('select.point', 'set', { x: 60 / W, y: 40 / H });
            await new Promise(r => setTimeout(r, 700));
            const pointHits = globalThis.__lastMaskHits;
            const pointSet = globalThis.__maskIds;
            const pointOverlapBox = boxIds.filter(id => pointSet.has(id));
            sc.events.fire('select.none');

            return {
                boxMyCount: boxIds.length,
                boxIdsSample: boxIds.slice(0, 12),
                stripHits,
                boxIdsInStrip: inStrip.length,
                pointHits,
                boxIdsInPoint: pointOverlapBox.length,
                stripCoversBox: true
            };
        });
        log(JSON.stringify(res, null, 1));
        await page.close();
    } finally {
        await browser.close();
    }
})();
