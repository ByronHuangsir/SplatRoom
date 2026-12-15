// Verify the "Clean View (Fullscreen)" button next to the view-quick-controls:
//   - it sits to the right of the panel;
//   - clicking hides all toolbars/panels, keeps only the canvas and the restore
//     button (the restore button moves to the top-left corner);
//   - clicking it again restores the UI (and exits browser fullscreen if it
//     was entered);
//   - the button's tooltip/title switches to its exit label while active.
//
// usage: node docs/verify/verify-clean-view.cjs [url]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const URL = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const UI_IDS = [
    'scene-panel', 'menu-bar', 'bottom-toolbar', 'right-toolbar',
    'mode-toolbar', 'view-cube-container', 'status-bar'
];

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
        page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
        page.on('pageerror', (e) => errors.push('pageerror: ' + String(e).slice(0, 200)));
        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);

        const snap = () => page.evaluate((ids) => {
            const visible = (sel) => {
                const el = document.querySelector(sel);
                return !!el && el.getClientRects().length > 0;
            };
            const box = (sel) => {
                const el = document.querySelector(sel);
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)];
            };
            const panel = document.getElementById('view-quick-controls');
            const btn = document.querySelector('.vqc-clean-view-btn');
            return {
                cleanClass: document.getElementById('canvas-container').classList.contains('clean-view'),
                fullscreen: !!document.fullscreenElement,
                panels: Object.fromEntries(ids.map(id => [id, visible('#' + id)])),
                quickRows: [...document.querySelectorAll('#view-quick-controls .vqc-row')].map(el => el.getClientRects().length > 0),
                panelStyle: panel ? {
                    width: getComputedStyle(panel).width,
                    height: getComputedStyle(panel).height,
                    background: getComputedStyle(panel).backgroundColor
                } : null,
                panelBox: box('#view-quick-controls'),
                button: btn ? {
                    visible: btn.getClientRects().length > 0,
                    box: box('.vqc-clean-view-btn'),
                    active: btn.classList.contains('active'),
                    pressed: btn.getAttribute('aria-pressed'),
                    title: btn.getAttribute('title')
                } : null
            };
        }, UI_IDS);

        const initial = await snap();
        const btnBox = initial.button && initial.button.box;
        const panelBox = initial.panelBox;
        await page.evaluate(() => document.querySelector('.vqc-clean-view-btn')?.click());
        await sleep(800);
        const active = await snap();
        await page.evaluate(() => document.querySelector('.vqc-clean-view-btn')?.click());
        await sleep(800);
        const restored = await snap();

        const rightOfPanel = btnBox && panelBox && btnBox[0] >= panelBox[2] - 1 && btnBox[0] - panelBox[2] <= 16;
        const checks = [
            {
                name: 'clean-view button is visible immediately to the right of the quick-controls panel',
                pass: !!initial.button && initial.button.visible && rightOfPanel,
                detail: `panel=${JSON.stringify(panelBox)} button=${JSON.stringify(btnBox)}`
            },
            {
                name: 'clicking clean view hides all toolbars/panels and keeps only the restore button',
                pass: active.cleanClass &&
                    Object.values(active.panels).every(v => v === false) &&
                    active.quickRows.every(v => v === false) &&
                    active.button && active.button.visible &&
                    active.button.box && active.button.box[0] <= 20 && active.button.box[1] <= 20,
                detail: JSON.stringify({ cleanClass: active.cleanClass, panels: active.panels, quickRows: active.quickRows, button: active.button })
            },
            {
                name: 'clicking clean view again restores the toolbars/panels',
                pass: !restored.cleanClass &&
                    Object.values(restored.panels).every(v => v === true) &&
                    restored.quickRows.every(v => v === true) &&
                    restored.button && restored.button.visible,
                detail: JSON.stringify({ cleanClass: restored.cleanClass, panels: restored.panels, quickRows: restored.quickRows, button: restored.button })
            },
            {
                name: 'the button becomes active and its label switches while clean view is on',
                pass: active.button && active.button.active && active.button.pressed === 'true' &&
                    restored.button && !restored.button.active && restored.button.pressed === 'false' &&
                    active.button.title && restored.button.title && active.button.title !== restored.button.title,
                detail: JSON.stringify({ active: active.button, restored: restored.button })
            },
            {
                name: 'browser fullscreen, when granted, is exited on restore',
                pass: !active.fullscreen || !restored.fullscreen,
                detail: `fullscreen active=${active.fullscreen} restored=${restored.fullscreen}`
            },
            {
                name: 'no console/page errors',
                pass: errors.length === 0,
                detail: errors.slice(0, 3).join(' | ')
            }
        ];
        console.log(JSON.stringify({ initial, active, restored, checks, failed: checks.filter(c => !c.pass).length, errors }, null, 2));
        if (checks.some(c => !c.pass)) process.exitCode = 1;
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 800), errors }, null, 2));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
