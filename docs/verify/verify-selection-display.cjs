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
    let yellow = 0;
    const n = img.width * img.height;
    for (let i = 0; i < img.data.length; i += img.channels) {
        const r = img.data[i];
        const g = img.data[i + 1];
        const b = img.data[i + 2];
        sum += r + g + b;
        if (r > 130 && g > 130 && b < r * 0.65) {
            yellow++;
        }
    }
    return {
        meanLum: +(sum / (n * 3)).toFixed(1),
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
            markers: window.scene.events.invoke('camera.overlay')
        }));
        await page.screenshot({ path: path.join(__dirname, '..', '..', '_tmp', 'selection-display-tint.png') });

        await page.evaluate(() => {
            window.scene.events.fire('view.setOutlineSelection', true);
            window.scene.forceRender = true;
        });
        await sleep(1800);
        const outlined = await stats(page);
        await page.screenshot({ path: path.join(__dirname, '..', '..', '_tmp', 'selection-display-outline.png') });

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
                pass: tintedState.outlineSelection === false && tintedState.markers === false && tinted.yellowPct > 5,
                detail: `yellow=${tinted.yellowPct}%, mean=${tinted.meanLum}`
            },
            {
                name: 'enabling outline switches to a silhouette instead of the fill',
                pass: outlined.yellowPct < tinted.yellowPct * 0.5,
                detail: `filled=${tinted.yellowPct}% -> outline=${outlined.yellowPct}%`
            },
            {
                name: 'no console/page errors',
                pass: errors.length === 0,
                detail: errors.slice(0, 3).join(' | ')
            }
        ];
        console.log(JSON.stringify({ defaults, tinted, outlined, checks, failed: checks.filter(c => !c.pass).length, errors }, null, 2));
        if (checks.some(c => !c.pass)) process.exitCode = 1;
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 600), errors }, null, 2));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
