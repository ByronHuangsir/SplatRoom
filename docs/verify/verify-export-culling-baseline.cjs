// Verify that a LOCKED export never inherits a degraded culling threshold.
//
// Why this suite exists (2026-10-09): during `lockedRenderMode` (视频 / 关键帧序列 / 旋转台)
// `applyMinPixelSize` / `applyMinContribution` used to只记账、不写引擎 ⇒ 引擎保留"导出开始
// 那一刻"的值。movement degradation raises minContribution from the baseline 3 by x2 every
// 50 ms up to a tier ceiling of 800 / 1500 / 4000; if the camera was still moving (pointer held,
// or pose changed within settleMs = 200 ms — always true while 自动旋转 is on) when the export
// started, that raised value was frozen into **every** exported frame: the faint/dark gaussians
// get culled, so the model renders thin and see-through. Measured on a 776k scan at 1920x1200,
// relative to mc = 3: mc=27 -> 12.16% of pixels changed, mc=300 -> 21.28%, mc=1500 -> 29.27%,
// mc=4000 -> 32.08% (frame coverage barely moves while the mean model luminance RISES — what is
// removed is the dim "thin" structure).
//
// 修法：锁定期不再"不碰"，而是**主动写导出基线**（minContribution ← contributionBase，
// minPixelSize ← 引擎默认 2）。本套件因此在导出**进行中**采样引擎的这两个值：写入回调
// （mockDir 的 write/close）就跑在锁定区内，是唯一能拿到"导出期真实值"的位置。
//
// usage: node docs/verify/verify-export-culling-baseline.cjs "<url>" [model]
const puppeteer = require('puppeteer-core');
const { decodePng } = require('./lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched: _launchPatched } = require('./lib/browser.cjs');

const URL = process.argv[2] || 'http://localhost:3621/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const RAISED = 1500;        // 一个真实的档位上限（中端机），也是"冻住抬高值"的最坏情形之一
const BASE = 3;

// 帧统计（模型占屏率 / 模型区平均亮度），用于跨运行比较（首帧角度本身有抖动，见下面的容差说明）
const frameStats = (b64) => {
    const img = decodePng(Buffer.from(b64, 'base64'));
    const ch = img.channels, W = img.width, H = img.height, d = img.data;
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
    return {
        img,
        modelPct: +((model / (W * H)) * 100).toFixed(2),
        meanLum: model ? +(lumSum / model).toFixed(2) : 0,
        model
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
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 120000 });
        await sleep(4000);
        await page.evaluate(() => window.scene.events.fire('camera.reset'));
        await sleep(2500);

        const backend = await page.evaluate(() => (window.scene.graphicsDevice.isWebGPU ? 'webgpu' : 'webgl2'));

        // 本套件专测 unified 通路的两个剔除阈值：`applyMinPixelSize` / `applyMinContribution` 都以
        // `_unifiedMaterialEnabled` 开头早退，WebGL2 主线（per-instance + GLSL）**没有这两个消费者**
        // ⇒ 在 WebGL2 上显式 N/A，而不是给一个恒真/恒假的判据（同 verify-sort-predict 的约定）。
        const unified = await page.evaluate(() => !!globalThis.__SPLATROOM_UNIFIED_MATERIAL__);
        if (!unified) {
            console.log(JSON.stringify({
                skipped: true,
                backend,
                reason: 'unified (WebGPU GPU-sort) path not active — minPixelSize / minContribution have no consumer on the WebGL2 mainline path',
                checks: [], failed: 0, errors
            }, null, 2));
            return;
        }

        // Run one turntable PNG export; `spoiled` makes the degradation source report a raised
        // minContribution (exactly what a frozen value looks like from the engine's side), and
        // samples the engine's values from inside the locked region.
        const runExport = (spoiled) => page.evaluate(async (opts) => {
            const events = window.scene.events;
            const gsplat = window.scene.app.scene.gsplat;
            const mq = window.scene.motionQuality;
            // make sure the engine really holds the "raised" value before the export starts
            delete mq.minContribution;
            if (opts.spoiled) {
                Object.defineProperty(mq, 'minContribution', { configurable: true, get: () => opts.raised });
            }
            await new Promise(r => setTimeout(r, 800));
            const before = { minContribution: gsplat.minContribution, minPixelSize: gsplat.minPixelSize };

            events.fire('camera.reset');
            await new Promise(r => setTimeout(r, 2000));
            events.fire('camera.setAutoRotateSpeed', 360);

            const samples = [];
            const seen = {};
            const sample = () => samples.push({
                minContribution: gsplat.minContribution,
                minPixelSize: gsplat.minPixelSize,
                locked: window.scene.lockedRenderMode
            });
            const mockDir = {
                getFileHandle: async (name) => ({
                    createWritable: async () => {
                        const chunks = [];
                        return {
                            write: async (b) => { chunks.push(new Uint8Array(b)); sample(); },
                            close: async () => {
                                sample();
                                const total = chunks.reduce((n, c) => n + c.length, 0);
                                const all = new Uint8Array(total);
                                let o = 0;
                                for (const c of chunks) { all.set(c, o); o += c.length; }
                                let bin = '';
                                for (let i = 0; i < all.length; i++) bin += String.fromCharCode(all[i]);
                                seen[name] = btoa(bin);
                            }
                        };
                    }
                })
            };
            let error = null;
            try {
                await events.invoke('render.turntableVideo', {
                    frameRate: 2, width: 640, height: 400,
                    bitrate: 1000000, format: 'png', codec: 'h264', mode: 'orbit'
                }, undefined, mockDir);
            } catch (e) { error = String(e).slice(0, 300); }
            delete mq.minContribution;
            const name = Object.keys(seen).sort()[0];
            return { error, before, samples, unlocked: window.scene.lockedRenderMode, firstFrame: seen[name] };
        }, { spoiled, raised: RAISED });

        const clean = await runExport(false);
        await sleep(1200);
        const spoiled = await runExport(true);
        for (const r of [clean, spoiled]) {
            r.frame0 = r.firstFrame ? frameStats(r.firstFrame) : null;
        }
        if (clean.frame0 && spoiled.frame0) {
            const a = clean.frame0.img, b = spoiled.frame0.img;
            let changed = 0;
            if (a.width === b.width && a.height === b.height && a.channels === b.channels) {
                for (let i = 0; i < a.data.length; i += a.channels) {
                    if (Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]) > 8) changed++;
                }
            }
            spoiled.frame0.diffVsCleanPct = +((changed / (a.width * a.height)) * 100).toFixed(2);
        }

        // Non-vacuity: an UNLOCKED render with the raised value forced must visibly differ, otherwise
        // "the frames are identical" below would be trivially true and this suite would guard nothing.
        const dose = await page.evaluate(async (opts) => {
            const scene = window.scene;
            const mq = scene.motionQuality;
            const render = () => scene.events.invoke('render.offscreen', 960, 600);
            delete mq.minContribution;
            await new Promise(r => setTimeout(r, 800));
            const base = await render();
            Object.defineProperty(mq, 'minContribution', { configurable: true, get: () => opts.raised });
            await new Promise(r => setTimeout(r, 800));
            const raised = await render();
            delete mq.minContribution;
            let changed = 0;
            for (let i = 0; i < base.length; i += 4) {
                if (Math.abs(base[i] - raised[i]) + Math.abs(base[i + 1] - raised[i + 1]) + Math.abs(base[i + 2] - raised[i + 2]) > 8) changed++;
            }
            return { pctPixels: +((changed / (960 * 600)) * 100).toFixed(2) };
        }, { raised: RAISED });
        await sleep(600);

        const checks = [];
        const check = (name, pass, detail) => checks.push({ name, pass: !!pass, detail });

        const inLock = spoiled.samples.filter(s => s.locked);
        check('the export really runs in locked render mode (samples taken inside it)',
            inLock.length > 0,
            `${inLock.length} of ${spoiled.samples.length} samples were taken while lockedRenderMode was true`);

        check('the raised value really bites on this model (so the pixel check below is not vacuous)',
            dose.pctPixels > 0.5,
            `an unlocked 960x600 render changes ${dose.pctPixels}% of its pixels when minContribution is ${RAISED} instead of ${BASE}`);

        check('a raised minContribution present at export start is not frozen into the export',
            inLock.length > 0 && inLock.every(s => s.minContribution === BASE),
            `engine minContribution during the export: ${[...new Set(inLock.map(s => s.minContribution))].join(', ') || '(no samples)'} ` +
            `(raised value before the export started was ${spoiled.before.minContribution}, baseline ${BASE})`);

        check('the export runs with the engine default minPixelSize',
            inLock.length > 0 && inLock.every(s => s.minPixelSize === 2),
            `engine minPixelSize during the export: ${[...new Set(inLock.map(s => s.minPixelSize))].join(', ') || '(no samples)'} (engine default 2)`);

        check('forcing a raised value changes nothing in the exported frames',
            !!clean.frame0 && !!spoiled.frame0 &&
            Math.abs(clean.frame0.modelPct - spoiled.frame0.modelPct) <= 1.0 &&
            Math.abs(clean.frame0.meanLum - spoiled.frame0.meanLum) <= 3.0,
            clean.frame0 && spoiled.frame0
                ? `frame 0 with the raised value vs without: coverage ${spoiled.frame0.modelPct}% vs ${clean.frame0.modelPct}%, ` +
                  `mean model luminance ${spoiled.frame0.meanLum} vs ${clean.frame0.meanLum} ` +
                  `(pixel diff ${spoiled.frame0.diffVsCleanPct}% of the frame; the turntable's first-frame angle jitters ` +
                  `between runs, so the tolerance is 1.0 pt / 3.0 lum while a frozen value would move it by tens of points)`
                : 'no frame captured');

        check('the baseline is restored after the export',
            !clean.unlocked && !spoiled.unlocked,
            `lockedRenderMode after both exports: ${clean.unlocked} / ${spoiled.unlocked}`);

        console.log(JSON.stringify({
            backend,
            raisedValueUsed: RAISED,
            doseUnlocked: dose,
            clean: { before: clean.before, samples: clean.samples.length, error: clean.error },
            spoiled: { before: spoiled.before, samples: spoiled.samples.length, error: spoiled.error },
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
