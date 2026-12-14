// B-lite 调试：运行时 scale/opacity/activated/near/focalPx 的真实形态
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
        await page.evaluate(() => {
            const cam = window.scene.camera;
            const fp = cam.focalPoint;
            cam.focus({ focalPoint: fp, radius: 0.3, speed: 0 });
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        });
        await sleep(2500);

        const info = await page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const get = (k) => { try { const a = data.getProp(k); return a ? Array.from(a.slice(0, 4)) : null; } catch (e) { return 'ERR:' + e; } };
            const s0 = data.getProp('scale_0');
            const op = data.getProp('opacity');
            let opStats = null;
            if (op) {
                let mn = Infinity, mx = -Infinity, pass = 0;
                const stride = Math.max(1, Math.floor(data.numSplats / 200000));
                let cnt = 0;
                for (let i = 0; i < data.numSplats; i += stride) {
                    const o = op[i];
                    mn = Math.min(mn, o); mx = Math.max(mx, o);
                    const a = data.activated === true ? o : 1 / (1 + Math.exp(-o));
                    if (a >= 0.1) pass++;
                    cnt++;
                }
                opStats = { min: +mn.toFixed(3), max: +mx.toFixed(3), alphaPassPct: +(pass / cnt * 100).toFixed(1) };
            }
            let scaleStats = null;
            if (s0) {
                let mx = -Infinity, mn = Infinity;
                const stride = Math.max(1, Math.floor(data.numSplats / 200000));
                for (let i = 0; i < data.numSplats; i += stride) {
                    const e = 2 * Math.exp(s0[i]);
                    mx = Math.max(mx, e); mn = Math.min(mn, e);
                }
                scaleStats = { min2sigma: +mn.toFixed(4), max2sigma: +mx.toFixed(4) };
            }
            const proj = sc.camera.camera.projectionMatrix.data;
            return {
                props: {
                    scale_0: get('scale_0'), scale_1: get('scale_1'), scale_2: get('scale_2'),
                    opacity: get('opacity'), x: get('x')
                },
                activated: data.activated,
                hasNumSplats: data.numSplats,
                near: sc.camera.near,
                far: sc.camera.far,
                proj5: +proj[5].toFixed(4),
                focalPx: +(0.5 * sc.targetSize.height * proj[5]).toFixed(1),
                camDist: (() => { const p = sc.camera.mainCamera.getPosition(); const f = sc.camera.focalPoint; return +Math.hypot(p.x - f.x, p.y - f.y, p.z - f.z).toFixed(4); })(),
                opStats, scaleStats
            };
        });
        log(JSON.stringify(info, null, 1));
        await page.close();
    } finally {
        await browser.close();
    }
})();
