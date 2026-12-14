// 色调管线状态回读探针
//
// 目的：把"偏暗"从猜测变成实测。回读所有会影响最终像素亮度的运行时状态，
//      并采集同一模型在同一位姿下的亮度直方图，作为后续改动的基线。
//
// usage: node docs/probes/probe-tone-state.cjs "<baseUrl>" [model] [--gpu=webgpu|webgl2]
//
// 判据：
//   - toneMapping 必须是 'linear' 才与 SuperSplat 的"自写 WGSL、不含 tonemap chunk"等价
//   - exposure 必须为 1.0
//   - gammaCorrection 必须是 GAMMA_SRGB(1)
//   - localStorage 里持久化的旧偏好是最容易被忽略的污染源

const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const step = (s) => { console.log(s); };
const arg = (name, dflt) => {
    const hit = process.argv.find(a => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : dflt;
};

const BASE = process.argv[2] || 'http://localhost:3621';
const MODEL = process.argv[3] || 'test-model.ply';
const GPU = arg('gpu', 'webgpu');

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        protocolTimeout: 600000,
        args: [
            '--no-sandbox', '--disable-setuid-sandbox',
            '--enable-unsafe-webgpu', '--enable-features=Vulkan',
            '--ignore-gpu-blocklist', '--use-angle=default'
        ]
    });

    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });

        const logs = [];
        page.on('console', (m) => { const t = m.text(); if (/error|fail|warn/i.test(t)) logs.push(t.slice(0, 200)); });
        page.on('pageerror', (e) => logs.push('PAGEERROR: ' + String(e).slice(0, 200)));

        const url = `${BASE}/?gpu=${GPU}`;
        step(`# 色调状态回读  gpu=${GPU}  model=${MODEL}`);
        step(`  url = ${url}\n`);

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2500);

        // 导入模型
        await page.evaluate((m) => {
            return fetch('./' + m).then(r => r.arrayBuffer()).then(buf => {
                const file = new File([buf], m);
                window.scene.events.invoke('import', [{ filename: m, contents: file }]);
            });
        }, MODEL);
        await sleep(9000);

        const state = await page.evaluate(async () => {
            const scene = window.scene;
            const app = scene.app;
            const out = {};

            // ---- 1. 持久化的偏好（最容易被忽略的污染源）----
            try {
                const raw = localStorage.getItem('splatroom:preferences');
                out.prefsRaw = raw ? raw.slice(0, 1200) : null;
                if (raw) {
                    const p = JSON.parse(raw);
                    out.prefs = {
                        tonemapping: p['camera.tonemapping'],
                        fov: p['camera.fov'],
                        exposure: p['camera.exposure'],
                        bg: p['camera.background'] || p['background'],
                        keys: Object.keys(p).filter(k => /tone|gamma|expos|color|bg|background|sharpen|contrast|bright/i.test(k))
                    };
                }
            } catch (e) { out.prefsErr = String(e).slice(0, 120); }

            // ---- 2. 相机侧 ----
            const cam = scene.camera;
            const mainCam = cam && cam.mainCamera;
            const cc = mainCam && mainCam.camera;
            out.camera = {
                tonemappingStr: cam && cam.tonemapping !== undefined ? cam.tonemapping : null,
                toneMappingEnum: cc ? cc.toneMapping : null,
                gammaCorrection: cc ? cc.gammaCorrection : null,
                fov: cc ? cc.fov : null,
                nearClip: cc ? cc.nearClip : null,
                farClip: cc ? cc.farClip : null
            };

            // ---- 3. scene 侧 ----
            out.scene = {
                exposure: app.scene.exposure,
                gammaCorrection: app.scene.gammaCorrection,
                rendering: app.scene.rendering ? '(obj)' : null,
                skyboxIntensity: app.scene.skyboxIntensity,
                ambientLuminance: app.scene.ambientLuminance
            };

            // ---- 4. 设备侧 ----
            const dev = app.graphicsDevice;
            const isWebGPU = !!(dev.isWebGPU);
            out.device = {
                isWebGPU,
                type: dev.deviceType,
                // sRGB 相关
                srgbRenderTarget: dev.srgbRenderTarget,
                textureFloatRenderable: dev.textureFloatRenderable,
                textureHalfFloatRenderable: dev.textureHalfFloatRenderable,
                maxPixelRatio: dev.maxPixelRatio,
                // canvas 实际格式
                canvasFormat: (() => { try { return dev.getRenderTarget ? '(has getRenderTarget)' : null; } catch (e) { return null; } })()
            };

            // ---- 5. 背景 ----
            try {
                const bgc = app.scene.ambientLight;
                out.background = {
                    ambient: bgc ? [bgc.r, bgc.g, bgc.b] : null,
                    clearColor: (() => {
                        try {
                            const c = cam && cam.mainCamera && cam.mainCamera.camera && cam.mainCamera.camera.clearColor;
                            return c ? [+c.r.toFixed(4), +c.g.toFixed(4), +c.b.toFixed(4)] : null;
                        } catch (e) { return null; }
                    })()
                };
            } catch (e) { out.backgroundErr = String(e).slice(0, 120); }

            // ---- 6. splat 材质侧（混合模式 / SH 阶数）----
            try {
                const splats = [];
                scene.forEachElement ? scene.forEachElement(e => splats.push(e)) : null;
                out.elementCount = splats.length;
                const s0 = splats[0];
                if (s0) {
                    const mi = s0.material || (s0.entity && s0.entity.render && s0.entity.render.meshInstances);
                    out.material = {
                        hasMaterial: !!s0.material,
                        blendType: s0.material ? s0.material.blendType : null,
                        premultiplied: s0.material ? s0.material.blendType === 3 : null  // BLEND_PREMULTIPLIED
                    };
                }
            } catch (e) { out.materialErr = String(e).slice(0, 120); }

            return out;
        });

        // ---- 7. 画面亮度直方图（作为基线）----
        // 用项目自己的 render.offscreen：它返回的是真正的渲染结果像素，
        // 且不依赖 canvas 回读（WebGPU canvas 用 drawImage/getImageData 读会得到空白）。
        const hist = await page.evaluate(async () => {
            const scene = window.scene;
            const W = 400, H = 260;
            let d;
            try {
                d = await scene.events.invoke('render.offscreen', W, H);
            } catch (e) { return { err: 'render.offscreen: ' + String(e).slice(0, 160) }; }
            const p = new Uint8ClampedArray(d.buffer ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d);

            const bins = new Array(16).fill(0);
            let n = 0, sum = 0, sumSq = 0, lit = 0;
            let rs = 0, gs = 0, bs = 0, lrs = 0, lgs = 0, lbs = 0;
            const q = [];
            for (let i = 0; i < p.length; i += 4) {
                const r = p[i], g = p[i + 1], b = p[i + 2];
                rs += r; gs += g; bs += b;
                const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                sum += lum; sumSq += lum * lum; n++;
                bins[Math.min(15, Math.floor(lum / 16))]++;
                if (r + g + b > 24) { lit++; lrs += r; lgs += g; lbs += b; }
                if (q.length < 5 * 32 && n % 977 === 0) q.push([r, g, b]);
            }
            return {
                n,
                meanLum: +(sum / n).toFixed(2),
                stdLum: +Math.sqrt(Math.max(0, sumSq / n - (sum / n) ** 2)).toFixed(2),
                meanRGB: [+(rs / n).toFixed(2), +(gs / n).toFixed(2), +(bs / n).toFixed(2)],
                litPct: +(lit / n * 100).toFixed(1),
                litMeanRGB: lit ? [+(lrs / lit).toFixed(2), +(lgs / lit).toFixed(2), +(lbs / lit).toFixed(2)] : null,
                hist: bins.map(v => +(v / n * 100).toFixed(2))
            };
        });

        // ---- 7b. 元素数（确认模型真的导入了）----
        const elemInfo = await page.evaluate(() => {
            const scene = window.scene;
            const r = { splats: null, totalSplats: null };
            try {
                const els = [];
                if (scene.forEachElement) scene.forEachElement(e => els.push(e));
                r.splats = els.length;
                r.totalSplats = els.reduce((a, e) => a + ((e && e.numSplats) || 0), 0);
            } catch (e) { r.err = String(e).slice(0, 120); }
            return r;
        });

        step('--- 1. 持久化偏好（splatroom:preferences）---');
        step('  prefs = ' + JSON.stringify(state.prefs));
        if (state.prefsRaw) {
            const tm = /"camera\.tonemapping"\s*:\s*"([^"]+)"/.exec(state.prefsRaw);
            step(`  >>> camera.tonemapping 持久化值 = ${tm ? tm[1] : '(未持久化)'}`);
        }

        step('\n--- 2. 相机 ---');
        step('  ' + JSON.stringify(state.camera));

        step('\n--- 3. scene ---');
        step('  ' + JSON.stringify(state.scene));

        step('\n--- 4. 设备 ---');
        step('  ' + JSON.stringify(state.device));

        step('\n--- 5. 背景 ---');
        step('  ' + JSON.stringify(state.background));

        step('\n--- 6. 材质 ---');
        step('  ' + JSON.stringify(state.material));

        step('\n--- 7. 画面亮度基线（render.offscreen）---');
        step('  ' + JSON.stringify(hist));
        step('  elements = ' + JSON.stringify(elemInfo));

        // ---- 判定 ----
        step('\n--- 判定 ---');
        const issues = [];
        const tm = state.camera && state.camera.tonemappingStr;
        if (tm && tm !== 'linear') issues.push(`[高] toneMapping = '${tm}'，非 linear ⇒ 引擎 chunk 会真的执行压缩（SuperSplat 自写 WGSL 不含该 chunk）`);
        if (state.scene && state.scene.exposure !== undefined && Math.abs(state.scene.exposure - 1) > 0.001) issues.push(`[中] exposure = ${state.scene.exposure}，非 1.0`);
        const gc = state.camera && state.camera.gammaCorrection;
        if (gc !== null && gc !== 1) issues.push(`[高] camera.gammaCorrection = ${gc}，非 GAMMA_SRGB(1) ⇒ 输出不做 sRGB 编码 ⇒ 明显偏暗`);
        if (state.device && state.device.srgbRenderTarget === true) issues.push(`[中] srgbRenderTarget = true，渲染目标是 sRGB ⇒ 与 shader 内 gamma 编码叠加会双重编码`);

        if (issues.length === 0) step('  未发现明显异常（四项状态都在预期值上）');
        else issues.forEach((s, i) => step(`  ${i + 1}. ${s}`));

        if (logs.length) { step('\n--- 页面报错 ---'); logs.slice(0, 10).forEach(l => step('  ' + l)); }

    } catch (e) {
        step('FATAL: ' + String(e).slice(0, 400));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
