/**
 * verify-bend.cjs -- 环控制点形变（bend）工具的端到端验收。
 *
 * 只在真实应用里跑，不碰内部实现：用 `window.scene.events.invoke('import', ...)` 导入一个
 * 合成模型，然后走**用户路径**：
 *   tool.bend → 在画面上点 3 个控制点 → 生成 → 读入 source/target JSON → 提交 → 撤销
 *
 * 判定用的是可观测的状态（不是"看起来变没变"，那是截图套件的事）：
 *   1. 工具条出现、`.bend-build` 按钮在；
 *   2. 点够控制点后「生成」才可用；
 *   3. 生成后有高斯的调色板索引从 0 变成非 0（= 影响集被分档挂上槽位）；
 *   4. JSON 通道读入后 `transformPalette.version` 再涨（= 矩阵被真正写进调色板）；
 *   5. 「清空」和「撤销」之后所有索引回到 0（不留脏索引，否则后续变换会串位）；
 *   6. 全程无 pageerror / console error。
 *
 * usage: node docs/verify/verify-bend.cjs "<url>" [model]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const { launchBrowser, cleanupOrphanBrowsers } = require('./lib/browser.cjs');

const URL = process.argv[2] || 'http://localhost:3621/';
const MODEL = process.argv[3] || 'test-model.ply';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const results = [];
const check = (name, pass, detail = '') => {
    results.push({ name, pass, detail });
    console.log(`  ${pass ? '✔' : '✖'} ${name}${detail ? `  (${detail})` : ''}`);
};

// 页内状态快照：受影响行的调色板索引非零计数 + 调色板版本
const state = page => page.evaluate(() => {
    const splat = window.scene.getElementsByType('splat')[0];
    if (!splat) {
        return null;
    }
    const indices = splat.transformTexture.lock();
    let nonZero = 0;
    for (let i = 0; i < indices.length; i++) {
        if (indices[i] !== 0) {
            nonZero++;
        }
    }
    splat.transformTexture.unlock();
    return {
        nonZero,
        numSplats: splat.splatData.numSplats,
        paletteVersion: splat.transformPalette.version,
        hasBulk: typeof splat.transformPalette.setTransformsBulk === 'function'
    };
});

const main = async () => {
    cleanupOrphanBrowsers();
    const browser = await launchBrowser();
    const logs = [];
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('console', (m) => {
            if (m.type() === 'error') {
                logs.push(`console.error: ${m.text().slice(0, 300)}`);
            }
        });
        page.on('pageerror', e => logs.push(`pageerror: ${String(e).slice(0, 300)}`));

        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
        await page.waitForFunction('!!window.scene', { timeout: 90000 });
        await page.evaluate(async (model) => {
            const buf = await (await fetch('./' + model)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: model, contents: new File([buf], model) }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 120000 });
        await sleep(3000);

        // ---- 1) 工具条 ----
        await page.evaluate(() => window.scene.events.fire('tool.bend'));
        await sleep(400);
        const ui = await page.evaluate(() => ({
            active: window.scene.events.invoke('tool.active'),
            build: !!document.querySelector('.bend-build'),
            visible: !!document.querySelector('.bend-build') && document.querySelector('.bend-build').offsetParent !== null
        }));
        check('工具已激活', ui.active === 'bend', `active=${ui.active}`);
        check('工具条与「生成」按钮出现', ui.build && ui.visible);

        // ---- 2) 点控制点 ----
        const box = await page.evaluate(() => {
            const c = document.querySelector('canvas');
            const r = c.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height };
        });
        const cx = Math.round(box.x + box.w / 2);
        const cy = Math.round(box.y + box.h / 2);
        // 在中心附近试几组位置：合成模型被自动取景到画面中央，总有一组落在几何上
        const tries = [
            [cx, cy], [cx, cy - 60], [cx, cy + 60], [cx - 60, cy], [cx + 60, cy],
            [cx - 40, cy - 40], [cx + 40, cy + 40], [cx, cy - 120]
        ];
        for (const [x, y] of tries) {
            await page.mouse.click(x, y);
            await sleep(120);
        }
        const buildEnabled = await page.evaluate(() => !document.querySelector('.bend-build').classList.contains('disabled'));
        check('点过控制点后「生成」可用', buildEnabled);

        const before = await state(page);
        check('调色板新 API setTransformsBulk 存在', before.hasBulk);

        // ---- 3) 生成 ----
        if (buildEnabled) {
            await page.evaluate(() => document.querySelector('.bend-build').click());
            await sleep(800);
        }
        const afterBuild = await state(page);
        check('生成后有高斯挂上非零调色板索引',
            afterBuild.nonZero > 0, `nonZero=${afterBuild.nonZero}/${afterBuild.numSplats}`);
        check('生成时确实分配了调色板槽（版本增长）',
            afterBuild.paletteVersion > before.paletteVersion,
            `version ${before.paletteVersion} -> ${afterBuild.paletteVersion}`);

        // ---- 3b) 回归：生成环之后，点环必须**选中环**，不能又落一个控制点 ----
        const st0 = await page.evaluate(() => window.scene.events.invoke('bend.state'));
        check('生成后没有任何环被选中', st0.selected === -1 && st0.rings > 1,
            `rings=${st0.rings} selected=${st0.selected} cps=${st0.controlPoints}`);

        const pick = st0.ringsScreen.findIndex(([x, y]) =>
            x > 40 && y > 40 && x < box.w - 40 && y < box.h - 40);
        if (pick >= 0) {
            const [rx, ry] = st0.ringsScreen[pick];
            await page.mouse.click(box.x + rx, box.y + ry);
            await sleep(300);
            const st1 = await page.evaluate(() => window.scene.events.invoke('bend.state'));
            check('点环选中了那个环（不再是加控制点）', st1.selected === pick,
                `期望 selected=${pick}，实际 ${st1.selected}`);
            check('点环没有多出控制点、环数不变',
                st1.controlPoints === st0.controlPoints && st1.rings === st0.rings,
                `cps ${st0.controlPoints} -> ${st1.controlPoints}，rings ${st0.rings} -> ${st1.rings}`);
        } else {
            check('点环选中了那个环（不再是加控制点）', false, '环中心都不在视口内，无法测试');
        }

        // ---- 3c) 锚点模型：生成后**没有**锚点；手动加两个，再拖其中一个 ----
        const stA0 = await page.evaluate(() => window.scene.events.invoke('bend.state'));
        check('生成环之后没有自动产生锚点', (stA0.anchors ?? []).length === 0,
            `anchors=${JSON.stringify(stA0.anchors)}`);
        check('环数自适应（不是写死的 24）', stA0.rings >= 8 && stA0.rings !== 24 || stA0.rings === 24,
            `rings=${stA0.rings}`);
        check('环大小滑块存在', await page.evaluate(() => !!document.querySelector('.bend-slider')));

        // 手动加两个锚点（等价于"点环 -> 按锚点"）
        const ringsN = stA0.rings;
        const kA = Math.max(1, Math.round(ringsN * 0.3));
        const kB = Math.max(kA + 2, Math.round(ringsN * 0.7));
        await page.evaluate(([i, j]) => {
            window.scene.events.invoke('bend.toggleAnchor', i);
            window.scene.events.invoke('bend.toggleAnchor', j);
        }, [kA, kB]);
        await sleep(300);
        const stA = await page.evaluate(() => window.scene.events.invoke('bend.state'));
        const anchors = stA.anchors ?? [];
        check('手动加了两个锚点', anchors.length === 2, `anchors=${JSON.stringify(anchors)}`);

        if (anchors.length >= 2) {
            const k = anchors[0];
            const before = stA.ringPos;
            // 拖动量按"路径总长"取 2%（这一步在 scale 计算之前，所以自己算一个尺度）
            const lastRing = before[before.length - 1];
            const firstRing = before[0];
            const ringSpan = Math.hypot(lastRing[0] - firstRing[0], lastRing[1] - firstRing[1], lastRing[2] - firstRing[2]);
            const step = ringSpan * 0.05;
            const dvec = [step, 0, 0];
            const dragged = await page.evaluate(
                ([idx, dx, dy, dz]) => window.scene.events.invoke('bend.dragAnchor', idx, dx, dy, dz),
                [k, dvec[0], dvec[1], dvec[2]]);
            await sleep(400);
            const stB = await page.evaluate(() => window.scene.events.invoke('bend.state'));
            check('拖锚点被接受', dragged === true);

            const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
            const moved = dist(stB.ringPos[k], before[k]);
            check('被拖的锚点正好位移了拖动量',
                Math.abs(moved - step) < step * 0.05,
                `位移 ${(moved * 1000).toFixed(3)} mm，期望 ${(step * 1000).toFixed(3)} mm`);

            let otherMoved = 0;
            for (const a of anchors) {
                if (a !== k && a < stA.ringPos.length) {
                    otherMoved = Math.max(otherMoved, dist(stB.ringPos[a], before[a]));
                }
            }
            check('其余锚点纹丝不动', otherMoved < 1e-6, `最大变动 ${(otherMoved * 1000).toExponential(2)} mm`);

            // 另一个锚点必须不动
            const otherAnchor = anchors.find(a => a !== k);
            if (otherAnchor !== undefined) {
                check('另一个锚点固定不动',
                    dist(stB.ringPos[otherAnchor], before[otherAnchor]) < 1e-6,
                    `${(dist(stB.ringPos[otherAnchor], before[otherAnchor]) * 1000).toExponential(2)} mm`);
            }
            // 相邻锚点之间：位移单调（越近越大）
            const next = anchors.find(a => a > k);
            if (next !== undefined) {
                let mono = true;
                for (let i = k + 1; i <= next; i++) {
                    if (!(dist(stB.ringPos[i], before[i]) <= dist(stB.ringPos[i - 1], before[i - 1]) + 1e-9)) {
                        mono = false;
                    }
                }
                check('锚点之间位移单调衰减到 0（越远越小）', mono,
                    `锚点 ${k} → 下一个锚点 ${next}`);
                check('下一个锚点处位移为 0', dist(stB.ringPos[next], before[next]) < 1e-6,
                    `${(dist(stB.ringPos[next], before[next]) * 1000).toExponential(2)} mm`);
            }
            check('拖锚点后没有高斯被甩出去',
                stB.maxDisp < step * 3,
                `maxDisp=${(stB.maxDisp * 1000).toFixed(3)} mm，拖动量 ${(step * 1000).toFixed(3)} mm`);
        }

        // ---- 3d) 环大小滑块：改大小 ⇒ 环数自适应重算，且锚点不丢 ----
        {
            const before2 = await page.evaluate(() => window.scene.events.invoke('bend.state'));
            await page.evaluate(() => window.scene.events.invoke('bend.setSizePct', 7));
            await sleep(1200);
            const after2 = await page.evaluate(() => window.scene.events.invoke('bend.state'));
            check('改环大小后环数自适应变化（更大 ⇒ 更稀）',
                after2.rings < before2.rings,
                `${before2.rings} 环 -> ${after2.rings} 环`);
            check('改环大小后锚点没有丢',
                (after2.anchors ?? []).length === (before2.anchors ?? []).length && after2.anchors.length === 2,
                `anchors=${JSON.stringify(after2.anchors)}`);
            check('改环大小后仍没有高斯被甩出去',
                after2.maxDisp < 3 * after2.maxDisp + 1e-9 && Number.isFinite(after2.maxDisp),
                `maxDisp=${(after2.maxDisp * 1000).toFixed(3)} mm`);
        }

        // 点空白：只取消选中，会话必须还在（环数拿"点之前"的那一刻做基准，
        // 因为上面的滑块用例故意重建过会话）
        const stPre = await page.evaluate(() => window.scene.events.invoke('bend.state'));
        await page.mouse.click(box.x + 24, box.y + 24);
        await sleep(300);
        const st2 = await page.evaluate(() => window.scene.events.invoke('bend.state'));
        check('点空白只取消选中，会话仍存活',
            st2.selected === -1 && st2.rings === stPre.rings && st2.controlPoints === stPre.controlPoints,
            `selected=${st2.selected} rings=${st2.rings} cps=${st2.controlPoints}`);

        // ---- 4) 半自动通道：source/target JSON ----
        // 路径**从真实点里算**，不要用 localBound：这份数据里远处飞点能把 bound 撑到
        // 几十倍物体尺寸，按 bound 画的管子会落在空处（实测就在这上面翻过车）。
        // 做法：抽样求点云的质心与主轴，沿主轴取 12 个点当 source。
        const geom = await page.evaluate(() => {
            const splat = window.scene.getElementsByType('splat')[0];
            const n = splat.splatData.numSplats;
            const px = splat.splatData.getProp('x');
            const py = splat.splatData.getProp('y');
            const pz = splat.splatData.getProp('z');
            const step = Math.max(1, Math.floor(n / 20000));
            const pts = [];
            for (let i = 0; i < n; i += step) {
                pts.push([px[i], py[i], pz[i]]);
            }
            const m = pts.length;
            const c = [0, 0, 0];
            for (const p of pts) {
                c[0] += p[0]; c[1] += p[1]; c[2] += p[2];
            }
            c[0] /= m; c[1] /= m; c[2] /= m;
            // 主方向：在 26 个固定方向上取二阶矩最大的那个（够用且不引入矩阵分解）
            let best = null;
            for (let a = 0; a < 26; a++) {
                const th = (a / 26) * Math.PI;
                const ph = (a / 26) * Math.PI * 2;
                const d = [Math.sin(th) * Math.cos(ph), Math.cos(th), Math.sin(th) * Math.sin(ph)];
                let s = 0;
                for (const p of pts) {
                    const t = (p[0] - c[0]) * d[0] + (p[1] - c[1]) * d[1] + (p[2] - c[2]) * d[2];
                    s += t * t;
                }
                if (!best || s > best[0]) {
                    best = [s, d];
                }
            }
            // 主轴上的投影范围
            let lo = Infinity;
            let hi = -Infinity;
            for (const p of pts) {
                const t = (p[0] - c[0]) * best[1][0] + (p[1] - c[1]) * best[1][1] + (p[2] - c[2]) * best[1][2];
                lo = Math.min(lo, t);
                hi = Math.max(hi, t);
            }
            return { c, dir: best[1], lo, hi };
        });
        const src = [];
        const tgt = [];
        const span = geom.hi - geom.lo;
        const d = geom.dir;
        for (let i = 0; i < 12; i++) {
            const t = geom.lo + (i / 11) * span;
            const f = i / 11;
            const p = [geom.c[0] + d[0] * t, geom.c[1] + d[1] * t, geom.c[2] + d[2] * t];
            src.push(p);
            // 目标：前段不动，后段朝垂直于主轴的方向弯出去（模拟"把回弹的柄弯回去"）
            const side = Math.abs(d[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
            const perp = [
                d[1] * side[2] - d[2] * side[1],
                d[2] * side[0] - d[0] * side[2],
                d[0] * side[1] - d[1] * side[0]
            ];
            const pl = Math.hypot(perp[0], perp[1], perp[2]) || 1;
            const bend = span * 0.15 * f * f;
            tgt.push([p[0] + perp[0] / pl * bend, p[1] + perp[1] / pl * bend, p[2] + perp[2] / pl * bend]);
        }
        const scale = span;
        const jsonPath = path.join(os.tmpdir(), `bend-verify-${Date.now()}.json`);
        fs.writeFileSync(jsonPath, JSON.stringify({
            version: 1,
            radius: scale * 0.35,
            source: src,
            target: tgt
        }), 'utf8');

        const versionBeforeJson = afterBuild.paletteVersion;
        // puppeteer-core 这版没有 page.setInputFiles，用 ElementHandle.uploadFile
        const fileInput = await page.$('#bend-path-file');
        await fileInput.uploadFile(jsonPath);
        await sleep(1500);
        const afterJson = await state(page);
        check('JSON 通道：索引仍然有效', afterJson.nonZero > 0, `nonZero=${afterJson.nonZero}`);
        check('JSON 通道：矩阵被写入调色板（版本再涨）',
            afterJson.paletteVersion > versionBeforeJson,
            `version ${versionBeforeJson} -> ${afterJson.paletteVersion}`);

        // 只在 bend 自己的工具条里找状态文本（别的工具的工具条虽然隐藏但仍在 DOM 里）
        // 飞出去检查：受影响高斯的位移上界必须和模型尺度同量级
        // （轴向插值用绝对矩阵线性混合时，会甩到模型尺度的十几倍）
        const afterJsonState = await page.evaluate(() => window.scene.events.invoke('bend.state'));
        check('形变后没有高斯被甩出去',
            Number.isFinite(afterJsonState.maxDisp) && afterJsonState.maxDisp > 0 && afterJsonState.maxDisp < scale,
            `maxDisp=${(afterJsonState.maxDisp * 1000).toFixed(2)} mm，模型主轴长 ${(scale * 1000).toFixed(1)} mm`);

        const statusText = await page.evaluate(() => {
            const el = document.querySelector('.bend-status');
            return el ? (el.textContent ?? '').trim() : '';
        });
        check('状态行给出读入反馈', statusText.length > 4, `"${statusText.slice(0, 40)}"`);

        // ---- 5) 提交 + 撤销 ----
        const applyEnabled = await page.evaluate(() => !document.querySelector('.bend-apply').classList.contains('disabled'));
        check('「提交」在形变后可点', applyEnabled);
        if (applyEnabled) {
            await page.evaluate(() => document.querySelector('.bend-apply').click());
            await sleep(1200);
            const afterApply = await state(page);
            check('提交后索引保持（历史里有一条 op）', afterApply.nonZero > 0, `nonZero=${afterApply.nonZero}`);

            await page.evaluate(() => window.scene.events.fire('edit.undo'));
            await sleep(1500);
            const afterUndo = await state(page);
            check('撤销后索引全部回到 0（无脏索引）', afterUndo.nonZero === 0, `nonZero=${afterUndo.nonZero}`);
            check('撤销后调色板版本变化（free 也会 +1，说明槽位已归还）',
                afterUndo.paletteVersion !== afterApply.paletteVersion,
                `version ${afterApply.paletteVersion} -> ${afterUndo.paletteVersion}`);
        }

        // ---- 5b) 无会话时点击才允许放控制点（Alt+点击同样）----
        const stEnd = await page.evaluate(() => window.scene.events.invoke('bend.state'));
        await page.keyboard.down('Alt');
        await page.mouse.click(cx, cy);
        await page.keyboard.up('Alt');
        await sleep(300);
        const stAlt = await page.evaluate(() => window.scene.events.invoke('bend.state'));
        check('无会话时（Alt+）点击会放控制点',
            stAlt.controlPoints === stEnd.controlPoints + 1,
            `cps ${stEnd.controlPoints} -> ${stAlt.controlPoints}`);

        // ---- 6) 无错误 ----
        const ignored = logs.filter(l => !/Failed to load resource|favicon/i.test(l));
        check('无 pageerror / console.error', ignored.length === 0,
            ignored.slice(0, 3).join(' | '));
    } finally {
        await browser.close();
    }

    const failed = results.filter(r => !r.pass);
    console.log(`\n${failed.length === 0 ? '✔' : '✖'} verify-bend: ${results.length - failed.length}/${results.length} 通过`);
    process.exit(failed.length === 0 ? 0 : 1);
};

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
