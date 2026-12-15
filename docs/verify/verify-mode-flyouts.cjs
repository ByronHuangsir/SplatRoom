// Verify the SuperSplat-style mode-strip flyouts: press and hold the mode
// buttons to reveal the Center/Ring marker options, and Markers to reveal
// Markers Only / Tint Selection / Outline Selection.
//
// usage: node docs/verify/verify-mode-flyouts.cjs [url]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const URL = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const centerOf = async (page, selector) => page.evaluate((selector) => {
    const el = document.querySelector(selector);
    if (!el) {
        throw new Error(`missing ${selector}`);
    }
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
}, selector);

const hold = async (page, selector, ms = 520) => {
    const p = await centerOf(page, selector);
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await sleep(ms);
    await page.mouse.up();
    await sleep(220);
};

const click = async (page, selector) => {
    const p = await centerOf(page, selector);
    await page.mouse.click(p.x, p.y);
    await sleep(220);
};

const panelState = async (page, panelId) => page.evaluate((panelId) => {
    const panel = document.getElementById(panelId);
    const toolbar = document.getElementById('mode-toolbar');
    const rect = panel.getBoundingClientRect();
    const toolbarRect = toolbar.getBoundingClientRect();
    return {
        hidden: panel.classList.contains('pcui-hidden'),
        top: rect.top,
        right: rect.right,
        toolbarBottom: toolbarRect.bottom,
        toolbarRight: toolbarRect.right,
        rows: [...panel.querySelectorAll('.menu-row')].map((row) => ({
            id: row.id,
            text: row.querySelector('.menu-row-text')?.textContent ?? ''
        }))
    };
}, panelId);

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
        protocolTimeout: 1800000
    });
    const errors = [];
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1440, height: 900 });
        page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text().slice(0, 200)}`); });
        page.on('pageerror', (e) => errors.push(`pageerror: ${String(e).slice(0, 200)}`));

        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1600);

        const carets = await page.evaluate(() => {
            const ids = ['mode-toolbar-centers', 'mode-toolbar-rings', 'mode-toolbar-markers', 'mode-toolbar-xray'];
            return Object.fromEntries(ids.map((id) => {
                const el = document.getElementById(id);
                const after = el ? getComputedStyle(el, '::after') : null;
                return [id, after ? {
                    content: after.content,
                    borderTopWidth: after.borderTopWidth,
                    position: after.position
                } : null];
            }));
        });

        await hold(page, '#mode-toolbar-markers');
        const markersMenu = await panelState(page, 'mode-toolbar-markers-menu');
        const markersBefore = await page.evaluate(() => ({
            markers: window.scene.events.invoke('camera.overlay'),
            tint: window.scene.events.invoke('view.selectionColor'),
            outline: window.scene.events.invoke('view.outlineSelection'),
            markersOnly: window.scene.events.invoke('view.markersOnly')
        }));

        await click(page, '#mode-toolbar-selection-outline-row');
        const afterOutline = await page.evaluate(() => ({
            outline: window.scene.events.invoke('view.outlineSelection'),
            panelHidden: document.getElementById('mode-toolbar-markers-menu').classList.contains('pcui-hidden')
        }));
        await click(page, '#mode-toolbar-selection-tint-row');
        const afterTint = await page.evaluate(() => ({
            tint: window.scene.events.invoke('view.selectionColor'),
            panelHidden: document.getElementById('mode-toolbar-markers-menu').classList.contains('pcui-hidden')
        }));
        await click(page, '#mode-toolbar-markers-only-row');
        const afterMarkersOnly = await page.evaluate(() => ({
            markersOnly: window.scene.events.invoke('view.markersOnly'),
            panelHidden: document.getElementById('mode-toolbar-markers-menu').classList.contains('pcui-hidden')
        }));

        // A short press on Markers while its flyout is open closes the flyout
        // without toggling the markers state.
        await click(page, '#mode-toolbar-markers');
        const afterClose = await page.evaluate(() => ({
            markers: window.scene.events.invoke('camera.overlay'),
            panelHidden: document.getElementById('mode-toolbar-markers-menu').classList.contains('pcui-hidden')
        }));

        await hold(page, '#mode-toolbar-centers');
        const centersMenu = await panelState(page, 'mode-toolbar-centers-menu');
        const centersBefore = await page.evaluate(() => ({
            centerSize: window.scene.events.invoke('camera.splatSize'),
            splatColors: window.scene.events.invoke('view.centersUseGaussianColor')
        }));
        await click(page, '#mode-toolbar-centers-splat-colors-row');
        const afterCentersColors = await page.evaluate(() => ({
            splatColors: window.scene.events.invoke('view.centersUseGaussianColor'),
            panelHidden: document.getElementById('mode-toolbar-centers-menu').classList.contains('pcui-hidden')
        }));

        await hold(page, '#mode-toolbar-rings');
        const ringsMenu = await panelState(page, 'mode-toolbar-rings-menu');
        const ringsBefore = await page.evaluate(() => ({
            ringSize: window.scene.events.invoke('view.ringSize'),
            splatColors: window.scene.events.invoke('view.ringsUseGaussianColor')
        }));
        await click(page, '#mode-toolbar-rings-splat-colors-row');
        const afterRingsColors = await page.evaluate(() => ({
            splatColors: window.scene.events.invoke('view.ringsUseGaussianColor'),
            panelHidden: document.getElementById('mode-toolbar-rings-menu').classList.contains('pcui-hidden')
        }));

        const checks = [
            {
                name: 'Controls with hold menus carry the small bottom-right caret',
                pass: ['mode-toolbar-centers', 'mode-toolbar-rings', 'mode-toolbar-markers'].every((id) =>
                    carets[id] && carets[id].content !== 'none' && carets[id].borderTopWidth === '4px' && carets[id].position === 'absolute') &&
                    carets['mode-toolbar-xray']?.content === 'none',
                detail: JSON.stringify(carets)
            },
            {
                name: 'holding Markers opens its flyout below the strip',
                pass: markersMenu.hidden === false && markersMenu.top >= markersMenu.toolbarBottom &&
                    Math.abs(markersMenu.right - markersMenu.toolbarRight) <= 2,
                detail: JSON.stringify({ top: markersMenu.top, toolbarBottom: markersMenu.toolbarBottom, right: markersMenu.right, toolbarRight: markersMenu.toolbarRight })
            },
            {
                name: 'Markers flyout shows the three SuperSplat display options',
                pass: markersMenu.rows.length === 3 &&
                    ['mode-toolbar-markers-only-row', 'mode-toolbar-selection-tint-row', 'mode-toolbar-selection-outline-row']
                        .every((id) => markersMenu.rows.some((row) => row.id === id && row.text && !row.text.startsWith('mode-toolbar.'))),
                detail: JSON.stringify(markersMenu.rows)
            },
            {
                name: 'Markers defaults are off / tint on / outline off / markers-only off',
                pass: markersBefore.markers === false && markersBefore.tint === true &&
                    markersBefore.outline === false && markersBefore.markersOnly === false,
                detail: JSON.stringify(markersBefore)
            },
            {
                name: 'the three display switches toggle independently and keep the menu open',
                pass: afterOutline.outline === true && afterOutline.panelHidden === false &&
                    afterTint.tint === false && afterTint.panelHidden === false &&
                    afterMarkersOnly.markersOnly === true && afterMarkersOnly.panelHidden === false,
                detail: JSON.stringify({ afterOutline, afterTint, afterMarkersOnly })
            },
            {
                name: 'short-pressing Markers while its flyout is open closes it without toggling markers',
                pass: afterClose.markers === false && afterClose.panelHidden === true,
                detail: JSON.stringify(afterClose)
            },
            {
                name: 'Centers flyout has Center Size and Splat Colors, defaults 2 / off',
                pass: centersMenu.hidden === false && centersMenu.rows.length === 2 &&
                    centersMenu.rows.every((row) => row.text && !row.text.startsWith('mode-toolbar.')) &&
                    centersBefore.centerSize === 2 && centersBefore.splatColors === false,
                detail: JSON.stringify({ rows: centersMenu.rows, values: centersBefore })
            },
            {
                name: 'Centers Splat Colors row toggles its flag and keeps the flyout open',
                pass: afterCentersColors.splatColors === true && afterCentersColors.panelHidden === false,
                detail: JSON.stringify(afterCentersColors)
            },
            {
                name: 'Rings flyout has Ring Thickness and Splat Colors, defaults 4 / on',
                pass: ringsMenu.hidden === false && ringsMenu.rows.length === 2 &&
                    ringsMenu.rows.every((row) => row.text && !row.text.startsWith('mode-toolbar.')) &&
                    ringsBefore.ringSize === 4 && ringsBefore.splatColors === true,
                detail: JSON.stringify({ rows: ringsMenu.rows, values: ringsBefore })
            },
            {
                name: 'Rings Splat Colors row toggles its flag and keeps the flyout open',
                pass: afterRingsColors.splatColors === false && afterRingsColors.panelHidden === false,
                detail: JSON.stringify(afterRingsColors)
            },
            {
                name: 'no console/page errors',
                pass: errors.length === 0,
                detail: errors.slice(0, 3).join(' | ')
            }
        ];

        console.log(JSON.stringify({ checks, failed: checks.filter((c) => !c.pass).length, errors }, null, 2));
        if (checks.some((c) => !c.pass)) {
            process.exitCode = 1;
        }
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 800), errors }, null, 2));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
