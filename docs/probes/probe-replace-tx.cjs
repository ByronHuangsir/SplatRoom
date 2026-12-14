// replaceData 事务边界验证（2026-10-20 审查修复 P1-4）
//
// 目标：换数据**要么完全成功、要么什么都没发生**。以前 bindAsset/updateState 抛错会留下
// "旧 entity 还在渲染、this.entity 指向半初始化的新对象、asset 已换但 lodLevel 未换"的三不管状态。
//
// 测法：故意让 `rebuildMaterial` 抛错（它在 entity/asset/splatData 都已改完之后），
// 验证 replaceData 抛出后**所有关键字段回到快照**，且画面照常渲染。
//
// usage: node docs/probes/probe-replace-tx.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const path = require('path');
const fs = require('fs');

const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';
const URL_ = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const checks = [];
const check = (name, pass, detail = '') => {
    checks.push({ name, pass, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
};

const analyze = (pngPath) => {
    const img = decodePng(fs.readFileSync(pngPath));
    const { width: w, height: h, channels: ch, data } = img;
    const x0 = Math.floor(w * 0.28), x1 = Math.floor(w * 0.72);
    const y0 = Math.floor(h * 0.18), y1 = Math.floor(h * 0.82);
    const lums = [];
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const o = (y * w + x) * ch;
        lums.push(0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]);
    }
    lums.sort((a, b) => a - b);
    return {
        mean: +(lums.reduce((a, v) => a + v, 0) / lums.length).toFixed(1),
        litPct: +(lums.filter(v => v > 20).length / lums.length * 100).toFixed(1)
    };
};

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 300000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu', '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        const errs = [];
        page.on('pageerror', e => errs.push(String(e).slice(0, 160)));
        await page.goto(URL_, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(async (m) => {
            const buf = await fetch('./' + m).then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        await sleep(12000);

        // ---- 1. 换数据成功路径（baseline）----
        const baseline = await page.evaluate(async () => {
            const els = [];
            window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            const before = {
                numSplats: s.numSplats,
                entityName: s.entity?.name,
                hasInstance: !!s.entity?.gsplat?.instance
            };
            // 用同一个 asset 再绑一次（keepPrevious=true，不销毁旧的）
            await s.replaceData(s.asset, true);
            return { before, after: { numSplats: s.numSplats, hasInstance: !!s.entity?.gsplat?.instance } };
        });
        check('成功路径：replaceData 正常完成', baseline.after.numSplats === baseline.before.numSplats,
            `numSplats ${baseline.before.numSplats} → ${baseline.after.numSplats}`);

        // ---- 2. 注入失败，验证回滚 ----
        const tx = await page.evaluate(async () => {
            const els = [];
            window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            const snap = {
                entity: s.entity,
                asset: s.asset,
                splatData: s.splatData,
                numSplats: s.numSplats,
                stateTexture: s.stateTexture,
                transformTexture: s.transformTexture,
                curveTexture: s.curveTexture,
                ownsTransform: s._ownsTransformTexture
            };
            const entityCountBefore = window.scene.contentRoot.children.length;

            // 在"entity/asset/splatData 都已改完"之后抛错 —— 最能测回滚
            const origRebuild = s.rebuildMaterial.bind(s);
            s.rebuildMaterial = () => { throw new Error('injected: rebuildMaterial failure'); };

            let threw = false;
            let errMsg = '';
            try {
                await s.replaceData(s.asset, true);
            } catch (e) {
                threw = true;
                errMsg = String(e).slice(0, 120);
            }
            s.rebuildMaterial = origRebuild;

            return {
                threw, errMsg,
                entityCountBefore,
                entityCountAfter: window.scene.contentRoot.children.length,
                rolledBack: {
                    entity: s.entity === snap.entity,
                    asset: s.asset === snap.asset,
                    splatData: s.splatData === snap.splatData,
                    numSplats: s.numSplats === snap.numSplats,
                    stateTexture: s.stateTexture === snap.stateTexture,
                    transformTexture: s.transformTexture === snap.transformTexture,
                    curveTexture: s.curveTexture === snap.curveTexture,
                    ownsTransform: s._ownsTransformTexture === snap.ownsTransform
                }
            };
        });

        check('失败路径：replaceData 抛出错误', tx.threw, tx.errMsg);
        const allRolledBack = Object.values(tx.rolledBack).every(Boolean);
        check('失败路径：8 个关键字段全部回到快照', allRolledBack, JSON.stringify(tx.rolledBack));
        check('失败路径：没有多出悬挂 entity', tx.entityCountAfter === tx.entityCountBefore,
            `children ${tx.entityCountBefore} → ${tx.entityCountAfter}`);

        // ---- 3. 回滚后画面仍正常 ----
        await page.evaluate(() => window.scene.requestFrames(6));
        await sleep(1500);
        const rect = await page.evaluate(() => {
            const c = document.querySelector('canvas'); const r = c.getBoundingClientRect();
            return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height };
        });
        const p = path.join(ROOT, '_tmp', 'replace-tx-after.png');
        await page.screenshot({ path: p, clip: rect });
        const a = analyze(p);
        check('回滚后画面仍渲染', a.litPct > 5, JSON.stringify(a));

        // ---- 4. 回滚后功能仍可用（再成功换一次）----
        // 注意：unified 通路下 `entity.gsplat.instance` 本来就是 null（引擎走 `_placement`），
        // 所以这里只看 numSplats / splatData 是否真的绑上了。
        const after = await page.evaluate(async () => {
            const els = [];
            window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            await s.replaceData(s.asset, true);
            return { numSplats: s.numSplats, hasData: !!s.splatData, bound: s.asset === s.asset };
        });
        check('回滚后 replaceData 仍可成功', after.numSplats > 0 && after.hasData,
            `numSplats=${after.numSplats} hasData=${after.hasData}`);

        if (errs.length) check('无 page error', false, errs.slice(0, 2).join(' | '));
        else check('无 page error', true);

        const failed = checks.filter(c => !c.pass).length;
        console.log('\nJSON ' + JSON.stringify({ checks, failed, errs }, null, 1));
        process.exitCode = failed > 0 ? 1 : 0;
    } finally {
        await browser.close();
    }
})();
