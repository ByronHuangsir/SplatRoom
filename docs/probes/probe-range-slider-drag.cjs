// 范围滑块「拖动是否还活着」回归（2026-10-21 晚）
//
// 背景：上一版在 `set value` 里解除拖动状态，导致拖拽中 editor 回写值就把 dragging 清掉
// ⇒ 按下后移动一下再也拖不动（用户报"几个滑块都动不了了"）。本探针用**真实鼠标事件**验证：
//   ① 按住手柄连续移动 6 步，滑块值应步进变化（≥3 步不同）；
//   ② 松手后手柄应回到 HOME（不钉在拖拽位置）；
//   ③ 重复一轮仍然有效（不是"只有第一次能动"）。
//
// usage: node docs/probes/probe-range-slider-drag.cjs [--model=test-model.ply]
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

        // 选中所有高斯 + 打开矩形选择工具（让范围浮条出现）
        await page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            sc.events.fire('selection.splats', splat);
            sc.events.fire('tool.rectSelection');
            // 真选一批高斯：拖拽中 editor 才会回发 selection.depthRange/screenRange，
            // 那正是"set value 把 dragging 清掉"的触发路径（不选中就测不到）
            try { sc.events.fire('select.all'); } catch (e) {}
        });
        await sleep(900);

        const bar = await page.evaluate(() => {
            const rows = document.querySelectorAll('.select-range-row');
            const out = [];
            rows.forEach((row, i) => {
                const r = row.getBoundingClientRect();
                const handles = Array.from(row.querySelectorAll('.select-range-handle')).map(h => {
                    const hr = h.getBoundingClientRect();
                    return { x: hr.left + hr.width / 2, y: hr.top + hr.height / 2, l: +hr.left.toFixed(1) };
                });
                out.push({ i, w: +r.width.toFixed(0), x: r.left, y: r.top, handles });
            });
            return out;
        });
        console.log('范围浮条 rows:', JSON.stringify(bar));
        if (bar.length === 0) {
            console.log('❌ 没找到 .select-range-row（浮条未出现）');
            failed++;
            await page.close();
            return;
        }

        // 用第一行（上下范围）的两个手柄做测试
        const rowIdx = 0;
        const homeLowX = bar[rowIdx].handles[0].l;
        const y = bar[rowIdx].handles[0].y;

        const read = () => page.evaluate((i) => {
            const row = document.querySelectorAll('.select-range-row')[i];
            const handles = Array.from(row.querySelectorAll('.select-range-handle')).map(h => {
                const hr = h.getBoundingClientRect();
                return +hr.left.toFixed(1);
            });
            let labels = Array.from(row.querySelectorAll('.select-range-label')).map(l => l.textContent);
            let range = null, depth = null, sel = -1;
            try { range = window.scene.events.invoke('selection.screenRange'); } catch (e) { }
            try { depth = window.scene.events.invoke('selection.depthRange'); } catch (e) { }
            try {
                const els = []; window.scene.forEachElement(e => els.push(e));
                const s2 = els.find(e => e.numSplats !== undefined);
                const st = s2.splatData.getProp('state');
                let n = 0;
                for (let i = 0; i < st.length; i++) if (st[i] & 1) n++;
                sel = n;
            } catch (e) { }
            return { handles, labels, range, depth, sel };
        }, rowIdx);

        const before = await read();
        console.log('拖拽前 sel =', before.sel, 'depth =', JSON.stringify(before.depth));
        console.log('拖拽前:', JSON.stringify(before.labels), JSON.stringify(before.handles));

        // 真实拖拽：按住左手柄往右拖 6 步（= 收窄下限）
        const startX = bar[rowIdx].handles[0].x;
        await page.mouse.move(startX, y);
        await page.mouse.down();
        const seen = new Set();
        for (let i = 1; i <= 6; i++) {
            await page.mouse.move(startX + i * 10, y);
            await sleep(120);
            const s = await read();
            seen.add(String(s.handles[0]) + '|' + JSON.stringify(s.depth));
            if (i === 3 || i === 6) console.log(`  第 ${i} 步: handles=${JSON.stringify(s.handles)} depth=${JSON.stringify(s.depth)} sel=${s.sel}`);
        }
        await page.mouse.up();
        await sleep(500);
        const after = await read();
        console.log('松手后 sel =', after.sel, 'depth =', JSON.stringify(after.depth));
        console.log('松手后:', JSON.stringify(after.labels), JSON.stringify(after.handles));

        check('拖拽过程中滑块值连续变化（≥3 个不同状态）', seen.size >= 3, `实际 ${seen.size} 个: ${[...seen].slice(0, 4).join(' / ')}`);
        check('松手后左手柄回到 HOME（不钉在拖拽位置）',
            Math.abs(after.handles[0] - homeLowX) < 6,
            `home=${homeLowX} after=${after.handles[0]}`);

        // 第二轮：验证不是"只有第一次能动"
        const before2 = await read();
        const s2 = new Set();
        await page.mouse.move(before2.handles[0] + 4, y);
        await page.mouse.down();
        for (let i = 1; i <= 5; i++) {
            await page.mouse.move(before2.handles[0] + 4 + i * 9, y);
            await sleep(120);
            { const r2 = await read(); s2.add(String(r2.handles[0]) + '|' + JSON.stringify(r2.range)); }
        }
        await page.mouse.up();
        await sleep(400);
        const after2 = await read();
        check('第二轮拖拽同样有效（≥2 个不同状态）', s2.size >= 2, `实际 ${s2.size} 个`);
        check('第二轮松手后手柄仍回 HOME', Math.abs(after2.handles[0] - homeLowX) < 6,
            `home=${homeLowX} after=${after2.handles[0]}`);

        // 重置按钮：选区不退回（既有契约）
        const beforeReset = await page.evaluate(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            const st = s.splatData.getProp('state');
            let n = 0;
            for (let i = 0; i < st.length; i++) if (st[i] & 1) n++;
            return n;
        });
        await page.evaluate(() => { window.scene.events.fire('selection.resetRange'); });
        await sleep(900);
        const afterReset = await page.evaluate(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            const st = s.splatData.getProp('state');
            let n = 0;
            for (let i = 0; i < st.length; i++) if (st[i] & 1) n++;
            const row = document.querySelectorAll('.select-range-row')[0];
            return { n, labels: Array.from(row.querySelectorAll('.select-range-label')).map(l => l.textContent) };
        });
        console.log(`重置: 选中 ${beforeReset} → ${afterReset.n}, labels=${JSON.stringify(afterReset.labels)}`);
        check('重置后选区不退回（不扩大）', afterReset.n <= beforeReset * 1.02, `${beforeReset} → ${afterReset.n}`);

        console.log(`\nfailed = ${failed}`);
        await page.close();
    } finally {
        await browser.close();
        cleanupOrphanBrowsers();
    }
    process.exit(failed ? 1 : 0);
})();
