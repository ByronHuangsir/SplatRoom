// Verify the 去浮云 detector against synthetic models with a KNOWN floater structure, plus the
// panel's button layout.
//
// Model (gen-floater-test-splat.cjs):
//   main        3000 gaussians, a dense legitimate cloud
//   attached      40 gaussians ON its +X face, low opacity + 10x the scale  -> surface detail
//   strays         5 single gaussians alone in space                        -> real floaters
//   blobs      12/25/40 gaussian clumps 3 units away                        -> detached islands
//
// The detector keys on TWO things: how empty the space around a gaussian is (at a scale tied to the
// point spacing, 34.5x the median nearest-neighbour distance) and how faint the gaussian is. The
// faintness clause was added after the user reported that on a real scan the tool "deleted the walls,
// windows, floor and tabletop": there, the room surfaces are sampled as coarsely as the floaters, so
// sparseness alone cannot tell them apart (measured in docs/V3-WebGPU-现状.md 6.31). A gaussian with
// almost NO neighbours is selected whatever its opacity, so the 5 lone strays here are still found,
// while the 3 opaque detached islands (12/25/40 points) now fall to the connected-cluster filter.
//
// usage: node docs/verify/verify-floater-detect.cjs "<url>" [model]
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const { BROWSER_PATH: EDGE , launchPatched: _launchPatched } = require('./lib/browser.cjs');
const { ensureFixture } = require('./lib/fixture.cjs');
const URL = process.argv[2] || 'http://localhost:3621/?gpu=webgpu';
const MODEL = process.argv[3] || 'floater-test.ply';
const GEN = path.join(__dirname, 'gen-floater-test-splat.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 2026-10-15：已有夹具就复用，别每次都派生生成器（见 lib/fixture.cjs）
const gen = ensureFixture({
    gen: GEN,
    out: path.join(__dirname, '..', '..', 'dist', MODEL),
    summary: {
        main: 3000,
        surfaceHugging: 40,
        strays: 5,
        floaterBlobs: 77,
        expected: {
            floaterDetectorSelects: 5,
            strays: 5,
            detachedIslands: 77,
            mustNotSelect: 40,
            clusterFilterSelects: 82
        }
    }
});

// run the panel against one model and report the detection count, the per-signal breakdown, which
// population was selected, and the two action buttons' geometry
const inspect = async (page, model) => {
    await page.evaluate(async (m) => {
        const buf = await (await fetch('./' + m)).arrayBuffer();
        await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
    }, model);
    await sleep(4000);

    return page.evaluate(async () => {
        const scene = window.scene;
        const splats = scene.getElementsByType('splat');
        const splat = splats[splats.length - 1];
        scene.events.fire('selection', splat);
        await new Promise(r => setTimeout(r, 600));

        const panel = document.getElementById('floater-panel');
        // expand so the layout is measurable (a collapsed content reports zero-size boxes)
        const header = panel.querySelector('.panel-header');
        header.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 500));

        // the panel is off by default (the toggle in its header is the switch), so read the "disabled"
        // state first and then switch the detector on
        const disabledText = (panel.querySelector('.floater-panel-result')?.textContent || '').trim();
        const toggle = panel.querySelector('.floater-panel-header-toggle .pcui-boolean-input-toggle');
        if (toggle) {
            toggle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            toggle.click();
        }
        await new Promise(r => setTimeout(r, 300));

        let text = '--';
        let title = '';
        for (let i = 0; i < 40; i++) {
            await new Promise(r => setTimeout(r, 250));
            const label = panel.querySelector('.floater-panel-result');
            text = (label?.textContent || '').trim();
            title = label?.getAttribute('title') || '';
            if (text && text !== '...' && text !== '--') break;
        }

        // button layout (the reported bug: 仅选中 clipped while 移除浮云 filled the row)
        const rows = Array.from(panel.querySelectorAll('.floater-panel-btn-row'));
        const layout = rows.map((row) => {
            const btns = Array.from(row.querySelectorAll('.pcui-button, button'));
            return btns.map(b => {
                const r = b.getBoundingClientRect();
                const inner = b.querySelector('.pcui-button-label') ?? b;
                return {
                    text: (b.textContent || '').trim(),
                    width: Math.round(r.width),
                    labelClipped: inner.scrollWidth > inner.clientWidth + 1
                };
            });
        });

        // select, then classify what was picked
        const btn = panel.querySelector('.floater-panel-row .floater-panel-select-btn');
        btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        btn.click();
        await new Promise(r => setTimeout(r, 2500));

        const st = splat.splatData.getProp('state');
        const x = splat.splatData.getProp('x');
        const y = splat.splatData.getProp('y');
        const z = splat.splatData.getProp('z');
        let selected = 0;
        let nearSurface = 0;      // the attached patch sits at x ~ 0.34
        let detached = 0;         // strays and detached islands: beyond 1.5 units from the origin
        for (let i = 0; i < st.length; i++) {
            if (!(st[i] & 1)) continue;
            selected++;
            const x0 = x[i]; const y0 = y[i]; const z0 = z[i];
            const r = Math.sqrt(x0 * x0 + y0 * y0 + z0 * z0);
            if (x0 > 0.3 && x0 < 0.4 && Math.abs(y0) < 0.3 && Math.abs(z0) < 0.3) nearSurface++;
            else if (r > 1.5) detached++;
        }
        return { numSplats: splat.splatData.numSplats, countText: text, breakdown: title, selected, nearSurfacePicked: nearSurface, detachedPicked: detached, buttonLayout: layout, disabledText };
    });
};

(async () => {
    const logs = [];
    const browser = await _launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1400, height: 950 });
        page.on('console', (m) => { if (m.type() === 'error') logs.push(m.text().slice(0, 200)); });
        page.on('pageerror', e => logs.push('pageerror: ' + String(e).slice(0, 200)));
        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 90000 });
        await sleep(1500);

        const floaterRun = await inspect(page, MODEL);

        // load the plain test model as well: it has no floaters, so nothing may be selected from it
        await page.evaluate(async () => {
            const buf = await (await fetch('./test-model.ply')).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: 'test-model.ply', contents: new File([buf], 'test-model.ply') }]);
        });
        await sleep(4000);
        const clean = await page.evaluate(async () => {
            const scene = window.scene;
            const splats = scene.getElementsByType('splat');
            const splat = splats[splats.length - 1];
            scene.events.fire('selection', splat);
            await new Promise(r => setTimeout(r, 600));
            const panel = document.getElementById('floater-panel');
            let text = '--';
            for (let i = 0; i < 40; i++) {
                await new Promise(r => setTimeout(r, 250));
                text = (panel.querySelector('.floater-panel-result')?.textContent || '').trim();
                if (text && text !== '...' && text !== '--') break;
            }
            return { numSplats: splat.splatData.numSplats, countText: text };
        });
        const expectedSelects = gen.expected.floaterDetectorSelects;
        const layout = floaterRun.buttonLayout;
        const allButtons = layout.flat();
        const rowWidthsEqual = layout.length > 0 &&
            layout.every(row => row.length === 2 && row[0].width === row[1].width && row[0].width > 20);
        const anyClipped = layout.some(row => row.some(b => b.labelClipped));

        const checks = [
            {
                name: 'the floater panel starts switched off',
                pass: floaterRun.disabledText === '--',
                detail: `before the header toggle was switched on the panel read "${floaterRun.disabledText}" (the detector no longer runs until asked for)`
            },
            {
                name: 'the detector selects every lone stray, whatever its opacity',
                pass: floaterRun.selected === expectedSelects && floaterRun.detachedPicked === expectedSelects,
                detail: `selected ${floaterRun.selected} of ${floaterRun.numSplats}, expected ${expectedSelects} strays ` +
                    `(classified ${floaterRun.detachedPicked} beyond r=1.5; the ${gen.expected.detachedIslands} opaque ` +
                    `points of the detached islands are the cluster filter's job) (panel said ${floaterRun.countText}, breakdown ${floaterRun.breakdown})`
            },
            {
                name: 'no surface-hugging gaussian is selected',
                pass: floaterRun.nearSurfacePicked === 0,
                detail: `${floaterRun.nearSurfacePicked} of the ${gen.surfaceHugging} low-opacity / oversized gaussians on the surface were picked (used to be all of them)`
            },
            {
                name: 'the panel count matches the selection it applies',
                pass: floaterRun.countText === `${floaterRun.selected}`,
                detail: `panel showed ${floaterRun.countText}, selecting applied ${floaterRun.selected} rows (detection is exact, no sampling)`
            },
            {
                name: 'a clean model with no floaters selects nothing',
                pass: clean.countText === '0',
                detail: `test-model.ply (${clean.numSplats} gaussians): panel reported ${clean.countText}`
            },
            {
                name: 'both action buttons share the row equally',
                pass: rowWidthsEqual,
                detail: `widths ${JSON.stringify(allButtons.map(b => `${b.text}:${b.width}px`))} (a collapsed panel would report 0 and fail here)`
            },
            {
                name: 'no button label is clipped',
                pass: !anyClipped && allButtons.every(b => b.width > 20),
                detail: `clipped=${anyClipped}, widths ${JSON.stringify(allButtons.map(b => b.width))}`
            },
            {
                name: 'no console errors',
                pass: logs.length === 0,
                detail: logs.length ? JSON.stringify(logs.slice(0, 3)) : 'clean'
            }
        ];

        console.log(JSON.stringify({
            url: URL,
            backend: await page.evaluate(() => (window.scene.graphicsDevice.isWebGPU ? 'webgpu' : 'webgl2')),
            floaterRun,
            cleanModel: clean,
            expected: gen.expected,
            checks,
            failed: checks.filter(c => !c.pass).length,
            logs
        }, null, 2));
        if (checks.some(c => !c.pass)) process.exitCode = 1;
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 400), logs }, null, 2));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
