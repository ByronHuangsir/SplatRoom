// 撤销/重做 + 删除/隐藏 冒烟（`docs/verify/` 里没有覆盖 EditHistory 的套件）
//
// 场景：导入小模型 → select.all → 记录 numSelected → edit.undo → 应回到 0 → edit.redo → 应回到全选；
//       再测 select.delete → undo（恢复）→ select.hide → undo → select.unhide。
//
// ⚠️ 事件名与术语（2026-10-15 梳理确认，别照字面猜）：
//   · 删除是 `select.delete`（不是 edit.delete）、恢复是 `edit.undelete`；
//   · 隐藏是 `select.hide` / `select.unhide`，**没有** select.lock；
//   · "隐藏"复用的是 `State.locked` 位（`edit-ops.ts:211/226` HideSelectionOp/UnhideAllOp
//     都是 SET/CLEAR State.locked）⇒ 统计值要看 `numLocked`，`numHidden` 属性不存在。
//     UI 菜单把它写作"锁定/解锁"（`ui/menu.ts:294-301`），是历史术语混用，非功能缺陷。
//
// usage: node docs/probes/probe-undo-redo.cjs [baseUrl] [model]

const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const BASE = process.argv[2] || 'http://localhost:3100/';
const MODEL = process.argv[3] || 'test-model.ply';

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 300000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    const checks = [];
    const add = (name, pass, detail) => { checks.push({ name, pass, detail: String(detail) }); console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} — ${detail}`); };
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        const errs = [];
        page.on('pageerror', e => errs.push(String(e).slice(0, 160)));
        await page.goto(`${BASE}?gpu=webgpu`, { waitUntil: 'domcontentloaded', timeout: 90000 });
        await page.waitForFunction('!!window.scene', { timeout: 90000 });
        await sleep(2500);

        await page.evaluate(async (m) => {
            const buf = await fetch('./' + m).then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        await sleep(6000);

        const state = () => page.evaluate(() => {
            const s = window.scene.events.invoke('selection');
            return {
                numSplats: s ? s.numSplats : null,
                numSelected: s ? s.numSelected : null,
                numHidden: s ? (s.numHidden ?? null) : null,
                numLocked: s ? (s.numLocked ?? null) : null,
                numDeleted: s ? (s.numDeleted ?? null) : null
            };
        });
        const fire = async (name, arg) => {
            await page.evaluate((n, a) => window.scene.events.fire(n, a), name, arg === undefined ? null : arg);
            await sleep(900);
        };

        const s0 = await state();
        add('导入后模型就位', !!s0.numSplats && s0.numSplats > 0, JSON.stringify(s0));

        await fire('select.all');
        const sAll = await state();
        add('select.all 选中全部', sAll.numSelected === s0.numSplats && sAll.numSelected > 0, `numSelected=${sAll.numSelected}/${s0.numSplats}`);

        await fire('edit.undo');
        const sUndo = await state();
        add('undo 撤销选中', sUndo.numSelected === 0, `numSelected=${sUndo.numSelected}`);

        await fire('edit.redo');
        const sRedo = await state();
        add('redo 恢复选中', sRedo.numSelected === sAll.numSelected, `numSelected=${sRedo.numSelected}`);

        // 删除 → undo（事件名 select.delete / edit.undelete，见文件头注释）
        await fire('select.delete');
        const sDel = await state();
        add('select.delete 生效', sDel.numDeleted > 0, `deleted=${sDel.numDeleted} selected=${sDel.numSelected}`);
        await fire('edit.undo');
        const sDelUndo = await state();
        add('undo 撤销删除', sDelUndo.numDeleted === 0 && sDelUndo.numSelected === sAll.numSelected, `deleted=${sDelUndo.numDeleted} selected=${sDelUndo.numSelected}`);

        // 隐藏（复用 locked 位）→ undo → 取消隐藏
        await fire('select.hide');
        const sHide = await state();
        add('select.hide 生效', sHide.numLocked > 0, `hidden(locked位)=${sHide.numLocked}`);
        await fire('edit.undo');
        const sHideUndo = await state();
        add('undo 撤销隐藏', sHideUndo.numLocked === 0, `hidden(locked位)=${sHideUndo.numLocked}`);

        await fire('select.hide');
        const sHide2 = await state();
        await fire('select.unhide');
        const sUnhide = await state();
        add('select.unhide 恢复隐藏', sHide2.numLocked > 0 && sUnhide.numLocked === 0, `hide=${sHide2.numLocked} → unhide=${sUnhide.numLocked}`);

        add('全程无 pageerror', errs.length === 0, errs.slice(0, 2).join(' | ') || '无');
        await page.close();
    } catch (e) {
        add('探针执行', false, String(e).slice(0, 200));
    } finally {
        await browser.close();
    }
    const failed = checks.filter(c => !c.pass).length;
    console.log(`\n撤销/重做冒烟：PASS=${checks.length - failed} FAIL=${failed}`);
    console.log(JSON.stringify({ suite: 'probe-undo-redo', failed, total: checks.length, checks }));
    if (failed) process.exitCode = 1;
})();
