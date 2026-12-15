// Headless verification for the SuperSplat-style top-right mode strip.
//
// Checks:
//   - the old top-center mode toggle and the right-toolbar duplicates are gone
//   - the strip sits against the view cube with four controls (Centers,
//     Rings, Markers, X-Ray), and the buttons reflect the editor state
//   - clicking Centers/Rings syncs the established depth default (centers =
//     through, rings = visible surface), Markers toggles camera.overlay, and
//     X-Ray toggles selection.useDepth
//   - the X-Ray selection paths differ: centers through > centers surface and
//     rings through > rings surface on the bundled two-layer test model
//
// usage: node docs/verify/verify-mode-toolbar.cjs "<url>" [model]
const puppeteer = require('puppeteer-core');

const { BROWSER_PATH: EDGE, launchPatched: _launchPatched } = require('./lib/browser.cjs');
const TARGET = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const browser = await _launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
        protocolTimeout: 1800000
    });
    const errors = [];
    let out = null;
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', (e) => errors.push('pageerror: ' + String(e).slice(0, 300)));
        page.on('console', (m) => {
            if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 300));
        });

        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1800);

        const ui = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
            const byId = (id) => document.getElementById(id);
            const scene = window.scene;
            const events = scene.events;
            const state = () => ({
                mode: events.invoke('camera.mode'),
                overlay: events.invoke('camera.overlay'),
                useDepth: events.invoke('selection.useDepth'),
                centersActive: byId('mode-toolbar-centers')?.classList.contains('active'),
                ringsActive: byId('mode-toolbar-rings')?.classList.contains('active'),
                markersActive: byId('mode-toolbar-markers')?.classList.contains('active'),
                xrayActive: byId('mode-toolbar-xray')?.classList.contains('active')
            });
            const modeRect = byId('mode-toolbar')?.getBoundingClientRect();
            const cubeRect = byId('view-cube-container')?.getBoundingClientRect();

            const initial = state();
            byId('mode-toolbar-rings').click();
            await sleep2(250);
            const afterRings = state();
            byId('mode-toolbar-centers').click();
            await sleep2(250);
            const afterCenters = state();
            byId('mode-toolbar-markers').click();
            await sleep2(250);
            const afterMarkers = state();
            byId('mode-toolbar-markers').click();
            await sleep2(250);
            byId('mode-toolbar-xray').click();
            await sleep2(250);
            const afterXrayOff = state();
            byId('mode-toolbar-xray').click();
            await sleep2(250);
            const afterXrayOn = state();

            return {
                layout: {
                    oldTogglePresent: !!byId('mode-toggle'),
                    oldRightModePresent: !!byId('right-toolbar-mode-toggle'),
                    oldRightShowHidePresent: !!byId('right-toolbar-show-hide'),
                    toolbar: modeRect ? { left: modeRect.left, top: modeRect.top, right: modeRect.right, height: modeRect.height } : null,
                    cube: cubeRect ? { left: cubeRect.left, top: cubeRect.top, width: cubeRect.width, height: cubeRect.height } : null,
                    buttonIds: [...document.querySelectorAll('#mode-toolbar button')].map((b) => b.id),
                    aria: {
                        centers: byId('mode-toolbar-centers')?.getAttribute('aria-label'),
                        rings: byId('mode-toolbar-rings')?.getAttribute('aria-label'),
                        markers: byId('mode-toolbar-markers')?.getAttribute('aria-label'),
                        xray: byId('mode-toolbar-xray')?.getAttribute('aria-label')
                    }
                },
                initial,
                afterRings,
                afterCenters,
                afterMarkers,
                afterXrayOff,
                afterXrayOn
            };
        });

        // Keyboard N is the X-Ray shortcut (SuperSplat parity).
        await page.evaluate(() => { document.body.focus(); });
        await page.keyboard.press('n');
        await sleep(200);
        const afterKey = await page.evaluate(() => ({
            useDepth: window.scene.events.invoke('selection.useDepth'),
            xrayActive: document.getElementById('mode-toolbar-xray').classList.contains('active')
        }));
        const rangeBar = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
            const events = window.scene.events;
            events.fire('camera.setMode', 'rings');
            await sleep2(100);
            events.fire('tool.activated', 'rectSelection');
            await sleep2(100);
            const bar = document.getElementById('selection-range-bar');
            const visible = !!bar && !bar.classList.contains('pcui-hidden');
            events.fire('tool.deactivated');
            await sleep2(100);
            events.fire('camera.setMode', 'centers');
            return { visible, mode: events.invoke('camera.mode') };
        });

        await page.evaluate(async (model) => {
            const buf = await (await fetch('./' + model)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: model, contents: new File([buf], model) }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 90000, polling: 300 });
        await sleep(3000);

        const selection = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
            const scene = window.scene;
            const events = scene.events;
            const splat = scene.getElementsByType('splat')[0];
            const state = splat.splatData.getProp('state');
            const total = splat.splatData.numSplats;
            const count = () => {
                let n = 0;
                for (let i = 0; i < total; i++) {
                    if ((state[i] & 1) !== 0) n++;
                }
                return n;
            };
            events.fire('selection', splat);
            await sleep2(600);
            events.fire('camera.focus');
            await sleep2(2500);
            const full = { start: { x: 0, y: 0 }, end: { x: 1, y: 1 } };
            const run = async (mode, xray) => {
                events.fire('camera.setMode', mode);
                await sleep2(200);
                events.fire('selection.setUseDepth', !xray);
                await sleep2(200);
                events.fire('selection.resetRange');
                await sleep2(200);
                await events.invoke('select.rect', 'set', full);
                await sleep2(1800);
                const baseCount = count();
                events.fire('selection.setDepthRange', { near: 40, far: 60 });
                await sleep2(1800);
                const depthCount = count();
                events.fire('selection.resetRange');
                await sleep2(300);
                events.fire('selection.setScreenRange', {
                    x: { low: 25, high: 75, outerLow: 25, outerHigh: 75 },
                    y: { low: 25, high: 75, outerLow: 25, outerHigh: 75 }
                });
                await sleep2(1800);
                const screenCount = count();
                events.fire('selection.resetRange');
                await sleep2(300);
                return {
                    count: baseCount,
                    depthCount,
                    screenCount,
                    mode: events.invoke('camera.mode'),
                    xray: !events.invoke('selection.useDepth')
                };
            };
            return {
                total,
                centersThrough: await run('centers', true),
                centersSurface: await run('centers', false),
                ringsSurface: await run('rings', false),
                ringsThrough: await run('rings', true)
            };
        });

        const { layout } = ui;
        const checks = [];
        const check = (name, pass, detail) => checks.push({ name, pass: !!pass, detail });

        // --- layout / removal ---
        check('old top-center mode toggle removed', !layout.oldTogglePresent);
        check('right-toolbar mode duplicate removed', !layout.oldRightModePresent);
        check('right-toolbar show/hide duplicate removed', !layout.oldRightShowHidePresent);
        check('mode strip is beside the view cube in the top-right', !!layout.toolbar && !!layout.cube &&
            Math.abs(layout.toolbar.right - layout.cube.left) <= 1 && layout.toolbar.top >= 0 && layout.toolbar.top <= 20 &&
            Math.abs(layout.toolbar.height - 50) <= 1,
        JSON.stringify({ toolbar: layout.toolbar, cube: layout.cube }));
        check('all four mode options are present', ['mode-toolbar-centers', 'mode-toolbar-rings', 'mode-toolbar-markers', 'mode-toolbar-xray']
            .every((id) => layout.buttonIds.includes(id)), JSON.stringify(layout.buttonIds));
        check('all mode options have localized aria labels', Object.values(layout.aria)
            .every((label) => typeof label === 'string' && label.length > 0 && !label.startsWith('mode-toolbar.')), JSON.stringify(layout.aria));

        // --- button state / events ---
        check('initial state is centers / markers off / X-Ray on',
            ui.initial.mode === 'centers' && ui.initial.useDepth === false && ui.initial.overlay === false &&
            ui.initial.centersActive === true && ui.initial.markersActive === false && ui.initial.xrayActive === true,
            JSON.stringify(ui.initial));
        check('clicking Rings changes mode without touching Markers or X-Ray',
            ui.afterRings.mode === 'rings' && ui.afterRings.useDepth === false && ui.afterRings.ringsActive === true &&
            ui.afterRings.overlay === false && ui.afterRings.markersActive === false && ui.afterRings.xrayActive === true,
            JSON.stringify(ui.afterRings));
        check('clicking Centers leaves Markers and X-Ray independent as well',
            ui.afterCenters.mode === 'centers' && ui.afterCenters.useDepth === false && ui.afterCenters.centersActive === true &&
            ui.afterCenters.overlay === false && ui.afterCenters.markersActive === false && ui.afterCenters.xrayActive === true,
            JSON.stringify(ui.afterCenters));
        check('Markers toggles camera.overlay and its active state',
            ui.afterCenters.overlay === false && ui.afterMarkers.overlay === true && ui.afterMarkers.markersActive === true,
            JSON.stringify(ui.afterMarkers));
        check('X-Ray click toggles selection.useDepth and its active state',
            ui.afterXrayOff.useDepth === true && ui.afterXrayOff.xrayActive === false &&
            ui.afterXrayOn.useDepth === false && ui.afterXrayOn.xrayActive === true,
            JSON.stringify({ off: ui.afterXrayOff, on: ui.afterXrayOn }));
        check('keyboard N toggles X-Ray', afterKey.useDepth === true && afterKey.xrayActive === false, JSON.stringify(afterKey));
        check('SplatRoom range boundary bar remains available in Rings mode',
            rangeBar.visible === true && rangeBar.mode === 'centers', JSON.stringify(rangeBar));

        // --- selection paths ---
        check('centers through selects the whole two-layer model',
            selection.centersThrough.count === selection.total && selection.centersThrough.xray === true,
            JSON.stringify(selection.centersThrough));
        check('centers surface selects fewer splats than centers through',
            selection.centersSurface.count > 0 && selection.centersSurface.count < selection.centersThrough.count,
            JSON.stringify(selection.centersSurface));
        check('rings surface selects fewer splats than centers through',
            selection.ringsSurface.count > 0 && selection.ringsSurface.count < selection.centersThrough.count,
            JSON.stringify(selection.ringsSurface));
        check('rings through selects more splats than rings surface',
            selection.ringsThrough.count > selection.ringsSurface.count,
            JSON.stringify(selection.ringsThrough));
        check('SplatRoom selection boundary controls still narrow every path',
            [selection.centersThrough, selection.centersSurface, selection.ringsSurface, selection.ringsThrough]
                .every((r) => r.depthCount > 0 && r.depthCount < r.count),
            JSON.stringify({
                centersThrough: [selection.centersThrough.count, selection.centersThrough.depthCount],
                centersSurface: [selection.centersSurface.count, selection.centersSurface.depthCount],
                ringsSurface: [selection.ringsSurface.count, selection.ringsSurface.depthCount],
                ringsThrough: [selection.ringsThrough.count, selection.ringsThrough.depthCount]
            }));
        check('SplatRoom screen boundary handles work in every path',
            [selection.centersThrough, selection.centersSurface, selection.ringsSurface, selection.ringsThrough]
                .every((r) => r.screenCount > 0 && r.screenCount < r.count),
            JSON.stringify({
                centersThrough: [selection.centersThrough.count, selection.centersThrough.screenCount],
                centersSurface: [selection.centersSurface.count, selection.centersSurface.screenCount],
                ringsSurface: [selection.ringsSurface.count, selection.ringsSurface.screenCount],
                ringsThrough: [selection.ringsThrough.count, selection.ringsThrough.screenCount]
            }));
        check('no console/page errors', errors.length === 0, errors.slice(0, 4).join(' | '));

        out = { url: TARGET, model: MODEL, ui, afterKey, rangeBar, selection, checks, failed: checks.filter((c) => !c.pass).length, errors: errors.slice(0, 8) };
    } catch (err) {
        out = { fatal: String(err && err.stack || err).slice(0, 1200), errors: errors.slice(0, 8), failed: 1 };
    } finally {
        await browser.close();
    }

    console.log(JSON.stringify(out, null, 2));
    if (out.failed > 0) process.exitCode = 1;
})();
