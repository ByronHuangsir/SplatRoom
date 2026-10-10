// Verify the export blank-frame guard: a frame that comes back with nothing drawn must be
// re-rendered before it is written/encoded, not shipped as an empty frame.
//
// Why this suite exists (2026-10-09): the export loops swap the camera every frame and read back
// immediately, while the unified (WebGPU GPU-sort) path projects/sorts/culls asynchronously. With a
// large per-frame rotation the cull can reject everything for that frame, producing a frame that is
// nothing but the clear colour. Measured on a 5M model at 160x90 with a 360 deg/s turntable:
// **22 of 30 frames were completely empty**, and the SAME frames were empty in both the PNG
// sequence and the webm video path ⇒ it is pose-dependent, not format-dependent. Such a frame
// shows up as a flicker/stutter in the exported video.
//
// 本套件把这件事变成**确定性**的：故意让第一帧画空（导出一开始就把模型隐藏，并在第一次
// postrender 时恢复），然后断言写出的第一帧仍然有内容、并且日志里出现了重试告警 ——
// 也就是"检测到空帧 → 重新出帧 → 拿到有内容的画面"这条链路真的在工作。
//
// usage: node docs/verify/verify-export-blank-frame-guard.cjs "<url>" [model]
const puppeteer = require('puppeteer-core');
const { decodePng } = require('./lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched: _launchPatched } = require('./lib/browser.cjs');

const URL = process.argv[2] || 'http://localhost:3621/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const W = 160, H = 90;
const SPEED = 120;          // deg/s => 3 s per turn
const FRAME_RATE = 12;      // => 36 frames
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const frameHasContent = (b64) => {
    const img = decodePng(Buffer.from(b64, 'base64'));
    const colours = new Set();
    for (let i = 0; i < img.data.length; i += img.channels) {
        colours.add((img.data[i] << 16) | (img.data[i + 1] << 8) | img.data[i + 2]);
        if (colours.size > 3) return { content: true, colours: colours.size };
    }
    return { content: false, colours: colours.size };
};

(async () => {
    const browser = await _launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        protocolTimeout: 1800000,
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    const errors = [];
    const warnings = [];
    const checks = [];
    const check = (name, pass, detail) => checks.push({ name, pass: !!pass, detail });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 800, height: 600 });
        page.on('console', (m) => {
            const t = m.text();
            if (m.type() === 'error') errors.push(t.slice(0, 160));
            if (m.type() === 'warning' && /came back empty|re-rendered/i.test(t)) warnings.push(t.slice(0, 160));
        });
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

        // A control run first: the model is visible the whole time, every frame must have content.
        const run = (hideFirstFrame) => page.evaluate(async (opts) => {
            const scene = window.scene;
            const events = scene.events;
            const splat = scene.getElementsByType('splat')[0];
            const expected = Math.round(360 / opts.speed * opts.frameRate);
            events.fire('camera.setAutoRotateSpeed', opts.speed);
            await new Promise(r => setTimeout(r, 800));
            events.fire('camera.reset');
            await new Promise(r => setTimeout(r, 2000));

            // ⚠️ 关闭图层必须**紧挨着导出**（相机预设阶段的帧会消耗掉 postrender 计数）：
            // 先关层 ⇒ 导出帧 0 是空的（守卫发现）→ 重出仍空（再发现）→ 第 3 帧起有内容
            // ⇒ 写出去的第一帧有内容，且日志里有重试告警。
            let restore = null;
            if (opts.hideFirstFrame) {
                scene.splatLayer.enabled = false;
                splat.visible = false;
                let prCount = 0;
                const enableBack = () => {
                    scene.splatLayer.enabled = true;
                    splat.visible = true;
                    scene.forceRender = true;
                };
                const handle = events.on('postrender', () => {
                    prCount++;
                    if (prCount >= 2) {
                        handle.off();
                        enableBack();
                    }
                });
                const timer = setTimeout(() => { handle.off(); enableBack(); }, 2000);
                restore = () => {
                    handle.off();
                    clearTimeout(timer);
                    enableBack();
                };
            }
            const captured = {};
            const mockDir = {
                getFileHandle: async (name) => ({
                    createWritable: async () => {
                        const chunks = [];
                        return {
                            write: async (b) => { chunks.push(new Uint8Array(b)); },
                            close: async () => {
                                const total = chunks.reduce((n, c) => n + c.length, 0);
                                const all = new Uint8Array(total);
                                let o = 0;
                                for (const c of chunks) { all.set(c, o); o += c.length; }
                                let bin = '';
                                for (let i = 0; i < all.length; i++) bin += String.fromCharCode(all[i]);
                                captured[name] = btoa(bin);
                            }
                        };
                    }
                })
            };
            let error = null;
            const t0 = performance.now();
            delete globalThis.__SPLATROOM_EXPORT_BLANK_RETRIES__;
            try {
                await events.invoke('render.turntableVideo', {
                    frameRate: opts.frameRate, width: opts.w, height: opts.h,
                    bitrate: 1000000, format: 'png', codec: 'h264', mode: 'orbit'
                }, undefined, mockDir);
            } catch (e) { error = String(e).slice(0, 200); }
            restore?.();
            const names = Object.keys(captured).sort();
            return {
                error, ms: Math.round(performance.now() - t0), names, captured, expected,
                // 导出收尾时写下的诊断值（见 src/app/render.ts）
                blankRetries: globalThis.__SPLATROOM_EXPORT_BLANK_RETRIES__ ?? null
            };
        }, { hideFirstFrame, w: W, h: H, speed: SPEED, frameRate: FRAME_RATE });

        const control = await run(false);
        await sleep(1200);
        const forced = await run(true);

        const controlStats = control.names.map(n => frameHasContent(control.captured[n]));
        const forcedStats = forced.names.map(n => frameHasContent(forced.captured[n]));

        check('the export writes its frames (control run)',
            control.error === null && control.names.length === control.expected,
            `${control.names.length} frames (expected ${control.expected}), error=${control.error}`);

        check('control: every exported frame has the model in it',
            controlStats.every(s => s.content),
            `frames with >3 distinct colours: ${controlStats.filter(s => s.content).length}/${controlStats.length}`);

        check('a frame deliberately rendered empty is re-rendered before being written',
            forced.error === null && forced.names.length === forced.expected && forcedStats[0].content,
            `first written frame has content = ${forcedStats[0].content} (${forcedStats[0].colours} distinct colours); ` +
            `all frames with content: ${forcedStats.filter(s => s.content).length}/${forcedStats.length} ` +
            `(${forced.names.length} frames expected ${forced.expected})`);

        check('the guard reports the retry (so a persistent failure is diagnosable)',
            forced.blankRetries !== null && forced.blankRetries > 0,
            `__SPLATROOM_EXPORT_BLANK_RETRIES__ after the forced run = ${forced.blankRetries} ` +
            `(control run = ${control.blankRetries}); console warnings captured: ${warnings.length}`);

        check('no console errors',
            errors.length === 0,
            errors.length ? errors.slice(0, 3).join(' | ') : 'clean');

        console.log(JSON.stringify({
            backend, size: `${W}x${H}`,
            control: { frames: control.names.length, withContent: controlStats.filter(s => s.content).length, ms: control.ms },
            forced: { frames: forced.names.length, withContent: forcedStats.filter(s => s.content).length, ms: forced.ms },
            warnings,
            checks,
            failed: checks.filter(x => !x.pass).length,
            errors
        }, null, 2));
        if (checks.some(x => !x.pass) || errors.length) process.exitCode = 1;
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 500), errors }, null, 2));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
