// Regression for the selected "model boundary" box (显示边界) on the WebGPU
// unified path.
//
// Bug: without a per-instance mesh, bindAsset() used to alias worldBoundStorage
// to localBoundStorage. updateWorldBound() then wrote the world-space AABB back
// into the local bound. The boundary overlay transforms localBound by the
// entity again, so the box was double-transformed (on a 180°-rotated import it
// appeared below the model and did not wrap it).
//
// The test injects +5 into every source Y coordinate of test-model.ply so the
// local AABB is deliberately asymmetric, imports it (the importer applies the
// usual 180° Z rotation), and checks:
//   - localBound equals the gaussian data AABB in local space;
//   - worldBound equals the data AABB transformed by the entity;
//   - repeated updateLocalBounds() calls do not corrupt localBound again.
//
// usage: node docs/verify/verify-bound-box.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const TARGET = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const EPS = 2e-3;

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
        protocolTimeout: 1800000
    });
    const errors = [];
    const checks = [];
    const check = (name, pass, detail) => checks.push({ name, pass: !!pass, detail: String(detail ?? '') });
    let out = null;
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
        page.on('pageerror', (e) => errors.push('pageerror: ' + String(e).slice(0, 200)));
        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);

        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            const bytes = new Uint8Array(buf);
            const head = new TextDecoder().decode(bytes.subarray(0, 4096));
            const end = /end_header\r?\n/.exec(head);
            if (!end) throw new Error('PLY header not found');
            const headerLen = end.index + end[0].length;
            const count = Number(/element vertex (\d+)/.exec(head)[1]);
            const props = [...head.matchAll(/^property\s+float\s+(\w+)/gm)].map(x => x[1]);
            const allProps = [...head.matchAll(/^property\s+(\S+)\s+(\w+)/gm)].map(x => x[1] + ' ' + x[2]);
            if (allProps.some(p => !p.startsWith('float '))) throw new Error('expected an all-float PLY');
            const yIdx = props.indexOf('y');
            if (yIdx < 0) throw new Error('no y property');
            const view = new DataView(buf);
            // Make local Y asymmetric: [4.5, 5.5] instead of [-0.5, 0.5].
            for (let i = 0; i < count; i++) {
                const off = headerLen + (i * props.length + yIdx) * 4;
                view.setFloat32(off, view.getFloat32(off, true) + 5.0, true);
            }
            await window.scene.events.invoke('import', [{
                filename: 'bound-box-asymmetric.ply',
                contents: new File([buf], 'bound-box-asymmetric.ply')
            }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 180000, polling: 300 });
        await sleep(2500);

        const result = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const events = scene.events;
            const splat = scene.getElementsByType('splat')[0];
            const read = () => {
                const data = splat.splatData;
                const x = data.getProp('x');
                const y = data.getProp('y');
                const z = data.getProp('z');
                let minX = Infinity, minY = Infinity, minZ = Infinity;
                let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
                for (let i = 0; i < data.numSplats; i++) {
                    if (x[i] < minX) minX = x[i];
                    if (x[i] > maxX) maxX = x[i];
                    if (y[i] < minY) minY = y[i];
                    if (y[i] > maxY) maxY = y[i];
                    if (z[i] < minZ) minZ = z[i];
                    if (z[i] > maxZ) maxZ = z[i];
                }
                const dataAabb = {
                    min: [minX, minY, minZ],
                    max: [maxX, maxY, maxZ],
                    center: [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2],
                    half: [(maxX - minX) / 2, (maxY - minY) / 2, (maxZ - minZ) / 2]
                };
                const lb = splat.localBound;
                const wb = splat.worldBound;
                return {
                    local: { center: [lb.center.x, lb.center.y, lb.center.z], half: [lb.halfExtents.x, lb.halfExtents.y, lb.halfExtents.z] },
                    world: { center: [wb.center.x, wb.center.y, wb.center.z], half: [wb.halfExtents.x, wb.halfExtents.y, wb.halfExtents.z] },
                    // worldBoundStorage and localBoundStorage must be distinct objects
                    worldIsLocalObject: splat.worldBound === splat.localBound,
                    dataAabb,
                    entityWorld: Array.from(splat.entity.getWorldTransform().data),
                    instance: !!splat.entity.gsplat?.instance,
                    unified: !splat.entity.gsplat?.instance
                };
            };

            // Force the same bound update the editing flow uses; this is where
            // the alias corrupted localBound before the fix.
            await splat.updateLocalBounds();
            await sleep2(200);
            const first = read();
            // A second update must not change localBound relative to the data.
            await splat.updateLocalBounds();
            await sleep2(200);
            const second = read();

            // leave the UI in the same selected/bound state users see
            events.fire('selection', splat);
            await sleep2(300);
            events.fire('camera.setBound', true);
            events.fire('camera.focus');
            await sleep2(1500);
            return { first, second, numSplats: splat.splatData.numSplats, backend: scene.graphicsDevice.isWebGPU ? 'webgpu' : 'webgl2' };
        });

        const close = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= EPS);
        const localOk = close(result.second.local.center, result.second.dataAabb.center) &&
            close(result.second.local.half, result.second.dataAabb.half);
        // Transform the eight corners of the local data AABB by the entity
        // matrix, yielding the world-space AABB the rendered model occupies.
        const m = result.second.entityWorld;
        const transform = (p) => [
            m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
            m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
            m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]
        ];
        const aabb = result.second.dataAabb;
        let wmin = [Infinity, Infinity, Infinity];
        let wmax = [-Infinity, -Infinity, -Infinity];
        for (const x of [aabb.min[0], aabb.max[0]]) {
            for (const y of [aabb.min[1], aabb.max[1]]) {
                for (const z of [aabb.min[2], aabb.max[2]]) {
                    const p = transform([x, y, z]);
                    for (let i = 0; i < 3; i++) {
                        wmin[i] = Math.min(wmin[i], p[i]);
                        wmax[i] = Math.max(wmax[i], p[i]);
                    }
                }
            }
        }
        const expectedWorld = {
            center: [(wmin[0] + wmax[0]) / 2, (wmin[1] + wmax[1]) / 2, (wmin[2] + wmax[2]) / 2],
            half: [(wmax[0] - wmin[0]) / 2, (wmax[1] - wmin[1]) / 2, (wmax[2] - wmin[2]) / 2]
        };
        const worldOk = close(result.second.world.center, expectedWorld.center) &&
            close(result.second.world.half, expectedWorld.half);

        checks.push({
            name: 'local bound matches the gaussian data AABB after import and updates',
            pass: localOk,
            detail: `local=${JSON.stringify(result.second.local)} dataAabb=${JSON.stringify(aabb)}`
        });
        checks.push({
            name: 'world bound is the entity-transformed local AABB (model is enclosed)',
            pass: worldOk,
            detail: `world=${JSON.stringify(result.second.world)} expected=${JSON.stringify(expectedWorld)}`
        });
        checks.push({
            name: 'unified path keeps localBound and worldBound as separate objects',
            pass: result.second.worldIsLocalObject === false,
            detail: `unified=${result.second.unified} instance=${result.second.instance} sameObject=${result.second.worldIsLocalObject}`
        });
        checks.push({
            name: 'repeated bound updates do not overwrite localBound',
            pass: close(result.first.local.center, result.second.local.center) &&
                close(result.first.local.half, result.second.local.half) &&
                close(result.second.local.center, aabb.center),
            detail: `first=${JSON.stringify(result.first.local)} second=${JSON.stringify(result.second.local)}`
        });
        checks.push({
            name: 'no console/page errors',
            pass: errors.length === 0,
            detail: errors.slice(0, 5).join(' | ')
        });

        out = {
            backend: result.backend,
            numSplats: result.numSplats,
            first: result.first,
            second: result.second,
            expectedWorld,
            checks,
            failed: checks.filter(c => !c.pass).length,
            errors
        };
    } catch (e) {
        out = { fatal: String(e && e.stack || e).slice(0, 1000), checks, failed: checks.filter(c => !c.pass).length + 1, errors };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 2));
    if (out.failed > 0) process.exitCode = 1;
})();
