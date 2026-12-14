// 单点调试：环模式单击时，实现与独立复刻到底哪里不一致（2026-10-22）
//
// 打印：targetSize / proj / near / 点击点 / 选中 id 的几何 / 该 id 在复刻里的 t /
//       复刻的最近命中 / 实现日志里的 t；以及 worldTransform 与 viewMatrix 的对照。
//
// usage: node docs/probes/probe-rings-debug.cjs [--model=splat_38000.ply] [--fr=0.35] [--x=640] [--y=400]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched, cleanupOrphanBrowsers } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const MODEL = arg('model', 'splat_38000.ply');
const FR = parseFloat(arg('fr', '0.35'));
const CX = parseInt(arg('x', '640'), 10);
const CY = parseInt(arg('y', '400'), 10);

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
        page.on('console', (m) => {
            const t = m.text();
            if (t.includes('rings ellipse pick')) console.log('  [app]', t);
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
        await sleep(6000);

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

        const out = await page.evaluate(async ({ cx, cy }) => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const st = data.getProp('state');
            const { width: W, height: H } = sc.targetSize;
            const cam = sc.camera;
            const proj = Array.from(cam.camera.projectionMatrix.data);
            const viewM = Array.from(cam.camera.viewMatrix.data);
            // ⚠️ 实现里 poseSnapshot 给的是 **proj × view** 的合并矩阵（不是单独 proj）——
            // 直接拿 proj 乘世界坐标会得到"世界 z"当 w，正是我第一次调试时 cw 变成负数的原因。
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
            const vp = mul4(proj, viewM);
            const world = Array.from(splat.entity.getWorldTransform().data);

            await sc.events.invoke('select.point', 'set', { x: cx / W, y: cy / H });
            await new Promise(r => setTimeout(r, 400));
            let picked = -1, count = 0;
            for (let i = 0; i < st.length; i++) if (st[i] & 1) { count++; if (picked < 0) picked = i; }

            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const s0 = data.getProp('scale_0'), s1 = data.getProp('scale_1'), s2 = data.getProp('scale_2');
            const r0 = data.getProp('rot_0'), r1 = data.getProp('rot_1'), r2 = data.getProp('rot_2'), r3 = data.getProp('rot_3');

            const geom = (i) => {
                const lx = xs[i], ly = ys[i], lz = zs[i];
                const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                const cw = vp[3] * px + vp[7] * py + vp[11] * pz + vp[15];
                const ndcX = (vp[0] * px + vp[4] * py + vp[8] * pz + vp[12]) / cw;
                const ndcY = (vp[1] * px + vp[5] * py + vp[9] * pz + vp[13]) / cw;
                return {
                    id: i, local: [lx, ly, lz], world: [px, py, pz], cw,
                    screen: [(ndcX * 0.5 + 0.5) * W, (1 - (ndcY * 0.5 + 0.5)) * H],
                    scalesLog: [s0[i], s1[i], s2[i]],
                    scaleLin: [Math.exp(s0[i]), Math.exp(s1[i]), Math.exp(s2[i])],
                    quat: [r0[i], r1[i], r2[i], r3[i]]
                };
            };

            // 复刻的射线
            const ndcX = (cx / W) * 2 - 1;
            const ndcY = 1 - (cy / H) * 2;
            const dv = { x: ndcX / proj[0], y: ndcY / proj[5], z: -1 };
            const q = cam.mainCamera.getRotation();
            const dw = q.transformVector(dv, { x: 0, y: 0, z: 0 });
            const dn = Math.hypot(dw.x, dw.y, dw.z) || 1;
            const p = cam.mainCamera.getPosition();

            const tOf = (i) => {
                const g = geom(i);
                const qw0 = g.quat[0], qx0 = g.quat[1], qy0 = g.quat[2], qz0 = g.quat[3];
                const qn = Math.hypot(qw0, qx0, qy0, qz0) || 1;
                const qw = qw0 / qn, qx = qx0 / qn, qy = qy0 / qn, qz = qz0 / qn;
                const ex = g.scaleLin[0], ey = g.scaleLin[1], ez = g.scaleLin[2];
                const vx0 = p.x - g.world[0], vy0 = p.y - g.world[1], vz0 = p.z - g.world[2];
                const uxvX = qy * vz0 - qz * vy0, uxvY = qz * vx0 - qx * vz0, uxvZ = qx * vy0 - qy * vx0;
                const uxuX = qy * uxvZ - qz * uxvY, uxuY = qz * uxvX - qx * uxvZ, uxuZ = qx * uxvY - qy * uxvX;
                const oLx = (vx0 - 2 * qw * uxvX + 2 * uxuX) / ex;
                const oLy = (vy0 - 2 * qw * uxvY + 2 * uxuY) / ey;
                const oLz = (vz0 - 2 * qw * uxvZ + 2 * uxuZ) / ez;
                const dx = dw.x / dn, dy = dw.y / dn, dz = dw.z / dn;
                const dxvX = qy * dz - qz * dy, dxvY = qz * dx - qx * dz, dxvZ = qx * dy - qy * dx;
                const dxuX = qy * dxvZ - qz * dxvY, dxuY = qz * dxvX - qx * dxvZ, dxuZ = qx * dxvY - qy * dxvX;
                const dLx = (dx - 2 * qw * dxvX + 2 * dxuX) / ex;
                const dLy = (dy - 2 * qw * dxvY + 2 * dxuY) / ey;
                const dLz = (dz - 2 * qw * dxvZ + 2 * dxuZ) / ez;
                const a = dLx * dLx + dLy * dLy + dLz * dLz;
                const b = oLx * dLx + oLy * dLy + oLz * dLz;
                const c = oLx * oLx + oLy * oLy + oLz * oLz - 4;
                const disc = b * b - a * c;
                return { disc, t: disc < 0 ? Infinity : (-b - Math.sqrt(disc)) / a, t2: disc < 0 ? Infinity : (-b + Math.sqrt(disc)) / a };
            };

            const res = {
                targetSize: [W, H],
                viewport: [window.innerWidth, window.innerHeight],
                devicePixelRatio: window.devicePixelRatio,
                near: cam.near, far: cam.far,
                proj, world,
                camPos: [p.x, p.y, p.z],
                camDir: [dw.x / dn, dw.y / dn, dw.z / dn],
                click: [cx, cy],
                picked, count,
                numSplats: data.numSplats
            };
            if (picked >= 0) {
                res.pickedGeom = geom(picked);
                res.pickedT = tOf(picked);
            }
            sc.events.fire('select.none');
            return res;
        }, { cx: CX, cy: CY });

        console.log('targetSize =', out.targetSize, '| viewport =', out.viewport, '| dpr =', out.devicePixelRatio);
        console.log('near/far =', out.near, out.far, '| 高斯数 =', out.numSplats);
        console.log('camPos =', out.camPos.map(v => v.toFixed(4)).join(', '), '| camDir =', out.camDir.map(v => v.toFixed(4)).join(', '));
        console.log('proj =', out.proj.map(v => +v.toFixed(4)).join(','));
        console.log('world =', out.world.map(v => +v.toFixed(4)).join(','));
        console.log('点击 =', out.click, '| 选中 = #' + out.picked, '(选中数', out.count + ')');
        if (out.pickedGeom) {
            const g = out.pickedGeom;
            console.log('选中高斯: local', g.local.map(v => +v.toFixed(4)), '→ world', g.world.map(v => +v.toFixed(4)));
            console.log('  cw =', g.cw.toFixed(5), '| 屏幕 =', g.screen.map(v => +v.toFixed(1)), '| 到点击点的像素距离 =',
                Math.hypot(g.screen[0] - out.click[0], g.screen[1] - out.click[1]).toFixed(1));
            console.log('  scale(lin) =', g.scaleLin.map(v => +v.toFixed(6)), '| quant =', g.quat.map(v => +v.toFixed(3)));
            console.log('  复刻 t =', out.pickedT.t.toFixed(5), '| t2 =', out.pickedT.t2.toFixed(5), '| disc =', out.pickedT.disc.toFixed(4));
        } else {
            console.log('未选中任何高斯（选中数 0）');
        }
        await page.close();
    } finally {
        await browser.close();
        cleanupOrphanBrowsers();
    }
})();
