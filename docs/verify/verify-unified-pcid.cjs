// 决定性实验：unified 通路能不能用 **SuperSplat 同款 GPU id 拾取**？
//
// 背景（探针 54~64 的结论 + 本轮读引擎源码的新发现）：
//   · 引擎 unified 的拾取那一遍走 SHADER_PICK，写的是 work buffer 的 **pcId 流**；
//   · `enableIds` 只在 **work buffer 的格式**里声明了 pcId，内容靠"从资源流拷过去"，
//     而**资源格式里没有 pcId 流** ⇒ 永远为空 ⇒ id 恒 0（探针 64 的死路）；
//   · 但引擎 `gsplat-format.js` 有 `addExtraStreams()`，而 `resourceStreams` getter 会把
//     extraStreams 纳入 ⇒ **可以给资源补一条 pcId 流**（探针 64 当年没做这一步）。
//   · 引擎 `gsplat-quad-renderer._updateIdDefines()` 会按 work buffer 是否有 pcId
//     打开 `GSPLAT_UNIFIED_ID` / `PICK_CUSTOM_ID` define ⇒ 我们的片元就会写 vPickId。
//
// 本探针在**页面里**做这次改造并实测：id 是否非 0、是否落在 [0, numSplats)。
// usage: node docs/verify/verify-unified-pcid.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const path = require('path');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const TARGET = process.argv[2] || 'http://localhost:3000/';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const PIXELFORMAT_R32U = 37;

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
        protocolTimeout: 1800000
    });
    const errors = [];
    let out = null;
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', e => errors.push('pageerror: ' + String(e).slice(0, 250)));
        page.on('console', m => { if (m.type() === 'error' && !/^\[step\]|^\[exp\]/.test(m.text())) errors.push('console: ' + m.text().slice(0, 200)); });

        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);

        console.error('[step] import');
        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }])
                .catch(e => console.error('[exp] import-reject ' + String(e).slice(0, 200)));
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 600000, polling: 500 });
        await sleep(4000);

        const result = await page.evaluate(async (R32U) => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const splat = scene.getElementsByType('splat')[0];
            const numSplats = splat.splatData.numSplats;
            const diag = { numSplats };

            const comp = splat.entity.gsplat;
            const resource = comp?.instance?.resource ?? comp?.resource ?? comp?._placement?.resource ?? splat?.asset?.resource;
            diag.hasResource = !!resource;
            if (!resource) {
                return { diag, fatal: 'no resource' };
            }
            diag.resFormatGetStream_before = !!resource.format?.getStream?.('pcId');
            diag.resHasAddExtraStreams = typeof resource.format?.addExtraStreams === 'function';
            diag.resStreamNames = (resource.format?.streams || []).map(s => s.name);
            diag.resHasSyncWithFormat = typeof resource.syncWithFormat === 'function';

            // ===== 改造 1：给**资源**补一条 pcId 流 =====
            let added = false;
            if (diag.resHasAddExtraStreams) {
                try {
                    resource.format.addExtraStreams([{ name: 'pcId', format: R32U }]);
                    added = true;
                } catch (e) {
                    diag.addExtraError = String(e).slice(0, 200);
                }
            }
            diag.added = added;
            diag.resFormatGetStream_after = !!resource.format?.getStream?.('pcId');
            try { resource.syncWithFormat?.(); } catch (e) { diag.syncError = String(e).slice(0, 200); }

            // ===== 改造 2：把 [0..numSplats) 写进 pcId 流 =====
            const tex = resource.streams?.getTexture?.('pcId');
            diag.hasPcIdTexture = !!tex;
            if (tex?.lock) {
                try {
                    const data = tex.lock();
                    diag.pcIdLen = data?.length ?? 0;
                    if (data && data.length >= numSplats) {
                        for (let i = 0; i < numSplats; i++) data[i] = i;
                        diag.filled = true;
                    }
                } catch (e) {
                    diag.lockError = String(e).slice(0, 200);
                } finally {
                    try { tex.unlock(); } catch (e) { /* ignore */ }
                }
            }

            // ===== 改造 3：强制 work buffer 全量重建（把资源的 pcId 拷进 work buffer）=====
            // ① 打开引擎 enableIds（work buffer 格式加 pcId 流）
            const engScene = scene?.app?.scene;
            const gsplatParams = engScene?.gsplat;
            diag.hasGsplatParams = !!gsplatParams;
            if (gsplatParams && !gsplatParams.enableIds) { gsplatParams.enableIds = true; }
            diag.enableIds = !!gsplatParams?.enableIds;

            const director = scene?.app?.renderer?.gsplatDirector;
            let forced = 0;
            let worldFound = null;
            director?.camerasMap?.forEach(camData => {
                camData?.layersMap?.forEach(layerData => {
                    const manager = layerData?.gsplatManager ?? layerData;
                    const world = manager?.world;
                    if (!world) return;
                    worldFound = world;
                    if (manager?.renderer?.usesGpuSort) {
                        world.invalidate?.({ workBuffer: true });
                        forced++;
                    }
                });
            });
            diag.forced = forced;
            diag.hasWorld = !!worldFound;
            diag.wbHasPcId_after = !!worldFound?.workBuffer?.format?.getStream?.('pcId');
            await sleep2(4000);
            diag.wbHasPcId_afterWait = !!worldFound?.workBuffer?.format?.getStream?.('pcId');
            // work buffer 的 pcId 纹理内容抽查（前 8 个应 = 0..7）
            try {
                const wbTex = worldFound?.workBuffer?.streams?.getTexture?.('pcId') ?? worldFound?.workBuffer?.streams?.getTexture?.('pcId');
                diag.wbHasPcIdTexture = !!wbTex;
                if (wbTex?.lock) {
                    const d = wbTex.lock();
                    diag.wbPcIdHead = d ? Array.from(d.slice(0, 8)) : null;
                    wbTex.unlock();
                }
            } catch (e) { diag.wbPcIdErr = String(e).slice(0, 200); }

            // ===== 实测：手动跑引擎的 GPU id pass，绕过 unified 的 CPU 分支 =====
            const picker = scene.camera.picker;
            const target = picker.pickTarget;
            diag.hasPickTarget = !!target;
            if (!target) {
                return { diag, fatal: 'no pick target' };
            }
            const splats = scene.getElementsByType('splat');
            splats.forEach(s => { s.entity.enabled = (s === splat); });
            try {
                const BS = picker.renderPass.blendState.constructor;
                picker.renderPass.blendState = BS.NOBLEND;
                picker.device.scope.resolve('pickOp').setValue(2);
                picker.device.scope.resolve('pickMode').setValue(0);
                picker.renderPass.init(target);
                picker.renderPass.setClearColor(picker.idClearColor ?? { set: () => {} });
                picker.renderPass.update(scene.camera.camera, scene.app.scene, [scene.splatLayer], new Map(), false);
                picker.renderPass.render();
                diag.pickPassRendered = true;
            } catch (e) {
                diag.pickPassError = String(e).slice(0, 300);
            } finally {
                splats.forEach(s => { s.entity.enabled = true; });
            }

            // 读回 id 缓冲
            const { width: tw, height: th } = scene.targetSize;
            const px = Math.floor(tw * 0.35), py = Math.floor(th * 0.35);
            const w = Math.min(64, tw - px), h = Math.min(64, th - py);
            let ids = [];
            try {
                const pixels = await target.colorBuffer.read(px, py, w, h, { renderTarget: target, immediate: true });
                const set = new Set();
                for (let i = 0; i < pixels.length; i += 4) {
                    const id = ((pixels[i] | (pixels[i + 1] << 8) | (pixels[i + 2] << 16) | (pixels[i + 3] << 24)) >>> 0);
                    set.add(id);
                }
                ids = [...set].sort((a, b) => a - b);
            } catch (e) {
                diag.readError = String(e).slice(0, 300);
            }
            diag.uniqueIds = ids.length;
            diag.idSample = ids.slice(0, 12);
            diag.hasBackground = ids.includes(0xffffffff);
            diag.inRange = ids.filter(id => id !== 0xffffffff && id < numSplats).length;
            diag.outOfRange = ids.filter(id => id !== 0xffffffff && id >= numSplats).length;
            diag.allZero = ids.length > 0 && ids.every(id => id === 0 || id === 0xffffffff);

            return { diag };
        }, PIXELFORMAT_R32U);

        out = { result, errors: errors.slice(0, 6), failed: 0 };
    } catch (err) {
        out = { fatal: String(err).slice(0, 600), errors: errors.slice(0, 6), failed: 1 };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 1));
})();
