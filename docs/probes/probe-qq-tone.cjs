// 色调基准比较：两张同场景截图（尺寸/取景可不同）的 **QQ 色调曲线** + 均值/饱和度。
//
// 判读（QQ：x = 参考图(SuperSplat) 的亮度分位，y = 我们(SplatRoom) 的同分位亮度）：
//   · y ≈ k·x（过原点、直线，k<1）      ⇒ 线性缩放差（曝光/alpha 乘性）
//   · y 在暗端有正截距（y-b>0）         ⇒ 黑位抬高（背景/加性项/淡尾叠加）
//   · 曲线弯曲（S 形）                  ⇒ gamma / 色彩空间差
// 同法看饱和度分位，判定"更饱和"是否成立。
//
// usage: node probe-qq-tone.cjs "<参考图>" "<我们的图>" [labelRef] [labelOurs]
const fs = require('fs');
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const REF = process.argv[2], OURS = process.argv[3];
const LREF = process.argv[4] || 'ref(SuperSplat)', LOURS = process.argv[5] || 'ours(SplatRoom)';
const NQ = 101;
const b64 = (p) => fs.readFileSync(p).toString('base64');
const step = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 600000, args: ['--no-sandbox']
    });
    try {
        const page = await browser.newPage();
        await page.goto('about:blank');
        const res = await page.evaluate(async (a64, b64s, nq) => {
            const load = (s) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = 'data:image/png;base64,' + s; });
            const [ia, ib] = await Promise.all([load(a64), load(b64s)]);
            const grab = (img) => {
                const c = document.createElement('canvas');
                c.width = img.naturalWidth; c.height = img.naturalHeight;
                const g = c.getContext('2d', { willReadFrequently: true });
                g.drawImage(img, 0, 0);
                return { w: c.width, h: c.height, d: g.getImageData(0, 0, c.width, c.height).data };
            };
            const A = grab(ia), B = grab(ib);
            const analyse = (im) => {
                const { w, h, d } = im;
                const corners = [];
                const push = (x0, y0) => { for (let y = y0; y < y0 + 16; y++) for (let x = x0; x < x0 + 16; x++) { const o = (y * w + x) * 4; corners.push([d[o], d[o + 1], d[o + 2]]); } };
                push(0, 0); push(w - 16, 0); push(0, h - 16); push(w - 16, h - 16);
                const med = (i) => { const v = corners.map(c => c[i]).sort((p, q) => p - q); return v[v.length >> 1]; };
                const bg = [med(0), med(1), med(2)];
                const lums = [], sats = [];
                let n = 0, sr = 0, sg = 0, sb = 0;
                const hist = new Array(16).fill(0);
                for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
                    const o = (y * w + x) * 4, r = d[o], g = d[o + 1], b = d[o + 2];
                    if (Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(b - bg[2]) <= 24) continue;
                    n++; sr += r; sg += g; sb += b;
                    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
                    lums.push(lum); sats.push(mx === 0 ? 0 : (mx - mn) / mx);
                    hist[Math.min(15, lum / 16 | 0)]++;
                }
                lums.sort((p, q) => p - q); sats.sort((p, q) => p - q);
                const q = (arr, f) => arr.length ? arr[Math.min(arr.length - 1, Math.max(0, Math.round(f * (arr.length - 1))))] : 0;
                const pct = (arr) => Array.from({ length: nq }, (_, i) => +q(arr, i / (nq - 1)).toFixed(3));
                return {
                    size: `${w}x${h}`, bg, modelPixels: n, modelPct: +((n / (w * h)) * 100).toFixed(2),
                    meanRGB: [+(sr / n).toFixed(2), +(sg / n).toFixed(2), +(sb / n).toFixed(2)],
                    meanLum: +(lums.reduce((a, b2) => a + b2, 0) / Math.max(1, lums.length)).toFixed(2),
                    meanSat: +(sats.reduce((a, b2) => a + b2, 0) / Math.max(1, sats.length)).toFixed(4),
                    p10Lum: +q(lums, 0.10).toFixed(2), p50Lum: +q(lums, 0.50).toFixed(2), p90Lum: +q(lums, 0.90).toFixed(2),
                    p50Sat: +q(sats, 0.50).toFixed(4), p90Sat: +q(sats, 0.90).toFixed(4),
                    histPct: hist.map(v => n ? +((v / n) * 100).toFixed(2) : 0),
                    lumPct: pct(lums), satPct: pct(sats)
                };
            };
            const analyseCrop = (im, frac) => {
                // 中央裁剪：两边都必然是模型（避免"渐变背景被算成模型"的污染）
                const { w, h, d } = im;
                const bw = Math.max(8, Math.round(w * frac)), bh = Math.max(8, Math.round(h * frac));
                const x0 = Math.round((w - bw) / 2), y0 = Math.round((h - bh) / 2);
                const lums = [], sats = [];
                let n = 0, sr = 0, sg = 0, sb = 0;
                for (let y = y0; y < y0 + bh; y++) for (let x = x0; x < x0 + bw; x++) {
                    const o = (y * w + x) * 4, r = d[o], g = d[o + 1], b = d[o + 2];
                    n++; sr += r; sg += g; sb += b;
                    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
                    lums.push(lum); sats.push(mx === 0 ? 0 : (mx - mn) / mx);
                }
                lums.sort((p, q) => p - q); sats.sort((p, q) => p - q);
                const qq = (arr, f) => arr.length ? arr[Math.min(arr.length - 1, Math.max(0, Math.round(f * (arr.length - 1))))] : 0;
                const pct = (arr) => Array.from({ length: nq }, (_, i) => +qq(arr, i / (nq - 1)).toFixed(3));
                return {
                    size: `${bw}x${bh}`, meanRGB: [+(sr / n).toFixed(2), +(sg / n).toFixed(2), +(sb / n).toFixed(2)],
                    meanLum: +(lums.reduce((a, b2) => a + b2, 0) / n).toFixed(2),
                    meanSat: +(sats.reduce((a, b2) => a + b2, 0) / n).toFixed(4),
                    p10Lum: +qq(lums, 0.10).toFixed(2), p50Lum: +qq(lums, 0.50).toFixed(2), p90Lum: +qq(lums, 0.90).toFixed(2),
                    lumPct: pct(lums), satPct: pct(sats)
                };
            };
            return { ref: analyse(A), ours: analyse(B),
                crop50: { ref: analyseCrop(A, 0.5), ours: analyseCrop(B, 0.5) },
                crop30: { ref: analyseCrop(A, 0.3), ours: analyseCrop(B, 0.3) } };
        }, b64(REF), b64(OURS), NQ);

        const R = res.ref, O = res.ours;
        step(`${LREF}: ${R.size} bg=${JSON.stringify(R.bg)} 模型占比=${R.modelPct}% 均值RGB=${JSON.stringify(R.meanRGB)} 亮度=${R.meanLum} 饱和=${R.meanSat}`);
        step(`${LOURS}: ${O.size} bg=${JSON.stringify(O.bg)} 模型占比=${O.modelPct}% 均值RGB=${JSON.stringify(O.meanRGB)} 亮度=${O.meanLum} 饱和=${O.meanSat}`);
        step(`亮度比 (我们/参考) = ${(O.meanLum / R.meanLum).toFixed(4)}   饱和度比 = ${(O.meanSat / R.meanSat).toFixed(4)}`);

        // QQ 曲线（亮度）与线性/gamma 拟合
        const pts = R.lumPct.map((x, i) => ({ x, y: O.lumPct[i] }));
        const n = pts.length;
        const sx = pts.reduce((a, p) => a + p.x, 0), sy = pts.reduce((a, p) => a + p.y, 0);
        const sxx = pts.reduce((a, p) => a + p.x * p.x, 0), sxy = pts.reduce((a, p) => a + p.x * p.y, 0);
        const k = (n * sxy - sx * sy) / Math.max(1e-9, n * sxx - sx * sx);
        const b = (sy - k * sx) / n;
        let bestG = { g: 1, err: Infinity };
        for (let g = 0.5; g <= 1.8; g += 0.01) {
            let e = 0;
            for (const p of pts) e += Math.pow(255 * Math.pow(p.x / 255, g) - p.y, 2);
            if (e < bestG.err) bestG = { g: +g.toFixed(2), err: +e.toFixed(0) };
        }
        const R2 = (() => { let ss = 0, st = 0; const my = sy / n; for (const p of pts) { const pr = k * p.x + b; ss += (p.y - pr) * (p.y - pr); st += (p.y - my) * (p.y - my); } return +(1 - ss / Math.max(1e-9, st)).toFixed(4); })();
        step(`QQ 线性拟合: 我们亮度 = ${k.toFixed(4)} * 参考亮度 + ${b.toFixed(2)}   (R²=${R2}；过原点的线性缩放则 b≈0)`);
        step(`QQ gamma 拟合: g=${bestG.g} (err=${bestG.err})`);
        const picks = [0, 10, 25, 50, 75, 90, 100];
        step('QQ 采样点（参考分位 -> 我们亮度）：');
        for (const i of picks) step(`  p${String(i).padStart(3)}: ${R.lumPct[i]} -> ${O.lumPct[i]}  (比值 ${(O.lumPct[i] / Math.max(0.01, R.lumPct[i])).toFixed(3)})`);
        step('饱和度 QQ 采样点：');
        for (const i of picks) step(`  p${String(i).padStart(3)}: ${R.satPct[i]} -> ${O.satPct[i]}  (比值 ${(O.satPct[i] / Math.max(0.001, R.satPct[i])).toFixed(3)})`);
        step('=== 中央裁剪区（两边都必然是模型，排除背景污染）===');
        for (const key of ['crop50', 'crop30']) {
            const C = res[key];
            step(`[${key}] ${LREF}: ${C.ref.size} lum=${C.ref.meanLum} sat=${C.ref.meanSat} rgb=${JSON.stringify(C.ref.meanRGB)} p50lum=${C.ref.p50Lum}`);
            step(`[${key}] ${LOURS}: ${C.ours.size} lum=${C.ours.meanLum} sat=${C.ours.meanSat} rgb=${JSON.stringify(C.ours.meanRGB)} p50lum=${C.ours.p50Lum}`);
            step(`[${key}] 亮度比=${(C.ours.meanLum / C.ref.meanLum).toFixed(4)}  饱和度比=${(C.ours.meanSat / C.ref.meanSat).toFixed(4)}  p50 亮度比=${(C.ours.p50Lum / Math.max(0.01, C.ref.p50Lum)).toFixed(4)}`);
            // 裁剪区上的 QQ 拟合
            const ptsC = C.ref.lumPct.map((x, i) => ({ x, y: C.ours.lumPct[i] }));
            const nC = ptsC.length;
            const sxC = ptsC.reduce((a, p) => a + p.x, 0), syC = ptsC.reduce((a, p) => a + p.y, 0);
            const sxxC = ptsC.reduce((a, p) => a + p.x * p.x, 0), sxyC = ptsC.reduce((a, p) => a + p.x * p.y, 0);
            const kC = (nC * sxyC - sxC * syC) / Math.max(1e-9, nC * sxxC - sxC * sxC);
            const bC = (syC - kC * sxC) / nC;
            step(`[${key}] QQ 线性拟合: 我们 = ${kC.toFixed(4)} * 参考 + ${bC.toFixed(2)}`);
            const picksC = [25, 50, 75, 90];
            for (const i of picksC) step(`[${key}]   p${i}: ${C.ref.lumPct[i]} -> ${C.ours.lumPct[i]} (比值 ${(C.ours.lumPct[i] / Math.max(0.01, C.ref.lumPct[i])).toFixed(3)})`);
        }
        console.log(JSON.stringify({ ref: { ...R, lumPct: undefined, satPct: undefined }, ours: { ...O, lumPct: undefined, satPct: undefined }, fit: { k: +k.toFixed(4), b: +b.toFixed(2), R2, gamma: bestG.g },
            crop50: { ref: { meanLum: res.crop50.ref.meanLum, meanSat: res.crop50.ref.meanSat, meanRGB: res.crop50.ref.meanRGB }, ours: { meanLum: res.crop50.ours.meanLum, meanSat: res.crop50.ours.meanSat, meanRGB: res.crop50.ours.meanRGB }, lumRatio: +(res.crop50.ours.meanLum / res.crop50.ref.meanLum).toFixed(4), satRatio: +(res.crop50.ours.meanSat / res.crop50.ref.meanSat).toFixed(4) },
            crop30: { ref: { meanLum: res.crop30.ref.meanLum, meanSat: res.crop30.ref.meanSat, meanRGB: res.crop30.ref.meanRGB }, ours: { meanLum: res.crop30.ours.meanLum, meanSat: res.crop30.ours.meanSat, meanRGB: res.crop30.ours.meanRGB }, lumRatio: +(res.crop30.ours.meanLum / res.crop30.ref.meanLum).toFixed(4), satRatio: +(res.crop30.ours.meanSat / res.crop30.ref.meanSat).toFixed(4) } }, null, 2));
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 400) }, null, 2));
    } finally {
        await browser.close();
    }
})();
