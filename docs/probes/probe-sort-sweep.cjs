// 排序扫描探针（2026-10-13）—— 把"引擎当帧参数"与"画面结果"逐角度绑在同一行
//
// 这是判断排序缺陷的**唯一可靠判据**：单独看画面分不清"键算错 / 并列拆不开 / 结果没用上"；
// 单独看参数也不知道它有没有真的造成错。两者对齐后，矛盾无处藏身。
//
// 对每个仰角记录：
//   • 引擎侧：cameraPos、minDist、maxDist、range、cameraBin、numBits（Patch 14 钩子）
//   • 几何侧：两层各自的 dist = dot(center-camPos, camDirZ) - minDist，以及它落进哪个 bin
//   • 画面侧：红/蓝占比（地板=冷蓝 y=0，地下=暖红 y=-3）
// 期望：近层（dist 大 ⇒ bin 大 ⇒ 键大 ⇒ 后画）应当压住远层。
//
// ⚠️ 坐标陷阱（踩过一次，写在这里免得再踩）：**导入时 Y 轴会翻转**。
//    夹具按 PLY 语义写 y=-3 的"地下层"，进到应用里变成 **y=+3**（在地板上方）。
//    判据若按 PLY 坐标推"谁近"，结论会整体反过来，导致"其实是对的"被判成错。
//    默认 `--flip-y=1`：把 PLY 的 under-y 取反后再参与几何计算。
//
// usage: node docs/probes/probe-sort-sweep.cjs "<baseUrl>" [model] [--gpu=webgpu] [--under-y=-3] [--flip-y=1]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');

const arg = (n, d) => { const h = process.argv.slice(2).find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const BASE = process.argv[2] || 'http://localhost:3621';
const MODEL = process.argv[3] || 'floor1m.ply';
const GPU = arg('gpu', 'webgpu');
const UNDER_Y_PLY = parseFloat(arg('under-y', '-3'));
const UNDER_Y = arg('flip-y', '1') === '1' ? -UNDER_Y_PLY : UNDER_Y_PLY;   // PLY → 应用内（Y 翻转）
const W = 480, H = 270;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const step = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 1800000,
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', e => step('pageerror: ' + String(e).slice(0, 160)));
        await page.goto(`${BASE}/?gpu=${GPU}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(1500);
        await page.evaluate(() => {
            globalThis.__SPLATROOM_TIER_LOD__ = false;
            globalThis.__SPLATROOM_MOTION_QUALITY__ = false;
            globalThis.__SPLATROOM_MOTION_CONTRIBUTION__ = false;
            globalThis.__SPLATROOM_MIN_PIXEL_SIZE__ = false;
            globalThis.__SPLATROOM_IMPORT_FULL__ = true;
            globalThis.__SPLATROOM_SORT_DEBUG__ = { keepKeys: 1 };
        });
        await page.evaluate((m) => {
            fetch('./' + m).then(r => r.arrayBuffer()).then(buf => window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }])).catch(() => { });
        }, MODEL);
        {
            const t0 = Date.now(); let n = 0;
            while (Date.now() - t0 < 300000) { await sleep(2000); n = await page.evaluate(() => window.scene.getElementsByType('splat').length).catch(() => 0); if (n > 0) break; }
            step(`splats=${n}`);
            if (!n) { await page.close(); return; }
        }
        await sleep(8000);

        const rows = await page.evaluate(async (o) => {
            const scene = window.scene, cam = scene.camera;
            const dbg = globalThis.__SPLATROOM_SORT_DEBUG__;
            const grab = async () => {
                const d = await scene.events.invoke('render.offscreen', o.w, o.h);
                const p = new Uint8ClampedArray(d.buffer ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d);
                let lit = 0, red = 0, blue = 0;
                for (let i = 0; i < o.w * o.h; i++) {
                    const q = i * 4, r = p[q], g = p[q + 1], b = p[q + 2];
                    if (r + g + b > 24) { lit++; if (r > b + 12) red++; else if (b > r + 12) blue++; }
                }
                return { lit: +(lit / (o.w * o.h) * 100).toFixed(1), red: +(red / Math.max(1, lit) * 100).toFixed(1), blue: +(blue / Math.max(1, lit) * 100).toFixed(1) };
            };
            const pose = async (azim, elev, settle = 2200) => {
                if (typeof cam.setAzimElev === 'function') cam.setAzimElev(azim, elev);
                else { cam.azim = azim; cam.elevation = elev; }
                cam.ortho = false; cam.onUpdate(0); scene.forceRender = true;
                await new Promise(r => setTimeout(r, settle));
            };
            const out = [];
            for (const elev of [90, 60, 30, 0, -30, -60, -90]) {
                await pose(0, elev);
                const L = dbg && dbg.last, B = dbg && dbg.lastBin;
                const img = await grab();
                const row = { elev, img, params: null, geom: null };
                if (L && B) {
                    row.params = {
                        camY: +L.cameraPos[1].toFixed(2),
                        camFwd: L.cameraDir.map(v => +v.toFixed(3)),
                        minDist: +L.minDist.toFixed(3), maxDist: +L.maxDist.toFixed(3),
                        range: +L.range.toFixed(3), cameraBin: B.cameraBin, numBits: L.numBits,
                        elementCount: L.elementCount, srReuse: L.srReuse
                    };
                    // 几何复算：camDirZ = -forward（PlayCanvas 相机看向 -Z，getZ() 是 +Z = 背离视线）
                    const cz = L.cameraDir.map(v => -v);
                    const cp = L.cameraPos;
                    const proj = (y) => (0 - cp[0]) * cz[0] + (y - cp[1]) * cz[1] + (0 - cp[2]) * cz[2];
                    const pFloor = proj(0), pUnder = proj(o.underY);
                    const dFloor = pFloor - L.minDist, dUnder = pUnder - L.minDist;
                    const binOf = (d) => Math.min(31, Math.max(0, Math.floor(Math.max(0, Math.min(31.999, d / (L.range || 1) * 32)))));
                    row.geom = {
                        camDirZ: cz.map(v => +v.toFixed(3)),
                        projFloor: +pFloor.toFixed(3), projUnder: +pUnder.toFixed(3),
                        distFloor: +dFloor.toFixed(4), distUnder: +dUnder.toFixed(4),
                        binFloor: binOf(dFloor), binUnder: binOf(dUnder),
                        // dist 大 ⇒ bin 大 ⇒ 键大 ⇒ 后画 ⇒ 应当在上
                        shouldBeOnTop: dFloor > dUnder ? 'blue(floor)' : 'red(under)'
                    };
                }
                out.push(row);
            }
            return out;
        }, { w: W, h: H, underY: UNDER_Y });

        step(`gpu=${GPU} model=${MODEL} underY=${UNDER_Y}`);
        const bad = [];
        for (const r of rows) {
            if (!r.params) { step(`  elev=${r.elev} 无钩子数据（非 unified 通路？） img=${JSON.stringify(r.img)}`); continue; }
            const g = r.geom, p = r.params;
            const got = r.img.red > r.img.blue ? 'red(under)' : 'blue(floor)';
            // |elev| 很小（侧视）时两层在屏幕上**左右分离**、几乎不重叠 ⇒ 颜色本就各占一半，
            // "谁压住谁"没有意义，不适用纯色判据（否则会把正常画面误判为失败）。
            const applicable = Math.abs(r.elev) >= 15;
            const ok = !applicable || (got === g.shouldBeOnTop && Math.max(r.img.red, r.img.blue) > 90);
            if (!ok) bad.push(r.elev);
            step(`  elev=${String(r.elev).padStart(4)} camY=${String(p.camY).padStart(7)} | minDist=${String(p.minDist).padStart(8)} range=${String(p.range).padStart(5)} camBin=${p.cameraBin} | ` +
                `distFloor=${String(g.distFloor).padStart(7)} distUnder=${String(g.distUnder).padStart(7)} bin F=${g.binFloor}/U=${g.binUnder} | ` +
                `lit=${String(r.img.lit).padStart(5)}% red=${String(r.img.red).padStart(5)}% blue=${String(r.img.blue).padStart(5)}% | 期望=${g.shouldBeOnTop} 实际=${got} ${ok ? 'OK' : '✗'}`);
        }
        step(bad.length ? `✗ 失败角度: ${bad.join(', ')}` : '✓ 全部角度正确');
        await page.close();
    } catch (e) {
        console.log('FATAL ' + String(e).slice(0, 500));
    } finally {
        await browser.close();
    }
})();
