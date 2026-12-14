// 插桩：mask 里到底有没有 255？
//   · hook SplatState.writeSelectionMask → window.__lastMaskHits = mask 中 255 的行数
//   · 对死点 (60,40) 与活点 (660,40) 各点一次 select.point，对比 maskHits 与实际选中数
//   · 若 maskHits>0 而选中=0 ⇒ 状态写入/镜像环节丢；若 maskHits=0 ⇒ 上游（view/extent/region）丢
//   · 再补死区 rect（±20px）双路（worker 开/关）对比
// usage: node docs/probes/probe-pick-instrument.cjs [--url-base=http://localhost:3100]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(() => {
            try { globalThis.__SPLATROOM_MOTION_QUALITY__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_BROWSE_BUDGET__ = false; } catch (e) {}
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
        });
        log('导入…');
        await page.evaluate(async () => {
            const buf = await fetch('./splat_38000.ply').then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: 'splat_38000.ply', contents: new File([buf], 'splat_38000.ply') }]);
        });
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 600000 });
        await sleep(6000);

        // hook
        const hooked = await page.evaluate(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const proto = Object.getPrototypeOf(splat.state);
            const names = Object.getOwnPropertyNames(proto);
            let target = null;
            for (const n of names) {
                const d = Object.getOwnPropertyDescriptor(proto, n);
                if (d && typeof d.value === 'function' && /writeSelectionMask|applySelectionMask/i.test(n)) {
                    target = n;
                    break;
                }
            }
            if (!target) return { ok: false, names: names.filter(n => typeof proto[n] === 'function') };
            const orig = proto[target];
            proto[target] = async function (preMask, mask, managed, op, revert) {
                let hits = 0;
                for (let i = 0; i < mask.length; i++) if (mask[i] === 255) hits++;
                globalThis.__lastMaskHits = hits;
                globalThis.__lastManagedRows = (() => { let c = 0; for (let i = 0; i < managed.length; i++) if (managed[i]) c++; return c; })();
                return orig.call(this, preMask, mask, managed, op, revert);
            };
            return { ok: true, target };
        });
        log('hook: ' + JSON.stringify(hooked));

        const click = async (px, py, tag) => {
            const r = await page.evaluate(async (px, py) => {
                const sc = window.scene;
                const els = []; sc.forEachElement(e => els.push(e));
                const splat = els.find(e => e.numSplats !== undefined);
                const state = splat.splatData.getProp('state');
                const n = state.length;
                const countSelected = () => { let c = 0; for (let i = 0; i < n; i++) if (state[i] & 1) c++; return c; };
                const { width: W, height: H } = sc.targetSize;
                sc.events.fire('select.none');
                await new Promise(r2 => setTimeout(r2, 150));
                const before = countSelected();
                globalThis.__lastMaskHits = -1;
                await sc.events.invoke('select.point', 'set', { x: px / W, y: py / H });
                await new Promise(r2 => setTimeout(r2, 600));
                return { selected: countSelected() - before, maskHits: globalThis.__lastMaskHits, managed: globalThis.__lastManagedRows };
            }, px, py);
            log(`[${tag}] click(${px},${py}) → maskHits=${r.maskHits} managed=${r.managed} selected=${r.selected}`);
            return r;
        };

        await click(60, 40, 'dead');
        await click(660, 40, 'alive');
        await click(160, 135, 'dead');
        await click(460, 230, 'alive');

        // rect 双路
        const rectTest = await page.evaluate(async () => {
            const run = async (workerOn) => {
                globalThis.__SPLATROOM_SELECT_WORKER__ = workerOn;
                await new Promise(r => setTimeout(r, 300));
                const sc = window.scene;
                const els = []; sc.forEachElement(e => els.push(e));
                const splat = els.find(e => e.numSplats !== undefined);
                const state = splat.splatData.getProp('state');
                const n = state.length;
                const countSelected = () => { let c = 0; for (let i = 0; i < n; i++) if (state[i] & 1) c++; return c; };
                const { width: W, height: H } = sc.targetSize;
                sc.events.fire('select.none');
                await new Promise(r => setTimeout(r, 150));
                const before = countSelected();
                globalThis.__lastMaskHits = -1;
                await sc.events.invoke('select.rect', 'set', {
                    start: { x: 40 / W, y: 20 / H }, end: { x: 80 / W, y: 60 / H }
                });
                await new Promise(r => setTimeout(r, 700));
                return { selected: countSelected() - before, maskHits: globalThis.__lastMaskHits };
            };
            const off = await run(false);
            const on = await run(true);
            globalThis.__SPLATROOM_SELECT_WORKER__ = true;
            return { rectWorkerOff: off, rectWorkerOn: on };
        });
        log('rect @死区(40..80, 20..60): ' + JSON.stringify(rectTest));

        await page.close();
    } finally {
        await browser.close();
    }
})();
