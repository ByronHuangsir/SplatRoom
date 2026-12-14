// 范围滑块行为探针（问题 #4）：
//   1. 框选 → 记选中数
//   2. 改"上下"范围（selection.setScreenRange y 30/70）→ 选区应收窄
//   3. fire 'selection.resetRange'（等价"重置"按钮）→ 观察：选区是否退回（扩大）、滑块值是否回 0/100
//   4. 再做一次新框选 → 滑块是否已复位、新选区是否用整段
//   5. 记录滑块手柄 DOM 位置（判断"滑块不退回"是否 = 手柄卡在拖拽位置）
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
        page.on('console', (m) => {
            const t = m.text();
            if (t.includes('[v3]') || t.includes('error')) logs.push(t.slice(0, 160));
        });
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(() => {
            try { globalThis.__SPLATROOM_MOTION_QUALITY__ = false; } catch (e) {}
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            try { window.scene.events.fire('tool.rectSelection'); } catch (e) {}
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
        // 选中 splat 元素 + 激活矩形选择工具
        await page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            sc.events.fire('selection.splats', splat);   // 让 selectedSplats() 非空（若需要）
            sc.events.fire('tool.rectSelection');
        });
        await sleep(800);
        log('camera.mode = ' + await page.evaluate(() => window.scene.events.invoke('camera.mode')));
        log('selection.splats = ' + JSON.stringify(await page.evaluate(() => window.scene.events.invoke('selection.splats'))));

        const state = () => page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const state = splat.splatData.getProp('state');
            let count = 0;
            for (let i = 0; i < state.length; i++) if (state[i] & 1) count++;
            const range = sc.events.invoke('selection.screenRange');
            const depth = sc.events.invoke('selection.depthRange');
            // 滑块手柄 DOM 位置（竖直那条的四个柄）
            const handles = Array.from(document.querySelectorAll('#selection-range-bar .range-handle'))
                .map(h => ({ left: h.style.left, cls: h.className }));
            return { count, y: range.y, depth, handles: handles.slice(4, 8) };
        });

        // 1) 框选
        await page.evaluate(async () => {
            const sc = window.scene;
            const { width: W, height: H } = sc.targetSize;
            await sc.events.invoke('select.rect', 'set', { start: { x: 0.25, y: 0.2 }, end: { x: 0.85, y: 0.85 } });
        });
        await sleep(800);
        let s1 = await state();
        log(`1) 框选后: 选中 ${s1.count}，上下范围 ${JSON.stringify(s1.y)}`);

        // 2) 改上下范围（模拟拖竖直滑块）
        await page.evaluate(() => {
            window.scene.events.fire('selection.setScreenRange', { y: { low: 30, high: 70 } });
        });
        await sleep(1200);
        let s2 = await state();
        log(`2) 上下 30/70 后: 选中 ${s2.count}，上下范围 ${JSON.stringify(s2.y)}`);
        log(`   手柄 DOM: ${JSON.stringify(s2.handles)}`);

        // 3) fire resetRange（等价"重置"按钮）
        await page.evaluate(() => { window.scene.events.fire('selection.resetRange'); });
        await sleep(1500);
        let s3 = await state();
        log(`3) 重置后: 选中 ${s3.count}（若从 ${s2.count} 涨回 ${s1.count} ⇒ "退回的同时选区也退回"复现），范围 ${JSON.stringify(s3.y)}`);
        log(`   手柄 DOM: ${JSON.stringify(s3.handles)}`);

        // 4) 新框选（不同区域）
        await page.evaluate(async () => {
            const sc = window.scene;
            await sc.events.invoke('select.rect', 'set', { start: { x: 0.45, y: 0.3 }, end: { x: 0.7, y: 0.6 } });
        });
        await sleep(1200);
        let s4 = await state();
        log(`4) 新框选后: 选中 ${s4.count}，上下范围 ${JSON.stringify(s4.y)}（应为 0/100 复位）`);
        log(`   手柄 DOM: ${JSON.stringify(s4.handles)}`);

        log('\n控制台: ' + JSON.stringify(logs.slice(0, 8)));
        await page.close();
    } finally {
        await browser.close();
    }
})();
