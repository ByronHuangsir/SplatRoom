// 用户真实模型复现：导入 gs.ply（765 万点）→ 绕 X 轴旋转 90° → 环模式 → 全屏框选。
// 先诊断：导入耗时、旋转后模型朝向、框选结果、截图。
// usage: node docs/verify/verify-gs-model.cjs [url] [model] [rotDeg]
const puppeteer = require('puppeteer-core');
const path = require('path');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const TARGET = process.argv[2] || 'http://localhost:3000/';
const MODEL = process.argv[3] || 'gs.ply';
const ROT = Number(process.argv[4] || 90);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
        protocolTimeout: 3600000
    });
    const errors = [];
    let out = null;
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', e => errors.push('pageerror: ' + String(e).slice(0, 250)));
        page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('[step]')) errors.push('console: ' + m.text().slice(0, 200)); });

        console.error('[step] goto');
        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);

        console.error('[step] import ' + MODEL);
        const t0 = Date.now();
        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        const importMs = Date.now() - t0;

        console.error('[step] wait splat ready');
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 1500000, polling: 1000 });
        await sleep(5000);

        const result = await page.evaluate(async (rotDeg) => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const scene = window.scene;
            const splat = scene.getElementsByType('splat')[0];
            const state = splat.splatData.getProp('state');
            const total = splat.splatData.numSplats;
            const count = () => { let n = 0; for (let i = 0; i < total; i++) if ((state[i] & 1) !== 0) n++; return n; };

            scene.events.fire('selection', splat);
            await sleep2(800);

            // 绕 X 轴旋转
            splat.entity.setLocalEulerAngles(rotDeg, 0, 0);
            await sleep2(2000);

            // 记录旋转后世界变换
            const wt = splat.entity.getWorldTransform().data;
            const wtTxt = [wt[0], wt[1], wt[2], wt[4], wt[5], wt[6], wt[8], wt[9], wt[10]].map(v => +v.toFixed(3)).join(',');

            scene.events.fire('camera.focus');
            await sleep2(6000);
            scene.events.fire('camera.setMode', 'rings');
            scene.events.fire('selection.setUseDepth', true);
            await sleep2(3000);

            // 全屏框选
            scene.events.fire('selection.resetRange');
            await sleep2(1000);
            const tPick0 = Date.now();
            await scene.events.invoke('select.rect', 'set', { start: { x: 0, y: 0.25 }, end: { x: 1, y: 0.44 } });
            await sleep2(8000);
            const pickMs = Date.now() - tPick0;

            const cam = scene.camera.camera;
            const camPos = cam.getPosition ? null : null;
            return {
                total, rotDeg, wt: wtTxt,
                fullSelect: count(), pickMs,
                mode: scene.events.invoke('camera.mode'),
                targetSize: scene.targetSize
            };
        }, ROT);

        const shot = path.join(__dirname, '..', '..', '_tmp', 'gs-model-shot.png');
        await page.screenshot({ path: shot });

        out = { importMs, result, shot, errors: errors.slice(0, 8), failed: 0 };
    } catch (err) {
        out = { fatal: String(err).slice(0, 500), errors: errors.slice(0, 8), failed: 1 };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 2));
    if (out.failed > 0) process.exitCode = 1;
})();
