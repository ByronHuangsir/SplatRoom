// 色调突变复现 v3：**真实鼠标拖拽**（用户的实际操作）。慢速程序化旋转不会触发
// cameraMotion.moving → engaged，所以 v2 复现不到；这里用 page.mouse 真拖。
//
// 采样：拖拽期间按 ~8 Hz 抓图（每张图算 p50/p90/p95/mean）并同时读运行时状态
// （minContribution / minPixelSize / renderScale / engaged / 真实画布分辨率）。
// 判据：p90/mean 出现"保持住"的阶跃（而非单帧抖动）时，看哪一项状态同帧变化。
//
// usage: node docs/probes/probe-tone-drag.cjs [--fr=0.35] [--elev=-15] [--az=150] [--secs=8] [--tag=x]
const puppeteer = require('puppeteer-core');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const fs = require('fs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const FR = parseFloat(arg('fr', '0.35'));
const ELEV = parseFloat(arg('elev', '-15'));
const AZ = parseFloat(arg('az', '150'));
const SECS = parseFloat(arg('secs', '8'));
const TAG = arg('tag', 'drag');
const VW = parseInt(arg('w', '1280'), 10);
const VH = parseInt(arg('h', '800'), 10);
const FORCE_GPU = parseFloat(arg('forcegpu', '0')) || 0;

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
        await page.setViewport({ width: VW, height: VH });
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(() => { try { window.scene.events.fire('grid.setVisible', true); } catch (e) {} });
        if (FORCE_GPU > 0) {
            // 把运动帧谎报成 FORCE_GPU 毫秒 ⇒ 控制器一定会 engage（用于在本机复现降级带来的画面跳变）
            await page.evaluate((ms) => {
                window.scene.motionQuality.forceMovingGpuMs = ms;
            }, FORCE_GPU);
            console.log(`[force] motionQuality.forceMovingGpuMs = ${FORCE_GPU}（模拟慢机器）`);
        }
        await page.evaluate(async () => {
            const buf = await fetch('./splat_38000.ply').then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: 'splat_38000.ply', contents: new File([buf], 'splat_38000.ply') }]);
        });
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 600000 });
        await sleep(10000);

        await page.evaluate((fr, elev, az) => {
            const sc = window.scene;
            const cam = sc.camera;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            cam.focus({ focalPoint: cam.focalPoint, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * fr, speed: 0 });
            cam.setAzimElev(az, elev, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        }, FR, ELEV, AZ);
        await sleep(3000);

        const clip = { x: Math.round(VW * 0.23), y: 80, width: Math.round(VW * 0.73), height: VH - 120 };
        const readState = () => page.evaluate(() => {
            const sc = window.scene;
            const g = sc.app.scene.gsplat;
            const mq = sc.motionQuality;
            const gd = sc.app.graphicsDevice;
            return {
                mc: g ? g.minContribution : null,
                mps: g ? g.minPixelSize : null,
                rs: mq ? mq.renderScale : null,
                eng: mq ? mq.engaged : null,
                auto: mq ? mq.autoEngaged : null,
                cw: gd.width, chh: gd.height,
                azim: +sc.camera.azim.toFixed(2)
            };
        });
        const shot = async (label) => {
            const buf = await page.screenshot({ clip, encoding: 'binary' });
            const st = stats(buf);
            const rs = await readState();
            rows.push({ label, t: Date.now(), ...st, ...rs });
        };

        // 静止基线 8 张
        for (let i = 0; i < 8; i++) { await shot('pre'); await sleep(120); }

        // 真实拖拽：按下 → 连续小幅移动 → 抬起
        const cx = Math.round(VW * 0.6), cy = Math.round(VH * 0.52);
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        const steps = Math.round(SECS * 1000 / 16);
        for (let i = 0; i < steps; i++) {
            const dx = Math.round(Math.sin(i / 18) * 3);   // 左右往复，模拟来回拖拽
            await page.mouse.move(cx + (i % 2 === 0 ? dx : 0), cy + (i % 3 === 0 ? dx : 0));
            // 每 4 步抓一张（≈8Hz，screenshot 本身也要几十 ms）
            if (i % 4 === 0) await shot('drag');
        }
        await page.mouse.up();
        await sleep(300);
        // 松手后 12 张
        for (let i = 0; i < 12; i++) { await shot('post'); await sleep(120); }

        console.log(`样本 ${rows.length}（fr ${FR}, az ${AZ}, elev ${ELEV}, 拖拽 ${SECS}s）`);
        console.log('i   label  azim    mean   p50   p90   p95   mc  mps   rs   eng  auto  canvas');
        let t0 = rows[0].t;
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            let flag = '';
            if (i > 0) {
                const p = rows[i - 1];
                const d90 = r.p90 - p.p90, dm = r.mean - p.mean;
                if (Math.abs(d90) > 8 || Math.abs(dm) > 5) {
                    flag = `  <== Δp90=${d90.toFixed(1)} Δmean=${dm.toFixed(1)}` +
                        (p.mc !== r.mc ? ` mc ${p.mc}->${r.mc}` : '') +
                        (p.mps !== r.mps ? ` mps ${p.mps}->${r.mps}` : '') +
                        (p.rs !== r.rs ? ` rs ${p.rs}->${r.rs}` : '') +
                        (p.eng !== r.eng ? ` eng ${p.eng}->${r.eng}` : '') +
                        (p.cw !== r.cw ? ` canvas ${p.cw}x${p.chh}->${r.cw}x${r.chh}` : '');
                }
            }
            console.log(
                String(i).padStart(3), r.label.padEnd(5), r.azim.toFixed(1).padStart(6),
                r.mean.toFixed(1).padStart(6), r.p50.toFixed(0).padStart(5), r.p90.toFixed(0).padStart(5), r.p95.toFixed(0).padStart(5),
                String(r.mc).padStart(3), String(r.mps).padStart(3), String(r.rs).padStart(4),
                String(r.eng).padStart(5), String(r.auto).padStart(5),
                `${r.cw}x${r.chh}`, flag
            );
        }
        fs.writeFileSync(`_tmp/tone-drag-${TAG}.json`, JSON.stringify(rows, null, 1));
        console.log(`\nJSON -> _tmp/tone-drag-${TAG}.json`);
        await page.close();
    } finally {
        await browser.close();
    }
})();
