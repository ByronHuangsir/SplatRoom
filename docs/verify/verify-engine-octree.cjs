/**
 * Verify the engine octree LOD integration for streamed SOG imports.
 *
 * Usage: node docs/verify/verify-engine-octree.cjs "http://localhost:3100/?gpu=webgpu"
 *
 * Requires:
 *   - a local server serving dist at the given URL
 *   - dist/test-model.ply
 *
 * The script generates a tiny 2-LOD streamed SOG fixture under
 * dist/_verify-octree with splat-transform, imports it through the normal
 * SplatRoom import path, and checks:
 *   - GSplatOctreeResource is attached and activated on WebGPU unified
 *   - chunk resources are decoded with the SplatRoom splatTransform stream
 *   - lowering splatBudget switches from LOD0 to LOD1 and refuses stale reuse
 *   - an active selection swaps back to the editable base resource
 *   - turning runtime LOD off swaps back to base
 *   - the viewport still draws; no shader/pipeline errors are logged
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = path.join(__dirname, '..', '..');
const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer-core'));
const { BROWSER_PATH, launchPatched, cleanupOrphanBrowsers } = require('./lib/browser.cjs');

const URL0 = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const MODEL = path.join(REPO, 'dist', 'test-model.ply');
const FIXTURE_ROOT = path.join(REPO, 'dist', '_verify-octree');
const STREAM_ROOT = path.join(FIXTURE_ROOT, 'stream');
const CLI = path.join(REPO, 'node_modules', '@playcanvas', 'splat-transform', 'bin', 'cli.mjs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const checks = [];
const check = (name, pass, detail) => {
    checks.push({ name, pass: !!pass, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const walkFiles = (dir, rel = '') => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const child = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
            out.push(...walkFiles(path.join(dir, ent.name), child));
        } else {
            out.push(child);
        }
    }
    return out;
};

const generateFixture = () => {
    if (!fs.existsSync(MODEL)) {
        throw new Error(`missing model: ${MODEL}`);
    }
    fs.rmSync(FIXTURE_ROOT, { recursive: true, force: true });
    fs.mkdirSync(STREAM_ROOT, { recursive: true });
    const lod1 = path.join(FIXTURE_ROOT, 'lod1.ply');
    const run = (args) => execFileSync(process.execPath, [CLI, ...args], { stdio: 'pipe' });
    // LOD1 = 50% decimation of the 2000-point test model.
    run(['-w', '-q', '-g', 'cpu', MODEL, '-d', '50%', lod1]);
    // Two-LOD streamed SOG: LOD0 = source, LOD1 = decimated.
    run(['-w', '-q', '-g', 'cpu', MODEL, '-l', '0', lod1, '-l', '1', path.join(STREAM_ROOT, 'lod-meta.json')]);
    const files = walkFiles(STREAM_ROOT);
    if (!files.includes('lod-meta.json')) {
        throw new Error('splat-transform did not produce lod-meta.json');
    }
    return files;
};

(async () => {
    let browser = null;
    let failed = false;
    try {
        const relFiles = generateFixture();
        console.log(`fixture: ${relFiles.length} files`);
        const urlBase = new URL('_verify-octree/stream/', URL0).href;

        cleanupOrphanBrowsers();
        browser = await launchPatched(puppeteer, {
            executablePath: BROWSER_PATH,
            headless: 'new',
            args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
            protocolTimeout: 1800000
        });
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });

        const logs = [];
        page.on('pageerror', (e) => logs.push('pageerror: ' + String(e).slice(0, 500)));
        page.on('console', (m) => {
            const text = m.text();
            if (m.type() === 'error' || /Invalid RenderPipeline|WGSL|octree.*(fail|error)/i.test(text)) {
                logs.push(`${m.type()}: ${text.slice(0, 500)}`);
            }
        });

        await page.goto(URL0, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1200);

        const imported = await page.evaluate(async ({ files, urlBase }) => {
            const loaded = await Promise.all(files.map(async (name) => {
                const res = await fetch(urlBase + name);
                if (!res.ok) throw new Error(`fetch ${name}: ${res.status}`);
                const buf = await res.arrayBuffer();
                return { filename: name, contents: new File([buf], name) };
            }));
            const events = window.scene.events;
            const originalPopup = events.functions.get('showPopup');
            if (originalPopup) {
                events.functions.set('showPopup', async (opts) => {
                    if (opts?.select?.options?.some((o) => /LOD\s*\d/i.test(String(o.t)))) {
                        return { action: 'ok', value: opts.select.value };
                    }
                    if (opts?.buttons?.some((b) => b.action === 'keep')) {
                        return { action: 'keep' };
                    }
                    return originalPopup(opts);
                });
            }
            await window.scene.events.invoke('import', loaded);
            window.scene.events.fire('lod.setAuto', true);
            window.scene.forceRender = true;
            window.scene.requestFrames(120);
            return {
                splats: window.scene.getElementsByType('splat').length,
                names: window.scene.getElementsByType('splat').map((s) => s.name)
            };
        }, { files: relFiles, urlBase });
        check('streamed SOG imported as one splat', imported.splats === 1, JSON.stringify(imported));

        await page.waitForFunction(() => {
            const splat = window.scene.getElementsByType('splat')[0];
            return !!(splat && splat.engineOctreeAsset);
        }, { timeout: 60000, polling: 300 });

        const snapshot = () => page.evaluate(() => {
            const scene = window.scene;
            const splat = scene.getElementsByType('splat')[0];
            const comp = splat.entity.gsplat;
            const resource = comp._placement?.resource;
            const octree = splat.engineOctreeAsset?.resource?.octree;
            let manager = null;
            const director = scene.app.renderer.gsplatDirector;
            for (const cameraData of (director?.camerasMap?.values?.() ?? [])) {
                for (const layerData of cameraData.layersMap.values()) {
                    if (layerData.gsplatManager) manager = layerData.gsplatManager;
                }
            }
            const worldState = manager?.world?.getState?.(manager.world.currentVersion);
            const files = [];
            for (const [idx, res] of (octree?.fileResources?.entries?.() ?? [])) {
                files.push({
                    idx,
                    numSplats: res.numSplats,
                    hasSplatTransform: !!res.format?.getStream?.('splatTransform')
                });
            }
            return {
                baseSplats: splat.splatData?.numSplats ?? null,
                hasOctreeAsset: !!splat.engineOctreeAsset,
                active: splat.engineOctreeActive,
                compAssetId: comp.asset,
                baseAssetId: splat.asset?.id ?? null,
                placementCtor: resource?.constructor?.name ?? null,
                placementHasOctree: !!resource?.octree,
                octreeNodes: octree?.nodes?.length ?? null,
                files,
                activeSplats: worldState?.totalActiveSplats ?? null,
                textureSize: worldState?.textureSize ?? null,
                worldVersion: worldState?.version ?? null,
                awaitingLodUpdate: !!manager?.world?.awaitingLodUpdate,
                auto: scene.events.invoke('lod.autoEnabled'),
                allowEngineOctree: scene.events.invoke('lod.allowEngineOctree'),
                budget: scene.app.scene.gsplat.splatBudget,
                reuse: { ...(globalThis.__SPLATROOM_REUSE_STATS__ ?? {}) }
            };
        });

        await page.waitForFunction(() => {
            const splat = window.scene.getElementsByType('splat')[0];
            return splat?.engineOctreeActive === true;
        }, { timeout: 30000, polling: 300 });
        let state = await snapshot();
        check('engine octree asset is attached', state.hasOctreeAsset, JSON.stringify({ files: state.files, nodes: state.octreeNodes }));
        check('base data remains on the Splat', state.baseSplats === 2000, `baseSplats=${state.baseSplats}`);
        check('engine octree is active', state.active && state.placementHasOctree && state.compAssetId !== state.baseAssetId, JSON.stringify({ active: state.active, placementHasOctree: state.placementHasOctree }));

        // Wait for the finest LOD unit to arrive.
        for (let i = 0; i < 80; i++) {
            await page.evaluate(() => { const s = window.scene; s.forceRender = true; s.requestFrames?.(20); });
            await sleep(200);
            state = await snapshot();
            if (state.files.length > 0 && !state.awaitingLodUpdate) break;
        }
        check('default splatBudget is the octree target', state.budget === 4000000, `budget=${state.budget}`);
        check('every loaded chunk has the splatTransform stream', state.files.length > 0 && state.files.every((f) => f.hasSplatTransform), JSON.stringify(state.files));

        // Lower budget -> engine must switch from LOD0 (file 1) to LOD1 (file 0).
        const originalBudget = state.budget;
        await page.evaluate(() => {
            const s = window.scene;
            s.app.scene.gsplat.splatBudget = 500;
            globalThis.__SPLATROOM_REUSE_STATS__ = {};
            s.forceRender = true;
            s.requestFrames(80);
        });
        let lodState = null;
        for (let i = 0; i < 80; i++) {
            await page.evaluate(() => { const s = window.scene; s.forceRender = true; s.requestFrames?.(20); });
            await sleep(200);
            lodState = await snapshot();
            if (lodState.activeSplats === 1000 && lodState.files.some((f) => f.idx === 0) && !lodState.awaitingLodUpdate) break;
        }
        check('small budget switches to LOD1 / 1000 splats', lodState.activeSplats === 1000, JSON.stringify({ activeSplats: lodState.activeSplats, files: lodState.files, reuse: lodState.reuse }));
        check('LOD switch is not served from stale reuse', (lodState.reuse.full ?? 0) >= 1 && (lodState.reuse.reuseRefused ?? 0) === 0, JSON.stringify(lodState.reuse));

        // Restore budget and wait for LOD0.
        await page.evaluate((budget) => {
            const s = window.scene;
            s.app.scene.gsplat.splatBudget = budget;
            s.forceRender = true;
            s.requestFrames(80);
        }, originalBudget);
        for (let i = 0; i < 80; i++) {
            await page.evaluate(() => { const s = window.scene; s.forceRender = true; s.requestFrames?.(20); });
            await sleep(200);
            state = await snapshot();
            if (state.activeSplats === 2000 && state.files.some((f) => f.idx === 1)) break;
        }
        check('restoring budget returns to LOD0 / 2000 splats', state.activeSplats === 2000, JSON.stringify({ activeSplats: state.activeSplats, files: state.files.map((f) => f.idx) }));

        // A selected gaussian must deactivate the engine octree (base mapping).
        await page.evaluate(() => {
            const splat = window.scene.getElementsByType('splat')[0];
            const stateData = splat.splatData.getProp('state');
            stateData[0] = 1;
            splat.state.numSelected = 1;
            splat.numSelected = 1;
            splat.state.flush();
            const scene = window.scene;
            scene.forceRender = true;
            scene.requestFrames(40);
        });
        await page.waitForFunction(() => window.scene.getElementsByType('splat')[0]?.engineOctreeActive === false, { timeout: 15000, polling: 200 });
        const selectedOff = await snapshot();
        check('active selection switches back to the base asset', !selectedOff.active && !selectedOff.placementHasOctree && !selectedOff.allowEngineOctree, JSON.stringify({ active: selectedOff.active, placementHasOctree: selectedOff.placementHasOctree }));

        await page.evaluate(() => {
            const splat = window.scene.getElementsByType('splat')[0];
            const stateData = splat.splatData.getProp('state');
            stateData[0] = 0;
            splat.state.numSelected = 0;
            splat.numSelected = 0;
            splat.state.flush();
            const scene = window.scene;
            scene.forceRender = true;
            scene.requestFrames(40);
        });
        await page.waitForFunction(() => window.scene.getElementsByType('splat')[0]?.engineOctreeActive === true, { timeout: 15000, polling: 200 });
        check('clearing selection resumes the engine octree', true);

        // Runtime LOD off -> base asset; on -> engine octree again.
        await page.evaluate(() => {
            const s = window.scene;
            s.events.fire('lod.setAuto', false);
            s.forceRender = true;
            s.requestFrames(40);
        });
        await page.waitForFunction(() => window.scene.getElementsByType('splat')[0]?.engineOctreeActive === false, { timeout: 15000, polling: 200 });
        const autoOff = await snapshot();
        check('runtime LOD off switches back to the base asset', !autoOff.active && !autoOff.placementHasOctree && autoOff.compAssetId === autoOff.baseAssetId, JSON.stringify({ active: autoOff.active, compAssetId: autoOff.compAssetId, baseAssetId: autoOff.baseAssetId }));

        await page.evaluate(() => {
            const s = window.scene;
            s.events.fire('lod.setAuto', true);
            s.forceRender = true;
            s.requestFrames(120);
        });
        await page.waitForFunction(() => window.scene.getElementsByType('splat')[0]?.engineOctreeActive === true, { timeout: 15000, polling: 200 });
        await sleep(1500);

        const pixels = await page.evaluate(() => new Promise((resolve) => {
            const s = window.scene;
            const source = document.querySelector('canvas');
            const grab = () => {
                const w = Math.min(600, source.width);
                const h = Math.min(400, source.height);
                const copy = document.createElement('canvas');
                copy.width = w; copy.height = h;
                const ctx = copy.getContext('2d');
                ctx.drawImage(source, 0, 0, source.width, source.height, 0, 0, w, h);
                const data = ctx.getImageData(0, 0, w, h).data;
                const bg = [data[0], data[1], data[2]];
                let nonBg = 0;
                for (let i = 0; i < data.length; i += 4) {
                    const d = Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
                    if (d > 12) nonBg++;
                }
                resolve({ total: data.length / 4, nonBg, pct: +(100 * nonBg / (data.length / 4)).toFixed(1) });
            };
            s.app.renderNextFrame = true;
            s.forceRender = true;
            requestAnimationFrame(() => requestAnimationFrame(grab));
        }));
        check('viewport draws the engine octree model', pixels.pct > 5, `${pixels.pct}% non-background`);
        check('no page/shader/pipeline errors', logs.length === 0, logs.slice(0, 5).join(' | '));

        failed = checks.some((c) => !c.pass);
        console.log(JSON.stringify({ url: URL0, checks, failed }, null, 1));
    } catch (e) {
        failed = true;
        console.log('FATAL', String(e && e.stack || e).slice(0, 2000));
        console.log(JSON.stringify({ url: URL0, checks, failed: true }, null, 1));
    } finally {
        if (browser) {
            try { await browser.close(); } catch { /* best-effort */ }
        }
        try { fs.rmSync(FIXTURE_ROOT, { recursive: true, force: true }); } catch { /* best-effort */ }
        if (failed) process.exitCode = 1;
    }
})();
