// Verify the default selection display matches SuperSplat: Markers off, Tint
// Selection on (selected Gaussians filled with the selected color, yellow by
// default), Outline Selection off. Enabling outline switches to the silhouette
// pass instead of the filled highlight.
//
// usage: node docs/verify/verify-selection-display.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const path = require('path');
const { decodePng } = require('./lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const URL = process.argv[2] || 'http://localhost:3621/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const stats = async (page) => {
    const rect = await page.evaluate(() => {
        const c = document.querySelector('canvas').getBoundingClientRect();
        return { x: Math.round(c.x), y: Math.round(c.y), w: Math.round(c.width), h: Math.round(c.height) };
    });
    const png = await page.screenshot({
        type: 'png',
        clip: {
            x: Math.round(rect.x + rect.w * 0.25),
            y: Math.round(rect.y + rect.h * 0.2),
            width: Math.round(rect.w * 0.5),
            height: Math.round(rect.h * 0.55)
        }
    });
    const img = decodePng(Buffer.from(png));
    let sum = 0;
    let lit = 0;
    let yellow = 0;
    const n = img.width * img.height;
    for (let i = 0; i < img.data.length; i += img.channels) {
        const r = img.data[i];
        const g = img.data[i + 1];
        const b = img.data[i + 2];
        sum += r + g + b;
        if (Math.max(r, g, b) > 60) {
            lit++;
        }
        if (r > 130 && g > 130 && b < r * 0.65) {
            yellow++;
        }
    }
    return {
        meanLum: +(sum / (n * 3)).toFixed(1),
        litPct: +((lit / n) * 100).toFixed(1),
        yellowPct: +((yellow / n) * 100).toFixed(2)
    };
};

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
        await page.setViewport({ width: 1280, height: 800 });
        page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text().slice(0, 200)}`); });
        page.on('pageerror', e => errors.push(`pageerror: ${String(e).slice(0, 200)}`));

        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);

        const defaults = await page.evaluate(() => ({
            outlineSelection: window.scene.events.invoke('view.outlineSelection'),
            markers: window.scene.events.invoke('camera.overlay'),
            mode: window.scene.events.invoke('camera.mode')
        }));

        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 120000, polling: 300 });
        await sleep(3500);
        await page.evaluate(() => window.scene.events.fire('camera.focus'));
        await sleep(2500);

        await page.evaluate(() => {
            const events = window.scene.events;
            events.fire('select.none');
            events.fire('select.all');
            window.scene.forceRender = true;
        });
        await sleep(1800);
        const tinted = await stats(page);
        const tintedState = await page.evaluate(() => ({
            outlineSelection: window.scene.events.invoke('view.outlineSelection'),
            selectionColor: window.scene.events.invoke('view.selectionColor'),
            markers: window.scene.events.invoke('camera.overlay')
        }));
        await page.screenshot({ path: path.join(__dirname, '..', '..', '_tmp', 'selection-display-tint.png') });

        await page.evaluate(() => {
            // SuperSplat exposes Tint Selection and Outline Selection
            // independently; an outline-only view turns Tint off and Outline on.
            window.scene.events.fire('view.setSelectionColor', false);
            window.scene.events.fire('view.setOutlineSelection', true);
            window.scene.forceRender = true;
        });
        await sleep(1800);
        const outlined = await stats(page);
        const outlinedState = await page.evaluate(() => ({
            outlineSelection: window.scene.events.invoke('view.outlineSelection'),
            selectionColor: window.scene.events.invoke('view.selectionColor')
        }));
        await page.screenshot({ path: path.join(__dirname, '..', '..', '_tmp', 'selection-display-outline.png') });

        const setDisplay = async (state) => {
            await page.evaluate((v) => {
                const events = window.scene.events;
                if (v.overlay !== undefined) events.fire('camera.setOverlay', v.overlay);
                if (v.mode !== undefined) events.fire('camera.setMode', v.mode);
                if (v.tint !== undefined) events.fire('view.setSelectionColor', v.tint);
                if (v.outline !== undefined) events.fire('view.setOutlineSelection', v.outline);
                if (v.markersOnly !== undefined) events.fire('view.setMarkersOnly', v.markersOnly);
                if (v.all !== undefined) events.fire(v.all ? 'select.all' : 'select.none');
                window.scene.forceRender = true;
            }, state);
            await sleep(1600);
            return stats(page);
        };

        // Both Tint Selection and Outline Selection off while Markers is off:
        // SuperSplat falls back to the selected marker dots. The gaussians stay.
        const fallback = await setDisplay({ overlay: false, mode: 'centers', tint: false, outline: false, markersOnly: false, all: true });
        const fallbackState = await page.evaluate(() => ({
            markers: window.scene.events.invoke('camera.overlay'),
            tint: window.scene.events.invoke('view.selectionColor'),
            outline: window.scene.events.invoke('view.outlineSelection')
        }));
        // Same fallback in Rings mode: selected ring markers stay visible while
        // the gaussians themselves keep rendering.
        const ringsFallback = await setDisplay({ overlay: false, mode: 'rings', tint: false, outline: false, markersOnly: false, all: true });

        // Markers on shows the gaussians plus markers; Markers Only hides the
        // gaussians while keeping the markers.
        const centersMarkers = await setDisplay({ overlay: true, mode: 'centers', tint: false, outline: false, markersOnly: false, all: false });
        const centersMarkersOnly = await setDisplay({ markersOnly: true });
        const ringsMarkers = await setDisplay({ overlay: true, mode: 'rings', markersOnly: false, all: false });
        const ringsMarkersOnly = await setDisplay({ markersOnly: true });

        const checks = [
            {
                name: 'default Outline Selection is off',
                pass: defaults.outlineSelection === false,
                detail: `outlineSelection=${defaults.outlineSelection}`
            },
            {
                name: 'default Markers is off and mode is centers',
                pass: defaults.markers === false && defaults.mode === 'centers',
                detail: `markers=${defaults.markers}, mode=${defaults.mode}`
            },
            {
                name: 'selection is a filled yellow highlight by default',
                pass: tintedState.outlineSelection === false && tintedState.selectionColor === true &&
                    tintedState.markers === false && tinted.yellowPct > 5,
                detail: `yellow=${tinted.yellowPct}%, mean=${tinted.meanLum}`
            },
            {
                name: 'Tint off + Outline on shows the silhouette instead of the fill',
                pass: outlinedState.outlineSelection === true && outlinedState.selectionColor === false &&
                    outlined.yellowPct < tinted.yellowPct * 0.5,
                detail: `filled=${tinted.yellowPct}% -> outline-only=${outlined.yellowPct}%`
            },
            {
                name: 'Tint and Outline off with Markers off falls back to selected markers',
                pass: fallbackState.markers === false && fallbackState.tint === false && fallbackState.outline === false &&
                    fallback.yellowPct > 0.1 && fallback.yellowPct < tinted.yellowPct * 0.5,
                detail: `markers-off fallback yellow=${fallback.yellowPct}% (filled=${tinted.yellowPct}%)`
            },
            {
                name: 'The selected-marker fallback also works in Rings mode',
                pass: ringsFallback.yellowPct > 0.1,
                detail: `rings fallback yellow=${ringsFallback.yellowPct}%`
            },
            {
                name: 'Markers on keeps gaussians visible; Markers Only hides them',
                pass: centersMarkers.litPct > centersMarkersOnly.litPct * 2,
                detail: `centers lit ${centersMarkers.litPct}% -> markers-only ${centersMarkersOnly.litPct}%`
            },
            {
                name: 'Rings mode Markers Only keeps only the rings',
                // Dense overlapping rings still light a lot of pixels on WebGL2,
                // so use the overall luminance drop rather than a lit-pixel ratio.
                pass: ringsMarkers.meanLum > ringsMarkersOnly.meanLum * 1.25,
                detail: `rings mean ${ringsMarkers.meanLum} -> markers-only ${ringsMarkersOnly.meanLum} ` +
                    `(lit ${ringsMarkers.litPct}% -> ${ringsMarkersOnly.litPct}%)`
            },
            {
                name: 'no console/page errors',
                pass: errors.length === 0,
                detail: errors.slice(0, 3).join(' | ')
            }
        ];
        console.log(JSON.stringify({
            defaults, tinted, outlined,
            fallback, fallbackState, ringsFallback, centersMarkers, centersMarkersOnly, ringsMarkers, ringsMarkersOnly,
            checks, failed: checks.filter(c => !c.pass).length, errors
        }, null, 2));
        if (checks.some(c => !c.pass)) process.exitCode = 1;
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 600), errors }, null, 2));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
