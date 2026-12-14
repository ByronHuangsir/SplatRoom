// 近景自洽测量：同一会话内
//   1. 用正确投影算 12 个点击点的最近中心距离（10/20/40px 内有无中心）
//   2. 逐点 select.point（radius 10 默认）→ 记录选中数
//   3. __SPLATROOM_POINT_PICK_RADIUS__ = 40 重跑同批点 → 对比命中与效果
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
            try { globalThis.__SPLATROOM_BROWSE_BUDGET__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_TIER_LOD__ = false; } catch (e) {}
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
        await page.evaluate(() => {
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
            const cam = window.scene.camera;
            const fp = cam.focalPoint;
            cam.focus({ focalPoint: fp, radius: 0.3, speed: 0 });
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        });
        await sleep(2500);

        const pts = [
            { x: 320, y: 200 }, { x: 640, y: 200 }, { x: 960, y: 200 },
            { x: 320, y: 400 }, { x: 640, y: 400 }, { x: 960, y: 400 },
            { x: 320, y: 600 }, { x: 640, y: 600 }, { x: 960, y: 600 },
            { x: 500, y: 300 }, { x: 800, y: 500 }, { x: 1100, y: 350 }
        ];

        const distInfo = await page.evaluate((pts) => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const state = data.getProp('state');
            const n = data.numSplats;
            const cam = sc.camera;
            const proj = cam.camera.projectionMatrix.data;
            const view = cam.camera.viewMatrix.data;
            const world = splat.entity.getWorldTransform().data;
            const { width: W, height: H } = sc.targetSize;
            // 正确投影：world 手动 → view → proj
            const SX = new Int32Array(n).fill(-1), SY = new Int32Array(n).fill(-1);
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
                const ndcX = (proj[0] * vx + proj[4] * vy + proj[8] * vz + proj[12]) / cw;
                const ndcY = (proj[1] * vx + proj[5] * vy + proj[9] * vz + proj[13]) / cw;
                if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1) continue;
                SX[i] = Math.floor((ndcX * 0.5 + 0.5) * W);
                SY[i] = Math.floor((0.5 - ndcY * 0.5) * H);
            }
            return pts.map(pt => {
                let best = Infinity;
                for (let i = 0; i < n; i++) {
                    if (SX[i] < 0) continue;
                    const dx = SX[i] - pt.x, dy = SY[i] - pt.y;
                    const d2 = dx * dx + dy * dy;
                    if (d2 < best) best = d2;
                }
                const d = Math.sqrt(best);
                return { ...pt, nearestCenterPx: +d.toFixed(1), has10: d <= 10, has20: d <= 20, has40: d <= 40 };
            });
        }, pts);
        log('最近中心距离:');
        distInfo.forEach(d => log(`  (${d.x},${d.y}) nearest=${d.nearestCenterPx}px  ≤10:${d.has10} ≤20:${d.has20} ≤40:${d.has40}`));

        const click = async (radius) => {
            await page.evaluate((r) => { globalThis.__SPLATROOM_POINT_PICK_RADIUS__ = r; }, radius);
            return page.evaluate(async (pts) => {
                const sc = window.scene;
                const els = []; sc.forEachElement(e => els.push(e));
                const splat = els.find(e => e.numSplats !== undefined);
                const state = splat.splatData.getProp('state');
                const n = state.length;
                const countSelected = () => { let c = 0; for (let i = 0; i < n; i++) if (state[i] & 1) c++; return c; };
                const { width: W, height: H } = sc.targetSize;
                const out = [];
                for (const pt of pts) {
                    sc.events.fire('select.none');
                    await new Promise(r2 => setTimeout(r2, 120));
                    const before = countSelected();
                    await sc.events.invoke('select.point', 'set', { x: pt.x / W, y: pt.y / H });
                    await new Promise(r2 => setTimeout(r2, 350));
                    out.push(countSelected() - before);
                }
                sc.events.fire('select.none');
                return out;
            }, pts);
        };
        const r10 = await click(10);
        const r40 = await click(40);
        log('\n选中数（r10）: ' + r10.join(','));
        log('选中数（r40）: ' + r40.join(','));
        log(`r10 命中 ${r10.filter(v => v > 0).length}/12, r40 命中 ${r40.filter(v => v > 0).length}/12`);
        await page.close();
    } finally {
        await browser.close();
    }
})();
