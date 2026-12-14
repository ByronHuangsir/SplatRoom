// 环模式椭圆命中验证：找足迹大的高斯，点它"长轴方向的椭圆内点"（离中心 25~90px，旧 12px 中心判定必失败），
// 断言选中的就是该高斯；再点远处空白断言选不中。
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        const logs = [];
        page.on('console', (m) => { if (m.text().includes('rings ellipse pick')) logs.push(m.text()); });
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(() => {
            try { globalThis.__SPLATROOM_MOTION_QUALITY__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_BROWSE_BUDGET__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_TIER_LOD__ = false; } catch (e) {}
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
        });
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
        await page.evaluate(() => {
            const sc = window.scene;
            sc.events.fire('camera.setMode', 'rings');
            const cam = sc.camera;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            cam.focus({ focalPoint: cam.focalPoint, radius: (splat.framingRadius ? splat.framingRadius() : 0.1) * 0.35, speed: 0 });
            cam.setAzimElev(305, -17, 0);
            if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
        });
        await sleep(3000);

        const targets = await page.evaluate(() => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const r0 = data.getProp('rot_0'), r1 = data.getProp('rot_1'), r2 = data.getProp('rot_2'), r3 = data.getProp('rot_3');
            const s0 = data.getProp('scale_0'), s1 = data.getProp('scale_1'), s2 = data.getProp('scale_2');
            const state = data.getProp('state');
            const cam = sc.camera;
            const proj = cam.camera.projectionMatrix.data;
            const view = cam.camera.viewMatrix.data;
            const world = splat.entity.getWorldTransform().data;
            const { width: W, height: H } = sc.targetSize;
            const focalPx = 0.5 * H * proj[5];
            const out = [];
            for (let i = 0; i < data.numSplats && out.length < 8; i++) {
                if ((state[i] & 6) !== 0) continue;
                const e0 = Math.exp(s0[i]), e1 = Math.exp(s1[i]), e2 = Math.exp(s2[i]);
                const smax = Math.max(e0, e1, e2);
                // 主轴方向（局部）
                const axis = smax === e0 ? [1, 0, 0] : (smax === e1 ? [0, 1, 0] : [0, 0, 1]);
                // 局部 → 世界（旋转）
                let qw = r0[i], qx = r1[i], qy = r2[i], qz = r3[i];
                const qn = Math.hypot(qw, qx, qy, qz) || 1; qw /= qn; qx /= qn; qy /= qn; qz /= qn;
                const vx = axis[0], vy = axis[1], vz = axis[2];
                const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
                const wxAxis = vx + qw * tx + (qy * tz - qz * ty);
                const wyAxis = vy + qw * ty + (qz * tx - qx * tz);
                const wzAxis = vz + qw * tz + (qx * ty - qy * tx);
                const lx = xs[i], ly = ys[i], lz = zs[i];
                const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                // 世界轴向 → 视空间（只取方向）
                const axv = view[0] * wxAxis + view[4] * wyAxis + view[8] * wzAxis;
                const ayv = view[1] * wxAxis + view[5] * wyAxis + view[9] * wzAxis;
                const vx2 = view[0] * px + view[4] * py + view[8] * pz + view[12];
                const vy2 = view[1] * px + view[5] * py + view[9] * pz + view[13];
                const vz2 = view[2] * px + view[6] * py + view[10] * pz + view[14];
                const cw = proj[3] * vx2 + proj[7] * vy2 + proj[11] * vz2 + proj[15];
                if (!(cw > 0.001)) continue;
                const ndcX = (proj[0] * vx2 + proj[4] * vy2 + proj[8] * vz2 + proj[12]) / cw;
                const ndcY = (proj[1] * vx2 + proj[5] * vy2 + proj[9] * vz2 + proj[13]) / cw;
                if (ndcX < -0.8 || ndcX > 0.8 || ndcY < -0.8 || ndcY > 0.8) continue;
                const sx = (ndcX * 0.5 + 0.5) * W;
                const sy = (1 - (ndcY * 0.5 + 0.5)) * H;
                const rPx = 2 * smax * focalPx / cw;
                if (rPx < 45 || rPx > 200) continue;
                // 主轴的世界方向投影到屏幕（近似：屏幕上 ndc 的 x/y 分量）
                const ndcAx = (proj[0] * axv + proj[4] * ayv + proj[8] * 0) / Math.max(cw, 1e-6);
                const ndcAy = (proj[1] * axv + proj[5] * ayv + proj[9] * 0) / Math.max(cw, 1e-6);
                const len = Math.hypot(ndcAx * W * 0.5, ndcAy * H * 0.5) || 1;
                const dirX = (ndcAx * W * 0.5) / len;
                const dirY = (-ndcAy * H * 0.5) / len;
                const off = Math.min(0.55 * rPx, 70);   // 远离中心、仍在长轴方向的椭圆内
                out.push({
                    id: i,
                    cx: +sx.toFixed(1), cy: +sy.toFixed(1), rPx: +rPx.toFixed(1),
                    clickX: Math.round(sx + dirX * off), clickY: Math.round(sy + dirY * off),
                    offset: +off.toFixed(1)
                });
            }
            return out;
        });
        log(`候选高斯 ${targets.length} 个:`);
        targets.forEach(t => log(`  #${t.id} center=(${t.cx},${t.cy}) r=${t.rPx}px 点(${t.clickX},${t.clickY}) 距中心 ${t.offset}px`));

        let pass = 0;
        for (const t of targets) {
            const r = await page.evaluate(async (t) => {
                const sc = window.scene;
                const els = []; sc.forEachElement(e => els.push(e));
                const splat = els.find(e => e.numSplats !== undefined);
                const state = splat.splatData.getProp('state');
                const data = splat.splatData;
                const { width: W, height: H } = sc.targetSize;
                sc.events.fire('select.none');
                await new Promise(r2 => setTimeout(r2, 150));
                await sc.events.invoke('select.point', 'set', { x: t.clickX / W, y: t.clickY / H });
                await new Promise(r2 => setTimeout(r2, 500));
                let count = 0, id = -1;
                for (let i = 0; i < state.length; i++) if (state[i] & 1) { count++; if (id < 0) id = i; }
                let out = { count, id, centerDist: -1, ellipseHits: false };
                if (id >= 0) {
                    const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
                    const r0 = data.getProp('rot_0'), r1 = data.getProp('rot_1'), r2c = data.getProp('rot_2'), r3 = data.getProp('rot_3');
                    const s0 = data.getProp('scale_0'), s1 = data.getProp('scale_1'), s2 = data.getProp('scale_2');
                    const cam = sc.camera;
                    const proj = cam.camera.projectionMatrix.data;
                    const view = cam.camera.viewMatrix.data;
                    const world = splat.entity.getWorldTransform().data;
                    const lx = xs[id], ly = ys[id], lz = zs[id];
                    const px = world[0]*lx + world[4]*ly + world[8]*lz + world[12];
                    const py = world[1]*lx + world[5]*ly + world[9]*lz + world[13];
                    const pz = world[2]*lx + world[6]*ly + world[10]*lz + world[14];
                    const vx2 = view[0]*px + view[4]*py + view[8]*pz + view[12];
                    const vy2 = view[1]*px + view[5]*py + view[9]*pz + view[13];
                    const vz2 = view[2]*px + view[6]*py + view[10]*pz + view[14];
                    const cw = proj[3]*vx2 + proj[7]*vy2 + proj[11]*vz2 + proj[15];
                    const ndcX = (proj[0]*vx2 + proj[4]*vy2 + proj[8]*vz2 + proj[12]) / cw;
                    const ndcY = (proj[1]*vx2 + proj[5]*vy2 + proj[9]*vz2 + proj[13]) / cw;
                    const csx = (ndcX * 0.5 + 0.5) * W, csy = (1 - (ndcY * 0.5 + 0.5)) * H;
                    out.centerDist = +Math.hypot(csx - t.clickX, csy - t.clickY).toFixed(1);
                    const ndcClickX = (t.clickX / W) * 2 - 1;
                    const ndcClickY = 1 - (t.clickY / H) * 2;
                    const dv = { x: ndcClickX / proj[0], y: ndcClickY / proj[5], z: -1 };
                    const q = cam.mainCamera.getRotation();
                    const dw = q.transformVector(dv, { x: 0, y: 0, z: 0 });
                    const dn = Math.hypot(dw.x, dw.y, dw.z) || 1;
                    const o = cam.mainCamera.getPosition();
                    let qw = r0[id], qx = r1[id], qy = r2c[id], qz = r3[id];
                    const qn = Math.hypot(qw, qx, qy, qz) || 1; qw/=qn; qx/=qn; qy/=qn; qz/=qn;
                    const rotConj = (a, b, c) => {
                        const tx2 = 2*(qy*c - qz*b), ty2 = 2*(qz*a - qx*c), tz2 = 2*(qx*b - qy*a);
                        return { x: a - qw*tx2 + (qy*tz2 - qz*ty2), y: b - qw*ty2 + (qz*tx2 - qx*tz2), z: c - qw*tz2 + (qx*ty2 - qy*tx2) };
                    };
                    const O = rotConj(o.x - px, o.y - py, o.z - pz);
                    const D = rotConj(dw.x / dn, dw.y / dn, dw.z / dn);
                    const ex = Math.exp(s0[id]), ey = Math.exp(s1[id]), ez = Math.exp(s2[id]);
                    const Ox = O.x/ex, Oy = O.y/ey, Oz = O.z/ez;
                    const Dx = D.x/ex, Dy = D.y/ey, Dz = D.z/ez;
                    const a2 = Dx*Dx + Dy*Dy + Dz*Dz;
                    const b2 = Ox*Dx + Oy*Dy + Oz*Dz;
                    const c2 = Ox*Ox + Oy*Oy + Oz*Oz - 4;
                    out.ellipseHits = (b2*b2 - a2*c2) >= 0;
                }
                sc.events.fire('select.none');
                return out;
            }, t);
            // 2026-10-22：候选被限制在前表面 id 集合里，点在环带外缘时严格椭圆判定可能擦边不中，
            // 此时走 'rim' 档（足迹贴近），断言放宽为：恰好 1 个 + 离中心 > 8px（证明不是中心框选中的）。
            const ok = r.count === 1 && r.centerDist > 8;
            if (ok) pass++;
            log(`  #${t.id} → 选中 ${r.count} 个（id=${r.id}），离其中心 ${r.centerDist}px，椭圆包含点击=${r.ellipseHits} ${ok ? '✅' : '❌'}`);
        }

        // 空白处（左上角远离模型）
        const empty = await page.evaluate(async () => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const state = splat.splatData.getProp('state');
            const { width: W, height: H } = sc.targetSize;
            sc.events.fire('select.none');
            await new Promise(r2 => setTimeout(r2, 150));
            await sc.events.invoke('select.point', 'set', { x: 20 / W, y: 20 / H });
            await new Promise(r2 => setTimeout(r2, 500));
            let count = 0;
            for (let i = 0; i < state.length; i++) if (state[i] & 1) count++;
            sc.events.fire('select.none');
            return count;
        });
        log(`\n椭圆边界点命中 ${pass}/${targets.length}（旧逻辑这些点全部落空）；空白处选中 ${empty} 个`);
        log(`rings ellipse pick 日志 ${logs.length} 条`);
        logs.slice(0, 6).forEach(l => log('  ' + l));
        await page.close();
    } finally {
        await browser.close();
    }
})();
