// unified 材质 culling 参数取证（2026-10-21）
//
// 背景：`src/shaders/splat-shader-wgsl.ts` 顶点着色器里有
//   `if (max(l1, l2) < uniform.minPixelSize) { return false; }`
// 而 `__SPLATROOM_MIN_PIXEL_SIZE__ = 1..8` 实测**画面逐项不变** ⇒ 该 uniform 可能是 0/未绑定
// ⇒ 所有亚像素高斯也被画出来（overdraw 爆炸）。SuperSplat 默认会剔掉它们。
//
// 本探针：找到 unified 材质 → 打印参数表 → 直接 setParameter('minPixelSize', N)，
// 看画面是否真的变化（以及变多少）。
//
// usage: node docs/probes/probe-material-cull.cjs [--fr=0.35] [--az=130] [--model=splat_38000.ply]
const puppeteer = require('puppeteer-core');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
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

        const found = await page.evaluate(() => {
            const sc = window.scene;
            const g = sc.app.scene.gsplat;
            const out = { gsplat: {}, matParams: [], fog: null };
            for (const k of ['minPixelSize', 'minContribution', 'useFog', 'radialSorting', 'colorRampIntensity', '_splatBudget', 'lodUpdateDistance', 'lodUpdateAngle', '_debug', '_enableIds']) {
                try { out.gsplat[k] = g[k]; } catch (e) { out.gsplat[k] = '<err>'; }
            }
            try {
                const f = sc.app.scene.fog;
                out.fog = f ? { type: f.type, color: f.color && f.color.toString(), start: f.start, end: f.end, density: f.density } : null;
            } catch (e) { out.fog = '<err>'; }
            try {
                const mat = g._material;
                out.matId = mat ? mat.id : null;
                out.matName = mat ? mat.name : null;
                out.matUniq = mat ? mat.uniqueName : null;
                out.matParams = mat && mat.parameters ? Object.keys(mat.parameters) : [];
                out.mpsParam = mat && mat.parameters ? (Array.isArray(mat.parameters.minPixelSize) ? mat.parameters.minPixelSize[0] : mat.parameters.minPixelSize) : null;
            } catch (e) { out.matErr = String(e).slice(0, 120); }
            return out;
        });
        console.log('gsplat 参数:', JSON.stringify(found.gsplat));
        console.log('fog:', JSON.stringify(found.fog));
        console.log('material:', found.matId, found.matName, 'uniq=', found.matUniq);
        console.log('material params:', JSON.stringify(found.matParams));
        console.log('material.minPixelSize =', found.mpsParam);

        const clip = { x: 300, y: 80, width: 940, height: 700 };
        const setParam = async (v) => {
            const r = await page.evaluate((id, val) => {
                const mat = window.scene.app.scene.gsplat._material;
                if (!mat) return { ok: false };
                try {
                    mat.setParameter('minPixelSize', val);
                    mat.update();
                } catch (e) { return { ok: false, err: String(e).slice(0, 120) }; }
                const got = mat.parameters && mat.parameters.minPixelSize;
                window.scene.forceRender = true;
                return { ok: true, got: Array.isArray(got) ? got[0] : got };
            }, unified.id, v);
            await sleep(700);
            await page.evaluate(() => { window.scene.forceRender = true; });
            await sleep(300);
            return r;
        };

        console.log('\n在材质上直接设 minPixelSize：');
        console.log('值    回读   mean   p50   p90   p95');
        const rows = [];
        for (const v of [0, 1, 2, 3, 5, 8, 0]) {
            const r = await setParam(v);
            const st = stats(await page.screenshot({ clip, encoding: 'binary' }));
            rows.push({ v, ...st, got: r.got });
            console.log(String(v).padStart(3), String(r.got).padStart(6), st.mean.toFixed(1).padStart(6),
                st.p50.toFixed(0).padStart(5), st.p90.toFixed(0).padStart(5), st.p95.toFixed(0).padStart(5));
        }
        const base = rows[0];
        console.log('\n相对 0 的变化：');
        for (const r of rows.slice(1)) {
            console.log(`  mps=${r.v}: Δmean=${(r.mean - base.mean).toFixed(1)} Δp50=${(r.p50 - base.p50).toFixed(0)} Δp90=${(r.p90 - base.p90).toFixed(0)}`);
        }
        await page.close();
    } finally {
        await browser.close();
    }
})();
