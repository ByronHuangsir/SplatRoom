// 孤立高斯斑点夹具：暴露"单个 splat 的屏幕尺寸与 alpha"差异
//
// 为什么需要它：密集铺满的色卡会掩盖边界差异（铺满了就只看颜色值），
// 而真实模型上我们测到覆盖率低、暗部偏暗、高光却一致 ——
// 那是"splat 更小/更稀疏"的特征，不是颜色值的问题。
//
// 布局：8 个**互不重叠**的孤立高斯，排成 2×4 网格，间距远大于自身尺寸，
//       各自 scale 递增，alpha=1，颜色统一中灰（sRGB 128）。
//
// 测量：从固定绝对距离俯视，测每个斑点的
//   - 峰值亮度（孤立高斯无重叠 ⇒ 直接反映 alpha 处理）
//   - 等效直径（亮度 > 50% 峰值的像素数，反映屏幕尺寸）
//
// usage: node docs/probes/gen-splat-dots-ply.cjs --out=_tmp/dots.ply

const fs = require('fs');
const SH_C0 = 0.28209479177387814;

const arg = (n, d) => { const h = process.argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const OUT = arg('out', '_tmp/dots.ply');

const SCALES = [0.5, 1.0, 1.5, 2.0];
const GAP = 12;                 // 网格间距（远大于 scale）
const SRGB = 128;               // 中灰
const fdc = (SRGB / 255 - 0.5) / SH_C0;
const OPACITY = 12;             // sigmoid(12) ≈ 1.0

const rows = [];
for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 4; c++) {
        const s = SCALES[c];
        rows.push([(c - 1.5) * GAP, 0, (r === 0 ? -1 : 1) * GAP * 0.5, s, fdc, OPACITY]);
    }
}

let header = 'ply\nformat binary_little_endian 1.0\n';
header += `element vertex ${rows.length}\n`;
for (const p of ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3']) {
    header += `property float ${p}\n`;
}
header += 'end_header\n';

const ROW = 14 * 4;
const buf = Buffer.alloc(rows.length * ROW);
let o = 0;
for (const r of rows) {
    const [x, y, z, s, f, op] = r;
    buf.writeFloatLE(x, o); o += 4;
    buf.writeFloatLE(y, o); o += 4;
    buf.writeFloatLE(z, o); o += 4;
    buf.writeFloatLE(f, o); o += 4;
    buf.writeFloatLE(f, o); o += 4;
    buf.writeFloatLE(f, o); o += 4;
    buf.writeFloatLE(op, o); o += 4;
    buf.writeFloatLE(Math.log(s), o); o += 4;
    buf.writeFloatLE(Math.log(s), o); o += 4;
    buf.writeFloatLE(Math.log(s), o); o += 4;
    buf.writeFloatLE(1, o); o += 4;   // rot w
    buf.writeFloatLE(0, o); o += 4;
    buf.writeFloatLE(0, o); o += 4;
    buf.writeFloatLE(0, o); o += 4;
}
fs.writeFileSync(OUT, Buffer.from(header, 'ascii'));
fs.appendFileSync(OUT, buf);
console.log(`[gen-splat-dots] ${OUT}  splats=${rows.length}  scales=[${SCALES.join(', ')}]  gap=${GAP}  srgb=${SRGB}`);
