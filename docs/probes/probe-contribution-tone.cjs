// 运动期贡献剔除（minContribution 高值）的画面影响（2026-10-21）
//
// 为什么补测：`core/motion-quality.ts` 的阶梯在 engaged 时会把 `minContribution` 抬到
// A 档 800 / B 档 1500 / C 档 4000（静止基线 3）。此前只测过 `3 vs 0`（= 关掉剔除），
// **从未测过"engaged 的高值"** —— 而用户是 1918×1026 的 Electron，帧时间很可能真的进降级。
// 这正好能解释"运动期画面变薄变暗、停手后恢复变亮"（= 用户说的色调突变）。
//
// 做法：固定机位，把 `scene.motionQuality.contributionBase` 逐档设成 3 / 100 / 800 / 1500 / 4000，
// 每档截图算 mean/p50/p90/p95 + 一路 0.5° 扫描的 1° 敏感度。
//
// usage: node docs/probes/probe-contribution-tone.cjs [--fr=0.35] [--az=130]
const puppeteer = require('puppeteer-core');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched, cleanupOrphanBrowsers } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const FR = parseFloat(arg('fr', '0.35'));
const AZ = parseFloat(arg('az', '130'));
const MODEL = arg('model', 'splat_38000.ply');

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
    let s = 0, lit = 0;
    for (const l of lums) { s += l; if (l > 20) lit++; }
    return { mean: s / lums.length, p50: q(0.5), p90: q(0.9), p95: q(0.95), lit: lit / lums.length * 100 };
};

(async () => {
    cleanupOrphanBrowsers();
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(() => { try { window.scene.events.fire('grid.setVisible', false); } catch (e) {} });
        await page.evaluate(async (model) => {
            const buf = await fetch('./' + model).then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: model, contents: new File([buf], model) }]);
        }, MODEL);
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 600000 });
        await sleep(9000);
        await page.evaluate((fr, az) => {
            const sc = window.scene;
            const cam = sc.camera;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            cam.focus({ focalPoint: cam.focalPoint, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * fr, speed: 0 });
            cam.setAzimElev(az, -15, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        }, FR, AZ);
        await sleep(2500);

        const clip = { x: 300, y: 80, width: 940, height: 700 };
        const setMC = async (v) => {
            await page.evaluate((val) => {
                const sc = window.scene;
                sc.motionQuality.contributionBase = val;
                // 让 applyMinContribution 立刻落地
                sc.forceRender = true;
            }, v);
            await sleep(700);
            await page.evaluate(() => { window.scene.forceRender = true; });
            await sleep(300);
            return page.evaluate(() => {
                const g = window.scene.app.scene.gsplat;
                return { applied: g ? g.minContribution : null, base: window.scene.motionQuality.contributionBase };
            });
        };

        console.log(`固定机位 fr=${FR} az=${AZ}，逐档设 contributionBase`);
        console.log('设定   引擎值  mean   p50   p90   p95   lit%');
        const rows = [];
        for (const v of [3, 100, 800, 1500, 4000, 3]) {
            const st0 = await setMC(v);
            const st = stats(await page.screenshot({ clip, encoding: 'binary' }));
            rows.push({ v, ...st, applied: st0.applied });
            console.log(String(v).padStart(5), String(st0.applied).padStart(6), st.mean.toFixed(1).padStart(6),
                st.p50.toFixed(0).padStart(5), st.p90.toFixed(0).padStart(5), st.p95.toFixed(0).padStart(5), st.lit.toFixed(1).padStart(5));
        }
        const base = rows[0];
        console.log('\n相对 minContribution=3 的变化：');
        for (const r of rows.slice(1, -1)) {
            console.log(`  mc=${r.v}: Δmean=${(r.mean - base.mean).toFixed(1)}  Δp50=${(r.p50 - base.p50).toFixed(0)}  Δp90=${(r.p90 - base.p90).toFixed(0)}  Δlit%=${(r.lit - base.lit).toFixed(2)}`);
        }

        // 每档再测 1° 视角敏感度（az-2 .. az+2，0.5° 步进）
        console.log('\n各档的 1° 视角敏感度（az ' + (AZ - 2) + '→' + (AZ + 2) + '）：');
        for (const v of [3, 800, 1500, 4000]) {
            await setMC(v);
            const series = [];
            for (let az = AZ - 2; az <= AZ + 2 + 1e-6; az += 0.5) {
                await page.evaluate((a) => {
                    const cam = window.scene.camera;
                    cam.setAzimElev(a, -15, 0);
                    if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
                    window.scene.forceRender = true;
                }, az);
                await sleep(180);
                series.push(stats(await page.screenshot({ clip, encoding: 'binary' })));
            }
            let m1 = 0;
            for (let i = 0; i + 2 < series.length; i++) m1 = Math.max(m1, Math.abs(series[i + 2].p90 - series[i].p90));
            const means = series.map(s => s.mean);
            console.log(`  mc=${String(v).padStart(4)}: 1° max Δp90 ${m1.toFixed(1).padStart(5)} | mean ${Math.min(...means).toFixed(1)}~${Math.max(...means).toFixed(1)}`);
        }
        await page.close();
    } finally {
        await browser.close();
        cleanupOrphanBrowsers();
    }
})();
