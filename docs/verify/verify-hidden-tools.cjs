// Verify the user-requested hidden tools stay out of the UI:
//   - bottom toolbar: Heal tool button
//   - left scene panel: Ground/Water Flatten panel
//   - right toolbar: Surface Refine button
// The surrounding toolbars must still render normally.
//
// usage: node docs/verify/verify-hidden-tools.cjs [url]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const URL = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
        page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
        page.on('pageerror', (e) => errors.push('pageerror: ' + String(e).slice(0, 200)));
        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1200);

        const result = await page.evaluate(() => {
            const byId = (id) => document.getElementById(id);
            const visible = (id) => {
                const el = byId(id);
                return !!el && el.getClientRects().length > 0;
            };
            const inventory = {
                hiddenHeal: { exists: !!byId('bottom-toolbar-heal'), visible: visible('bottom-toolbar-heal') },
                hiddenSurfaceRefine: { exists: !!byId('right-toolbar-surface-refine'), visible: visible('right-toolbar-surface-refine') },
                hiddenGroundwater: { exists: !!byId('groundwater-panel'), visible: visible('groundwater-panel') },
                stillVisible: {
                    bottomPicker: visible('bottom-toolbar-picker'),
                    bottomBrush: visible('bottom-toolbar-brush'),
                    bottomMeasure: visible('bottom-toolbar-measure'),
                    bottomBend: visible('bottom-toolbar-bend'),
                    bottomMove: visible('bottom-toolbar-move'),
                    rightColorPanel: visible('right-toolbar-color-panel'),
                    rightCropPanel: visible('right-toolbar-crop-panel'),
                    rightSnapshot: visible('right-toolbar-snapshot'),
                    rightOptions: visible('right-toolbar-options')
                }
            };
            return inventory;
        });

        const absentOrHidden = (x) => !x.visible;
        const checks = [
            {
                name: 'bottom toolbar Heal tool is hidden',
                pass: absentOrHidden(result.hiddenHeal),
                detail: JSON.stringify(result.hiddenHeal)
            },
            {
                name: 'right toolbar Surface Refine button is hidden',
                pass: absentOrHidden(result.hiddenSurfaceRefine),
                detail: JSON.stringify(result.hiddenSurfaceRefine)
            },
            {
                name: 'left panel Ground/Water Flatten tool is hidden',
                pass: absentOrHidden(result.hiddenGroundwater),
                detail: JSON.stringify(result.hiddenGroundwater)
            },
            {
                name: 'the rest of the toolbars remain visible',
                pass: Object.values(result.stillVisible).every(Boolean),
                detail: JSON.stringify(result.stillVisible)
            },
            {
                name: 'no console/page errors',
                pass: errors.length === 0,
                detail: errors.slice(0, 3).join(' | ')
            }
        ];
        console.log(JSON.stringify({ result, checks, failed: checks.filter(c => !c.pass).length, errors }, null, 2));
        if (checks.some(c => !c.pass)) process.exitCode = 1;
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 800), errors }, null, 2));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
