// Verify the color-panel polish:
//   - every category (including the project-level LUT section) starts
//     collapsed and toggles from its header (arrow stays in sync);
//   - reset buttons inside headers do not toggle the section;
//   - the bottom "Apply Color Grade" switch uses the same compact scale as
//     PCUI's standard 30x16 toggle instead of the old 40x22 pill.
//
// usage: node docs/verify/verify-color-panel.cjs [url]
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
        await page.setViewport({ width: 1440, height: 900 });
        page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
        page.on('pageerror', (e) => errors.push('pageerror: ' + String(e).slice(0, 200)));
        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);

        await page.evaluate(() => document.getElementById('right-toolbar-color-panel')?.click());
        await sleep(600);

        const initial = await page.evaluate(() => {
            const panel = document.getElementById('color-panel');
            const cats = [...panel.querySelectorAll('.color-panel-category')];
            const visible = (el) => !!el && el.getClientRects().length > 0;
            const toggle = panel.querySelector('.color-grade-toggle');
            const knob = panel.querySelector('.color-grade-toggle-knob');
            const tr = toggle.getBoundingClientRect();
            const kr = knob.getBoundingClientRect();
            return {
                panelVisible: visible(panel),
                categories: cats.length,
                arrows: cats.map(c => c.querySelector('.color-panel-category-arrow')?.textContent),
                expanded: cats.map(c => visible(c.querySelector('.color-panel-category-content'))),
                toggle: { w: Math.round(tr.width), h: Math.round(tr.height), knobW: Math.round(kr.width), knobH: Math.round(kr.height) }
            };
        });

        const toggles = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const panel = document.getElementById('color-panel');
            const cats = [...panel.querySelectorAll('.color-panel-category')];
            const visible = (el) => !!el && el.getClientRects().length > 0;
            const out = [];
            for (const cat of cats) {
                const header = cat.querySelector('.color-panel-category-header');
                const content = cat.querySelector('.color-panel-category-content');
                const arrow = cat.querySelector('.color-panel-category-arrow');
                header.click();
                await sleep2(60);
                const expanded = { visible: visible(content), arrow: arrow.textContent };
                header.click();
                await sleep2(60);
                const collapsed = { visible: visible(content), arrow: arrow.textContent };
                out.push({ expanded, collapsed });
            }
            // Reset is inside the first category's header; it must run its own
            // action without opening or closing the section.
            const first = cats[0];
            const reset = first.querySelector('.category-reset-btn');
            if (reset) reset.click();
            await sleep2(60);
            const resetWhileCollapsed = {
                visible: visible(first.querySelector('.color-panel-category-content')),
                arrow: first.querySelector('.color-panel-category-arrow').textContent
            };
            first.querySelector('.color-panel-category-header').click();
            await sleep2(60);
            if (reset) reset.click();
            await sleep2(60);
            const resetWhileExpanded = {
                visible: visible(first.querySelector('.color-panel-category-content')),
                arrow: first.querySelector('.color-panel-category-arrow').textContent
            };
            return { out, resetWhileCollapsed, resetWhileExpanded };
        });

        const allExpandedOnce = toggles.out.every(t => t.expanded.visible === true && t.expanded.arrow === '▼');
        const allCollapsedAgain = toggles.out.every(t => t.collapsed.visible === false && t.collapsed.arrow === '▶');
        const checks = [
            {
                name: 'color panel is open with six categories, all collapsed by default',
                pass: initial.panelVisible && initial.categories === 6 &&
                    initial.arrows.every(a => a === '▶') && initial.expanded.every(v => v === false),
                detail: `visible=${initial.panelVisible} categories=${initial.categories} arrows=${JSON.stringify(initial.arrows)} expanded=${JSON.stringify(initial.expanded)}`
            },
            {
                name: 'every category header expands and collapses its content',
                pass: allExpandedOnce && allCollapsedAgain,
                detail: JSON.stringify(toggles.out)
            },
            {
                name: 'reset button inside a header does not toggle the section',
                pass: toggles.resetWhileCollapsed.visible === false && toggles.resetWhileCollapsed.arrow === '▶' &&
                    toggles.resetWhileExpanded.visible === true && toggles.resetWhileExpanded.arrow === '▼',
                detail: JSON.stringify({ collapsed: toggles.resetWhileCollapsed, expanded: toggles.resetWhileExpanded })
            },
            {
                name: 'the bottom color-grade switch is compact (30x16, 12px knob)',
                pass: initial.toggle.w === 30 && initial.toggle.h === 16 &&
                    initial.toggle.knobW === 12 && initial.toggle.knobH === 12,
                detail: JSON.stringify(initial.toggle)
            },
            {
                name: 'no console/page errors',
                pass: errors.length === 0,
                detail: errors.slice(0, 3).join(' | ')
            }
        ];
        console.log(JSON.stringify({ initial, toggles, checks, failed: checks.filter(c => !c.pass).length, errors }, null, 2));
        if (checks.some(c => !c.pass)) process.exitCode = 1;
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 800), errors }, null, 2));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
