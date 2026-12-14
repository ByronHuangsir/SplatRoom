// 渲染参数逐项对比：SplatRoom vs SuperSplat(3.3.0)
//
// 分位对比已确认"偏暗"存在且集中在暗部/覆盖率，本探针把两侧运行时真正生效的
// 渲染参数全部读出来，逐项找不同：
//   SH bands / minPixelSize / alphaClip / 随机采样 / 抗锯齿 / 混合模式 / 引擎版本
//
// usage: node docs/probes/probe-tone-params.cjs [model]

const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const step = (s) => { console.log(s); };
const MODEL = process.argv[2] || 'real14m.ply';

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 600000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    try {
        const targets = [
            { name: 'splatroom', url: 'http://localhost:3621/?gpu=webgpu' },
            { name: 'supersplat', url: 'http://localhost:61734/' }
        ];
        for (const t of targets) {
            step(`\n=========== ${t.name} ===========`);
            const page = await browser.newPage();
            await page.setViewport({ width: 1280, height: 800 });
            await page.goto(t.url, { waitUntil: 'domcontentloaded', timeout: 120000 });
            await page.waitForFunction('!!window.scene', { timeout: 120000 });
            await sleep(2500);
            await page.evaluate(async (m) => {
                const buf = await fetch('./' + m).then(r => r.arrayBuffer());
                await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
            }, MODEL);
            await sleep(10000);

            const out = await page.evaluate(() => {
                const scene = window.scene;
                const app = scene.app;
                const r = {};
                const tryGet = (fn) => { try { return fn(); } catch (e) { return 'ERR:' + String(e).slice(0, 60); } };

                r.engineVersion = tryGet(() => pc?.version ?? app?.graphicsDevice?.version ?? null);
                r.deviceType = tryGet(() => app.graphicsDevice.deviceType);

                // 引擎 gsplat 参数（unified）
                r.gsplat = tryGet(() => {
                    const g = app.scene.gsplat;
                    if (!g) return null;
                    return {
                        minPixelSize: g.minPixelSize,
                        minContribution: g.minContribution,
                        antiAlias: g.antiAlias,
                        foveationStrength: g.foveationStrength,
                        foveationCenter: g.foveationCenter
                    };
                });

                // SuperSplat 的 view 事件
                r.viewEvents = tryGet(() => {
                    const keys = ['view.bands', 'view.minPixelSize', 'view.stochastic', 'view.perfOverlay', 'view.overdraw', 'view.rings', 'view.centers'];
                    const o = {};
                    for (const k of keys) { try { o[k] = scene.events.invoke(k); } catch (e) { o[k] = 'n/a'; } }
                    return o;
                });

                // SH bands / 材质参数：从实际的 meshInstance 材质里读
                r.material = tryGet(() => {
                    const mats = new Set();
                    const ent = app.root;
                    const walk = (e) => {
                        const render = e.render;
                        if (render && render.meshInstances) {
                            for (const mi of render.meshInstances) { if (mi.material) mats.add(mi.material); }
                        }
                        for (const c of e.children) walk(c);
                    };
                    walk(ent);
                    const list = [...mats].slice(0, 3);
                    return list.map(m => {
                        const gid = (n) => { try { return m.getParameter(n)?.data; } catch (e) { return undefined; } };
                        return {
                            name: m.name,
                            blendType: m.blendType,
                            alphaClip: gid('alphaClip'),
                            alphaClipForward: gid('alphaClipForward'),
                            minPixelSize: gid('minPixelSize'),
                            minContribution: gid('minContribution'),
                            shBands: tryGet(() => m.getDefine('SH_BANDS')),
                            gsplatAA: tryGet(() => m.getDefine('GSPLAT_AA')),
                            dither: tryGet(() => m.getDefine('DITHER_NONE'))
                        };
                    });
                });

                // 场景元素上的 splat 设置
                r.elements = tryGet(() => {
                    const els = [];
                    if (scene.forEachElement) scene.forEachElement(e => els.push(e));
                    return els.slice(0, 3).map(e => ({
                        name: e.name,
                        numSplats: e.numSplats,
                        visible: e.visible
                    }));
                });

                return r;
            });
            step(JSON.stringify(out, null, 1));
            await page.close();
        }
    } catch (e) {
        step('FATAL: ' + String(e).slice(0, 400));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
