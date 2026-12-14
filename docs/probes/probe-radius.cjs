// 半径定参：对 4 个残留死点 + 若干正常点，测 radius = 10/16/24/36 时 fallback 的命中与距离。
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
        const logs = [];
        page.on('console', (msg) => { if (msg.text().includes('nearest-center fallback')) logs.push(msg.text()); });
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

        const pts = [{ x: 60, y: 40 }, { x: 160, y: 40 }, { x: 260, y: 40 }, { x: 160, y: 135 }, { x: 660, y: 40 }, { x: 460, y: 230 }];
        const results = [];
        for (const radius of [10, 16, 24, 36]) {
            await page.evaluate((r) => { globalThis.__SPLATROOM_POINT_PICK_RADIUS__ = r; }, radius);
            const row = await page.evaluate(async (pts) => {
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
                    await new Promise(r2 => setTimeout(r2, 100));
                    const before = countSelected();
                    await sc.events.invoke('select.point', 'set', { x: pt.x / W, y: pt.y / H });
                    await new Promise(r2 => setTimeout(r2, 300));
                    out.push(countSelected() - before);
                }
                sc.events.fire('select.none');
                return out;
            }, pts);
            results.push({ radius, selected: row });
            logs.length = 0;
        }
        log('点: ' + JSON.stringify(pts));
        for (const r of results) {
            log(`radius=${r.radius}: ` + r.selected.map(v => String(v)).join(', '));
        }
        await page.close();
    } finally {
        await browser.close();
    }
})();
