// Regression for the projection-cache bug introduced by SplatRoom's
// projection-reuse optimisation (engine patch 7) once selection started using
// the engine's GPU id pass (engine patches 17-19).
//
// The pick pass re-projects into the shared projector.projCache in "pick" layout:
// word 6 becomes pcId and word 7 loses its blue channel. If the next normal frame
// reuses that cache, every unselected gaussian's colour is replaced by pcId bits;
// on a neutral model the rendered image turns yellow/red. Triggering a fresh
// projection (moving the camera) restores the colours.
//
// The test renders an in-memory grey copy of test-model.ply, does a real
// surface (X-Ray off) rectangle selection on the WebGPU unified path, and
// checks that the unselected strip left of the marquee keeps its blue channel.
// Without engine patch 20 that channel collapses.
//
// usage: node docs/verify/verify-pick-projection-color.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const path = require('path');
const { decodePng } = require('./lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const URL = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const stats = async (page, clip) => {
    const png = await page.screenshot({ type: 'png', clip });
    const img = decodePng(Buffer.from(png));
    let r = 0, g = 0, b = 0, lit = 0;
    const n = img.width * img.height;
    for (let i = 0; i < img.data.length; i += img.channels) {
        const rr = img.data[i], gg = img.data[i + 1], bb = img.data[i + 2];
        r += rr; g += gg; b += bb;
        if (Math.max(rr, gg, bb) > 60) lit++;
    }
    return {
        r: +(r / n).toFixed(1),
        g: +(g / n).toFixed(1),
        b: +(b / n).toFixed(1),
        litPct: +((lit / n) * 100).toFixed(1)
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
        page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
        page.on('pageerror', (e) => errors.push('pageerror: ' + String(e).slice(0, 200)));

        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1200);

        // Load a neutral-grey variant of the model so colour corruption is
        // unambiguous (the stock test model is red, which masks the bug).
        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            const bytes = new Uint8Array(buf);
            const head = new TextDecoder().decode(bytes.subarray(0, 4096));
            const end = /end_header\r?\n/.exec(head);
            const headerLen = end.index + end[0].length;
            const count = Number(/element vertex (\d+)/.exec(head)[1]);
            const props = [...head.matchAll(/^property\s+\w+\s+(\w+)/gm)].map(x => x[1]);
            const dc = ['f_dc_0', 'f_dc_1', 'f_dc_2'].map(n => props.indexOf(n));
            if (props.length !== 17 || dc.some(i => i < 0)) {
                throw new Error('unexpected PLY layout: ' + props.join(','));
            }
            const view = new DataView(buf);
            for (let i = 0; i < count; i++) {
                for (const k of dc) {
                    view.setFloat32(headerLen + (i * props.length + k) * 4, 1.0, true);
                }
            }
            await window.scene.events.invoke('import', [{
                filename: 'test-gray.ply',
                contents: new File([buf], 'test-gray.ply')
            }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 120000, polling: 300 });
        await sleep(2800);

        await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const events = scene.events;
            const splat = scene.getElementsByType('splat')[0];
            events.fire('selection', splat);
            await sleep2(400);
            events.fire('camera.focus');
            await sleep2(2500);
            events.fire('camera.setMode', 'centers');
            events.fire('camera.setOverlay', false);
            events.fire('selection.setUseDepth', true);     // X-Ray off: surface selection
            events.fire('view.setSelectionColor', true);
            events.fire('view.setOutlineSelection', false);
            await sleep2(300);
            events.fire('select.none');
            scene.forceRender = true;
            await sleep2(300);
        });

        // Unselected strip left of the marquee and the central selection area.
        const leftClip = { x: 320, y: 300, width: 60, height: 200 };
        const centerClip = { x: 500, y: 300, width: 300, height: 200 };
        const beforeLeft = await stats(page, leftClip);
        const beforeCenter = await stats(page, centerClip);

        await page.evaluate(async () => {
            await window.scene.events.invoke('select.rect', 'set', {
                start: { x: 0.3, y: 0.3 },
                end: { x: 0.7, y: 0.7 }
            });
            window.scene.forceRender = true;
        });
        await sleep(1000);

        const afterLeft = await stats(page, leftClip);
        const afterCenter = await stats(page, centerClip);
        const state = await page.evaluate(() => {
            const splat = window.scene.getElementsByType('splat')[0];
            const arr = splat.splatData.getProp('state');
            let sel = 0, del = 0, lock = 0;
            for (let i = 0; i < arr.length; i++) {
                if (arr[i] & 1) sel++;
                if (arr[i] & 4) del++;
                if (arr[i] & 2) lock++;
            }
            return { sel, del, lock, mode: window.scene.events.invoke('camera.mode'), useDepth: window.scene.events.invoke('selection.useDepth') };
        });

        const checks = [
            {
                name: 'baseline unselected strip is grey (blue channel present)',
                pass: beforeLeft.litPct > 5 && beforeLeft.b > 80 && Math.abs(beforeLeft.r - beforeLeft.b) < 45,
                detail: `left=${beforeLeft.r}/${beforeLeft.g}/${beforeLeft.b} lit=${beforeLeft.litPct}%`
            },
            {
                name: 'surface selection uses X-Ray off and selects splats',
                pass: state.useDepth === true && state.mode === 'centers' && state.sel > 0 && state.del === 0 && state.lock === 0,
                detail: `selected=${state.sel} deleted=${state.del} locked=${state.lock}`
            },
            {
                name: 'unselected gaussians keep their blue channel after the GPU id pick',
                // Buggy reuse collapses blue to ~0 (r/g ~30, b ~1). Correct
                // rendering keeps b at ~80% of r even with a little yellow bleed.
                pass: afterLeft.b > afterLeft.r * 0.5 && afterLeft.b > beforeLeft.b * 0.5,
                detail: `before=${beforeLeft.r}/${beforeLeft.g}/${beforeLeft.b} after=${afterLeft.r}/${afterLeft.g}/${afterLeft.b}`
            },
            {
                name: 'selected centre is tinted while the rest stays neutral',
                pass: afterCenter.r > beforeCenter.r && afterCenter.b < afterCenter.r * 0.5,
                detail: `before=${beforeCenter.r}/${beforeCenter.g}/${beforeCenter.b} after=${afterCenter.r}/${afterCenter.g}/${afterCenter.b}`
            },
            {
                name: 'no console/page errors',
                pass: errors.length === 0,
                detail: errors.slice(0, 3).join(' | ')
            }
        ];

        console.log(JSON.stringify({
            leftClip, centerClip,
            beforeLeft, beforeCenter, afterLeft, afterCenter,
            state, checks, failed: checks.filter(c => !c.pass).length, errors
        }, null, 2));
        if (checks.some(c => !c.pass)) process.exitCode = 1;
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 800), errors }, null, 2));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
