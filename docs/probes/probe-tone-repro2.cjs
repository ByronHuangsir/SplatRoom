// 色调突变复现 v2（2026-10-21 12:xx）
//
// 为什么要重做：用户第三段录屏里，色调变化是**单帧完成**的（3.067s / 9.10s / 21.53s），
// 且伴随 R−B 上跳 +2.5~3、p95 上跳 +14~21（不是变暗、是"更亮更朦胧"）。上一版探针
// （probe-tone-repro.cjs）只按 1s 抓图算 mean、状态按 100ms 轮询，**采不到单帧阶跃**。
//
// 本版做三件事：
//   ① 连续旋转（0.5°/步）+ 每步抓图算 p50/p90/p95/mean（~15-25 Hz 采样，够抓到"保持住的阶跃"）；
//   ② 每步同时记录所有"能整体改画面"的运行时状态（renderScale / engaged / minContribution /
//      minPixelSize / targetSize / bands / 排序模式）；
//   ③ 输出 CSV + 自动标出「p90 相邻跳变 > 8 且运动量不小」的样本，便于按状态二分。
//
// usage: node docs/probes/probe-tone-repro2.cjs [--az0=100] [--az1=260] [--step=0.5] [--fr=0.35] [--rest]
const puppeteer = require('puppeteer-core');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const fs = require('fs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (name, dflt) => {
    const hit = process.argv.find(a => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : dflt;
};
const AZ0 = parseFloat(arg('az0', '100'));
const AZ1 = parseFloat(arg('az1', '260'));
const STEP = parseFloat(arg('step', '0.5'));
const FR = parseFloat(arg('fr', '0.35'));
const ELEV = parseFloat(arg('elev', '-15'));
const TAG = arg('tag', 'run');
const WITH_REST = process.argv.includes('--rest');
const BANDS = arg('bands', null);
const MODEL = arg('model', 'splat_38000.ply');
const URL = arg('url', 'http://localhost:3100/?gpu=webgpu');

const stats = (buf) => {
    const img = decodePng(buf);
    const { width: w, height: h, channels: ch, data } = img;
    const lums = [];
    for (let y = 0; y < h; y += 2) {
        for (let x = 0; x < w; x += 2) {
            const o = (y * w + x) * ch;
            lums.push(0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]);
        }
    }
    lums.sort((a, b) => a - b);
    const q = (p) => lums[Math.min(lums.length - 1, Math.floor(lums.length * p))];
    let s = 0;
    for (const l of lums) s += l;
    return { mean: s / lums.length, p50: q(0.5), p90: q(0.9), p95: q(0.95) };
};

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    const rows = [];
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        // 复现用户环境：网格开（顶栏"网格"是开着的），LOD/降级保持默认
        await page.evaluate((bands) => {
            try { window.scene.events.fire('grid.setVisible', true); } catch (e) {}
            if (bands !== null) { try { window.scene.events.fire('view.setBands', bands); } catch (e) {} }
        }, BANDS === null ? null : parseInt(BANDS, 10));
        await page.evaluate(async (model) => {
            const buf = await fetch('./' + model).then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: model, contents: new File([buf], model) }]);
        }, MODEL);
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 600000 });
        await sleep(10000);

        await page.evaluate((fr, elev) => {
            const sc = window.scene;
            const cam = sc.camera;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            cam.focus({ focalPoint: cam.focalPoint, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * fr, speed: 0 });
            cam.setAzimElev(100, elev, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        }, FR, ELEV);
        await sleep(3000);

        const clip = { x: 300, y: 80, width: 940, height: 700 };
        const readState = () => page.evaluate(() => {
            const sc = window.scene;
            const g = sc.app.scene.gsplat;
            const mq = sc.motionQuality;
            const cam = sc.camera;
            return {
                mc: g ? g.minContribution : null,
                mps: g ? g.minPixelSize : null,
                rs: mq ? mq.renderScale : null,
                engaged: mq ? mq.engaged : null,
                auto: mq ? mq.autoEngaged : null,
                mcApplied: mq ? mq.minContribution : null,
                tw: sc.targetSize.width, th: sc.targetSize.height,
                azim: cam.azim, elev: cam.elev,
                dist: cam.distance
            };
        });

        const sweep = async (azim, label) => {
            await page.evaluate((a, elev) => {
                const cam = window.scene.camera;
                cam.setAzimElev(a, elev, 0);
                if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
                window.scene.forceRender = true;
            }, azim, ELEV);
            const buf = await page.screenshot({ clip, encoding: 'binary' });
            const st = stats(buf);
            const rs = await readState();
            rows.push({ label, azim, ...st, ...rs, t: Date.now() });
        };

        // 连续旋转（模拟拖拽：一步一步走）
        for (let az = AZ0; az <= AZ1; az += STEP) {
            await sweep(az, 'sweep');
        }
        // 停在同一机位若干次采样（静止态），验证"停止后是否回落到同一水平"
        if (WITH_REST) {
            for (let i = 0; i < 12; i++) {
                await sleep(120);
                await sweep(AZ1, 'rest');
            }
        }

        console.log(`样本 ${rows.length} 条（az ${AZ0}→${AZ1}, step ${STEP}, fr ${FR}）`);
        console.log('i    label  azim   mean   p50   p90   p95   mc  mps  rs   eng  tw    th');
        let flagged = 0;
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            let flag = '';
            if (i > 0) {
                const p = rows[i - 1];
                const d90 = r.p90 - p.p90, dmean = r.mean - p.mean;
                const azStep = Math.abs(r.azim - p.azim);
                // 运动量小（azStep <= 2°）却出现大阶跃 = 状态切换嫌疑
                if ((Math.abs(d90) > 8 || Math.abs(dmean) > 5) && azStep <= 2) {
                    flag = `  <== Δp90=${d90.toFixed(1)} Δmean=${dmean.toFixed(1)} (state: mc ${p.mc}->${r.mc}, mps ${p.mps}->${r.mps}, rs ${p.rs}->${r.rs}, eng ${p.engaged}->${r.engaged})`;
                    flagged++;
                }
            }
            console.log(
                String(i).padStart(3), r.label.padEnd(5), r.azim.toFixed(1).padStart(6),
                r.mean.toFixed(1).padStart(6), r.p50.toFixed(0).padStart(5), r.p90.toFixed(0).padStart(5), r.p95.toFixed(0).padStart(5),
                String(r.mc).padStart(3), String(r.mps).padStart(3), String(r.rs).padStart(4),
                String(r.engaged).padStart(5), String(r.tw).padStart(5), String(r.th).padStart(5), flag
            );
        }
        console.log(`\n低运动量下的阶跃样本: ${flagged}`);
        fs.writeFileSync(`_tmp/tone-repro2-${TAG}.json`, JSON.stringify(rows, null, 1));
        console.log(`CSV/JSON -> _tmp/tone-repro2-${TAG}.json`);
        await page.close();
    } finally {
        await browser.close();
    }
})();
