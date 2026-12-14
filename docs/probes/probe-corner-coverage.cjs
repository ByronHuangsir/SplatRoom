// 一次性诊断：环模式 verify 里 ③「空白角点」到底有没有被椭球覆盖。
// 用途：3.24.9 复核时 ③ 在 (5,5)/(5,795)/(1275,795) 三处都选中了东西 —— 判断是
//   (a) 该模型（LOD 代理层）真有一个铺满全屏的巨高斯（探针"空白"前提不成立），还是
//   (b) RIM_LIMIT=1.25 容差太宽，把"明显空白"也吃进来。
// 判据：算这三个角点到**所有**高斯的 2σ 屏半径足迹比的最小值。
//   min ratio <= 1.0  ⇒ 真被覆盖（选它是正确行为，探针前提错）
//   1.0 < min <= 1.25 ⇒ 落在 rim 容差带里（可接受但偏宽）
//   > 1.25            ⇒ 应用真的误选 → 真 bug
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched, cleanupOrphanBrowsers } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const MODEL = arg('model', 'splat_dec300k.ply');
const FR = parseFloat(arg('fr', '0.35'));

(async () => {
    cleanupOrphanBrowsers();
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 1800000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(async (model) => {
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            const buf = await fetch('./' + model).then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: model, contents: new File([buf], model) }]);
        }, MODEL);
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 900000 });
        await sleep(5000);

        // 和 verify 完全同一机位
        await page.evaluate((fr) => {
            const sc = window.scene;
            sc.events.fire('camera.setMode', 'rings');
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const cam = sc.camera;
            cam.focus({ focalPoint: cam.focalPoint, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * fr, speed: 0 });
            cam.setAzimElev(305, -17, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        }, FR);
        await sleep(2500);

        const out = await page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const n = data.numSplats;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const s0 = data.getProp('scale_0'), s1 = data.getProp('scale_1'), s2 = data.getProp('scale_2');
            const st = data.getProp('state');
            const mul4 = (A, B) => {
                const o = new Array(16).fill(0);
                for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
                    let v = 0;
                    for (let k = 0; k < 4; k++) v += A[k * 4 + r] * B[c * 4 + k];
                    o[c * 4 + r] = v;
                }
                return o;
            };
            const cam = sc.camera;
            const { width: W, height: H } = sc.targetSize;
            const proj = Array.from(cam.camera.projectionMatrix.data);
            const vp = mul4(proj, Array.from(cam.camera.viewMatrix.data));
            const w = splat.entity.getWorldTransform().data;
            const near = cam.near;
            const pts = [{ x: 5, y: 5 }, { x: 5, y: H - 5 }, { x: W - 5, y: H - 5 }, { x: W - 5, y: 5 }];
            const best = pts.map(() => ({ ratio: Infinity, id: -1, rPx: 0 }));
            let giant = { rPx: 0, id: -1 };
            for (let i = 0; i < n; i++) {
                if (st && (st[i] & 6)) continue;
                const lx = xs[i], ly = ys[i], lz = zs[i];
                const px = w[0] * lx + w[4] * ly + w[8] * lz + w[12];
                const py = w[1] * lx + w[5] * ly + w[9] * lz + w[13];
                const pz = w[2] * lx + w[6] * ly + w[10] * lz + w[14];
                const cw = vp[3] * px + vp[7] * py + vp[11] * pz + vp[15];
                if (!(cw > near)) continue;
                const ndx = (vp[0] * px + vp[4] * py + vp[8] * pz + vp[12]) / cw;
                const ndy = (vp[1] * px + vp[5] * py + vp[9] * pz + vp[13]) / cw;
                if (ndx < -1.2 || ndx > 1.2 || ndy < -1.2 || ndy > 1.2) continue;
                const sx = (ndx * 0.5 + 0.5) * W;
                const sy = (1 - (ndy * 0.5 + 0.5)) * H;
                const a = Math.exp(s0[i]), b = Math.exp(s1[i]), c = Math.exp(s2[i]);
                const mx = a > b ? (a > c ? a : c) : (b > c ? b : c);
                const rPx = 2 * mx * 0.5 * H * proj[5] / cw;
                if (rPx > giant.rPx) giant = { rPx, id: i, sx, sy, cw };
                if (!(rPx > 1e-6)) continue;
                for (let k = 0; k < pts.length; k++) {
                    const r = Math.hypot(sx - pts[k].x, sy - pts[k].y) / rPx;
                    if (r < best[k].ratio) { best[k].ratio = r; best[k].id = i; best[k].rPx = rPx; }
                }
            }
            return { W, H, n, pts, best, giant, numSplats: splat.numSplats };
        });

        console.log(`模型 ${MODEL}  numSplats=${out.numSplats}  视口 ${out.W}x${out.H}`);
        console.log(`全场景最大屏半径高斯：#${out.giant.id} r=${out.giant.rPx.toFixed(0)}px 中心(${(out.giant.sx || 0).toFixed(0)},${(out.giant.sy || 0).toFixed(0)})`);
        out.pts.forEach((p, k) => {
            const b = out.best[k];
            const verdict = b.ratio <= 1.0 ? '真被覆盖（选它正确）' : b.ratio <= 1.25 ? '落在 rim 容差带' : '应用误选（真 bug）';
            console.log(`  角点 (${p.x},${p.y})  最小足迹比=${b.ratio.toFixed(3)}  ← #${b.id} r=${b.rPx.toFixed(0)}px   ⇒ ${verdict}`);
        });
        await page.close();
    } finally {
        await browser.close();
        cleanupOrphanBrowsers();
    }
})().catch((e) => { console.error(e); process.exit(1); });
