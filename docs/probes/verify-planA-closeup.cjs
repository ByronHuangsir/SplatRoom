// 近景验证（用户主场景）：focus 到发丝结构，网格单击，统计落空率。
// 修复前同口径实测 = 11/12 落空（probe-followup.cjs A2）。
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const fs = require('fs');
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
        page.on('console', (msg) => { if (msg.text().includes('fallback')) logs.push(msg.text()); });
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

        // 与 probe-followup A2 同一批点位（那 12 个点里当时只有 (640,400) 命中）
        const pts = [
            { x: 320, y: 200 }, { x: 640, y: 200 }, { x: 960, y: 200 },
            { x: 320, y: 400 }, { x: 640, y: 400 }, { x: 960, y: 400 },
            { x: 320, y: 600 }, { x: 640, y: 600 }, { x: 960, y: 600 },
            { x: 500, y: 300 }, { x: 800, y: 500 }, { x: 1100, y: 350 }
        ];
        const rows = await page.evaluate(async (pts) => {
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
                await new Promise(r => setTimeout(r, 120));
                const before = countSelected();
                await sc.events.invoke('select.point', 'set', { x: pt.x / W, y: pt.y / H });
                await new Promise(r => setTimeout(r, 400));
                out.push({ x: pt.x, y: pt.y, selected: countSelected() - before });
            }
            sc.events.fire('select.none');
            return out;
        }, pts);
        const hit = rows.filter(r => r.selected > 0).length;
        log(`近景命中 ${hit}/12（修复前 1/12）`);
        rows.forEach(r => log(`  (${r.x},${r.y}) → ${r.selected}`));
        log(`fallback 日志条数: ${logs.length}`);
        logs.slice(0, 12).forEach(l => log('  ' + l));
        await page.close();
    } finally {
        await browser.close();
    }
})();
