// Regression for faint Gaussians disappearing from the unified GPU id pass.
//
// The engine's pick projection culls splats with peak alpha below
// scene.gsplat.alphaClip (default 0.3). Normal forward rendering uses
// alphaClipForward (1/255) instead, and Rings mode deliberately draws the rings
// of semi-transparent "fog" Gaussians whose body alpha is tiny. With the old
// 0.3 pick threshold those visible near rings were absent from the id buffer,
// so clicking them fell through to farther opaque Gaussians (or selected
// nothing). SplatRoom's unified id pass now lowers alphaClip to the forward
// visibility threshold for the duration of the pick and restores it.
//
// The test imports a copy of test-model.ply whose opacity logits are all -4
// (peak alpha ~0.018, above 1/255 but far below 0.3), shows it in Rings mode
// with Markers on / X-Ray off, and clicks six points that cover visible
// Gaussians. Before the fix every pick returned no id; afterwards every click
// selects a Gaussian and gsplat.alphaClip is restored after the pick.
//
// usage: node docs/verify/verify-pick-faint-rings.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const path = require('path');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const URL = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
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

        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            const bytes = new Uint8Array(buf);
            const head = new TextDecoder().decode(bytes.subarray(0, 4096));
            const end = /end_header\r?\n/.exec(head);
            const headerLen = end.index + end[0].length;
            const count = Number(/element vertex (\d+)/.exec(head)[1]);
            const props = [...head.matchAll(/^property\s+\w+\s+(\w+)/gm)].map(x => x[1]);
            const opacityIdx = props.indexOf('opacity');
            if (opacityIdx < 0) throw new Error('no opacity property in ' + m);
            const view = new DataView(buf);
            // peak alpha ~0.018 > 1/255 (forward visibility) but < 0.3 (old pick clip)
            for (let i = 0; i < count; i++) {
                view.setFloat32(headerLen + (i * props.length + opacityIdx) * 4, -4.0, true);
            }
            await window.scene.events.invoke('import', [{
                filename: 'test-faint-rings.ply',
                contents: new File([buf], 'test-faint-rings.ply')
            }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 120000, polling: 300 });
        await sleep(2800);

        const result = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const events = scene.events;
            const splat = scene.getElementsByType('splat')[0];
            events.fire('selection', splat);
            await sleep2(400);
            events.fire('camera.focus');
            await sleep2(2800);
            events.fire('camera.setMode', 'rings');
            events.fire('camera.setOverlay', true);      // rings visible, including faint ones
            events.fire('selection.setUseDepth', true);  // X-Ray off (surface pick)
            events.fire('view.setSelectionColor', true);
            events.fire('view.setOutlineSelection', false);
            await sleep2(300);

            const gsplat = scene.app.scene.gsplat;
            const alphaBefore = gsplat.alphaClip;
            const { width: tw, height: th } = scene.targetSize;
            const points = [
                [0.36, 0.38], [0.5, 0.4], [0.62, 0.42],
                [0.4, 0.55], [0.54, 0.57], [0.66, 0.6]
            ];
            const selectedIds = () => {
                const arr = splat.splatData.getProp('state');
                const r = [];
                for (let i = 0; i < arr.length; i++) if (arr[i] & 1) r.push(i);
                return r;
            };
            const clicks = [];
            for (const [nx, ny] of points) {
                events.fire('select.none');
                events.fire('selection.resetRange');
                await sleep2(200);
                await events.invoke('select.point', 'set', { x: nx, y: ny });
                await sleep2(400);
                clicks.push({ x: nx, y: ny, selected: selectedIds() });
            }
            return {
                targetSize: { tw, th },
                alphaBefore, alphaAfter: gsplat.alphaClip,
                alphaForward: gsplat.alphaClipForward,
                disabled: scene.camera.picker?.unifiedGpuIdDisabled,
                mode: events.invoke('camera.mode'),
                overlay: events.invoke('camera.overlay'),
                useDepth: events.invoke('selection.useDepth'),
                clicks,
                opacities: Array.from(splat.splatData.getProp('opacity')).slice(0, 3),
                numSplats: splat.splatData.numSplats
            };
        });

        const hits = result.clicks.filter(c => c.selected.length > 0).length;
        const checks = [
            {
                name: 'all gaussians have the faint test opacity',
                pass: result.opacities.every(v => Math.abs(v - (-4.0)) < 1e-4),
                detail: JSON.stringify(result.opacities)
            },
            {
                name: 'faint gaussian rings are pickable at every click point',
                pass: hits === result.clicks.length,
                detail: `${hits}/${result.clicks.length} clicks selected a gaussian; ` +
                    result.clicks.map(c => `${c.x},${c.y}->${c.selected.length}`).join(' ')
            },
            {
                name: 'Rings + Markers + X-Ray off path was exercised',
                pass: result.mode === 'rings' && result.overlay === true && result.useDepth === true,
                detail: `mode=${result.mode} markers=${result.overlay} useDepth=${result.useDepth}`
            },
            {
                name: 'pick alphaClip is restored after the pick pass',
                pass: Math.abs(result.alphaAfter - result.alphaBefore) < 1e-6,
                detail: `before=${result.alphaBefore} after=${result.alphaAfter} forward=${result.alphaForward}`
            },
            {
                name: 'GPU id path stayed enabled',
                pass: result.disabled === false,
                detail: `disabled=${result.disabled}`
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
