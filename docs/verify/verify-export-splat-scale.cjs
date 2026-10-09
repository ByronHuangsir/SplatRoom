// Verify that the unified (WebGPU) splat footprint scales with the RENDER TARGET, not the canvas.
//
// Why this suite exists (2026-10-09): exporting a video or an image at a resolution other than
// the window size produced a **semi-transparent, speckled** model — the user's "视频渲染和旋转台
// 视频，出来的是半透明的模型视频" / "导出图片也是一样的，感觉就是半透明的状态，有一点点碎".
//
// 根因（见 scripts/apply-patches.js 的 Patch 11）：unified 通路的高斯足迹是**像素空间**的 ——
//   投影器算二维协方差的椭圆轴 v1/v2，顶点着色器再用引擎按**渲染目标**写的 `viewport_size`
//   把它换算成裁剪空间。而投影器的视口兜底是 `rt ? rt.width : this.device.width`，
//   `rt = cameraComponent.renderTarget` 在 SplatRoom 里**恒为 null**（主相机用自己的 mainTarget，
//   从不在组件上设置）⇒ 投影器一直按**画布**像素算。两侧视口不一致 ⇒ 画出来的半径整体差
//   `画布/目标` 倍：4K 导出（画布 1920）半径只剩 0.5 倍 ⇒ 半透明 + 碎点；小尺寸导出半径被放大
//   ⇒ 糊成一片。导出尺寸 == 画布尺寸时比值恰为 1 ⇒ 那一档一直是对的（用户「当前」档逐像素正确）。
//
// 本套件钉住的性质（对模型/相机/长宽比都不敏感）：
//   ① 同一个相机、同一长宽比，只改导出分辨率 ⇒ **外接框内的填充率必须不变**（修复前
//      320x200→3200x2000 从 87.67% 单调掉到 53.42%，极差 34 个百分点；修复后 61.4~61.6%）。
//   ② 导出尺寸**固定**、只改浏览器窗口（= 画布）⇒ 填充率同样必须不变（修复前 53.72/60.28/70.51%）。
//   ③ 模型像素的平均亮度也要不变（半透明的直接后果就是变暗）。
// WebGL2 参考值（mainline per-instance 通路，与本补丁无关）：五个尺寸 61.20/61.23/61.25/61.13/61.18。
//
// usage: node docs/verify/verify-export-splat-scale.cjs "<url>" [model]
const puppeteer = require('puppeteer-core');
const { decodePng } = require('./lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched: _launchPatched } = require('./lib/browser.cjs');

const URL = process.argv[2] || 'http://localhost:3621/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// fill 的容差：修复前极差 34.25 个百分点，修复后 0.13 ⇒ 3 个百分点既抓得住回归又不抖
const FILL_TOL = 3.0;
const LUM_TOL_PCT = 12;

// 同一套指标，用于"帧内的模型占屏率 / 外接框内填充率 / 模型平均亮度"
const statsOf = (d, ch, W, H) => {
    const o0 = (2 * W + 2) * ch;
    const bg = [d[o0], d[o0 + 1], d[o0 + 2]];
    let model = 0, lumSum = 0, minX = W, minY = H, maxX = -1, maxY = -1;
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const o = (y * W + x) * ch;
            if (Math.abs(d[o] - bg[0]) + Math.abs(d[o + 1] - bg[1]) + Math.abs(d[o + 2] - bg[2]) <= 24) continue;
            model++;
            lumSum += 0.2126 * d[o] + 0.7152 * d[o + 1] + 0.0722 * d[o + 2];
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
    }
    const bw = Math.max(1, maxX - minX + 1), bh = Math.max(1, maxY - minY + 1);
    return {
        modelPct: +((model / (W * H)) * 100).toFixed(2),
        fillPct: +((model / (bw * bh)) * 100).toFixed(2),
        meanLum: model ? +(lumSum / model).toFixed(2) : 0
    };
};

(async () => {
    const browser = await _launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    const errors = [];
    try {
        // measure a list of export sizes at a given browser viewport (= canvas size)
        const runAt = async (vw, vh, sizes) => {
            const page = await browser.newPage();
            await page.setViewport({ width: vw, height: vh });
            page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });
            page.on('pageerror', e => errors.push('pageerror: ' + String(e).slice(0, 160)));

            await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
            await page.waitForFunction('!!window.scene', { timeout: 90000 });
            await sleep(1500);
            const missing = await page.evaluate(async (model) => {
                const res = await fetch('./' + model, { method: 'HEAD' }).catch(() => null);
                return !res || !res.ok;
            }, MODEL);
            if (missing) {
                await page.close();
                return { missing: true };
            }
            await page.evaluate(async (model) => {
                const buf = await (await fetch('./' + model)).arrayBuffer();
                await window.scene.events.invoke('import', [{ filename: model, contents: new File([buf], model) }]);
            }, MODEL);
            await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 120000 });
            await sleep(3500);

            // one camera for every capture, and identical aspect for every export size
            await page.evaluate(() => window.scene.events.fire('camera.reset'));
            await sleep(2500);

            const rows = [];
            for (const [w, h] of sizes) {
                const raw = await page.evaluate(async (W, H) => {
                    const scene = window.scene;
                    const device = scene.app.graphicsDevice;
                    const data = await scene.events.invoke('render.offscreen', W, H);
                    return { data: Array.from(data), canvas: `${device.width}x${device.height}` };
                }, w, h);
                rows.push({
                    size: `${w}x${h}`,
                    canvas: raw.canvas,
                    ...statsOf(Uint8Array.from(raw.data), 4, w, h)
                });
                await sleep(600);
            }
            const backend = await page.evaluate(() => (window.scene.graphicsDevice.isWebGPU ? 'webgpu' : 'webgl2'));
            await page.close();
            return { missing: false, backend, rows };
        };

        // ④ the real video frame loop: render.turntableVideo with an in-memory baseDir (the same
        // pattern verify-turntable-png uses), frame 0 only, from the same camera.reset pose.
        const runTurntable = async (sizes) => {
            const page = await browser.newPage();
            await page.setViewport({ width: 1280, height: 800 });
            page.on('pageerror', e => errors.push('pageerror: ' + String(e).slice(0, 160)));
            await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
            await page.waitForFunction('!!window.scene', { timeout: 90000 });
            await sleep(1500);
            const missing = await page.evaluate(async (model) => {
                const res = await fetch('./' + model, { method: 'HEAD' }).catch(() => null);
                return !res || !res.ok;
            }, MODEL);
            if (missing) {
                await page.close();
                return { missing: true, runs: [] };
            }
            await page.evaluate(async (model) => {
                const buf = await (await fetch('./' + model)).arrayBuffer();
                await window.scene.events.invoke('import', [{ filename: model, contents: new File([buf], model) }]);
            }, MODEL);
            await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 120000 });
            await sleep(3500);

            const runs = [];
            for (const [w, h] of sizes) {
                const frame = await page.evaluate(async (opts) => {
                    const events = window.scene.events;
                    events.fire('camera.reset');
                    await new Promise(r => setTimeout(r, 2500));
                    events.fire('camera.setAutoRotateSpeed', 360);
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
                    await events.invoke('render.turntableVideo', {
                        frameRate: 2, width: opts.w, height: opts.h,
                        bitrate: 1000000, format: 'png', codec: 'h264', mode: 'orbit'
                    }, undefined, mockDir);
                    const name = Object.keys(captured).sort()[0];
                    return { size: `${opts.w}x${opts.h}`, b64: captured[name] };
                }, { w, h });
                const img = decodePng(Buffer.from(frame.b64, 'base64'));
                runs.push({
                    size: frame.size,
                    ...statsOf(img.data, img.channels, img.width, img.height)
                });
                await sleep(500);
            }
            await page.close();
            return { missing: false, runs };
        };

        // ① same aspect (1.6) across a 5x linear range at a 1280x800 window
        const a = await runAt(1280, 800, [[320, 200], [640, 400], [1280, 800], [1600, 1000], [1920, 1200], [3200, 2000]]);
        if (a.missing) {
            console.log(JSON.stringify({ skipped: true, reason: `model not in dist (${MODEL})`, checks: [], failed: 0, errors }, null, 2));
            return;
        }

        // ② export size held fixed, only the canvas changes
        const b = await runAt(640, 400, [[1600, 1000]]);
        const c = await runAt(1600, 1000, [[1600, 1000]]);

        const checks = [];
        const check = (name, pass, detail) => checks.push({ name, pass: !!pass, detail });
        const fills = a.rows.map(r => r.fillPct);
        const lums = a.rows.map(r => r.meanLum);
        const spread = Math.max(...fills) - Math.min(...fills);
        const lumSpread = (Math.max(...lums) - Math.min(...lums)) / Math.max(...lums) * 100;

        check('the model actually renders (not a blank/vacuous frame)',
            a.rows.every(r => r.modelPct > 8),
            `model coverage per size: ${a.rows.map(r => `${r.size}=${r.modelPct}%`).join(', ')}`);

        check('model coverage is unchanged by the export resolution',
            spread <= FILL_TOL,
            `fill inside bbox ${fills.map((f, i) => `${a.rows[i].size}=${f}%`).join(', ')} -> spread ${spread.toFixed(2)} pts (tolerance ${FILL_TOL}); ` +
            'before the fix this was 87.67 -> 53.42 = 34.25 pts');

        // 覆盖率的第二个视角：`minPixelSize` / `minContribution` 两个剔除判据都拿**像素空间**的量
        // 去比阈值（半径、以及 opac * 2pi * sqrt(det)，det 随分辨率平方缩放），视口错位时它们
        // 也跟着错 ⇒ 4K 导出会成片剔掉淡高斯（这正是"半透明"的来源之一）。
        const modelSpread = Math.max(...a.rows.map(r => r.modelPct)) - Math.min(...a.rows.map(r => r.modelPct));
        check('no faint splats are culled off at high export resolutions',
            modelSpread <= FILL_TOL,
            `model coverage of the frame ${a.rows.map(r => `${r.size}=${r.modelPct}%`).join(', ')} -> spread ${modelSpread.toFixed(2)} pts; ` +
            'before the fix this was 87.67 -> 33.06 = 54.61 pts');

        check('model pixels keep the same brightness at every export resolution',
            lumSpread <= LUM_TOL_PCT,
            `mean model luminance ${lums.map((l, i) => `${a.rows[i].size}=${l}`).join(', ')} -> spread ${lumSpread.toFixed(1)}% (tolerance ${LUM_TOL_PCT}%)`);

        const canvasFills = [b.rows[0].fillPct, c.rows[0].fillPct];
        const canvasSpread = Math.abs(canvasFills[0] - canvasFills[1]);
        check('the footprint is not pinned to the canvas size',
            canvasSpread <= FILL_TOL,
            `export 1600x1000 at canvas ${b.rows[0].canvas} -> ${canvasFills[0]}%, at canvas ${c.rows[0].canvas} -> ${canvasFills[1]}% ` +
            `(spread ${canvasSpread.toFixed(2)} pts, tolerance ${FILL_TOL}); before the fix a 640-wide canvas gave 53.72% and a 2560-wide one 70.51%`);

        // the two canvas runs must agree with the 1280x800 run at the same export size
        const ref = a.rows.find(r => r.size === '1600x1000');
        if (ref) {
            check('a canvas-sized export and an off-canvas export agree with each other',
                Math.abs(ref.fillPct - canvasFills[1]) <= FILL_TOL,
                `1600x1000 at canvas 1280x800 -> ${ref.fillPct}%, at canvas ${c.rows[0].canvas} -> ${canvasFills[1]}%`);
        }

        // ④ the real video frame loop (旋转台视频), the feature the user actually reported.
        // Frame 0 of both runs starts from the same `camera.reset` pose, so its coverage must match.
        const video = await runTurntable([[640, 400], [2560, 1600]]);
        if (!video.missing && video.runs.length === 2) {
            const f0 = video.runs;
            const vSpread = Math.abs(f0[0].fillPct - f0[1].fillPct);
            check('turntable/video frames are equally dense at every export resolution',
                vSpread <= 4.0,
                `frame 0 fill ${f0.map((f, i) => `${video.runs[i].size}=${f.fillPct}%`).join(', ')} -> spread ${vSpread.toFixed(2)} pts (tolerance 4); ` +
                'with the projector pinned back to the canvas size (pre-fix) the same A/B gave 72.66% vs 55.93% = 16.73 pts');
            check('turntable/video frames are not darkened at high export resolutions',
                Math.abs(f0[0].meanLum - f0[1].meanLum) / Math.max(f0[0].meanLum, f0[1].meanLum) * 100 <= LUM_TOL_PCT,
                `frame 0 mean model luminance ${f0.map((f, i) => `${video.runs[i].size}=${f.meanLum}`).join(', ')}`);
        }

        console.log(JSON.stringify({
            backend: a.backend,
            sweep: a.rows,
            canvasVariation: { exportSize: '1600x1000', runs: [b.rows[0], c.rows[0]] },
            turntable: video.missing ? 'skipped (model not in dist)' : video.runs,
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
