// 跟进探针：把两个问题钉死。
//
// A（选择）：probe-point-pick 发现 2/24 次"点在高斯中心上却选中 0 个"。
//   本段在真实失败点上做仪器化：
//     · 读 camera.mode（用户常用"环模式"会影响 select.point 的分支：rings 走 id 拾取）
//     · 对每个点击：7×7 框内"全部中心 / 非删除锁定中心"计数、最近中心距离（与 selection-core
//       完全同口径的投影）→ 判定失败是"框内没有可用中心"还是"有中心但选择算子丢了"
//   再加一轮**近景**（focus 到一根发丝结构）点击测试 —— 近景下细长高斯的中心密度才是用户场景。
//
// B（色调）：两个复现方向：
//   B1 近景方位角扫描（K1"只画一半"是在近景 dist=0.4456 量出来的；默认取景下已证无此问题）
//   B2 旋转过程逐 200ms 采帧，量 mean(t) 的**帧间跳变**（"突然的色调变化"= 跳变而不是平滑过渡），
//      同时记录 motionQuality / browseBudget / lod 状态。
//
// usage: node docs/probes/probe-followup.cjs [--url-base=http://localhost:3100]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const path = require('path');
const fs = require('fs');

const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';
const arg = (n, d) => { const h = process.argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const URL_BASE = arg('url-base', 'http://localhost:3100');
const SHOT_DIR = path.join(ROOT, '_tmp/followup');
const MODEL = 'splat_38000.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

fs.mkdirSync(SHOT_DIR, { recursive: true });

const analyze = (pngPath) => {
    const img = decodePng(fs.readFileSync(pngPath));
    const { width: w, height: h, channels: ch, data } = img;
    const lums = [];
    for (let y = 0; y < h; y += 2) {
        for (let x = 0; x < w; x += 2) {
            const o = (y * w + x) * ch;
            lums.push(0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]);
        }
    }
    lums.sort((a, b) => a - b);
    return {
        mean: +(lums.reduce((a, v) => a + v, 0) / lums.length).toFixed(1),
        litPct: +(lums.filter(v => v > 20).length / lums.length * 100).toFixed(1)
    };
};

const shot = async (page, name) => {
    const rect = await page.evaluate(() => {
        const c = document.querySelector('canvas');
        if (!c) return null;
        const r = c.getBoundingClientRect();
        return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height };
    });
    const p = path.join(SHOT_DIR, `${name}.png`);
    await page.screenshot({ path: p, clip: rect || undefined });
    return p;
};

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        const errs = [];
        page.on('pageerror', e => errs.push(String(e).slice(0, 160)));
        await page.goto(`${URL_BASE}/?gpu=webgpu`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(() => {
            try { globalThis.__SPLATROOM_MOTION_QUALITY__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_BROWSE_BUDGET__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_TIER_LOD__ = false; } catch (e) {}
        });
        log('导入…');
        await page.evaluate(async (m) => {
            const buf = await fetch('./' + m).then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 600000 });
        await sleep(6000);
        await page.evaluate(() => {
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
        });

        const camMode = await page.evaluate(() => {
            try { return window.scene.events.invoke('camera.mode'); } catch (e) { return 'ERR:' + e; }
        });
        log('camera.mode = ' + JSON.stringify(camMode));

        // ============ A：仪器化点击 ============
        // 与 selection-core 同口径投影（viewProj = proj*view，局部坐标经 worldTransform），
        // 统计 7×7 框内中心（全部 / 非删除锁定），再端到端 select.point
        const clickProbe = async (pts, tag) => {
            const rows = await page.evaluate(async (pts) => {
                const sc = window.scene;
                const els = []; sc.forEachElement(e => els.push(e));
                const splat = els.find(e => e.numSplats !== undefined);
                const data = splat.splatData;
                const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
                const state = data.getProp('state');
                const n = data.numSplats;
                const cam = sc.camera;
                const { width: W, height: H } = sc.targetSize;
                const proj = cam.camera.camera.projectionMatrix.data;
                const view = cam.camera.camera.viewMatrix.data;
                const world = splat.entity.getWorldTransform().data;
                const mul = (a, b, out) => {
                    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
                        out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
                    }
                };
                const tmp = new Float64Array(16), m = new Float64Array(16);
                mul(view, world, tmp); mul(proj, tmp, m);

                const countSelected = () => {
                    let c = 0;
                    for (let i = 0; i < state.length; i++) if (state[i] & 1) c++;
                    return c;
                };

                const out = [];
                for (const pt of pts) {
                    const px = pt.x, py = pt.y;
                    // 7×7 框内中心统计（预扫描一遍所有点）
                    let allC = 0, liveC = 0;
                    // 投影一趟 + 框计数（5M 一趟 ~几十 ms，每点一次可接受）
                    for (let i = 0; i < n; i++) {
                        if ((state[i] & 4) !== 0) continue; // deleted 不显示
                        const x = xs[i], y = ys[i], z = zs[i];
                        const vx = world[0] * x + world[4] * y + world[8] * z + world[12];
                        const vy = world[1] * x + world[5] * y + world[9] * z + world[13];
                        const vz = world[2] * x + world[6] * y + world[10] * z + world[14];
                        const cw = m[3] * vx + m[7] * vy + m[11] * vz + m[15];
                        if (!(cw > 1e-6)) continue;
                        const ndcX = (m[0] * vx + m[4] * vy + m[8] * vz + m[12]) / cw;
                        const ndcY = (m[1] * vx + m[5] * vy + m[9] * vz + m[13]) / cw;
                        if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1) continue;
                        const sx = Math.floor((ndcX * 0.5 + 0.5) * W);
                        const sy = Math.floor((0.5 - ndcY * 0.5) * H);
                        if (Math.abs(sx - px) <= 3 && Math.abs(sy - py) <= 3) liveC++;
                    }
                    sc.events.fire('select.none');
                    await new Promise(r => setTimeout(r, 120));
                    const before = countSelected();
                    await sc.events.invoke('select.point', 'set', { x: px / W, y: py / H });
                    await new Promise(r => setTimeout(r, 500));
                    const selected = countSelected() - before;
                    out.push({ x: px, y: py, liveIn7x7: liveC, selected });
                }
                sc.events.fire('select.none');
                return out;
            }, pts);
            let misses = 0;
            for (const r of rows) {
                if (r.selected === 0) misses++;
                log(`  [${tag}] click(${r.x},${r.y}) 框内活中心=${r.liveIn7x7} → 选中 ${r.selected}`);
            }
            log(`  [${tag}] 落空 ${misses}/${rows.length}`);
            return rows;
        };

        // 默认取景：复测两个已知失败点 + 周边点
        log('\nA1 默认取景复测（含已知失败点）');
        await clickProbe([{ x: 40, y: 40 }, { x: 200, y: 40 }, { x: 120, y: 40 }, { x: 40, y: 120 }, { x: 200, y: 120 }], 'default');

        // 近景：focus 到画面中一处发丝结构（用当前 focalPoint 缩短距离）
        await page.evaluate(() => {
            const cam = window.scene.camera;
            const fp = cam.focalPoint;
            cam.focus({ focalPoint: fp, radius: 0.3, speed: 0 });
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        });
        await sleep(2500);
        const closeShot = await shot(page, 'closeup');
        const closeA = analyze(closeShot);
        log(`\n近景机位: mean=${closeA.mean} litPct=${closeA.litPct}`);
        log('A2 近景点击（发丝区网格）');
        await clickProbe([
            { x: 320, y: 200 }, { x: 640, y: 200 }, { x: 960, y: 200 },
            { x: 320, y: 400 }, { x: 640, y: 400 }, { x: 960, y: 400 },
            { x: 320, y: 600 }, { x: 640, y: 600 }, { x: 960, y: 600 },
            { x: 500, y: 300 }, { x: 800, y: 500 }, { x: 1100, y: 350 }
        ], 'closeup');

        // ============ B1：近景方位角扫描（K1 复现尝试） ============
        log('\nB1 近景方位角扫描');
        const closeSweep = [];
        for (let az = 0; az < 360; az += 30) {
            await page.evaluate((az) => {
                const cam = window.scene.camera;
                cam.setAzimElev(az, -15, 0);
                if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
            }, az);
            await sleep(1200);
            const p = await shot(page, `closeup-az${az}`);
            const a = analyze(p);
            closeSweep.push({ az, ...a });
            log(`  az=${String(az).padStart(3)}  mean=${String(a.mean).padStart(6)}  litPct=${a.litPct}`);
        }

        // ============ B2：旋转过程帧间跳变 ============
        log('\nB2 旋转中 200ms 采帧（近景机位）');
        const series = [];
        // 恢复默认机位后旋转
        await page.evaluate(() => {
            const cam = window.scene.camera;
            const els = []; window.scene.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const fp = cam.focalPoint;
            cam.focus({ focalPoint: fp, radius: splat.framingRadius ? splat.framingRadius() * 0.5 : 1, speed: 0 });
            cam.setAzimElev(0, -15, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        });
        await sleep(2500);
        const start = Date.now();
        const sampler = (async () => {
            while (Date.now() - start < 6200) {
                const p = await shot(page, `rot-${String(series.length).padStart(3, '0')}`);
                const a = analyze(p);
                const st = await page.evaluate(() => {
                    const mq = window.scene.motionQuality;
                    const sc = window.scene;
                    const els = []; sc.forEachElement(e => els.push(e));
                    const splat = els.find(e => e.numSplats !== undefined);
                    return { mq: mq.engaged, mc: +(mq._contribution ?? 0).toFixed(1), rs: +mq.renderScale.toFixed(2), bb: sc.browseBudget.coarseness, lod: splat.lodLevel };
                });
                series.push({ t: Date.now() - start, ...a, ...st });
                await sleep(200);
            }
        })();
        await page.evaluate(async () => {
            const cam = window.scene.camera;
            const t0 = performance.now();
            await new Promise((resolve) => {
                const step = () => {
                    const t = Math.min(1, (performance.now() - t0) / 6000);
                    cam.setAzimElev(t * 60, -15, 0);
                    if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
                    if (t < 1) requestAnimationFrame(step); else resolve();
                };
                requestAnimationFrame(step);
            });
        });
        await sampler;
        let maxJump = 0, maxJumpAt = -1;
        for (let i = 1; i < series.length; i++) {
            const j = Math.abs(series[i].mean - series[i - 1].mean);
            if (j > maxJump) { maxJump = j; maxJumpAt = series[i].t; }
        }
        log(`采样 ${series.length} 帧，最大相邻跳变 Δmean=${maxJump.toFixed(1)} @t=${maxJumpAt}ms`);
        log('mean(t): ' + series.map(s => s.mean).join(','));
        log('状态变化帧: ' + JSON.stringify(series.filter((s, i) => i > 0 && (s.mq !== series[i - 1].mq || s.bb !== series[i - 1].bb || s.lod !== series[i - 1].lod))));

        log('\nJSON ' + JSON.stringify({ closeSweep, rotSeries: series, maxJump, maxJumpAt, errs: errs.slice(0, 3) }));
        await page.close();
    } finally {
        await browser.close();
    }
})();
