// 决定性 A/B：选择掩码是死在 **worker 路径**还是**两边共用的 view/extent**？
//
// 已知事实（前三个探针）：
//   · 失败点 7×7 框内有 21–66 个活中心（非删非锁），沿视轴距离全部落在 extent 内
//   · worker 路径跑了（phases 可见），e2e 选中 0
//   · 失败集中在画面"背景/暗区"，发丝主体上成功率正常 —— 呈**空间区域**相关
//
// 本探针：
//   1. 全屏 12×8 网格 select.point 扫描（worker 开）→ 命中地图
//   2. `__SPLATROOM_SELECT_WORKER__ = false`（主线程回退，同一份 core 代码、主线程自己的数据）
//      再扫一遍 → 命中地图
//   3. 对死区中心做一次 select.rect（40×40）双路对比 —— 区分"point 规则特有"还是"该区域全灭"
//   4. 每个网格点的框内活中心计数（与 selection-core 同口径）—— 排除"本来就没人可选"
//
// usage: node docs/probes/probe-pick-ab.cjs [--url-base=http://localhost:3100]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const path = require('path');
const fs = require('fs');

const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';
const arg = (n, d) => { const h = process.argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const URL_BASE = arg('url-base', 'http://localhost:3100');
const MODEL = 'splat_38000.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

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
        await page.goto(`${URL_BASE}/?gpu=webgpu`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(() => {
            try { globalThis.__SPLATROOM_MOTION_QUALITY__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_BROWSE_BUDGET__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_TIER_LOD__ = false; } catch (e) {}
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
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

        // 网格 + 框内活中心计数（一次投影缓存）
        const gridInfo = await page.evaluate(() => {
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
            const pts = [];
            for (let gy = 0; gy < 8; gy++) {
                for (let gx = 0; gx < 12; gx++) {
                    pts.push({ x: 60 + gx * 100, y: 40 + gy * 95 });
                }
            }
            const live = new Array(pts.length).fill(0);
            // 分块投影 + 框计数（避免一次性 5M×96 双重循环太慢：先缓存每个点的 sx/sy）
            // 内存：5M×2×4B = 40MB，可接受
            const SX = new Int32Array(n).fill(-9999), SY = new Int32Array(n).fill(-9999);
            for (let i = 0; i < n; i++) {
                if ((state[i] & 6) !== 0) continue; // deleted|locked 不参与（与 selection-core 一致）
                const x = xs[i], y = ys[i], z = zs[i];
                const wx = world[0] * x + world[4] * y + world[8] * z + world[12];
                const wy = world[1] * x + world[5] * y + world[9] * z + world[13];
                const wz = world[2] * x + world[6] * y + world[10] * z + world[14];
                const cw = m[3] * wx + m[7] * wy + m[11] * wz + m[15];
                if (!(cw > 1e-6)) continue;
                const ndcX = (m[0] * wx + m[4] * wy + m[8] * wz + m[12]) / cw;
                const ndcY = (m[1] * wx + m[5] * wy + m[9] * wz + m[13]) / cw;
                if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1) continue;
                SX[i] = Math.floor((ndcX * 0.5 + 0.5) * W);
                SY[i] = Math.floor((0.5 - ndcY * 0.5) * H);
            }
            for (let p = 0; p < pts.length; p++) {
                const { x, y } = pts[p];
                let c = 0;
                for (let i = 0; i < n; i++) {
                    if (SX[i] === -9999) continue;
                    if (Math.abs(SX[i] - x) <= 3 && Math.abs(SY[i] - y) <= 3) c++;
                }
                live[p] = c;
            }
            return { pts, live, W, H };
        });
        log(`网格 ${gridInfo.pts.length} 点，框内活中心=0 的网格点: ${
            gridInfo.pts.filter((p, i) => gridInfo.live[i] === 0).map(p => `(${p.x},${p.y})`).join(' ') || '无'}`);

        const sweep = async (label) => {
            const rows = await page.evaluate(async (info) => {
                const sc = window.scene;
                const els = []; sc.forEachElement(e => els.push(e));
                const splat = els.find(e => e.numSplats !== undefined);
                const state = splat.splatData.getProp('state');
                const n = state.length;
                const countSelected = () => { let c = 0; for (let i = 0; i < n; i++) if (state[i] & 1) c++; return c; };
                const out = [];
                for (let i = 0; i < info.pts.length; i++) {
                    const p = info.pts[i];
                    sc.events.fire('select.none');
                    await new Promise(r => setTimeout(r, 100));
                    const before = countSelected();
                    await sc.events.invoke('select.point', 'set', { x: p.x / info.W, y: p.y / info.H });
                    await new Promise(r => setTimeout(r, 350));
                    out.push(countSelected() - before);
                }
                sc.events.fire('select.none');
                return out;
            }, gridInfo);
            let miss = 0;
            const missPts = [];
            for (let i = 0; i < rows.length; i++) {
                if (rows[i] === 0) { miss++; missPts.push(gridInfo.pts[i].x + ',' + gridInfo.pts[i].y); }
            }
            log(`\n[${label}] 落空 ${miss}/${rows.length}`);
            log(`  死点: ${missPts.join('  ') || '无'}`);
            // 打印成 12×8 地图（. = 选中，x = 落空）
            let map = '';
            for (let gy = 0; gy < 8; gy++) {
                let row = '';
                for (let gx = 0; gx < 12; gx++) row += rows[gy * 12 + gx] === 0 ? ' x' : ' .';
                map += '\n' + row;
            }
            log(`  命中地图（12×8，x=落空）:${map}`);
            return rows;
        };

        log('\n[pass1] worker 开（默认）');
        const rowsOn = await sweep('worker-on');
        log('\n[pass2] worker 关（主线程回退）');
        await page.evaluate(() => { globalThis.__SPLATROOM_SELECT_WORKER__ = false; });
        await sleep(500);
        const rowsOff = await sweep('worker-off');

        // 对比
        let diff = 0;
        for (let i = 0; i < rowsOn.length; i++) {
            if ((rowsOn[i] === 0) !== (rowsOff[i] === 0)) diff++;
        }
        log(`\n两路结果不同的网格点: ${diff}/${rowsOn.length}`);
        for (let i = 0; i < rowsOn.length; i++) {
            if ((rowsOn[i] === 0) !== (rowsOff[i] === 0)) {
                const p = gridInfo.pts[i];
                log(`  (${p.x},${p.y}) worker-on=${rowsOn[i]}  worker-off=${rowsOff[i]}  框内活中心=${gridInfo.live[i]}`);
            }
        }

        // 死区中心 rect 对比（取第一个两边都死的点；没有就用 (110,40)）
        let deadPt = null;
        for (let i = 0; i < rowsOn.length; i++) {
            if (rowsOn[i] === 0 && rowsOff[i] === 0 && gridInfo.live[i] > 0) { deadPt = gridInfo.pts[i]; break; }
        }
        if (deadPt) {
            log(`\n死区 rect 测试 @(${deadPt.x},${deadPt.y}) ±20px`);
            const rectRes = await page.evaluate(async (pt) => {
                const sc = window.scene;
                const els = []; sc.forEachElement(e => els.push(e));
                const splat = els.find(e => e.numSplats !== undefined);
                const state = splat.splatData.getProp('state');
                const n = state.length;
                const countSelected = () => { let c = 0; for (let i = 0; i < n; i++) if (state[i] & 1) c++; return c; };
                const { width: W, height: H } = sc.targetSize;
                const run = async () => {
                    sc.events.fire('select.none');
                    await new Promise(r => setTimeout(r, 150));
                    const before = countSelected();
                    await sc.events.invoke('select.rect', 'set', {
                        start: { x: (pt.x - 20) / W, y: (pt.y - 20) / H },
                        end: { x: (pt.x + 20) / W, y: (pt.y + 20) / H }
                    });
                    await new Promise(r => setTimeout(r, 500));
                    return countSelected() - before;
                };
                const off = await run();
                globalThis.__SPLATROOM_SELECT_WORKER__ = true;
                await sleep(300);
                const on = await run();
                globalThis.__SPLATROOM_SELECT_WORKER__ = false;
                sc.events.fire('select.none');
                return { rectWorkerOn: on, rectWorkerOff: off };
            }, deadPt);
            log(JSON.stringify(rectRes));
        } else {
            log('\n（无"两路全死且框内有活中心"的点，跳过 rect 对比）');
        }

        log('\nJSON ' + JSON.stringify({ rowsOn, rowsOff, live: gridInfo.live, diff }));
        await page.close();
    } finally {
        await browser.close();
    }
})();
