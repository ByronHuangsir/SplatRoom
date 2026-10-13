// elevation 扫描：判断「远层覆盖近层」的排序反转从哪个仰角开始（2026-10-12）
//
// 夹具 gen-coplanar-floor-ply.cjs：地板 y=0（蓝，1M）+ 另一层 y=±3（红，200k）。
// 对每一档 elevation，用「哪一层压在上面」判断排序方向是否正确：
//   近层压在上面 = 正确（back-to-front）；远层压在上面 = 排序反转。
//
// usage: node docs/probes/probe-elev-sweep.cjs "<baseUrl>" <model> <underY>
//   underY 是红层的 y（+3 或 -3），用来算每个仰角下谁是近层。
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const BASE = process.argv[2] || 'http://localhost:3621';
const MODEL = process.argv[3] || 'floor1m.ply';
const UNDER_Y = parseFloat(process.argv[4] || '-3');
const W = 480, H = 270;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const step = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 1800000,
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    try {
        for (const gpu of ['webgpu', 'webgl2']) {
            const page = await browser.newPage();
            await page.setViewport({ width: 1024, height: 700 });
            page.on('pageerror', e => step(`${gpu} pageerror: ` + String(e).slice(0, 140)));
            await page.goto(`${BASE}/?gpu=${gpu}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
            await page.waitForFunction('!!window.scene', { timeout: 120000 });
            await sleep(1500);
            await page.evaluate(() => { globalThis.__SPLATROOM_TIER_LOD__ = false; globalThis.__SPLATROOM_MOTION_QUALITY__ = false; globalThis.__SPLATROOM_MOTION_CONTRIBUTION__ = false; globalThis.__SPLATROOM_MIN_PIXEL_SIZE__ = false; });
            await page.evaluate((m) => { fetch('./' + m).then(r => r.arrayBuffer()).then(buf => window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }])).catch(() => { }); }, MODEL);
            { const t0 = Date.now(); let n = 0; while (Date.now() - t0 < 300000) { await sleep(2000); n = await page.evaluate(() => window.scene.getElementsByType('splat').length).catch(() => 0); if (n > 0) break; } step(`${gpu} splats=${n}`); if (!n) { await page.close(); continue; } }
            await sleep(7000);

            const rows = await page.evaluate(async (o) => {
                const scene = window.scene, cam = scene.camera;
                globalThis.__SPLATROOM_TIER_LOD__ = false;
                globalThis.__SPLATROOM_MOTION_QUALITY__ = false;
                globalThis.__SPLATROOM_MOTION_CONTRIBUTION__ = false;
                globalThis.__SPLATROOM_MIN_PIXEL_SIZE__ = false;
                const stat = async () => {
                    const d = await scene.events.invoke('render.offscreen', o.w, o.h);
                    const p = new Uint8ClampedArray(d.buffer ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d);
                    let lit = 0, red = 0, blue = 0;
                    for (let i = 0; i < o.w * o.h; i++) {
                        const r = p[i * 4], g = p[i * 4 + 1], b = p[i * 4 + 2];
                        if (r + g + b > 24) { lit++; if (r > b + 12) red++; else if (b > r + 12) blue++; }
                    }
                    return { lit: +(lit / (o.w * o.h) * 100).toFixed(1), red: +(red / Math.max(1, lit) * 100).toFixed(1), blue: +(blue / Math.max(1, lit) * 100).toFixed(1) };
                };
                const pose = async (azim, elev, settle = 1300) => {
                    if (typeof cam.setAzimElev === 'function') cam.setAzimElev(azim, elev);
                    else { cam.azim = azim; cam.elevation = elev; }
                    cam.ortho = false;
                    cam.onUpdate(0);
                    scene.forceRender = true;
                    await new Promise(r => setTimeout(r, settle));
                };
                const camY = () => {
                    try {
                        const e = cam.mainCamera || cam.entity || cam.node;
                        const p = e && e.getPosition ? e.getPosition() : null;
                        return p ? +p.y.toFixed(2) : null;
                    } catch (e2) { return null; }
                };
                const out = [];
                for (const elev of [90, 75, 60, 45, 30, 15, 0, -15, -30, -45, -60, -75, -90]) {
                    await pose(0, elev);
                    out.push({ elev, camY: camY(), ...(await stat()) });
                }
                return out;
            }, { w: W, h: H });

            // 谁更近：相机在 +Y 侧（elev>0）时 y 大者近；elev<0 时 y 小者近
            step(`[${gpu}] underY=${UNDER_Y}  扫描（near=按几何应压在上面的一层）`);
            for (const r of rows) {
                // 相机 y 符号（实测）决定谁更近：相机在 +Y 侧 ⇒ y 大的那层近
                const camAbove = (r.camY === null) ? (r.elev < 0) : (r.camY > 0);
                const redNear = camAbove ? (UNDER_Y > 0) : (UNDER_Y < 0);
                const want = redNear ? 'red' : 'blue';
                const got = r.red > r.blue ? 'red' : 'blue';
                const ok = (r.red > 60 || r.blue > 60) && want === got;
                step(`  elev=${String(r.elev).padStart(4)} camY=${String(r.camY).padStart(8)}  lit=${String(r.lit).padStart(5)}%  red=${String(r.red).padStart(5)}%  blue=${String(r.blue).padStart(5)}%  期望顶层=${want} 实际=${got}  ${ok ? 'OK' : '✗ 远层压住近层'}`);
            }
            await page.close();
        }
    } catch (e) {
        console.log('FATAL ' + String(e).slice(0, 400));
    } finally {
        await browser.close();
    }
})();
