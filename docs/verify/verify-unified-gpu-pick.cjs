// 验证 unified 通路下的 **GPU id 拾取**是否真的产出逐高斯 id（不是静默回退 CPU）。
// 用法：node docs/verify/verify-unified-gpu-pick.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const path = require('path');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const TARGET = process.argv[2] || 'http://localhost:3000/';
const MODEL = process.argv[3] || 'test-spec.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
        protocolTimeout: 1800000
    });
    const errors = [];
    let out = null;
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', e => errors.push('pageerror: ' + String(e).slice(0, 250)));
        page.on('console', m => { if (m.type() === 'error' && !/^\[step\]/.test(m.text())) errors.push('console: ' + m.text().slice(0, 200)); });

        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);
        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }])
                .catch(e => console.error('[step] import-reject ' + String(e).slice(0, 200)));
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 600000, polling: 500 });
        await sleep(4000);

        const result = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const splat = scene.getElementsByType('splat')[0];
            const numSplats = splat.splatData.numSplats;
            const diag = { numSplats, unified: globalThis.__SPLATROOM_UNIFIED__ };

            scene.events.fire('selection', splat);
            await sleep2(500);
            scene.events.fire('camera.focus');
            await sleep2(3000);
            scene.events.fire('camera.setMode', 'rings');
            await sleep2(1500);

            // 记录"要拾取哪个 splat"（与产品路径同款）
            scene.camera.pickPrep(splat, 'set');
            await sleep2(300);

            const picker = scene.camera.picker;
            // ① 直接问 GPU 路径
            const gpu = await picker.readIdsUnifiedGpu(0.0, 0.0, 1.0, 1.0);   // 全屏：看背景与命中分布
            diag.gpuReturned = Array.isArray(gpu);
            diag.gpuLen = gpu ? gpu.length : 0;
            const uniq = gpu ? [...new Set(gpu)].sort((a, b) => a - b) : [];
            diag.gpuUnique = uniq.slice(0, 16);
            diag.gpuUniqueCount = uniq.length;
            diag.gpuHasBackground = uniq.includes(0xffffffff);
            diag.gpuInRange = uniq.filter(id => id !== 0xffffffff && id < numSplats);
            diag.gpuOutOfRange = uniq.filter(id => id !== 0xffffffff && id >= numSplats);
            diag.gpuAllZero = uniq.length > 0 && uniq.every(id => id === 0 || id === 0xffffffff);
            diag.gpuReady = !!picker.unifiedGpuIdReady;

            // ② CPU 路径做对照
            const cpu = await picker.readIdsCpu(0.42, 0.40, 0.06, 0.06, false);
            diag.cpuIds = cpu.ids.slice(0, 10);

            return diag;
        });

        const checks = [
            { name: '① GPU id 路径可用（返回数组）', pass: result.gpuReturned === true, detail: `len=${result.gpuLen}` },
            { name: '② GPU id 非全 0（真的写进了逐高斯 id）', pass: result.gpuAllZero === false, detail: `unique=${JSON.stringify(result.gpuUnique)}` },
            { name: '③ GPU id 落在 [0,numSplats) 内', pass: result.gpuOutOfRange.length === 0 && result.gpuInRange.length > 0, detail: `in=${result.gpuInRange.length} out=${result.gpuOutOfRange.length}` },
            { name: '④ 无 console/page error', pass: errors.length === 0, detail: errors.slice(0, 3).join(' | ') }
        ];
        const failed = checks.filter(c => !c.pass).length;
        out = { result, checks, errors: errors.slice(0, 6), failed };
    } catch (err) {
        out = { fatal: String(err).slice(0, 600), errors: errors.slice(0, 6), failed: 1 };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 1));
    if (out.failed > 0) process.exitCode = 1;
})();
