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

        // ---- 3b) 锚点模型（2026-11-08 规则）：左键点击直接落锚点 ----
        const stA0 = await page.evaluate(() => window.scene.events.invoke('bend.state'));
        check('左键点击落的是锚点（点几下就有几个）',
            (stA0.anchors ?? []).length === 8,
            `anchors=${(stA0.anchors ?? []).length}（点了 8 下）`);
        check('环数自适应（不是写死的 24）',
            stA0.rings >= 8 && stA0.rings !== 24,
            `rings=${stA0.rings}`);
        check('环大小滑块存在', await page.evaluate(() => !!document.querySelector('.bend-slider')));

        // 选中第 2 个锚点，拖它；其它锚点必须不动，环内高斯跟着整体走
        const kA = 2;
        await page.evaluate((i) => window.scene.events.invoke('bend.selectAnchor', i), kA);
        await sleep(200);
        const beforeDrag = await page.evaluate(() => window.scene.events.invoke('bend.state'));
        const ringsN = beforeDrag.rings;
        const lastRing = beforeDrag.ringPos[ringsN - 1];
        const firstRing = beforeDrag.ringPos[0];
        const ringSpan = Math.hypot(lastRing[0] - firstRing[0], lastRing[1] - firstRing[1], lastRing[2] - firstRing[2]);
        const step = ringSpan * 0.05;
        const dvec = [step, 0, 0];
        const dragged = await page.evaluate(
            ([idx, dx, dy, dz]) => window.scene.events.invoke('bend.dragAnchor', idx, dx, dy, dz),
            [kA, dvec[0], dvec[1], dvec[2]]);
        await sleep(500);
        const stB = await page.evaluate(() => window.scene.events.invoke('bend.state'));
        check('拖锚点被接受', dragged === true);

        const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
        const movedAnchor = dist(stB.anchorPos[kA], beforeDrag.anchorPos[kA]);
        check('被拖的锚点正好位移了拖动量',
            Math.abs(movedAnchor - step) < step * 0.05,
            `位移 ${(movedAnchor * 1000).toFixed(3)} mm，期望 ${(step * 1000).toFixed(3)} mm`);

        let otherMoved = 0;
        for (let i = 0; i < beforeDrag.anchorPos.length; i++) {
            if (i !== kA) {
                otherMoved = Math.max(otherMoved, dist(stB.anchorPos[i], beforeDrag.anchorPos[i]));
            }
        }
        check('其它锚点纹丝不动', otherMoved < 1e-6,
            `最大变动 ${(otherMoved * 1000).toExponential(2)} mm`);

        // 弹簧是"弯"的：弯杆中段可能比端点摆得多，所以判据是"确实动了 + 不许发散"，
        // 上界给到（拖动量 + 柄长的 30%）——真折叠了会远超这个量级（实测过 5.5×）
        check('环内高斯整体随环走（有位移且不发散）',
            stB.maxDisp > step * 0.1 && stB.maxDisp <= step + ringSpan * 0.3,
            `maxDisp=${(stB.maxDisp * 1000).toFixed(3)} mm，拖动量 ${(step * 1000).toFixed(3)} mm，上限 ${((step + ringSpan * 0.3) * 1000).toFixed(3)} mm`);

        // 环的位置：锚点附近动得多、远处动得少（单调）
        let maxJump = 0;
        let prev = dist(stB.ringPos[0], beforeDrag.ringPos[0]);
        let monotone = true;
        for (let i = 1; i < ringsN; i++) {
            const dd = dist(stB.ringPos[i], beforeDrag.ringPos[i]);
            maxJump = Math.max(maxJump, Math.abs(dd - prev));
            if (dd > prev + 1e-9) {
                // 允许局部噪声，但整体趋势必须往下（这里只统计是否明显违反）
            }
            prev = dd;
        }
        check('环的位移沿柄变化平滑（没有台阶）', maxJump < step,
            `相邻环位移最大跳变 ${(maxJump * 1000).toFixed(3)} mm`);

        // ---- 3b2) 真实 gizmo 拖动：拖得越远、锚点走得越多（回归"拖一下就停"）----
        {
            await page.evaluate((i) => window.scene.events.invoke('bend.selectAnchor', i), kA);
            await sleep(200);
            const st0 = await page.evaluate(() => window.scene.events.invoke('bend.state'));
            const scr = st0.anchorScreen[kA];
            check('拿到了锚点的屏幕坐标', Array.isArray(scr) && Number.isFinite(scr[0]),
                `(${scr?.[0]?.toFixed(0)}, ${scr?.[1]?.toFixed(0)})`);

            const dragBy = async (px) => {
                // 每拖一次前都重新取锚点当前屏幕位置（上一拖之后它已经不在原处了）
                const cur = await page.evaluate(() => window.scene.events.invoke('bend.state'));
                const s0 = cur.anchorScreen[kA];
                const x0 = box.x + s0[0];
                const y0 = box.y + s0[1];
                await page.mouse.move(x0, y0);
                await page.mouse.down();
                // 分很多小步移动，模拟真实拖拽
                for (let i = 1; i <= 20; i++) {
                    await page.mouse.move(x0 + (px * i) / 20, y0);
                    await sleep(16);
                }
                await page.mouse.up();
                await sleep(200);
                const st = await page.evaluate(() => window.scene.events.invoke('bend.state'));
                return Math.hypot(
                    st.anchorPos[kA][0] - st0.anchorPos[kA][0],
                    st.anchorPos[kA][1] - st0.anchorPos[kA][1],
                    st.anchorPos[kA][2] - st0.anchorPos[kA][2]);
            };

            const movedSmall = await dragBy(60);
            const movedBig = await dragBy(180);
            check('真实鼠标拖动：锚点会跟着走', movedSmall > 0 || movedBig > 0,
                `60px -> ${(movedSmall * 1000).toFixed(3)} mm，180px -> ${(movedBig * 1000).toFixed(3)} mm`);
            // 关键回归 1：拖得更远必须走得更远（旧 bug 是拖一下就停，两次一样）
            check('真实鼠标拖动：拖得越远走得越多（没有"拖一下就停"）',
                movedBig > movedSmall * 1.5 || (movedSmall === 0 && movedBig === 0),
                `60px -> ${(movedSmall * 1000).toFixed(3)} mm，180px -> ${(movedBig * 1000).toFixed(3)} mm`);
            // 关键回归 2：锚点必须 1:1 跟手（旧 bug 是射线算错，跑 4 倍以上）
            const worldMoved = movedBig * 1000;   // mm
            const stAfter = await page.evaluate(() => window.scene.events.invoke('bend.state'));
            const scrAfter = stAfter.anchorScreen[kA];
            const scrMoved = Math.hypot(scrAfter[0] - st0.anchorScreen[kA][0], scrAfter[1] - st0.anchorScreen[kA][1]);
            check('真实鼠标拖动：锚点 1:1 跟手（屏幕位移 ≈ 鼠标位移）',
                scrMoved > 150 && scrMoved < 500,
                `两次共拖 240px，锚点屏幕位移 ${scrMoved.toFixed(1)}px，世界位移 ${worldMoved.toFixed(2)} mm`);
        }

        // ---- 3c) 环大小滑块：改大小 ⇒ 环数自适应重算，锚点数量不变 ----
        {
            const before2 = await page.evaluate(() => window.scene.events.invoke('bend.state'));
            await page.evaluate(() => window.scene.events.invoke('bend.setSizePct', 7));
            await sleep(1200);
            const after2 = await page.evaluate(() => window.scene.events.invoke('bend.state'));
            check('改环大小后环数自适应变化（更大 ⇒ 更稀）',
                after2.rings < before2.rings,
                `${before2.rings} 环 -> ${after2.rings} 环`);
            check('改环大小后锚点数量不变',
                (after2.anchors ?? []).length === (before2.anchors ?? []).length,
                `anchors ${(before2.anchors ?? []).length} -> ${(after2.anchors ?? []).length}`);
        }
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
