// 范围滑块「外扩可见 + 收芯优先收外扩」回归（2026-10-22）
//
// 前情：滑块归位修好后（恒 20%/80%），两个体验缺口：
//   ① 外扩量小于半个块宽时，带整个躲在 46px 的方块下面 ⇒ 推了没反馈；
//   ② 往外推只长 outer，往内推时 margin 原样保留（旧行为）⇒ 外扩那一圈永远收不掉，只能"重置"。
//
// 本探针验证这一轮的两个改动：
//   A. 外扩后 **外扩段（.select-range-wing）可见**（visible class + 宽度 > 0），
//      且对应方块带 `.expanded` 小舌标记；
//   B. 往内推时**先收外扩段、后收核心**：core（near/far）先不动、outer 向 core 靠；继续推则 margin 归零、
//      小舌消失；
//   C. 全程两个滑块恒在 20% / 80%（上一轮的契约不能回归）。
//
// usage: node docs/probes/probe-range-wing.cjs [--model=test-model.ply]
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

        const state = () => page.evaluate(() => {
            const row = document.querySelectorAll('.select-range-row')[0];
            const track = row.querySelector('.select-range-track');
            const tr = track.getBoundingClientRect();
            const hs = Array.from(row.querySelectorAll('.select-range-handle')).map(h => {
                const r = h.getBoundingClientRect();
                return +(((r.left + r.width / 2) - tr.left) / tr.width).toFixed(3);
            });
            const wings = Array.from(row.querySelectorAll('.select-range-wing')).map(w => ({
                visible: w.classList.contains('visible'),
                w: +w.getBoundingClientRect().width.toFixed(1)
            }));
            const blocks = Array.from(row.querySelectorAll('.select-range-block')).map(b => ({
                expanded: b.classList.contains('expanded')
            }));
            let depth = null;
            try { depth = window.scene.events.invoke('selection.depthRange'); } catch (e) {}
            return { handles: hs, wings, blocks, depth };
        });

        const handleY = () => page.evaluate(() => {
            const h = document.querySelectorAll('.select-range-row')[0].querySelector('.select-range-handle');
            const r = h.getBoundingClientRect();
            return r.top + r.height / 2;
        });
        const handleX = (i) => page.evaluate((idx) => {
            const h = document.querySelectorAll('.select-range-row')[0].querySelectorAll('.select-range-handle')[idx];
            const r = h.getBoundingClientRect();
            return r.left + r.width / 2;
        }, i);

        const shoot = async (file) => {
            const rect = await page.evaluate(() => {
                const bar = document.querySelector('.select-range-row');
                const r = (document.querySelector('.select-range-rows') || bar.parentElement).getBoundingClientRect();
                return { x: Math.round(r.left) - 8, y: Math.round(r.top) - 8, width: Math.round(r.width) + 16, height: Math.round(r.height) + 16 };
            });
            // clip 必须是整数，否则 CDP 报 "double value expected"
            await page.screenshot({ path: file, clip: rect });
            console.log('截图 ->', file);
        };

        const s0 = await state();
        console.log('初始:', JSON.stringify(s0));
        const bandW = () => page.evaluate(() => {
            const b = document.querySelectorAll('.select-range-row')[0].querySelector('.select-range-band');
            return +b.getBoundingClientRect().width.toFixed(1);
        });
        const band0 = await bandW();
        check('初始无外扩：两个 wing 都不可见、方块无 expanded 标记',
            s0.wings.every(w => !w.visible) && s0.blocks.every(b => !b.expanded),
            JSON.stringify({ w: s0.wings, b: s0.blocks }));

        // ---- 往外推左端 6 步（每次 12px，共 72px）----
        {
            const y = await handleY();
            const x = await handleX(0);
            await page.mouse.move(x, y);
            await page.mouse.down();
            for (let k = 1; k <= 6; k++) { await page.mouse.move(x - k * 12, y); await sleep(90); }
            await page.mouse.up();
            await sleep(500);
        }
        let s1 = await state();
        let band1 = await bandW();
        console.log('外推后:', JSON.stringify(s1), 'band', band1);
        check('A1 外扩段可见（.select-range-wing.visible 且有宽度）',
            s1.wings[0].visible && s1.wings[0].w > 0.5,
            JSON.stringify(s1.wings[0]));
        check('A2 左方块出现已外扩标记（.expanded）', s1.blocks[0].expanded === true, String(s1.blocks[0].expanded));
        check('A3 值层面确实扩了（nearOuter 变小）',
            s1.depth && s1.depth.nearOuter < s0.depth.nearOuter - 0.05,
            `before=${s0.depth && s0.depth.nearOuter} after=${s1.depth && s1.depth.nearOuter}`);
        check('A4 选中带变宽（外扩看得见）', band1 > band0 + 3, `${band0} → ${band1}`);
        await shoot('_tmp/range-wing-expanded.png');
        // 再连推三次，把外扩量堆大（用于看清"翅膀"线与长小舌的量感）
        for (let n = 0; n < 3; n++) {
            const yy = await handleY();
            const xx = await handleX(0);
            await page.mouse.move(xx, yy);
            await page.mouse.down();
            for (let k = 1; k <= 6; k++) { await page.mouse.move(xx - k * 12, yy); await sleep(70); }
            await page.mouse.up();
            await sleep(300);
        }
        s1 = await state();
        band1 = await bandW();
        console.log('大幅外扩后:', JSON.stringify(s1), 'band', band1);
        await shoot('_tmp/range-wing-big.png');
        check('A6 大幅外扩：翅膀与长小舌都在（wing > 10px）',
            s1.wings[0].visible && s1.wings[0].w > 10 && s1.blocks[0].expanded === true,
            JSON.stringify({ wing: s1.wings[0], expanded: s1.blocks[0].expanded }));

        check('A5 滑块仍钉在 20% / 80%',
            Math.abs(s1.handles[0] - 0.2) < 0.03 && Math.abs(s1.handles[1] - 0.8) < 0.03,
            JSON.stringify(s1.handles));

        // ---- 往内推 3 步：应当**先收外扩段**（core 的 near 不动、nearOuter 变大）----
        {
            const y = await handleY();
            const x = await handleX(0);
            await page.mouse.move(x, y);
            await page.mouse.down();
            for (let k = 1; k <= 3; k++) { await page.mouse.move(x + k * 10, y); await sleep(90); }
            await page.mouse.up();
            await sleep(500);
        }
        const s2 = await state();
        const band2 = await bandW();
        console.log('内推 3 步后:', JSON.stringify(s2), 'band', band2);
        const margin1 = s1.depth.near - s1.depth.nearOuter;
        const margin2 = s2.depth.near - s2.depth.nearOuter;
        check('B1 收芯优先收外扩段：core 的 near 基本不动（变化 < 0.2）',
            Math.abs(s2.depth.near - s1.depth.near) < 0.2,
            `${s1.depth.near} → ${s2.depth.near}`);
        check('B2 外扩余量变小（margin 减少 ≥ 0.4）', margin2 < margin1 - 0.4,
            `margin ${margin1.toFixed(2)} → ${margin2.toFixed(2)}`);
        await shoot('_tmp/range-wing-partial.png');
        check('B3 选中带变窄', band2 < band1 - 2, `${band1} → ${band2}`);

        // ---- 继续往内推很多步：外扩余量应被收干净（小舌消失）----
        {
            const y = await handleY();
            const x = await handleX(0);
            await page.mouse.move(x, y);
            await page.mouse.down();
            for (let k = 1; k <= 12; k++) { await page.mouse.move(x + k * 14, y); await sleep(70); }
            await page.mouse.up();
            await sleep(600);
        }
        const s3 = await state();
        console.log('内推到底后:', JSON.stringify(s3));
        check('B4 外扩余量收干净（margin ≈ 0，方块小舌消失）',
            (s3.depth.near - s3.depth.nearOuter) <= 0.11 && s3.blocks[0].expanded === false,
            `margin=${(s3.depth.near - s3.depth.nearOuter).toFixed(3)} expanded=${s3.blocks[0].expanded}`);
        check('B5 收干净之后才开始收 core（near 变大）', s3.depth.near > s2.depth.near + 0.05,
            `${s2.depth.near} → ${s3.depth.near}`);
        check('B6 全程滑块仍在 20% / 80%',
            Math.abs(s3.handles[0] - 0.2) < 0.03 && Math.abs(s3.handles[1] - 0.8) < 0.03,
            JSON.stringify(s3.handles));

        // 视觉取证
        {
            const rect = await page.evaluate(() => {
                const bar = document.querySelector('.select-range-row');
                const r = (document.querySelector('.select-range-rows') || bar.parentElement).getBoundingClientRect();
                return { x: Math.round(r.left) - 8, y: Math.round(r.top) - 8, w: Math.round(r.width) + 16, h: Math.round(r.height) + 16 };
            });
            await page.screenshot({ path: '_tmp/range-wing-shot.png', clip: { x: rect.x, y: rect.y, width: rect.w, height: rect.h } });
            console.log('截图 -> _tmp/range-wing-shot.png');
        }

        console.log(`\nfailed = ${failed}`);
        await page.close();
    } finally {
        await browser.close();
        cleanupOrphanBrowsers();
    }
    process.exit(failed ? 1 : 0);
})();
