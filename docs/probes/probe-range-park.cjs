// 范围滑块「推杆归位」回归（2026-10-22）
//
// 用户报（截图 + 文字）："还是这个选择范围的问题，滑块不回到原位"。
//
// 设计契约（`range-slider.ts` 类注释 + `select-toolbar.scss`）：两个带字滑块**永远钉在轨道 20% / 80%**，
// 拖动是"推一下"，**松手就归位**，值留在推到的地方。
//
// 违约路径（本探针要抓的）：2026-09-21 给推杆加了"向外 = 扩边、向内 = 收芯"的双语义后，
// 向外推只动 `outer*`（core 不动），而 `render()` 用 `fractionOf(outerLow/outerHigh)` 定位滑块、
// 窗口却是由 **core** 算的 ⇒ outer ≠ core 时滑块停在推到的位置，**再也不回 HOME**。
// 之前的回归探针只往内推（contract，outer 跟着 core 走）⇒ 一直"通过"，漏掉扩边这条路径。
//
// 断言：
//   ① 向外推（左端向左 / 右端向右）松手后，两个滑块都回到初始 HOME 位置（±5px）；
//   ② 同一次操作必须真的扩边了（带比初始更宽，且有"翅膀"伸出滑块外）；
//   ③ 向内推（contract）松手后同样归位（既有契约不能回归）；
//   ④ 三行的 HOME 位置在任意操作后彼此一致（同一行的 20% / 80% 是固定的）。
//
// usage: node docs/probes/probe-range-park.cjs [--model=test-model.ply]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched, cleanupOrphanBrowsers } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const MODEL = arg('model', 'test-model.ply');

(async () => {
    cleanupOrphanBrowsers();
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    let failed = 0;
    const check = (name, pass, detail) => {
        if (!pass) failed++;
        console.log(`  ${pass ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`);
    };
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(async (model) => {
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            const buf = await fetch('./' + model).then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: model, contents: new File([buf], model) }]);
        }, MODEL);
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 600000 });
        await sleep(6000);

        await page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            sc.events.fire('selection.splats', splat);
            sc.events.fire('tool.rectSelection');
            try { sc.events.fire('select.all'); } catch (e) {}
        });
        await sleep(900);

        // 读一行：轨道的左右边界、两个滑块的 left/中心、选中带的位置与宽度
        const readRow = (i) => page.evaluate((idx) => {
            const row = document.querySelectorAll('.select-range-row')[idx];
            if (!row) return null;
            const track = row.querySelector('.select-range-track');
            const band = row.querySelector('.select-range-band');
            const tr = track.getBoundingClientRect();
            const br = band.getBoundingClientRect();
            const hs = Array.from(row.querySelectorAll('.select-range-handle')).map(h => {
                const r = h.getBoundingClientRect();
                return { left: +r.left.toFixed(1), cx: +(r.left + r.width / 2).toFixed(1) };
            });
            const label = (row.querySelector('.select-range-label') || {}).textContent || '';
            return {
                label,
                track: { left: +tr.left.toFixed(1), width: +tr.width.toFixed(1) },
                band: { left: +br.left.toFixed(1), width: +br.width.toFixed(1) },
                handles: hs,
                // 滑块中心换算成轨道比例（0..1），HOME 应该是 0.2 / 0.8
                frac: hs.map(h => +(((h.cx - tr.left) / tr.width).toFixed(3)))
            };
        }, i);

        const freeDrag = async (label, drag) => {
            const before = await readRow(0);
            await drag(before);
            await sleep(450);
            return { before, after: await readRow(0) };
        };

        const home = await readRow(0);
        if (!home) {
            console.log('❌ 没找到 .select-range-row（浮条未出现）');
            await page.close();
            process.exit(1);
        }
        console.log(`初始: ${home.label}  轨道 ${home.track.left}..${home.track.left + home.track.width}  ` +
            `滑块比例 ${JSON.stringify(home.frac)}  带 ${home.band.left}/${home.band.width}`);
        const homeLeft = home.handles[0].left;
        const homeRight = home.handles[1].left;
        const homeBandW = home.band.width;

        // ① 向外推：左端向左 70px（6 步）—— 这是之前漏测的路径（只动 outer）
        const r1 = await freeDrag('expand-low', async (before) => {
            const x = before.handles[0].cx, y = (await readRow(0));
            const yy = await page.evaluate((i) => {
                const h = document.querySelectorAll('.select-range-row')[i].querySelector('.select-range-handle');
                const r = h.getBoundingClientRect();
                return r.top + r.height / 2;
            }, 0);
            await page.mouse.move(x, yy);
            await page.mouse.down();
            for (let k = 1; k <= 6; k++) {
                await page.mouse.move(x - k * 12, yy);
                await sleep(90);
            }
            await page.mouse.up();
        });
        console.log(`左端向外推后: 滑块比例 ${JSON.stringify(r1.after.frac)}  带 ${r1.after.band.left}/${r1.after.band.width}`);
        check('向外推左端：松手后左滑块回 HOME（±5px）',
            Math.abs(r1.after.handles[0].left - homeLeft) <= 5,
            `home=${homeLeft} after=${r1.after.handles[0].left}`);
        check('向外推左端：右滑块仍停在 HOME（±5px）',
            Math.abs(r1.after.handles[1].left - homeRight) <= 5,
            `home=${homeRight} after=${r1.after.handles[1].left}`);
        check('向外推左端：选区带确实变宽（扩边生效，不是没响应）',
            r1.after.band.width > homeBandW + 4,
            `before=${homeBandW} after=${r1.after.band.width}`);

        // ② 向外推右端
        const r2 = await freeDrag('expand-high', async (before) => {
            const yy = await page.evaluate((i) => {
                const h = document.querySelectorAll('.select-range-row')[i].querySelectorAll('.select-range-handle')[1];
                const r = h.getBoundingClientRect();
                return r.top + r.height / 2;
            }, 0);
            const x = before.handles[1].cx;
            await page.mouse.move(x, yy);
            await page.mouse.down();
            for (let k = 1; k <= 6; k++) {
                await page.mouse.move(x + k * 12, yy);
                await sleep(90);
            }
            await page.mouse.up();
        });
        console.log(`右端向外推后: 滑块比例 ${JSON.stringify(r2.after.frac)}  带 ${r2.after.band.left}/${r2.after.band.width}`);
        check('向外推右端：松手后右滑块回 HOME（±5px）',
            Math.abs(r2.after.handles[1].left - homeRight) <= 5,
            `home=${homeRight} after=${r2.after.handles[1].left}`);
        check('向外推右端：左滑块仍停在 HOME（±5px）',
            Math.abs(r2.after.handles[0].left - homeLeft) <= 5,
            `home=${homeLeft} after=${r2.after.handles[0].left}`);

        // 视觉取证：扩边之后整条浮条长什么样（滑块应仍钉在 20%/80%，橙色带长出"翅膀"）
        {
            const row = await readRow(0);
            const rect = await page.evaluate((i) => {
                const bar = document.querySelector('.select-range-row');
                const panel = bar && bar.closest('.select-toolbar-panel, .panel, div');
                const r = (document.querySelector('.select-range-rows') || bar.parentElement).getBoundingClientRect();
                return { x: Math.round(r.left) - 8, y: Math.round(r.top) - 8, w: Math.round(r.width) + 16, h: Math.round(r.height) + 16 };
            }, 0);
            await page.screenshot({ path: '_tmp/range-park-shot.png', clip: { x: rect.x, y: rect.y, width: rect.w, height: rect.h } });
            console.log('截图 -> _tmp/range-park-shot.png', JSON.stringify(rect));
        }

        // ③ 向内推：既有的收缩语义，必须仍然归位
        const r3 = await freeDrag('contract-low', async (before) => {
            const yy = await page.evaluate((i) => {
                const h = document.querySelectorAll('.select-range-row')[i].querySelector('.select-range-handle');
                const r = h.getBoundingClientRect();
                return r.top + r.height / 2;
            }, 0);
            const x = before.handles[0].cx;
            await page.mouse.move(x, yy);
            await page.mouse.down();
            for (let k = 1; k <= 5; k++) {
                await page.mouse.move(x + k * 10, yy);
                await sleep(90);
            }
            await page.mouse.up();
        });
        console.log(`左端向内推后: 滑块比例 ${JSON.stringify(r3.after.frac)}`);
        check('向内推左端：松手后滑块回 HOME（±5px）',
            Math.abs(r3.after.handles[0].left - homeLeft) <= 5,
            `home=${homeLeft} after=${r3.after.handles[0].left}`);

        // ④ 三行 HOME 一致（不同轴的 20%/80% 是同一个固定位置）
        const all = [];
        for (let i = 0; i < 3; i++) all.push(await readRow(i));
        const fracs = all.filter(Boolean).map(r => r.frac);
        console.log('三行滑块比例:', JSON.stringify(fracs));
        const consistent = fracs.every(f => Math.abs(f[0] - 0.2) < 0.03 && Math.abs(f[1] - 0.8) < 0.03);
        check('三行滑块都落在 20% / 80%（HOME 固定位置）', consistent, JSON.stringify(fracs));

        console.log(`\nfailed = ${failed}`);
        await page.close();
    } finally {
        await browser.close();
        cleanupOrphanBrowsers();
    }
    process.exit(failed ? 1 : 0);
})();
