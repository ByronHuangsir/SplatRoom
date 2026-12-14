// 方案 A 验证：修复后同一 12×8 网格单击扫描 —— 落空数应大幅下降（基线 5/96），
// 且落空时控制台出现 "fallback" 日志；正常命中路径选中数应与修复前同量级。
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

        const rows = await page.evaluate(async () => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const state = splat.splatData.getProp('state');
            const n = state.length;
            const countSelected = () => { let c = 0; for (let i = 0; i < n; i++) if (state[i] & 1) c++; return c; };
            const { width: W, height: H } = sc.targetSize;
            const out = [];
            for (let gy = 0; gy < 8; gy++) {
                for (let gx = 0; gx < 12; gx++) {
                    const x = 60 + gx * 100, y = 40 + gy * 95;
                    sc.events.fire('select.none');
                    await new Promise(r => setTimeout(r, 100));
                    const before = countSelected();
                    await sc.events.invoke('select.point', 'set', { x: x / W, y: y / H });
                    await new Promise(r => setTimeout(r, 350));
                    out.push({ x, y, selected: countSelected() - before });
                }
            }
            sc.events.fire('select.none');
            return out;
        });
        const miss = rows.filter(r => r.selected === 0);
        log(`落空 ${miss.length}/${rows.length}（基线 5/96）`);
        log('死点: ' + (miss.map(r => `${r.x},${r.y}`).join('  ') || '无'));
        log(`fallback 日志条数: ${logs.length}`);
        logs.slice(0, 10).forEach(l => log('  ' + l));
        // 单击选中数分布（确认正常路径没被改坏：应有大量非零命中）
        const sel = rows.map(r => r.selected);
        log('选中数 min/median/max: ' + JSON.stringify({
            min: Math.min(...sel),
            med: sel.slice().sort((a, b) => a - b)[Math.floor(sel.length / 2)],
            max: Math.max(...sel)
        }));
        log('JSON ' + JSON.stringify(rows));
        await page.close();
    } finally {
        await browser.close();
    }
})();
