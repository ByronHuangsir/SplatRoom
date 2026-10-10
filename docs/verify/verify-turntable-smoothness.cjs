// Verify the turntable export advances the camera EVENLY — in both modes.
//
// Why this suite exists (2026-10-09): the user reported that an exported 环视 (look) turntable video
// "一卡一卡" (stutters). The file itself was fine — 720 frames, 30 fps, no dropped or duplicated
// frames — but the *content* advanced unevenly: decoding it showed the frame-to-frame motion
// alternating between ~19 and ~10.5 (a 4–11 frame quasi-period) where a constant-speed turntable
// must be constant.
//
// 根因：look 模式用 `adjustHeading()` 驱动相机，而它走 `setAzimElev(newAzim, elev)` 的**默认阻尼
// tween**（`focalPointTween` 也阻尼）。`TweenValue.update(dt)` 按**真实帧时间**推进 ⇒ 每帧转过的
// 角度变成"这一帧渲染花了多久"的函数；而导出每 `SORT_INTERVAL` 帧才重排一次、帧时间天然一快一慢
// ⇒ 旋转忽快忽慢。环绕（orbit）模式本来就没事：它用 `setAzimElev(azim, elev, 0)`（阻尼 0 = 立即生效）。
// 修法：look 模式改用 `setLookHeading()`（绝对方位角 + 阻尼 0），与 orbit 语义对齐。
//
// 本套件在**导出进行中**逐帧采样"相机真正使用的方位角"（`azimElevTween.value`，不是 `.target` ——
// 后者是命令值，恒等于理想步长，测不出这个问题），断言步长恒定。
//
// usage: node docs/verify/verify-turntable-smoothness.cjs "<url>" [model]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched: _launchPatched } = require('./lib/browser.cjs');

const URL = process.argv[2] || 'http://localhost:3621/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const SPEED = 180;          // deg/s => 2 s per turn
const FPS = 30;             // => 60 frames
const W = 320, H = 180;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const runMode = (page, mode) => page.evaluate(async (opts) => {
    const scene = window.scene;
    const cam = scene.camera;
    const events = scene.events;
    const samples = [];
    const origCopy = scene.dataProcessor.copyRt.bind(scene.dataProcessor);
    scene.dataProcessor.copyRt = (...a) => {
        samples.push({
            rendered: cam.azimElevTween.value.azim,   // what the camera actually used
            commanded: cam.azimElevTween.target.azim, // what it was asked for
            hasLookPos: !!cam.lookCameraPos,
            pos: [cam.position.x, cam.position.y, cam.position.z]
        });
        return origCopy(...a);
    };
    events.fire('camera.setAutoRotateSpeed', opts.speed);
    await new Promise(r => setTimeout(r, 900));
    events.fire('camera.reset');
    await new Promise(r => setTimeout(r, 2200));
    samples.length = 0;
    const captured = {};
    const mockDir = {
        getFileHandle: async (name) => ({
            createWritable: async () => ({
                write: async () => { },
                close: async () => { captured[name] = true; }
            })
        })
    };
    let error = null;
    try {
        await events.invoke('render.turntableVideo', {
            frameRate: opts.fps, width: opts.w, height: opts.h,
            bitrate: 1000000, format: 'png', codec: 'h264', mode: opts.mode
        }, undefined, mockDir);
    } catch (e) { error = String(e).slice(0, 200); }
    scene.dataProcessor.copyRt = origCopy;
    return { error, frames: Object.keys(captured).length, samples };
}, { mode, speed: SPEED, fps: FPS, w: W, h: H });

(async () => {
    const browser = await _launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    const errors = [];
    const checks = [];
    const check = (name, pass, detail) => checks.push({ name, pass: !!pass, detail });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });
        page.on('pageerror', e => errors.push('pageerror: ' + String(e).slice(0, 160)));

        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
        await page.waitForFunction('!!window.scene', { timeout: 90000 });
        await sleep(1500);
        const missing = await page.evaluate(async (m) => {
            const r = await fetch('./' + m, { method: 'HEAD' }).catch(() => null);
            return !r || !r.ok;
        }, MODEL);
        if (missing) {
            console.log(JSON.stringify({ skipped: true, reason: `model not in dist (${MODEL})`, checks: [], failed: 0, errors }, null, 2));
            return;
        }
        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 180000 });
        await sleep(5000);

        const backend = await page.evaluate(() => (window.scene.graphicsDevice.isWebGPU ? 'webgpu' : 'webgl2'));
        const totalFrames = Math.round(360 / SPEED * FPS);
        const ideal = 360 / totalFrames;
        const results = {};

        for (const mode of ['look', 'orbit']) {
            const r = await runMode(page, mode);
            // ⚠️ 采样点是 copyRt，而**空帧守卫重出时会再 copyRt 一次**（见 render.ts 的
            // readFrameWithBlankGuard），于是会有若干"角度没变"的重复样本。它们不代表相机在一次
            // 导出帧里转了 0°，只是同一帧被读了两次 ⇒ 这里只统计**真正推进**的步长。
            const steps = [];
            let duplicateSamples = 0;
            for (let i = 1; i < r.samples.length; i++) {
                let d = r.samples[i].rendered - r.samples[i - 1].rendered;
                while (d > 180) d -= 360;
                while (d < -180) d += 360;
                if (Math.abs(d) < 1e-9) { duplicateSamples++; continue; }
                steps.push(d);
            }
            const abs = steps.map(Math.abs);
            const mean = abs.length ? abs.reduce((a, b) => a + b, 0) / abs.length : 0;
            const sd = abs.length ? Math.sqrt(abs.reduce((s, v) => s + (v - mean) ** 2, 0) / abs.length) : 0;
            const posSpread = r.samples.length ? Math.max(...r.samples.map(s => {
                const dx = s.pos[0] - r.samples[0].pos[0], dy = s.pos[1] - r.samples[0].pos[1], dz = s.pos[2] - r.samples[0].pos[2];
                return Math.sqrt(dx * dx + dy * dy + dz * dz);
            })) : 0;
            results[mode] = {
                frames: r.frames, samples: r.samples.length, duplicateSamples, error: r.error,
                idealStep: +ideal.toFixed(6),
                stepMean: +mean.toFixed(6), stepMin: +Math.min(...abs).toFixed(6), stepMax: +Math.max(...abs).toFixed(6),
                stepStdDev: +sd.toFixed(8),
                stepsCount: steps.length,
                totalRotation: +steps.reduce((a, b) => a + b, 0).toFixed(4),
                cameraPositionSpread: +posSpread.toFixed(6),
                lookPosHeldEveryFrame: r.samples.every(s => s.hasLookPos),
                first8Steps: steps.slice(0, 8).map(v => +v.toFixed(4))
            };
            await sleep(600);
        }

        const look = results.look;
        const orbit = results.orbit;

        check('look mode: the export writes a frame per step',
            look.error === null && look.frames === totalFrames,
            `${look.frames} frames (expected ${totalFrames}) error=${look.error}`);

        check('look mode (环视): every exported frame advances the SAME angle',
            look.samples > 2 && look.stepsCount === totalFrames - 1 &&
            look.stepStdDev < 1e-6 && Math.abs(look.stepMean - ideal) < 1e-6,
            `${look.stepsCount} advancing steps (expected ${totalFrames - 1}), ` +
            `step mean ${look.stepMean}° min ${look.stepMin}° max ${look.stepMax}° stddev ${look.stepStdDev} ` +
            `(ideal ${ideal}°; ${look.duplicateSamples} duplicate samples from blank-frame retries ignored); ` +
            'before the fix this was 1.27°–3.88° with stddev 0.246 at 2° ideal — i.e. 34/179 frames off by >10%');

        check('look mode: no ease-in at the start (the first frames are not short)',
            look.first8Steps.length === 0 || look.first8Steps.every(v => Math.abs(Math.abs(v) - ideal) < 1e-6),
            `first steps ${JSON.stringify(look.first8Steps)}`);

        check('look mode: the camera position is frozen (it is a look, not an orbit)',
            look.cameraPositionSpread < 1e-3,
            `camera position spread over the whole export = ${look.cameraPositionSpread} units`);

        check('orbit mode stays exactly even too (the control)',
            orbit.samples > 2 && orbit.stepStdDev < 1e-6 && Math.abs(orbit.stepMean - ideal) < 1e-6,
            `step mean ${orbit.stepMean}° stddev ${orbit.stepStdDev} (ideal ${ideal}°)`);

        check('both modes cover the same total rotation',
            Math.abs(look.totalRotation - orbit.totalRotation) < 1e-3,
            `look ${look.totalRotation}° vs orbit ${orbit.totalRotation}° (a full turn minus one step = ${(ideal * (totalFrames - 1)).toFixed(4)}°)`);

        check('no console errors', errors.length === 0, errors.length ? errors.slice(0, 3).join(' | ') : 'clean');

        console.log(JSON.stringify({ backend, totalFrames, idealStepDeg: ideal, results, checks, failed: checks.filter(x => !x.pass).length, errors }, null, 2));
        if (checks.some(x => !x.pass) || errors.length) process.exitCode = 1;
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 500), errors }, null, 2));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
