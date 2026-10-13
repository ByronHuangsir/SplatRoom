// 大范围对齐 + 对齐后色调（针对含 UI 的两张人工截图）。
//
// 与 probe-align-tone.cjs 的区别（上一版失败的三个原因）：
//   1) 搜索范围太小：上一版 k∈[0.85,1.15]、位移 ±48px；两张截图取景差异可达 1.3~1.5 倍
//      ⇒ 本版 k∈[0.5,1.6]，位移 ±40%，粗搜步长 6px → 细搜 1px
//   2) UI 污染：截图含顶部浅色标题栏、底部深色条、左侧面板 ⇒ 本版自动裁掉"整行近似同色"的边缘带
//   3) 背景主导打分：纯黑背景占多数，随机对齐也能得低分 ⇒ 本版只在"至少一方亮度>15"的像素上打分
//
// 输出：最佳 (k,dx,dy) / 残差 / 模型掩膜 IoU（IoU>0.75 才算同机位，才可读色调）
//
// usage: node probe-align2.cjs "<参考图>" "<我们的图>" [refLabel] [oursLabel]
const fs = require('fs');
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const REF = process.argv[2], OURS = process.argv[3];
const LREF = process.argv[4] || 'ref(SuperSplat)', LOURS = process.argv[5] || 'ours(SplatRoom)';
const b64 = (p) => fs.readFileSync(p).toString('base64');

(async () => {
    const browser = await launchPatched(puppeteer, { executablePath: EDGE, headless: 'new', protocolTimeout: 900000, args: ['--no-sandbox'] });
    try {
        const page = await browser.newPage();
        await page.goto('about:blank');
        const res = await page.evaluate(async (a64, b64s) => {
            const load = (s) => new Promise((r, j) => { const i = new Image(); i.onload = () => r(i); i.onerror = j; i.src = 'data:image/png;base64,' + s; });
            const [ia, ib] = await Promise.all([load(a64), load(b64s)]);
            const grab = (img) => { const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight; const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0); return { w: c.width, h: c.height, d: g.getImageData(0, 0, c.width, c.height).data }; };

            // 裁掉"整行/整列近似同色"的边缘 UI 带（顶部浅色标题栏、底部深色条、左侧面板）
            const detectUI = (img) => {
                const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
                const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0);
                const w = c.width, h = c.height, d = g.getImageData(0, 0, w, h).data;
                const rowFlat = (y) => { const a = []; for (let x = 0; x < w; x += 4) { const p = (y * w + x) * 4; a.push([d[p], d[p + 1], d[p + 2]]); } const m = a[0]; let n = 0; for (const cc of a) if (Math.abs(cc[0] - m[0]) < 8 && Math.abs(cc[1] - m[1]) < 8 && Math.abs(cc[2] - m[2]) < 8) n++; return n / a.length > 0.98; };
                const colFlat = (x) => { const a = []; for (let y = 0; y < h; y += 4) { const p = (y * w + x) * 4; a.push([d[p], d[p + 1], d[p + 2]]); } const m = a[0]; let n = 0; for (const cc of a) if (Math.abs(cc[0] - m[0]) < 8 && Math.abs(cc[1] - m[1]) < 8 && Math.abs(cc[2] - m[2]) < 8) n++; return n / a.length > 0.98; };
                let top = 0, bot = h - 1, left = 0, right = w - 1;
                while (top < h * 0.2 && rowFlat(top)) top++;
                while (bot > h * 0.8 && rowFlat(bot)) bot--;
                while (left < w * 0.2 && colFlat(left)) left++;
                while (right > w * 0.8 && colFlat(right)) right--;
                return { top, bot, left, right, w, h };
            };
            // 从原图裁出 UI 之外的画布并缩到目标高度
            const prep = (img, ui, targetH) => {
                const cw = ui.right - ui.left + 1, ch = ui.bot - ui.top + 1;
                const s = targetH / ch;
                const w = Math.max(8, Math.round(cw * s)), h = Math.round(ch * s);
                const c = document.createElement('canvas'); c.width = w; c.height = h;
                const g = c.getContext('2d', { willReadFrequently: true });
                g.imageSmoothingQuality = 'high';
                g.drawImage(img, ui.left, ui.top, cw, ch, 0, 0, w, h);
                const dd = g.getImageData(0, 0, w, h).data;
                const lum = new Float32Array(w * h);
                for (let i = 0, p = 0; i < w * h; i++, p += 4) lum[i] = 0.2126 * dd[p] + 0.7152 * dd[p + 1] + 0.0722 * dd[p + 2];
                return { w, h, d: dd, lum, ui, scale: s, src: img, srcUI: ui };
            };
            const uiA = detectUI(ia), uiB = detectUI(ib);
            const H = 240;
            const A = prep(ia, uiA, H);
            const B0 = prep(ib, uiB, H);
            const modelA = (x, y) => A.lum[y * A.w + x] > 15;

            // 打分：只在"至少一方是模型"的像素上比亮度（背景不参与）
            const score = (B, dx, dy) => {
                let s = 0, n = 0, inter = 0, uni = 0;
                const x0 = Math.max(0, dx), x1 = Math.min(A.w, B.w + dx);
                const y0 = Math.max(0, dy), y1 = Math.min(A.h, B.h + dy);
                for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
                    const bx = x - dx, by = y - dy;
                    const la = A.lum[y * A.w + x], lb = B.lum[by * B.w + bx];
                    const ma = la > 15, mb = lb > 15;
                    if (ma || mb) {
                        s += Math.abs(la - lb); n++;
                        if (ma && mb) inter++;
                        uni++;
                    }
                }
                return { mean: n ? s / n : 1e9, n, iou: uni ? inter / uni : 0 };
            };
            // 重新缩放 B 到指定 k
            const prepK = (im, ui, k) => {
                const img = new Image();
                return null;
            };
            // 直接对 B0 做重采样（用 canvas 再缩一次 k 倍）
            const scaleB = (B, k) => {
                const w = Math.max(8, Math.round(B.w * k)), h = Math.max(8, Math.round(B.h * k));
                const src = document.createElement('canvas'); src.width = B.w; src.height = B.h;
                src.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(B.d), B.w, B.h), 0, 0);
                const c = document.createElement('canvas'); c.width = w; c.height = h;
                const g = c.getContext('2d', { willReadFrequently: true });
                g.imageSmoothingQuality = 'high';
                g.drawImage(src, 0, 0, w, h);
                const dd = g.getImageData(0, 0, w, h).data;
                const lum = new Float32Array(w * h);
                for (let i = 0, p = 0; i < w * h; i++, p += 4) lum[i] = 0.2126 * dd[p] + 0.7152 * dd[p + 1] + 0.0722 * dd[p + 2];
                return { w, h, d: dd, lum };
            };

            let best = null;
            const MX = Math.round(A.w * 0.4), MY = Math.round(A.h * 0.4);
            for (let k = 0.5; k <= 1.6001; k += 0.05) {
                const B = scaleB(B0, k);
                let cb = null;
                for (let dx = -MX; dx <= MX; dx += 6) for (let dy = -MY; dy <= MY; dy += 6) {
                    const r = score(B, dx, dy);
                    if (r.n > 500 && (!cb || r.mean < cb.mean)) cb = { dx, dy, mean: r.mean, n: r.n, iou: r.iou };
                }
                if (cb && (!best || cb.mean < best.mean)) best = { k: +k.toFixed(3), ...cb, _B: B };
            }
            // 细搜
            let fine = null;
            for (let k = Math.max(0.3, best.k - 0.05); k <= best.k + 0.0501; k += 0.01) {
                const B = scaleB(B0, k);
                for (let dx = best.dx - 8; dx <= best.dx + 8; dx++) for (let dy = best.dy - 8; dy <= best.dy + 8; dy++) {
                    const r = score(B, dx, dy);
                    if (r.n > 500 && (!fine || r.mean < fine.mean)) fine = { k: +k.toFixed(3), dx, dy, mean: r.mean, n: r.n, iou: r.iou, _B: B };
                }
            }
            const B = fine._B, k = fine.k, dx = fine.dx, dy = fine.dy;

            // 对齐后：只在两方都是模型的像素上比色调（IoU 之外的共同区）
            const chA = [[], [], []], chB = [[], [], []], lat = [], lbt = [], satA = [], satB = [];
            let both = 0, onlyA = 0, onlyB = 0;
            const x0 = Math.max(0, dx), x1 = Math.min(A.w, B.w + dx);
            const y0 = Math.max(0, dy), y1 = Math.min(A.h, B.h + dy);
            for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
                const bx = x - dx, by = y - dy;
                const pa = (y * A.w + x) * 4, pb = (by * B.w + bx) * 4;
                const ma = A.lum[y * A.w + x] > 15, mb = B.lum[by * B.w + bx] > 15;
                if (!ma && !mb) continue;
                if (ma && !mb) { onlyA++; continue; }
                if (!ma && mb) { onlyB++; continue; }
                both++;
                const a = [A.d[pa], A.d[pa + 1], A.d[pa + 2]], b = [B.d[pb], B.d[pb + 1], B.d[pb + 2]];
                for (let i = 0; i < 3; i++) { chA[i].push(a[i]); chB[i].push(b[i]); }
                lat.push(0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]);
                lbt.push(0.2126 * b[0] + 0.7152 * b[1] + 0.0722 * b[2]);
                satA.push(Math.max(...a) === 0 ? 0 : (Math.max(...a) - Math.min(...a)) / Math.max(...a));
                satB.push(Math.max(...b) === 0 ? 0 : (Math.max(...b) - Math.min(...b)) / Math.max(...b));
            }
            const srt = (a) => a.sort((p, q) => p - q);
            chA.forEach(srt); chB.forEach(srt); srt(lat); srt(lbt);
            const NQ = 101;
            const q = (a, f) => a.length ? a[Math.min(a.length - 1, Math.max(0, Math.round(f * (a.length - 1))))] : 0;
            const pct = (a) => Array.from({ length: NQ }, (_, i) => q(a, i / (NQ - 1)));
            const mean = (a) => a.length ? a.reduce((p, v) => p + v, 0) / a.length : 0;
            const fit = (xa, ya) => { const use = []; for (let i = Math.round(NQ * 0.05); i <= Math.round(NQ * 0.95); i++) use.push([xa[i], ya[i]]); const n = use.length; let sx = 0, sy = 0, sxx = 0, sxy = 0; for (const [x, y] of use) { sx += x; sy += y; sxx += x * x; sxy += x * y; } const a2 = (n * sxy - sx * sy) / (n * sxx - sx * sx); return { slope: +a2.toFixed(4), intercept: +((sy - a2 * sx) / n).toFixed(2) }; };
            const pA = { R: pct(chA[0]), G: pct(chA[1]), B: pct(chA[2]), L: pct(lat) };
            const pB = { R: pct(chB[0]), G: pct(chB[1]), B: pct(chB[2]), L: pct(lbt) };
            const qq = {}; for (const kk of ['R', 'G', 'B', 'L']) qq[kk] = fit(pA[kk], pB[kk]);
            return {
                ui: { ref: uiA, ours: uiB },
                canvas: { ref: `${A.w}x${A.h}`, ours: `${B.w}x${B.h}`, refScale: +A.scale.toFixed(4), oursScale: +B0.scale.toFixed(4) },
                align: { k, dx, dy, meanAbsDiff: +fine.mean.toFixed(3), maskIoU: +fine.iou.toFixed(4), comparedPx: fine.n },
                coverage: { both, onlyA, onlyB },
                meanRGB_A: chA.map(a => +mean(a).toFixed(2)), meanRGB_B: chB.map(a => +mean(a).toFixed(2)),
                meanLum_A: +mean(lat).toFixed(2), meanLum_B: +mean(lbt).toFixed(2),
                medianLum_A: +q(lat, 0.5).toFixed(2), medianLum_B: +q(lbt, 0.5).toFixed(2),
                meanSat_A: +mean(satA).toFixed(4), meanSat_B: +mean(satB).toFixed(4),
                qq,
                lumPct_A: [5, 25, 50, 75, 95].map(p => +q(lat, p / 100).toFixed(1)),
                lumPct_B: [5, 25, 50, 75, 95].map(p => +q(lbt, p / 100).toFixed(1))
            };
        }, b64(REF), b64(OURS));

        console.log(`参考 ${LREF} UI 裁剪(上/下/左/右)=${JSON.stringify(res.ui.ref)}`);
        console.log(`我们 ${LOURS} UI 裁剪=${JSON.stringify(res.ui.ours)}`);
        console.log(`画布缩放后尺寸: 参考 ${res.canvas.ref} (s=${res.canvas.refScale})  我们 ${res.canvas.ours} (s=${res.canvas.oursScale})`);
        console.log(`\n最佳对齐: k=${res.align.k} dx=${res.align.dx} dy=${res.align.dy}`);
        console.log(`对齐质量: 残差=${res.align.meanAbsDiff} (${(res.align.meanAbsDiff / res.meanLum_B * 100).toFixed(1)}% of 我们亮度)  模型掩膜 IoU=${res.align.maskIoU}  参与比较像素=${res.align.comparedPx}`);
        console.log(`  ⇒ ${res.align.maskIoU > 0.75 ? 'IoU 高：视为同机位，色调结论可用' : res.align.maskIoU > 0.55 ? 'IoU 中等：内容接近但有差异，色调结论方向性可用' : 'IoU 低：两图不是同一取景，色调结论不可用'}`);
        console.log(`\n共同区/独有: 双方模型 ${res.coverage.both} | 仅参考 ${res.coverage.onlyA} | 仅我们 ${res.coverage.onlyB}`);
        console.log(`\n对齐后（双方都是模型的像素）:`);
        console.log(`  ${LREF}: 均值RGB ${JSON.stringify(res.meanRGB_A)} 亮度 ${res.meanLum_A} 中位 ${res.medianLum_A} 饱和度 ${res.meanSat_A}`);
        console.log(`  ${LOURS}: 均值RGB ${JSON.stringify(res.meanRGB_B)} 亮度 ${res.meanLum_B} 中位 ${res.medianLum_B} 饱和度 ${res.meanSat_B}`);
        console.log(`  亮度分位 p5/25/50/75/95: 参考 ${res.lumPct_A.join('/')}   我们 ${res.lumPct_B.join('/')}`);
        console.log(`  通道比 我们/参考: R=${(res.meanRGB_B[0] / res.meanRGB_A[0]).toFixed(4)} G=${(res.meanRGB_B[1] / res.meanRGB_A[1]).toFixed(4)} B=${(res.meanRGB_B[2] / res.meanRGB_A[2]).toFixed(4)}`);
        console.log(`\n通道 QQ (x=参考, y=我们):`);
        for (const kk of ['R', 'G', 'B', 'L']) console.log(`  ${kk}: a=${res.qq[kk].slope} b=${res.qq[kk].intercept}`);
        fs.writeFileSync('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/_tmp/align2.json', JSON.stringify(res, null, 1));
        console.log('\n已写入 _tmp/align2.json');
    } finally { await browser.close(); }
})().catch(e => { console.error('fatal:', e && e.message); process.exit(1); });
