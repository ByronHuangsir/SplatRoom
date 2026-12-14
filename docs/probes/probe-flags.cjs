// 读运行时三轴滑杆实际值 + 死点/活点的完整窗口数值推演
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
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        const flags0 = await page.evaluate(async () => {
            const ev = window.scene.events;
            return {
                depth: await ev.invoke('selection.depthRange'),
                screen: await ev.invoke('selection.screenRange'),
                ls: Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.startsWith('splatroom.sel')))
            };
        });
        log('导入前 flags: ' + JSON.stringify(flags0));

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
        await sleep(6000);

        const flags1 = await page.evaluate(async () => {
            const ev = window.scene.events;
            return {
                depth: await ev.invoke('selection.depthRange'),
                screen: await ev.invoke('selection.screenRange'),
                ls: Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.startsWith('splatroom.sel')))
            };
        });
        log('导入后 flags: ' + JSON.stringify(flags1));

        // 点一次（dead）后（runRangeSelection 会 fire resetRange）再看
        await page.evaluate(async () => {
            const sc = window.scene;
            const { width: W, height: H } = sc.targetSize;
            await sc.events.invoke('select.point', 'set', { x: 60 / W, y: 40 / H });
            await new Promise(r => setTimeout(r, 600));
        });
        const flags2 = await page.evaluate(async () => {
            const ev = window.scene.events;
            return {
                depth: await ev.invoke('selection.depthRange'),
                screen: await ev.invoke('selection.screenRange'),
                ls: Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.startsWith('splatroom.sel')))
            };
        });
        log('点击后 flags: ' + JSON.stringify(flags2));
        await page.close();
    } finally {
        await browser.close();
    }
})();
