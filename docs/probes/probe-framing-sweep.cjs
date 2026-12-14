// 机位扫描 × 网格单击：找用户实际遇到"没反应"的取景区间，量 B-lite 前后的落空率。
// 每个机位：12×8 网格 select.point，统计 selected=0 的比例；并记录 fallback 触发次数。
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
        let fallbackCount = 0;
        page.on('console', (msg) => { if (msg.text().includes('point select empty →')) fallbackCount++; });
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

        // 拿默认取景半径做基准（autoFrame = framingRadius × 0.5）
        const baseRadius = await page.evaluate(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            return splat.framingRadius ? splat.framingRadius() : 1;
        });
        log('framingRadius = ' + baseRadius.toFixed(4));

        const sweep = async () => page.evaluate(async () => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const state = splat.splatData.getProp('state');
            const n = state.length;
            const countSelected = () => { let c = 0; for (let i = 0; i < n; i++) if (state[i] & 1) c++; return c; };
            const { width: W, height: H } = sc.targetSize;
            let miss = 0, total = 0, fallbackHits = 0;
            for (let gy = 0; gy < 8; gy++) {
                for (let gx = 0; gx < 12; gx++) {
                    const x = 320 + gx * 70, y = 100 + gy * 68;   // 避开左右/底部 UI
                    sc.events.fire('select.none');
                    await new Promise(r => setTimeout(r, 80));
                    const before = countSelected();
                    await sc.events.invoke('select.point', 'set', { x: x / W, y: y / H });
                    await new Promise(r => setTimeout(r, 250));
                    const sel = countSelected() - before;
                    total++;
                    if (sel === 0) miss++;
                }
            }
            sc.events.fire('select.none');
            return { miss, total };
        });

        const framings = [
            { tag: 'default(0.5fr)', radius: baseRadius * 0.5 },
            { tag: '0.35fr', radius: baseRadius * 0.35 },
            { tag: '0.25fr', radius: baseRadius * 0.25 },
            { tag: '0.18fr', radius: baseRadius * 0.18 },
            { tag: '0.12fr', radius: baseRadius * 0.12 }
        ];
        for (const f of framings) {
            await page.evaluate((r) => {
                const cam = window.scene.camera;
                const fp = cam.focalPoint;
                cam.focus({ focalPoint: fp, radius: r, speed: 0 });
                if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
            }, f.radius);
            await sleep(2500);
            const before = fallbackCount;
            const r = await sweep();
            log(`${f.tag.padEnd(15)} (dist=${f.radius.toFixed(3)})  落空 ${r.miss}/${r.total}  fallback 触发 ${fallbackCount - before}`);
        }
        await page.close();
    } finally {
        await browser.close();
    }
})();
