// state 副本对照：getProp('state') vs splat.state.data —— 逐行 diff；
// 再看死点 (60,40) 框内 36 个中心在两份副本下的 deleted/locked 判定。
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
            const cam = sc.camera;
            const data = splat.splatData;
            const prop = data.getProp('state');
            let internal = null;
            try { internal = splat.state.data; } catch (e) {}
            const n = data.numSplats;
            let mismatches = 0, delProp = 0, delInt = 0, lockProp = 0, lockInt = 0;
            const mismatchRows = [];
            for (let i = 0; i < n; i++) {
                const a = prop[i], b = internal ? internal[i] : a;
                if ((a & 4) !== 0) delProp++;
                if ((b & 4) !== 0) delInt++;
                if ((a & 2) !== 0) lockProp++;
                if ((b & 2) !== 0) lockInt++;
                if (a !== b) {
                    mismatches++;
                    if (mismatchRows.length < 10) mismatchRows.push({ i, prop: a, internal: b });
                }
            }

            // 死点框内中心：在两份副本下的判定
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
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
            const boxRows = [];
            for (let i = 0; i < n; i++) {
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
                if (Math.abs(sx - 60) <= 3 && Math.abs(sy - 40) <= 3) {
                    boxRows.push({
                        i,
                        propState: prop[i],
                        internalState: internal ? internal[i] : null,
                        depth: +cw.toFixed(4)
                    });
                }
            }
            return {
                total: n,
                stateDataIsProp: internal === prop,
                mismatches, mismatchRows,
                deleted: { prop: delProp, internal: delInt },
                locked: { prop: lockProp, internal: lockInt },
                deadBoxRows: boxRows.slice(0, 40),
                deadBoxCount: boxRows.length
            };
        });
        log(JSON.stringify(res, null, 1));
        await page.close();
    } finally {
        await browser.close();
    }
})();
