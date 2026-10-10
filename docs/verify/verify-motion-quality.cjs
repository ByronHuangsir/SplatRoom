// Interaction-time degradation: while the camera moves the viewport renders at a lower resolution,
// and the moment it settles the full-resolution target comes back — exactly, and without touching any
// user setting.
//
// What is asserted (all read from the live app):
//   1. settled: no override, full resolution
//   2. moving:   render scale drops below 1 and the render target actually shrinks
//   3. moving:   `view.bands` (the user-facing setting that feeds preferences, the .ssproj and the
//                export dialog) is UNCHANGED — the degradation is transient by construction and must
//                never leak into saved state (see docs/perf/P0-3-交互期降级-前置侦察.md §1/§5.1)
//   4. settled again: the override is cleared and the render target returns to full size
//   5. the escape hatch `window.__SPLATROOM_MOTION_QUALITY__ = false` disables it entirely
//
// The rotation uses `cam.elevation`: this fork's Camera has no `elev` property, and passing
// `undefined` there makes the elevation (and therefore the whole camera matrix) NaN — that bug in
// docs/probes/sortrate.cjs made a "rotating" measurement run against a camera that was not rendering.
//
// usage: node docs/verify/verify-motion-quality.cjs "<url>" [model]
const puppeteer = require('puppeteer-core');
const { decodePng } = require('./lib/png.cjs');

const { BROWSER_PATH: EDGE , launchPatched: _launchPatched } = require('./lib/browser.cjs');
const URL = process.argv[2] || 'http://localhost:3621/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Coverage of the lit content over the FULL canvas. Guards the blit: the final pass copies the
// offscreen main target onto the backbuffer, and it used to be a 1:1 `texelFetch` copy, which is only
// correct while the two are the same size. The moment the degradation shrinks the target, a 1:1 copy
// leaves the picture in the bottom-left with the rest of the frame reading out-of-range texels —
// reported by the user on 2026-09-21 as "移动、缩放时画面会收缩到左下角，在上部、右部产生黑色空间".
// Measured with the old copy: degraded lit 31.4% vs settled 76.3%, top-right quadrant 40.2% vs 92.7%.
const canvasCoverage = async (page) => {
    const clip = await page.evaluate(() => {
        const c = document.querySelector('canvas').getBoundingClientRect();
        return {
            x: Math.round(c.x),
            y: Math.round(c.y),
            width: Math.max(1, Math.round(c.width)),
            height: Math.max(1, Math.round(c.height))
        };
    });
    const png = await page.screenshot({ type: 'png', clip });
    const img = decodePng(Buffer.from(png));
    let lit = 0;
    let maxX = -1;
    let minY = img.height;
    for (let y = 0; y < img.height; y++) {
        for (let x = 0; x < img.width; x++) {
            const i = (y * img.width + x) * img.channels;
            if (Math.max(img.data[i], img.data[i + 1], img.data[i + 2]) > 60) {
                lit++;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
            }
        }
    }
    return {
        size: `${img.width}x${img.height}`,
        litPercent: +((lit / (img.width * img.height)) * 100).toFixed(1),
        rightMarginPx: maxX < 0 ? img.width : img.width - 1 - maxX,
        topMarginPx: minY >= img.height ? img.height : minY
    };
};


(async () => {
    const browser = await _launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    const errors = [];
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    page.on('pageerror', (e) => errors.push('pageerror: ' + String(e).slice(0, 200)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });

    await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
    await sleep(1500);

    await page.evaluate(async (m) => {
        const buf = await (await fetch('./' + m)).arrayBuffer();
        window.__loadErr = null;
        window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }])
            .catch((e) => { window.__loadErr = String(e).slice(0, 200); });
    }, MODEL);

    for (let i = 0; i < 60; i++) {
        await sleep(1000);
        const st = await page.evaluate(() => ({
            n: window.scene.getElementsByType('splat').length,
            err: window.__loadErr
        }));
        if (st.n > 0) break;
        if (st.err) throw new Error(st.err);
    }
    await sleep(3000);

    const state = () => page.evaluate(() => {        const scene = window.scene;
        const cam = scene.camera;
        return {
            engaged: scene.motionQuality.engaged,
            level: scene.motionQuality.level,
            renderScale: scene.motionQuality.renderScale,
            moving: scene.cameraMotion.moving,
            override: cam.targetSizeOverride ? `${cam.targetSizeOverride.width}x${cam.targetSizeOverride.height}` : null,
            mainTarget: cam.mainTarget ? `${cam.mainTarget.width}x${cam.mainTarget.height}` : null,
            fullTarget: `${scene.targetSize.width}x${scene.targetSize.height}`,
            viewBands: scene.events.invoke('view.bands'),
            // v2 第二杠杆：策略值 + 引擎侧实际生效值（unified 通路的贡献剔除）
            contribution: scene.motionQuality.minContribution,
            engineMinContribution: scene.app.scene.gsplat.minContribution
        };
    });

    // Rotate the camera for `ms`. `scene.forceRender` is set every iteration because this app renders
    // on demand and a *programmatic* `setAzimElev` does not mark the scene dirty (there is no pointer
    // input behind it) — without the forced frame a synthetic drag renders almost nothing, and the
    // per-frame work under test (motion tracking, the sorter gate, the settle sort) never runs.
    // Measured the hard way: `onPreRender` was called 0 times in the 1.5 s after such a drag, which
    // made the settle-sort check report 0 dispatches for the wrong reason.
    const rotate = (ms) => page.evaluate(async (duration) => {
        const cam = window.scene.camera;
        const scene = window.scene;
        const t0 = performance.now();
        let stop = false;
        const loop = () => {
            scene.forceRender = true;
            if (!stop) requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
        while (performance.now() - t0 < duration) {
            cam.setAzimElev(cam.azim + 1.5, cam.elevation, 0);
            await new Promise((r) => setTimeout(r, 16));
        }
        stop = true;
    }, ms);

    const checks = [];
    const check = (name, pass, detail) => checks.push({ name, pass, detail });

    try {
        // force engagement: a 2000-point model is far too fast to engage on its own, and this suite is
        // about the mechanism, not about the threshold (which verify-motion-quality-policy.mts covers)
        await page.evaluate(() => {
            window.scene.motionQuality.enabled = true;
            window.scene.motionQuality.forceEngaged = true;
        });
        await sleep(600);

        const settledBefore = await state();
        check('settled: renders at full resolution',
            settledBefore.engaged === false && settledBefore.override === null &&
            settledBefore.renderScale === 1 && settledBefore.mainTarget === settledBefore.fullTarget,
            `engaged=${settledBefore.engaged} scale=${settledBefore.renderScale} target=${settledBefore.mainTarget} full=${settledBefore.fullTarget}`);

        // rotate in the background while sampling
        const rotating = rotate(1200);
        await sleep(500);
        const movingState = await state();
        const bandsDuring = movingState.viewBands;
        await rotating;
        await sleep(150);

        check('moving: render scale drops below 1',
            movingState.moving === true && movingState.engaged === true && movingState.renderScale < 1,
            `moving=${movingState.moving} engaged=${movingState.engaged} scale=${movingState.renderScale} level=${movingState.level}`);

        check('moving: the render target actually shrinks',
            movingState.override !== null && parseInt(movingState.override, 10) < parseInt(movingState.fullTarget, 10),
            `override=${movingState.override} full=${movingState.fullTarget} mainTarget=${movingState.mainTarget}`);

        check('moving: the user setting view.bands is untouched',
            bandsDuring === settledBefore.viewBands,
            `view.bands ${settledBefore.viewBands} -> ${bandsDuring}`);

        // wait past the settle window (CameraMotion.settleMs = 200)
        await sleep(900);
        const settledAfter = await state();
        check('settled again: full resolution is restored exactly',
            settledAfter.moving === false && settledAfter.engaged === false &&
            settledAfter.override === null && settledAfter.mainTarget === settledAfter.fullTarget,
            `moving=${settledAfter.moving} engaged=${settledAfter.engaged} override=${settledAfter.override} target=${settledAfter.mainTarget}`);

        check('the document/view bands are still the user value after a full cycle',
            settledAfter.viewBands === settledBefore.viewBands,
            `view.bands ${settledBefore.viewBands} -> ${settledAfter.viewBands}`);

        // escape hatch
        await page.evaluate(() => { window.__SPLATROOM_MOTION_QUALITY__ = false; });
        await rotate(700);
        await sleep(200);
        const disabled = await state();
        check('window.__SPLATROOM_MOTION_QUALITY__ = false disables it while rotating',
            disabled.engaged === false && disabled.override === null,
            `engaged=${disabled.engaged} override=${disabled.override} moving=${disabled.moving}`);

        // ---- v2 second lever: adaptive contribution cull (engine scene.gsplat.minContribution) ----
        // The test model is tier A on a high-class device, whose policy ceiling is the base (lever
        // off, keeps today's behaviour) — so the ceiling is raised explicitly here to exercise the
        // mechanism. forceMovingGpuMs makes the controller see an over-budget moving frame without
        // needing a heavy model (same convention as forceEngaged). The ceiling 96 is reached by the
        // geometric ramp (3 -> 6 -> 12 -> 24 -> 48 -> 96) within ~250 ms of over-budget motion.
        await page.evaluate(() => {
            delete window.__SPLATROOM_MOTION_QUALITY__;
            window.scene.motionQuality.enabled = true;
            window.scene.motionQuality.forceEngaged = true;
            window.scene.motionQuality.contributionCeiling = 96;
            window.scene.motionQuality.forceMovingGpuMs = 50;      // > budgetMs (33)
        });
        await sleep(300);
        const settledC = await state();
        check('contribution: settled frames keep the engine default (3)',
            settledC.engaged === false && settledC.engineMinContribution === 3 && settledC.contribution === 3,
            `engaged=${settledC.engaged} engine=${settledC.engineMinContribution} policy=${settledC.contribution}`);

        const spinC = rotate(1500);
        await sleep(800);
        const movingC = await state();
        await spinC;
        check('contribution: an over-budget drag raises the engine minContribution above 3',
            movingC.moving === true && movingC.engaged === true && movingC.engineMinContribution > 3 && movingC.engineMinContribution <= 96,
            `moving=${movingC.moving} engine=${movingC.engineMinContribution} policy=${movingC.contribution}`);

        await sleep(900);                                        // past the settle window
        const settledC2 = await state();
        check('contribution: settling restores the engine default exactly',
            settledC2.moving === false && settledC2.engineMinContribution === 3 && settledC2.contribution === 3,
            `moving=${settledC2.moving} engine=${settledC2.engineMinContribution} policy=${settledC2.contribution}`);

        // the contribution lever has its OWN escape hatch, independent of the resolution ladder
        await page.evaluate(() => { window.__SPLATROOM_MOTION_CONTRIBUTION__ = false; });
        const spinD = rotate(1200);
        await sleep(600);
        const movingD = await state();
        await spinD;
        check('window.__SPLATROOM_MOTION_CONTRIBUTION__ = false pins the engine value at 3 while the ladder still works',
            movingD.engaged === true && movingD.engineMinContribution === 3 && movingD.renderScale < 1,
            `engaged=${movingD.engaged} engine=${movingD.engineMinContribution} scale=${movingD.renderScale}`);
        await page.evaluate(() => {
            delete window.__SPLATROOM_MOTION_CONTRIBUTION__;
            window.scene.motionQuality.forceMovingGpuMs = null;
        });
        await sleep(400);

        // ---- 判据必须看运动帧，不能只看静止帧（2026-10-09 用户报"飞行模式右键拖拽顿挫"）----
        //
        // 这条钉的是**接线**：`scene.ts` 必须把 `gpuFrameTiming.movingSpanPeak` 交给
        // `motionQuality.update()`，否则"静止帧便宜、运动帧超预算"这种组合永远不会降级。
        // 复现方式：`forceMovingGpuMs` 把运动帧报成 60ms（预算 33ms 的 1.8 倍），
        // 而**真实的**静止帧保持在这个模型自己的水平（本模型约 1.5ms，远低于 60ms 闸门）。
        // 修复前实测 `autoEngaged=false / engaged=false / override=null`（控制器明知超预算却不动），
        // 修复后应当武装并真的把渲染目标降下来。
        await page.evaluate(() => {
            const mq = window.scene.motionQuality;
            mq.enabled = true;
            mq.forceEngaged = null;          // let the REAL verdict decide
            mq.contributionCeiling = 3;      // isolate the resolution ladder
            mq.forceMovingGpuMs = 60;        // 1.8x budgetMs, and well under engageGpuMs (60)
            mq.reset();
        });
        await sleep(1200);
        // 没有 GPU timestamp query 的后端（实测 headless WebGL2）上，判据的"样本分支"按设计不生效，
        // 会退回 `numSplats >= minSplatsWithoutTiming` 这条兜底 —— 那才是这里该断言的东西，
        // 而不是把"没有样本"当成判据失效（同 verify-sort-cadence 对 unified-only 段的处理约定）。
        const timingSupported = await page.evaluate(() => window.scene.gpuFrameTiming.supported);
        const settledGate = await state();

        const spinGate = rotate(1600);
        await sleep(700);
        const movingGate = await state();
        await spinGate;

        if (timingSupported) {
            check('moving-frame gate: settled frames alone do not arm it (the real settled span is cheap)',
                settledGate.engaged === false && settledGate.engineMinContribution === 3,
                `settledPeak=${await page.evaluate(() => window.scene.gpuFrameTiming.settledSpanPeak)} ` +
                `engageGpuMs=${await page.evaluate(() => window.scene.motionQuality.engageGpuMs)} engaged=${settledGate.engaged}`);

            check('moving-frame gate: an over-budget MOVING frame arms degradation even when the settled frame is cheap',
                movingGate.moving === true && movingGate.engaged === true && movingGate.override !== null &&
                parseInt(movingGate.override, 10) < parseInt(movingGate.fullTarget, 10),
                `moving=${movingGate.moving} engaged=${movingGate.engaged} override=${movingGate.override} full=${movingGate.fullTarget} ` +
                `(moving reported ${await page.evaluate(() => window.scene.motionQuality.forceMovingGpuMs)}ms vs budget ` +
                `${await page.evaluate(() => window.scene.motionQuality.budgetMs)}ms)`);

            await sleep(900);
            const gateRestored = await state();
            check('moving-frame gate: settling still restores full resolution exactly',
                gateRestored.moving === false && gateRestored.override === null &&
                gateRestored.mainTarget === gateRestored.fullTarget,
                `override=${gateRestored.override} target=${gateRestored.mainTarget} full=${gateRestored.fullTarget}`);
        } else {
            const numSplats = await page.evaluate(() => window.scene.getElementsByType('splat')[0]?.asset?.resource?.numSplats ?? null);
            const minSplats = await page.evaluate(() => window.scene.motionQuality.minSplatsWithoutTiming);
            const naChecks = {
                na: true,
                name: 'moving-frame gate: N/A without GPU timestamp queries — the splat-count fallback applies instead',
                detail: `GpuFrameTiming.supported = false ⇒ neither a settled nor a moving GPU span exists, so the gate's ` +
                    `sample branch is inactive by design; engagement falls back to numSplats(${numSplats}) >= ${minSplats} ` +
                    `⇒ autoEngaged=${movingGate.engaged === false ? 'false (correct for this small model)' : 'true'}. ` +
                    `The sample-based gate itself is covered on the WebGPU run.`,
                pass: movingGate.engaged === false
            };
            check(naChecks.name, naChecks.pass, naChecks.detail);
            checks[checks.length - 1].na = true;
        }

        // ⚠️ 2026-10-10：判据用的统计量必须**抗离群点**。实测真实扫描件（5M 点）：导入/首帧那种
        // 一次性卡顿会让"运动帧窗口最大值"读到 **406.9ms**，而稳态运动帧只有 1~2.6ms ——
        // 取 max 时这个离群值会赖在 30 帧窗口里，把降级**一直武装着**：之后任何一次相机移动都会
        // 启动贡献剔除阶梯（tier B 上限 1500，每 50ms ×2），而那个阶梯在扫描件上是悬崖
        // （同模型实测 mc 3→30→300→1500 时覆盖率 39.1%→33.1%→3.8%→0%），表现就是
        // 用户报的"转到顶视图时后面的高斯切入"。现在取 p80。
        const outlierRobust = await page.evaluate(() => {
            const gft = window.scene.gpuFrameTiming;
            const busy = window.scene.motionQuality.contested ?? null;
            void busy;
            const saved = gft._movingRecent.slice();
            gft._movingRecent.length = 0;
            for (let i = 0; i < 29; i++) gft._movingRecent.push(2.5);
            gft._movingRecent.push(406.9);              // 一个一次性卡顿
            const peakWithOutlier = gft.movingSpanPeak;
            gft._movingRecent.length = 0;
            for (let i = 0; i < 30; i++) gft._movingRecent.push(60);   // 真的一直很慢
            const peakWhenTrulySlow = gft.movingSpanPeak;
            gft._movingRecent.length = 0;
            for (const v of saved) gft._movingRecent.push(v);
            return { peakWithOutlier, peakWhenTrulySlow, budget: window.scene.motionQuality.budgetMs, factor: window.scene.motionQuality.movingEngageFactor };
        });
        check('the moving-frame verdict ignores a one-off stall but still sees a genuinely slow scene',
            outlierRobust.peakWithOutlier !== null && outlierRobust.peakWhenTrulySlow !== null &&
            outlierRobust.peakWithOutlier < outlierRobust.budget * outlierRobust.factor &&
            outlierRobust.peakWhenTrulySlow > outlierRobust.budget * outlierRobust.factor,
            `one 406.9ms stall among 29 fast frames -> ${outlierRobust.peakWithOutlier}ms (arming needs > ` +
            `${(outlierRobust.budget * outlierRobust.factor).toFixed(1)}ms) ; 30 x 60ms -> ${outlierRobust.peakWhenTrulySlow}ms`);

        await page.evaluate(() => {
            window.scene.motionQuality.forceMovingGpuMs = null;
            window.scene.motionQuality.reset();
        });
        await sleep(500);

        // ---- sorter gate + settle-time clean frame ----
        // The degradation must not disturb the P0-2 gate, and the frame that settles must issue a final
        // sort so the resting image uses the final pose.
        //
        // Measured through the gate's own bookkeeping rather than `worker.postMessage` counts: on a
        // 2000-point fixture the engine's sort path never engages the worker at all, so post counts are
        // legitimately 0 here (the post-level evidence lives in
        // docs/probes/settle-20m.cjs / docs/perf/交互期降级-实现与实测.md, measured on the 20M fixture
        // where a drag really does post ~1.2×/s). What is fixture-independent is how often the throttle
        // lets a dispatch opportunity through, and whether a settle sort is left owed.
        const gateState = () => page.evaluate(() => {
            const splat = window.scene.getElementsByType('splat').slice(-1)[0];
            return {
                lastDispatch: splat._sortLastDispatch,
                pending: splat.sortSettlePending
            };
        });

        // degradation ON for this part: the point is that it does not disturb the sorter gate.
        // 同时显式关掉**运动期不透明路径**：这条路径会（按设计）把运动期的排序全部停掉，
        // 而本套件下面几条正是要验证"运动期仍在派发排序"。那条路径有自己的套件
        // `verify-motion-opaque.cjs`；不关掉的话这里会以 0 次派发整片假红（实测 2026-09-21）。
        await page.evaluate(() => {
            window.__SPLATROOM_MOTION_OPAQUE__ = false;
            delete window.__SPLATROOM_MOTION_QUALITY__;
            window.scene.motionQuality.enabled = true;
            window.scene.motionQuality.forceEngaged = true;
        });
        await sleep(300);

        // 通路自适应（2026-09-30，unified 转默认后补）：主线（per-instance + worker 排序）才有
        // `instance.sorter`；unified 通路（引擎 GPU 同帧排序）没有这个对象 —— 排序与绘制同帧发生，
        // "顺序冻结/派发洪泛/停手补帧"三条对主线存在的风险在 unified 下结构性不存在，
        // 改为验证"拖拽期间真的在出帧"（app.frame 计数）。
        const mainlineSorter = await page.evaluate(() => {
            const splat = window.scene.getElementsByType('splat').slice(-1)[0];
            return !!(splat && splat.entity && splat.entity.gsplat && splat.entity.gsplat.instance && splat.entity.gsplat.instance.sorter);
        });

        if (mainlineSorter) {
            // Count real worker posts, not just dispatch opportunities. The check exists because the
            // dispatch path was found **permanently dead** (2026-09-21): it gated on `ws._sortInFlight`,
            // a field that does not exist in this engine, so after the first dispatch every later request
            // was written to a `_pendingCamera` branch and never sent (measured: 2 calls, 0 posts). The
            // user-visible symptom was exactly the reported one — during a fast rotation the order stayed
            // frozen, so back-facing splats drew in front.
            await page.evaluate(() => {
                const splat = window.scene.getElementsByType('splat').slice(-1)[0];
                const ws = splat.entity.gsplat.instance.sorter;
                if (ws && ws.worker && !ws.worker.__counted) {
                    const real = ws.worker.postMessage.bind(ws.worker);
                    ws.worker.__posts = 0;
                    ws.worker.postMessage = (msg, ...rest) => {
                        ws.worker.__posts++;
                        return real(msg, ...rest);
                    };
                    ws.worker.__counted = true;
                }
            });
            const posts = () => page.evaluate(() => {
                const splat = window.scene.getElementsByType('splat').slice(-1)[0];
                const ws = splat && splat.entity.gsplat.instance.sorter;
                return ws && ws.worker ? ws.worker.__posts : null;
            });
            const postsBefore = await posts();
            await rotate(2500);
            const postsAfter = await posts();
            const postsDuring = postsAfter - postsBefore;

            check('a fast drag keeps issuing sorts (the order is not frozen)',
                postsBefore !== null && postsDuring >= 2,
                `worker posts during a 2.5 s drag = ${postsDuring} (must be > 0; a dead dispatch path reports 0)`);
            check('sorts during a drag stay bounded (no request flood)',
                postsDuring <= 80,
                `worker posts during a 2.5 s drag = ${postsDuring} (floor is 200 ms plus the 2.5 deg motion gate)`);

            // the settle sort must be consumed, not left owed (this is the deadlock guard: the armed frame
            // only happens if something keeps rendering)
            let owed = null;
            for (let i = 0; i < 12; i++) {
                await sleep(100);
                owed = await gateState();
                if (!owed.pending) {
                    break;
                }
            }
            check('the settle sort is issued, not left pending',
                owed !== null && owed.pending === false,
                `sortSettlePending after the drag = ${owed ? owed.pending : 'null'}`);
        } else {
            const framesBefore = await page.evaluate(() => window.scene.app.frame);
            await rotate(2500);
            const framesAfter = await page.evaluate(() => window.scene.app.frame);
            const framesDuring = framesAfter - framesBefore;
            check('unified: a fast drag keeps rendering frames (same-frame GPU sort runs per frame)',
                framesDuring >= 30,
                `app frames during a 2.5 s drag = ${framesDuring} (unified sorts with the draw, no worker posts to count)`);
        }

        // ---- the degraded frame must still cover the whole canvas ----
        // A 1:1 blit regression is invisible to every other check here (the render target *is*
        // smaller, the state is correct, the restore works) yet ruins the picture on screen.
        const settledCoverage = await canvasCoverage(page);
        const spin = rotate(1500);
        await sleep(700);                                   // degraded and rendering
        const degradedCoverage = await canvasCoverage(page);
        const degradedState = await state();
        await spin;
        check('while degraded the image still fills the canvas (no black corner)',
            degradedState.engaged === true &&
            degradedCoverage.rightMarginPx <= 16 && degradedCoverage.topMarginPx <= 16 &&
            degradedCoverage.litPercent >= settledCoverage.litPercent * 0.6,
            `degraded ${degradedCoverage.size} margins right/top = ${degradedCoverage.rightMarginPx}/${degradedCoverage.topMarginPx} px, ` +
            `lit ${degradedCoverage.litPercent}% (settled ${settledCoverage.litPercent}%, engaged=${degradedState.engaged}, scale=${degradedState.renderScale})`);

        await page.evaluate(() => {
            delete window.__SPLATROOM_MOTION_QUALITY__;
            delete window.__SPLATROOM_MOTION_OPAQUE__;
            window.scene.motionQuality.forceEngaged = null;
        });
    } catch (e) {
        check('suite ran without throwing', false, String(e).slice(0, 200));
    }

    console.log(JSON.stringify({ checks, failed: checks.filter((c) => !c.pass).length, errors: errors.slice(0, 5) }, null, 1));
    await browser.close();
    process.exit(0);
})().catch((e) => {
    console.log(JSON.stringify({ fatal: String(e).slice(0, 400) }));
    process.exit(1);
});
