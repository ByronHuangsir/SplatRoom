// 环模式单击：**点环内任一点都能选中**（2026-10-22 第二轮）
//
// 用户报（第二轮）："点击高斯环内任一点都可以选中，现在近处一些大的高斯球，无法被选中，
// 只有点击环（环沿）才能选中。"
//
// 第一轮修复把候选限制在"点击点附近 11×11 的前表面 id 集合"里；但 id 拾取每像素/每中心只记一个，
// **大而近的高斯中心往往离点击点很远、根本不在集合里**，于是它们环内的点击全部落空 —— 只有点在
// 环沿（擦到它自己的 2σ）才被判为 'rim' 命中。现在改回**全量按足迹判定**。
//
// 断言：
//   ① 点环内（ratio 0.3 / 0.6 / 0.85）→ 必须选中，且**选中高斯的足迹覆盖该点**（ratio ≤ 1.0）
//   ② 点环沿（ratio ≈ 1.0–1.08）→ 也能选中（rim 容差 / 严格命中）
//   ③ 无任何椭球覆盖的像素 → 不选中
//   ④ 日志带 tier（ellipse / rim）
//   ⑤ 统计：点大高斯环内时，选中"就是这一个"的比例（信息项）
//
// usage: node docs/probes/verify-rings-inside.cjs [--model=splat_dec300k.ply] [--fr=0.35]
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
    let failed = 0;
    const check = (name, pass, detail) => {
        if (!pass) failed++;
        console.log(`  ${pass ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`);
    };
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        const logs = [];
        page.on('console', (m) => {
            const t = m.text();
            if (t.includes('rings ellipse pick')) logs.push(t);
        });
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

        await page.evaluate((fr) => {
            const sc = window.scene;
            sc.events.fire('camera.setMode', 'rings');
            sc.events.fire('tool.rectSelection');
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            sc.events.fire('selection.splats', splat);
            const cam = sc.camera;
            cam.focus({ focalPoint: cam.focalPoint, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * fr, speed: 0 });
            cam.setAzimElev(305, -17, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        }, FR);
        await sleep(2500);

        // 页面侧：投影 + 足迹比
        await page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const n = data.numSplats;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const s0 = data.getProp('scale_0'), s1 = data.getProp('scale_1'), s2 = data.getProp('scale_2');
            const st = data.getProp('state');
            const mx = new Float32Array(n);
            for (let i = 0; i < n; i++) {
                const a = Math.exp(s0[i]), b = Math.exp(s1[i]), c = Math.exp(s2[i]);
                mx[i] = a > b ? (a > c ? a : c) : (b > c ? b : c);
            }
            const mul4 = (A, B) => {
                const out = new Array(16).fill(0);
                for (let c = 0; c < 4; c++) {
                    for (let r = 0; r < 4; r++) {
                        let v = 0;
                        for (let k = 0; k < 4; k++) v += A[k * 4 + r] * B[c * 4 + k];
                        out[c * 4 + r] = v;
                    }
                }
                return out;
            };
            const geo = () => {
                const cam = sc.camera;
                const { width: W, height: H } = sc.targetSize;
                const proj = Array.from(cam.camera.projectionMatrix.data);
                const vp = mul4(proj, Array.from(cam.camera.viewMatrix.data));
                return { W, H, proj, vp, near: cam.near, world: splat.entity.getWorldTransform().data };
            };
            window.__ip = {
                splat, n, data,
                // 屏幕位置 + 2σ 屏半径
                proj(i) {
                    const G = geo();
                    const w = G.world, vp = G.vp;
                    const lx = xs[i], ly = ys[i], lz = zs[i];
                    const px = w[0] * lx + w[4] * ly + w[8] * lz + w[12];
                    const py = w[1] * lx + w[5] * ly + w[9] * lz + w[13];
                    const pz = w[2] * lx + w[6] * ly + w[10] * lz + w[14];
                    const cw = vp[3] * px + vp[7] * py + vp[11] * pz + vp[15];
                    if (!(cw > G.near)) return null;
                    const sx = ((vp[0] * px + vp[4] * py + vp[8] * pz + vp[12]) / cw * 0.5 + 0.5) * G.W;
                    const sy = (1 - ((vp[1] * px + vp[5] * py + vp[9] * pz + vp[13]) / cw * 0.5 + 0.5)) * G.H;
                    const rPx = 2 * mx[i] * 0.5 * G.H * G.proj[5] / cw;
                    return { sx, sy, rPx, cw, W: G.W, H: G.H };
                },
                ratio(i, cx, cy) {
                    const p = this.proj(i);
                    if (!p || !(p.rPx > 1e-6)) return Infinity;
                    return Math.hypot(p.sx - cx, p.sy - cy) / p.rPx;
                },
                // 找"大高斯"：屏半径 40..260 且中心在画面内留白
                bigOnes(k) {
                    const out = [];
                    const G = geo();
                    for (let i = 0; i < n && out.length < k; i++) {
                        if (st && (st[i] & 6)) continue;
                        const p = this.proj(i);
                        if (!p) continue;
                        if (p.rPx < 40 || p.rPx > 260) continue;
                        if (p.sx < 340 || p.sx > G.W - 40 || p.sy < 120 || p.sy > G.H - 60) continue;
                        out.push({ id: i, sx: p.sx, sy: p.sy, rPx: p.rPx, cw: p.cw });
                    }
                    return out;
                }
            };
        });

        // ③ 需要"真正没有任何椭球覆盖"的像素。**不能拍脑袋用四角**：密模型/代理层会把整个视口铺满
        // （实测 splat_dec300k 四角的最小足迹比只有 0.05，就在某个高斯中心附近）⇒ 拍角点必然误报。
        // 这里用一次全量投影铺一张 16px 网格的占用图，取"离所有高斯 > 1.35σ"的格子中心当空白点。
        await page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const n = data.numSplats;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const s0 = data.getProp('scale_0'), s1 = data.getProp('scale_1'), s2 = data.getProp('scale_2');
            const st = data.getProp('state');
            const cam = sc.camera;
            const { width: W, height: H } = sc.targetSize;
            const proj = Array.from(cam.camera.projectionMatrix.data);
            const vm = Array.from(cam.camera.viewMatrix.data);
            const vp = (() => {
                const o = new Array(16).fill(0);
                for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
                    let v = 0;
                    for (let k = 0; k < 4; k++) v += proj[k * 4 + r] * vm[c * 4 + k];
                    o[c * 4 + r] = v;
                }
                return o;
            })();
            const w = splat.entity.getWorldTransform().data;
            const near = cam.near;
            const CELL = 16;
            const gw = Math.floor(W / CELL), gh = Math.floor(H / CELL);
            const cover = new Float32Array(gw * gh);   // 每格"最小足迹比"
            cover.fill(Infinity);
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
                if (ndx < -1.3 || ndx > 1.3 || ndy < -1.3 || ndy > 1.3) continue;
                const sx = (ndx * 0.5 + 0.5) * W;
                const sy = (1 - (ndy * 0.5 + 0.5)) * H;
                const a = Math.exp(s0[i]), b = Math.exp(s1[i]), c = Math.exp(s2[i]);
                const mx = a > b ? (a > c ? a : c) : (b > c ? b : c);
                const rPx = 2 * mx * 0.5 * H * proj[5] / cw;
                if (!(rPx > 1e-6)) continue;
                // 只铺它自己能影响的格子（rPx 半径 + 1 格余量）
                const gx0 = Math.max(0, Math.floor((sx - rPx) / CELL));
                const gx1 = Math.min(gw - 1, Math.floor((sx + rPx) / CELL));
                const gy0 = Math.max(0, Math.floor((sy - rPx) / CELL));
                const gy1 = Math.min(gh - 1, Math.floor((sy + rPx) / CELL));
                if (gx1 < gx0 || gy1 < gy0) continue;
                for (let gy = gy0; gy <= gy1; gy++) {
                    for (let gx = gx0; gx <= gx1; gx++) {
                        const cx = (gx + 0.5) * CELL, cy = (gy + 0.5) * CELL;
                        const r = Math.hypot(sx - cx, sy - cy) / rPx;
                        const idx = gy * gw + gx;
                        if (r < cover[idx]) cover[idx] = r;
                    }
                }
            }
            // 空白格：> 1.35σ（比 RIM_LIMIT 1.25 再留 8% 余量），且离画面边缘 >= 2 格（避免 UI 覆盖区）
            const spots = [];
            for (let gy = 2; gy < gh - 2 && spots.length < 4; gy++) {
                for (let gx = 2; gx < gw - 2 && spots.length < 4; gx++) {
                    if (cover[gy * gw + gx] > 1.35) spots.push({ x: Math.round((gx + 0.5) * CELL), y: Math.round((gy + 0.5) * CELL), minRatio: +cover[gy * gw + gx].toFixed(3) });
                }
            }
            window.__emptySpots = spots;
            window.__coverRatio = (cx, cy) => {
                const gx = Math.min(gw - 1, Math.floor(cx / CELL)), gy = Math.min(gh - 1, Math.floor(cy / CELL));
                return cover[gy * gw + gx];
            };
        });

        const click = (cx, cy) => page.evaluate(async (cx, cy) => {
            const sc = window.scene;
            const P = window.__ip;
            const { width: W, height: H } = sc.targetSize;
            const stArr = P.data.getProp('state');
            sc.events.fire('select.none');
            await new Promise(r => setTimeout(r, 120));
            await sc.events.invoke('select.point', 'set', { x: cx / W, y: cy / H });
            await new Promise(r => setTimeout(r, 350));
            let picked = -1, count = 0;
            for (let i = 0; i < stArr.length; i++) if (stArr[i] & 1) { count++; if (picked < 0) picked = i; }
            const ratio = picked >= 0 ? P.ratio(picked, cx, cy) : NaN;
            const pickedCw = picked >= 0 ? (P.proj(picked) || {}).cw : NaN;
            sc.events.fire('select.none');
            return { picked, count, ratio, pickedCw };
        }, cx, cy);

        const bigs = await page.evaluate(() => window.__ip.bigOnes(6));
        console.log(`找到 ${bigs.length} 个大高斯：` + bigs.map(b => `#${b.id}(r=${b.rPx.toFixed(0)}px)`).join(', '));
        check('找到用于测试的大高斯（屏半径 40–260px）', bigs.length >= 3, String(bigs.length));

        // ① 点环内三个位置（0.3 / 0.6 / 0.85 半径，朝右上方向）
        let insideOk = 0, insideTotal = 0, hitSelf = 0, notDeeper = 0;
        for (const b of bigs) {
            for (const k of [0.3, 0.6, 0.85]) {
                const ang = -Math.PI / 4;
                const cx = Math.round(b.sx + Math.cos(ang) * b.rPx * k);
                const cy = Math.round(b.sy + Math.sin(ang) * b.rPx * k);
                if (cx < 330 || cx > 1270 || cy < 110 || cy > 780) continue;
                const r = await click(cx, cy);
                insideTotal++;
                const covered = r.count >= 1 && Number.isFinite(r.ratio) && r.ratio <= 1.0;
                if (covered) insideOk++;
                if (r.picked === b.id) hitSelf++;
                // 选中的那个不能比目标大高斯更靠后（否则就是"透到后面"）
                if (Number.isFinite(r.pickedCw) && r.pickedCw <= b.cw * 1.02) notDeeper++;
                console.log(`  #${b.id} 点 ${k}×r (${cx},${cy}) 目标深度 ${b.cw.toFixed(4)} → 选中 id=${r.picked} 深度 ${Number.isFinite(r.pickedCw) ? r.pickedCw.toFixed(4) : '∞'}${r.picked === b.id ? '(就是它)' : ''} 足迹比=${Number.isFinite(r.ratio) ? r.ratio.toFixed(2) : '∞'}`);
            }
        }
        check('① 点环内（0.3–0.85r）都有选中，且选中者足迹覆盖该点', insideTotal > 0 && insideOk === insideTotal,
            `${insideOk}/${insideTotal}`);
        console.log(`     （信息）其中"选中的就是那个大高斯"：${hitSelf}/${insideTotal}`);
        check('①b 选中的不比目标大高斯更靠后（= 没穿透）', notDeeper === insideTotal, `${notDeeper}/${insideTotal}`);

        // ② 点环沿（1.0 / 1.05 / 1.08 r）
        let rimOk = 0, rimTotal = 0;
        for (const b of bigs.slice(0, 4)) {
            for (const k of [1.0, 1.05, 1.08]) {
                const ang = Math.PI / 4;
                const cx = Math.round(b.sx + Math.cos(ang) * b.rPx * k);
                const cy = Math.round(b.sy + Math.sin(ang) * b.rPx * k);
                if (cx < 330 || cx > 1270 || cy < 110 || cy > 780) continue;
                const r = await click(cx, cy);
                rimTotal++;
                if (r.count >= 1) rimOk++;
                console.log(`  #${b.id} 点环沿 ${k}×r → 选中 ${r.count} 个，id=${r.picked} 足迹比=${Number.isFinite(r.ratio) ? r.ratio.toFixed(2) : '∞'}`);
            }
        }
        check('② 点环沿（1.0–1.08r）也能选中', rimTotal > 0 && rimOk === rimTotal, `${rimOk}/${rimTotal}`);

        // ③ 无任何椭球覆盖的像素不选（空白点由上面的占用图给出，不再拍脑袋用四角）
        const spots = await page.evaluate(() => window.__emptySpots || []);
        let emptyOk = false, emptyInfo = '没有找到空白像素（该模型铺满视口，本项跳过）';
        if (!spots.length) {
            emptyOk = true;
        } else {
            for (const q of spots) {
                const before = logs.length;
                const r = await click(q.x, q.y);
                const logged = logs.length > before;
                emptyInfo = `(${q.x},${q.y}) 该点最小足迹比=${q.minRatio} 选中 ${r.count} 日志=${logged ? 'pick' : 'none'}`;
                if (!logged && r.count === 0) { emptyOk = true; break; }
            }
        }
        check('③ 无覆盖像素上不选中', emptyOk, emptyInfo);

        // ④ 日志带 tier
        const tiered = logs.filter(l => /rings ellipse pick \((ellipse|rim)\)/.test(l));
        check('④ 日志带 tier（ellipse / rim）', tiered.length > 0, `${tiered.length} 条: ${tiered.slice(0, 3).join(' | ')}`);

        console.log(`\nfailed = ${failed}`);
        await page.close();
    } finally {
        await browser.close();
        cleanupOrphanBrowsers();
    }
    process.exit(failed ? 1 : 0);
})();
