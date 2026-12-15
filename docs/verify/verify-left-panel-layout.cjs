// Verify the left panel layout: narrowed width, section collapsing, and expand mutual exclusion.
//
// usage: node docs/verify/verify-left-panel-layout.cjs "<url>" [model]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched: _launchPatched } = require('./lib/browser.cjs');

const URL = process.argv[2] || 'http://localhost:3621/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const EXPECTED_WIDTH = 272;

const state = (page) => page.evaluate(() => {
    const panel = document.getElementById('scene-panel');
    const pr = panel.getBoundingClientRect();
    const vis = (el) => !!el && el.getClientRects().length > 0;
    const gw = document.getElementById('groundwater-panel');
    const gwContent = gw && [...gw.children].find(c => !c.classList.contains('panel-header'));
    const cam = document.getElementById('camera-panel');
    const camContent = cam && [...cam.children].find(c => !c.classList.contains('panel-header'));
    const flt = document.getElementById('floater-panel');
    const fltContent = flt && [...flt.children].find(c => !c.classList.contains('panel-header'));
    const list = document.querySelector('.splat-list-container');
    const transform = document.getElementById('transform');
    const bottomBar = document.querySelector('#bottom-toolbar');
    const br = bottomBar && bottomBar.getBoundingClientRect();
    const statusBar = document.querySelector('#status-bar');
    const sr = statusBar && statusBar.getBoundingClientRect();
    // 真正的"会被裁掉"判据：子元素的**边框盒右边缘**越过父元素**内容盒右边缘**。
    // 不用 `scrollWidth > clientWidth`：对 `box-sizing: content-box` + 有右内边距的元素，
    // 浏览器会把右内边距算进 scrollWidth —— "地面/水域"内容因此恒定报 +6px，
    // 而实测其子元素（行 260 / 滑块 260 / 按钮 260）都恰好等于内容宽 260，并没有溢出。
    const clipped = [];
    const walk = (el) => {
        const cs = getComputedStyle(el);
        if (cs.display !== 'none' && el.clientWidth > 0) {
            const contentRight = el.getBoundingClientRect().left + el.clientLeft + el.clientWidth;
            for (const c of el.children) {
                const ccs = getComputedStyle(c);
                if (ccs.display === 'none' || ccs.position === 'absolute') continue;
                const over = c.getBoundingClientRect().right - contentRight;
                if (over > 1) {
                    clipped.push({
                        parent: String(el.className).replace(/pcui-element font-regular /, '').slice(0, 28),
                        child: String(c.className).replace(/pcui-element font-regular /, '').slice(0, 28),
                        overBy: Math.round(over)
                    });
                }
            }
        }
        for (const c of el.children) walk(c);
    };
    walk(panel);
    return {
        panel: { w: Math.round(pr.width), h: Math.round(pr.height), bottom: Math.round(pr.bottom) },
        vh: window.innerHeight,
        bottomBarTop: br ? Math.round(br.top) : null,
        statusBarTop: sr ? Math.round(sr.top) : null,
        overBy: Math.max(0, Math.round(pr.bottom - window.innerHeight)),
        coversStatusBarBy: sr ? Math.max(0, Math.round(pr.bottom - sr.top)) : null,
        overlapsStatusBar: sr ? Math.round(pr.bottom) > Math.round(sr.top) : null,
        scrolls: panel.scrollHeight > panel.clientHeight + 1,
        sections: {
            splatList: vis(list),
            transform: vis(transform),
            camera: vis(camContent),
            floater: vis(fltContent),
            groundwater: vis(gwContent)
        },
        groundwaterVisible: vis(gw),
        clipped
    };
});

const click = (page, sel) => page.evaluate((s) => {
    const el = document.querySelector(s);
    if (el) el.click();
    return !!el;
}, sel);

(async () => {
    const browser = await _launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    const errors = [];
    const checks = [];
    const check = (name, pass, detail) => checks.push({ name, pass: !!pass, detail });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1920, height: 1009 });
        page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });
        page.on('pageerror', e => errors.push('pageerror: ' + String(e).slice(0, 160)));

        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
        await page.waitForFunction('!!window.scene', { timeout: 90000 });
        await sleep(1500);
        const missing = await page.evaluate(async (m) => {
            const r = await fetch('./' + m, { method: 'HEAD' }).catch(() => null);
            return !r || !r.ok;
        }, MODEL);
        if (missing) {
            console.log(JSON.stringify({ skipped: true, reason: `model not in dist (${MODEL})`, checks: [], failed: 0, errors }, null, 2));
            return;
        }
        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 120000 });
        await sleep(4000);

        const initial = await state(page);

        // ---- 1. narrowed width, and nothing horizontally clipped ----
        check('the left panel is narrowed to the target width',
            initial.panel.w === EXPECTED_WIDTH,
            `#scene-panel width = ${initial.panel.w}px (was 320px before this change; content verified to fit below)`);

        const inputs = await page.evaluate(() => {
            const w = [...document.querySelectorAll('#scene-panel input')].map(i => Math.round(i.getBoundingClientRect().width)).filter(x => x > 0).sort((a, b) => a - b);
            return { count: w.length, min: w[0] ?? null, median: w[Math.floor(w.length / 2)] ?? null };
        });
        check('numeric/editable inputs stay comfortably usable at the narrower width',
            inputs.count > 0 && inputs.min >= 30,
            `visible inputs: ${inputs.count}, narrowest ${inputs.min}px, median ${inputs.median}px`);

        // 长文件名：收窄后必须"看得出被截断"（省略号），而不是默默切掉半截
        const nameStyle = await page.evaluate(() => {
            const t = document.querySelector('.splat-item-text');
            if (!t) return null;
            t.textContent = 'scan_room_kitchen_2026-10-09_final_v3_aligned.ply';
            const cs = getComputedStyle(t);
            return { textOverflow: cs.textOverflow, overflow: cs.overflowX, whiteSpace: cs.whiteSpace, minWidth: cs.minWidth };
        });
        check('a long model name is truncated with an ellipsis (visible, not silently cut)',
            !!nameStyle && nameStyle.textOverflow === 'ellipsis' && nameStyle.overflow === 'hidden' && nameStyle.whiteSpace === 'nowrap',
            nameStyle ? `text-overflow=${nameStyle.textOverflow} overflow-x=${nameStyle.overflow} white-space=${nameStyle.whiteSpace} min-width=${nameStyle.minWidth}` : 'no .splat-item-text found');

        // ---- 2. 场景管理器 / 变换 can be collapsed ----
        await click(page, '#scene-panel > .panel-header');
        await sleep(500);
        const sceneCollapsed = await state(page);
        await click(page, '#scene-panel > .panel-header');
        await sleep(500);
        const sceneRestored = await state(page);

        const transformHeaderSel = '#scene-panel > .panel-header:nth-of-type(3)';
        await page.evaluate(() => {
            // 第三个直接子元素就是「变换」标题栏（场景标题 / 列表 / 变换标题）
            const headers = [...document.querySelectorAll('#scene-panel > .panel-header')];
            const t = headers.find(h => h.textContent.includes('\u53D8\u6362'));
            if (t) t.click();
        });
        await sleep(500);
        const transformCollapsed = await state(page);
        await page.evaluate(() => {
            const headers = [...document.querySelectorAll('#scene-panel > .panel-header')];
            const t = headers.find(h => h.textContent.includes('\u53D8\u6362'));
            if (t) t.click();
        });
        await sleep(500);
        const transformRestored = await state(page);
        void transformHeaderSel;

        check('场景管理器 collapses and restores',
            initial.sections.splatList === true && sceneCollapsed.sections.splatList === false && sceneRestored.sections.splatList === true,
            `model list visible: initial=${initial.sections.splatList}, after click=${sceneCollapsed.sections.splatList}, after 2nd click=${sceneRestored.sections.splatList}`);

        check('变换 collapses and restores',
            initial.sections.transform === true && transformCollapsed.sections.transform === false && transformRestored.sections.transform === true,
            `transform visible: initial=${initial.sections.transform}, after click=${transformCollapsed.sections.transform}, after 2nd click=${transformRestored.sections.transform}`);

        check('collapsing a section shrinks the panel (it really is out of the layout)',
            sceneCollapsed.panel.h < initial.panel.h && transformCollapsed.panel.h < initial.panel.h,
            `panel height ${initial.panel.h} -> ${sceneCollapsed.panel.h} (scene collapsed) / ${transformCollapsed.panel.h} (transform collapsed)`);

        // ---- 3. expand mutual exclusion across the remaining tall panels ----
        check('the groundwater tool is hidden from the left panel',
            initial.groundwaterVisible === false,
            `#groundwater-panel visible: ${initial.groundwaterVisible}`);

        const openSeq = [];
        for (const id of ['camera-panel', 'floater-panel']) {
            await click(page, `#${id} > .panel-header`);
            await sleep(900);
            openSeq.push({ opened: id, ...(await state(page)) });
        }
        const lastOpen = openSeq[openSeq.length - 1];
        const tallKeys = ['camera', 'floater'];
        const allSingle = openSeq.every(s => tallKeys.filter(k => s.sections[k]).length === 1);
        check('opening one tall panel auto-collapses the other (摄像机 / 去浮云)',
            allSingle,
            openSeq.map(s => `after opening ${s.opened}: open=[${tallKeys.filter(k => s.sections[k]).join(',') || 'none'}]`).join('; '));

        check('no content is horizontally clipped inside the panel',
            initial.clipped.length === 0 && lastOpen.clipped.length === 0,
            (initial.clipped.length + lastOpen.clipped.length) === 0
                ? 'no child sticks out of its parent content box (checked collapsed and with 去浮云 expanded)'
                : `clipped: ${[...initial.clipped, ...lastOpen.clipped].map(o => `${o.child} in ${o.parent} +${o.overBy}px`).join(', ')}`);

        check('the panel never runs past the bottom of the screen',
            allSingle && openSeq.every(s => s.overBy === 0 && !s.overlapsStatusBar) && initial.overBy === 0 && !initial.overlapsStatusBar,
            `panel bottom vs viewport 1009: ${[initial, ...openSeq].map(s => s.panel.bottom).join(', ')} (overflow ${[initial, ...openSeq].map(s => s.overBy).join('/')}px); ` +
            `status bar top = ${initial.statusBarTop}, bottom toolbar top = ${initial.bottomBarTop} (centred float, x from 557)`);

        // ---- 4. small window: the panel scrolls instead of overflowing ----
        await page.setViewport({ width: 1280, height: 720 });
        await sleep(1200);
        const small = await state(page);
        check('on a short window the panel scrolls instead of leaving the screen',
            small.overBy === 0,
            `1280x720: panel bottom ${small.panel.bottom} vs viewport ${small.vh}, overBy ${small.overBy}px, panel scrolls = ${small.scrolls}`);

        check('no console errors',
            errors.length === 0,
            errors.length ? errors.slice(0, 3).join(' | ') : 'clean');

        console.log(JSON.stringify({
            initial, sceneCollapsed: sceneCollapsed.sections, transformCollapsed: transformCollapsed.sections,
            openSeq: openSeq.map(s => ({ opened: s.opened, open: tallKeys.filter(k => s.sections[k]), panelH: s.panel.h, bottom: s.panel.bottom })),
            smallWindow: small,
            checks,
            failed: checks.filter(x => !x.pass).length,
            errors
        }, null, 2));
        if (checks.some(x => !x.pass) || errors.length) process.exitCode = 1;
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 500), errors }, null, 2));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
