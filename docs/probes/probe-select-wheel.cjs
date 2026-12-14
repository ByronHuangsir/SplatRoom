// 拾取框卡死 + 滑块回位 + 滚轮缩放 复现探针（2026-10-21 夜）
//
// 用户报：
//   ① 选择工具左键单击屏幕时如果滚轮缩放，左键选框会一直跟着光标，无法取消也无法选中；
//   ② 选取范围的滑块操作时经常不能准确回到原位置，此时滚轮缩放视野就会混乱。
//
// 本探针把「按下 → 移动 → 滚轮 → 松开 → 再移动」串起来，逐步读：
//   · #rect-select-svg 是否还 visible（卡死指纹）
//   · 再次 mousemove 时 rect 是否还在更新（跟着光标）
//   · 之后单击能否选中
//   滑块部分：拖到中间 → 松开 → 读手柄位置/dragging 类，再滚轮，读是否漂移。
//
// usage: node docs/probes/probe-select-wheel.cjs [--model=test-model.ply]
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
    const check = (name, pass, detail) => { if (!pass) failed++; console.log(`  ${pass ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`); };
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 160)));
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(async (model) => {
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) { }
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
            try { sc.events.fire('select.all'); } catch (e) { }
        });
        await sleep(900);

        const svgState = () => page.evaluate(() => {
            const svg = document.querySelector('#rect-select-svg');
            if (!svg) return { missing: true };
            const rect = svg.querySelector('rect');
            return {
                hidden: svg.classList.contains('hidden'),
                cls: svg.getAttribute('class'),
                rect: rect ? { x: rect.getAttribute('x'), y: rect.getAttribute('y'), w: rect.getAttribute('width'), h: rect.getAttribute('height') } : null
            };
        });

        const handleInfo = () => page.evaluate(() => {
            const row = document.querySelectorAll('.select-range-row')[0];
            if (!row) return null;
            const handles = Array.from(row.querySelectorAll('.select-range-handle')).map(h => {
                const r = h.getBoundingClientRect();
                return { l: +r.left.toFixed(1), dragging: h.classList.contains('dragging') };
            });
            const blocks = Array.from(row.querySelectorAll('.select-range-block')).map(b => b.classList.contains('dragging'));
            return { handles, blocks };
        });
        const cx = 640, cy = 420;
        console.log('=== 场景 ①：按下 → 移动 → 滚轮 → 松开 → 再移动 ===');
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        await page.mouse.move(cx + 40, cy + 30);
        await sleep(120);
        console.log('  按下+移动后:', JSON.stringify(await svgState()));
        // 拖拽中滚轮缩放（用户的实际操作）
        await page.mouse.wheel({ deltaY: -240 });
        await sleep(200);
        await page.mouse.wheel({ deltaY: -240 });
        await sleep(250);
        console.log('  滚轮后:', JSON.stringify(await svgState()));
        await page.mouse.move(cx + 90, cy + 60);
        await sleep(150);
        await page.mouse.up();
        await sleep(700);
        const afterUp = await svgState();
        console.log('  松开后:', JSON.stringify(afterUp));
        // 再移动（不带按键）：卡死时 rect 会继续跟随
        await page.mouse.move(cx - 120, cy - 80);
        await sleep(200);
        const afterMove = await svgState();
        console.log('  松开后再移动:', JSON.stringify(afterMove));

        check('松开后拾取框隐藏', afterUp.hidden === true, JSON.stringify(afterUp));
        check('松开后无按键移动不再画框', afterMove.hidden === true, JSON.stringify(afterMove));

        // 之后能否正常单击选中
        await page.evaluate(() => { try { window.scene.events.fire('select.none'); } catch (e) { } });
        await sleep(300);
        await page.mouse.click(cx, cy);
        await sleep(700);
        const clicked = await page.evaluate(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            const st = s.splatData.getProp('state');
            let n = 0;
            for (let i = 0; i < st.length; i++) if (st[i] & 1) n++;
            const svg = document.querySelector('#rect-select-svg');
            return { sel: n, svgHidden: svg ? svg.classList.contains('hidden') : null };
        });
        console.log('  之后单击:', JSON.stringify(clicked));
        check('滚轮之后单击仍可用（拾取框隐藏）', clicked.svgHidden === true, JSON.stringify(clicked));

        console.log('\n=== 场景 ③：选区很慢时（模拟 await 未落地）不应卡住选框 ===');
        await page.evaluate(() => {
            const ev = window.scene.events;
            if (!ev.__origInvoke) {
                ev.__origInvoke = ev.invoke.bind(ev);
                ev.invoke = (name, ...args) => {
                    if (name === 'select.point') {
                        return new Promise(resolve => setTimeout(() => resolve(ev.__origInvoke(name, ...args)), 1500));
                    }
                    return ev.__origInvoke(name, ...args);
                };
            }
        });
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        await page.mouse.up();
        await sleep(120);
        const rightAfter = await svgState();
        await page.mouse.move(cx + 60, cy + 40);
        await sleep(120);
        const duringSlow = await svgState();
        console.log('  松开后 120ms:', JSON.stringify(rightAfter));
        console.log('  选区未落地时移动:', JSON.stringify(duringSlow));
        check('慢选区期间选框已隐藏（不等 await）', rightAfter.hidden === true && duringSlow.hidden === true,
            `rightAfter=${rightAfter.hidden} during=${duringSlow.hidden}`);
        // 等待真正的选区落地并恢复原 invoke
        await sleep(1800);
        await page.evaluate(() => {
            const ev = window.scene.events;
            if (ev.__origInvoke) { ev.invoke = ev.__origInvoke; delete ev.__origInvoke; }
        });

        console.log('\n=== 场景 ④：拖动中"按键已松开"（pointerup 丢失）应自愈 ===');
        {
            const info = await handleInfo();
            const hx = info.handles[0].l + 5, hy = 559;
            await page.mouse.move(hx, hy);
            await page.mouse.down();
            for (let i = 1; i <= 3; i++) { await page.mouse.move(hx + i * 12, hy); await sleep(80); }
            const mid = await handleInfo();
            // 合成一个 buttons=0 的 pointermove（模拟 pointerup 丢失后继续收 move）
            await page.evaluate(() => {
                const track = document.querySelector('.select-range-track');
                track.dispatchEvent(new PointerEvent('pointermove', {
                    bubbles: true, pointerType: 'mouse', buttons: 0, pointerId: 1,
                    clientX: 700, clientY: 559
                }));
            });
            await sleep(200);
            const healed = await handleInfo();
            console.log('  拖动中:', JSON.stringify(mid));
            console.log('  收到 buttons=0 的 move 后:', JSON.stringify(healed));
            check('丢失 pointerup 时靠 move 自愈（dragging 清除）',
                !healed.handles.some(h => h.dragging) && !healed.blocks.some(b => b),
                JSON.stringify(healed));
            await page.mouse.up();
            await sleep(300);
        }

        console.log('\n=== 场景 ②：滑块拖到中间 → 松开 → 滚轮 ===');
        const home = await handleInfo();
        console.log('  初始:', JSON.stringify(home));
        if (home) {
            const hx = home.handles[0].l + 5, hy = 559;
            await page.mouse.move(hx, hy);
            await page.mouse.down();
            for (let i = 1; i <= 5; i++) {
                await page.mouse.move(hx + i * 12, hy);
                await sleep(90);
            }
            const mid = await handleInfo();
            console.log('  拖到中间:', JSON.stringify(mid));
            await page.mouse.up();
            await sleep(600);
            const released = await handleInfo();
            console.log('  松开后:', JSON.stringify(released));
            check('松开后手柄回到 HOME', Math.abs(released.handles[0].l - home.handles[0].l) < 6,
                `home=${home.handles[0].l} released=${released.handles[0].l}`);
            check('松开后 dragging 类已清除',
                !released.handles.some(h => h.dragging) && !released.blocks.some(b => b),
                JSON.stringify(released));

            // 滚轮缩放后再看手柄/选区是否漂移
            const beforeWheel = await page.evaluate(() => {
                const row = document.querySelectorAll('.select-range-row')[0];
                const h = Array.from(row.querySelectorAll('.select-range-handle')).map(x => +x.getBoundingClientRect().left.toFixed(1));
                let depth = null;
                try { depth = window.scene.events.invoke('selection.depthRange'); } catch (e) { }
                return { h, depth };
            });
            await page.mouse.move(900, 300);
            await page.mouse.wheel({ deltaY: 300 });
            await sleep(500);
            await page.mouse.wheel({ deltaY: 300 });
            await sleep(600);
            const afterWheel = await page.evaluate(() => {
                const row = document.querySelectorAll('.select-range-row')[0];
                const h = Array.from(row.querySelectorAll('.select-range-handle')).map(x => +x.getBoundingClientRect().left.toFixed(1));
                let depth = null;
                try { depth = window.scene.events.invoke('selection.depthRange'); } catch (e) { }
                const els = []; window.scene.forEachElement(e => els.push(e));
                const s = els.find(e => e.numSplats !== undefined);
                const st = s.splatData.getProp('state');
                let n = 0;
                for (let i = 0; i < st.length; i++) if (st[i] & 1) n++;
                return { h, depth, sel: n };
            });
            console.log('  滚轮前:', JSON.stringify(beforeWheel));
            console.log('  滚轮后:', JSON.stringify(afterWheel));
            check('滚轮后手柄位置不变', JSON.stringify(beforeWheel.h) === JSON.stringify(afterWheel.h),
                `${JSON.stringify(beforeWheel.h)} → ${JSON.stringify(afterWheel.h)}`);
        }

        console.log(`\nfailed = ${failed}`);
        await page.close();
    } finally {
        await browser.close();
        cleanupOrphanBrowsers();
    }
    process.exit(failed ? 1 : 0);
})();
