// 终局取证：拦截 selection worker 的真实消息，用管线**实际**的 view/spec/extent
// 重放 selectRangeCore，逐行打印死点 7×7 框内每个候选高斯死于哪个条件。
//
// 方法：evaluateOnNewDocument 包装 window.Worker，把 type='select' 的 postMessage 载荷
// （view / spec / cacheMin/Max）快照到 window.__selMsgs；点击后取出最后一条，
// 在页面里用同一段循环（x/y/z + worldTransform + viewProjection）对框内候选逐个判定：
//   behind / offscreen / depthOut / outerWindow / coreWindow / region / PASS
// usage: node docs/probes/probe-pick-replay.cjs [--url-base=http://localhost:3100]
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
                try {
                    const origPost = w.postMessage.bind(w);
                    w.postMessage = (msg, tr) => {
                        try {
                            if (msg && msg.type === 'select') {
                                window.__selMsgs.push(JSON.parse(JSON.stringify({
                                    slot: msg.slot,
                                    spec: msg.spec,
                                    view: msg.view,
                                    cacheMin: msg.cacheMin,
                                    cacheMax: msg.cacheMax
                                }, (k, v) => ArrayBuffer.isView(v) ? Array.from(v) : v)));
                            }
                        } catch (e) {}
                        return origPost(msg, tr);
                    };
                } catch (e) {}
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
        log('导入…');
        await page.evaluate(async () => {
            const buf = await fetch('./splat_38000.ply').then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: 'splat_38000.ply', contents: new File([buf], 'splat_38000.ply') }]);
        });
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 600000 });
        await sleep(6000);

        // 死点点击
        const clickRes = await page.evaluate(async () => {
            const sc = window.scene;
            const { width: W, height: H } = sc.targetSize;
            sc.events.fire('select.none');
            await new Promise(r => setTimeout(r, 150));
            globalThis.__selMsgs.length = 0;
            await sc.events.invoke('select.point', 'set', { x: 60 / W, y: 40 / H });
            await new Promise(r => setTimeout(r, 800));
            return { msgs: window.__selMsgs.length };
        });
        log('捕获 select 消息条数: ' + JSON.stringify(clickRes));

        const replay = await page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const state = data.getProp('state');
            const n = data.numSplats;
            const msg = (window.__selMsgs || []).pop();
            if (!msg) return { error: 'no-msg' };
            const view = msg.view;
            const spec = msg.spec;
            const m = view.viewProjection;
            const world = view.worldTransform;
            const W = view.width, H = view.height;
            const minDistance = Math.min(view.minDistance, view.maxDistance);
            const maxDistance = Math.max(view.minDistance, view.maxDistance);
            const minX = Math.min(view.minX, view.maxX), maxX = Math.max(view.minX, view.maxX);
            const minY = Math.min(view.minY, view.maxY), maxY = Math.max(view.minY, view.maxY);
            const coreMinX = Math.min(view.coreMinX, view.coreMaxX), coreMaxX = Math.max(view.coreMinX, view.coreMaxX);
            const coreMinY = Math.min(view.coreMinY, view.coreMaxY), coreMaxY = Math.max(view.coreMinY, view.coreMaxY);
            const camPos = view.cameraPosition, vd = view.viewDir;

            const summary = {
                spec,
                cacheMin: msg.cacheMin, cacheMax: msg.cacheMax,
                depthWindow: { minDistance, maxDistance },
                outer: { minX, maxX, minY, maxY },
                core: { coreMinX, coreMaxX, coreMinY, coreMaxY },
                W, H,
                worldTransformEqEntity: JSON.stringify(Array.from(world)) === JSON.stringify(Array.from(splat.entity.getWorldTransform().data)),
                viewProjectionEqCam: JSON.stringify(Array.from(m).map(v => +v.toFixed(6))) === JSON.stringify(Array.from(sc.camera.camera.projectionMatrix.data).map((v, i) => +v.toFixed(6)))
            };

            // spec 'point' → 区域
            const region = spec.kind === 'point'
                ? ((px, py) => Math.abs(px - spec.x) <= spec.slack && Math.abs(py - spec.y) <= spec.slack)
                : null;

            // 一趟投影，收集死点框内的候选并逐行判定
            const candidates = [];
            let behind = 0, offscreen = 0;
            for (let i = 0; i < n; i++) {
                if ((state[i] & 6) !== 0) continue;
                const lx = xs[i], ly = ys[i], lz = zs[i];
                const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                const cw = m[3] * px + m[7] * py + m[11] * pz + m[15];
                if (!(cw > 0)) { behind++; continue; }
                const cx = m[0] * px + m[4] * py + m[8] * pz + m[12];
                const cy = m[1] * px + m[5] * py + m[9] * pz + m[13];
                const ndcX = cx / cw, ndcY = cy / cw;
                if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1) { offscreen++; continue; }
                const sx = Math.min(W - 1, Math.max(0, Math.floor((ndcX * 0.5 + 0.5) * W)));
                const sy = Math.min(H - 1, Math.max(0, Math.floor((1 - (ndcY * 0.5 + 0.5)) * H)));
                if (sx < Math.min(spec.x - 12, spec.x) || sx > spec.x + 12 || sy < spec.y - 12 || sy > spec.y + 12) continue;
                const distance = (px - camPos.x) * vd.x + (py - camPos.y) * vd.y + (pz - camPos.z) * vd.z;
                let verdict = 'PASS';
                if (distance < minDistance || distance > maxDistance) verdict = 'depthOut';
                else if (sx < minX || sx > maxX || sy < minY || sy > maxY) verdict = 'outerWindow';
                else {
                    const inCore = sx >= coreMinX && sx <= coreMaxX && sy >= coreMinY && sy <= coreMaxY;
                    if (inCore && region && !region(sx, sy)) verdict = 'region';
                    else if (!inCore) verdict = 'outsideCore(band)';
                }
                if (Math.abs(sx - spec.x) <= 3 && Math.abs(sy - spec.y) <= 3) {
                    candidates.push({ i, sx, sy, distance: +distance.toFixed(5), verdict });
                }
            }
            const byVerdict = {};
            for (const c of candidates) byVerdict[c.verdict] = (byVerdict[c.verdict] || 0) + 1;
            return { ...summary, boxCandidates: candidates.length, byVerdict, sample: candidates.slice(0, 10), behind, offscreen };
        });
        log(JSON.stringify(replay, null, 1));
        await page.close();
    } finally {
        await browser.close();
    }
})();
