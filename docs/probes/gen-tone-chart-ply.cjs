// 色调标定夹具生成器：已知 sRGB 色阶 + 两档 alpha 的"色卡"
//
// 用途：3DGS 的标准渲染语义是"SH 求值结果就是要显示的 sRGB 值"（原始论文实现
//       直接把 SH 输出写进 PNG）。所以"正确"的输出像素 == 目标 sRGB 值。
//       这是一个**绝对参照**，不需要把 SuperSplat 跑起来就能判断我们偏了多少。
//
// 布局（世界 XZ 平面，从 +Y 俯视）：
//   - 沿 X 分成 N 列：每列一个灰阶，sRGB 值从暗到亮
//   - 沿 Z 分成 2 行：前排 alpha=1（不透明），后排 alpha=0.5（半透明）
//   - 高斯是各向同性小球，密集铺满，保证俯视时每块都被填满
//
// SH 语义：color = 0.5 + SH_C0 * f_dc，SH_C0 = 0.28209479177387814
//   ⇒ f_dc = (target - 0.5) / SH_C0
// opacity 语义：alpha = sigmoid(opacity) ⇒ opacity = ln(a/(1-a))
//
// usage: node docs/probes/gen-tone-chart-ply.cjs --out=_tmp/tonechart.ply [--extent=30] [--gap=0.28] [--scale=0.42]

const fs = require('fs');

const SH_C0 = 0.28209479177387814;
const sigmoidInv = (a) => Math.log(a / (1 - a));

const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};

const OUT = arg('out', '_tmp/tonechart.ply');
const EXTENT = parseFloat(arg('extent', '30'));      // XZ 半边长
const GAP = parseFloat(arg('gap', '0.28'));          // 高斯间距
const SCALE = parseFloat(arg('scale', '0.42'));      // 高斯半径（各向同性）

// 灰阶：sRGB 0..255 的采样点
const STEPS = [16, 32, 64, 96, 128, 160, 192, 224];
const ALPHAS = [1.0, 0.5];

const half = EXTENT;
const rows = [];
const N = Math.floor((2 * half) / GAP);

for (let ai = 0; ai < ALPHAS.length; ai++) {
    const alpha = ALPHAS[ai];
    const opacity = alpha >= 0.999 ? 12 : sigmoidInv(alpha);
    // 行中心：ai=0 -> z = -half*0.5（前排），ai=1 -> z = +half*0.5（后排）
    const zc = (ai === 0 ? -1 : 1) * half * 0.5;
    const zHalfSpan = half * 0.36;

    for (let ci = 0; ci < STEPS.length; ci++) {
        const srgb01 = STEPS[ci] / 255;
        // 3DGS 语义：SH 输出 == 要显示的 sRGB 值
        const fdc = (srgb01 - 0.5) / SH_C0;
        // 列中心
        const colW = (2 * half) / STEPS.length;
        const xc = -half + colW * (ci + 0.5);
        const xHalfSpan = colW * 0.42;

        for (let iz = 0; iz < N; iz++) {
            const z = -half + iz * GAP + GAP * 0.5;
            if (Math.abs(z - zc) > zHalfSpan) continue;
            for (let ix = 0; ix < N; ix++) {
                const x = -half + ix * GAP + GAP * 0.5;
                if (Math.abs(x - xc) > xHalfSpan) continue;
                rows.push([x, 0, z, fdc, fdc, fdc, opacity]);
            }
        }
    }
}

const N_SPLATS = rows.length;

// PLY 头：只含必要属性（x,y,z,f_dc_0..2,opacity,scale_0..2,rot_0..3）
let header = 'ply\n';
header += 'format binary_little_endian 1.0\n';
header += `element vertex ${N_SPLATS}\n`;
header += 'property float x\n';
header += 'property float y\n';
header += 'property float z\n';
header += 'property float f_dc_0\n';
header += 'property float f_dc_1\n';
header += 'property float f_dc_2\n';
header += 'property float opacity\n';
header += 'property float scale_0\n';
header += 'property float scale_1\n';
header += 'property float scale_2\n';
header += 'property float rot_0\n';
header += 'property float rot_1\n';
header += 'property float rot_2\n';
header += 'property float rot_3\n';
header += 'end_header\n';

const ROW = 14 * 4;
const buf = Buffer.alloc(N_SPLATS * ROW);
let o = 0;
for (const r of rows) {
    buf.writeFloatLE(r[0], o); o += 4;      // x
    buf.writeFloatLE(r[1], o); o += 4;      // y
    buf.writeFloatLE(r[2], o); o += 4;      // z
    buf.writeFloatLE(r[3], o); o += 4;      // f_dc_0
    buf.writeFloatLE(r[4], o); o += 4;      // f_dc_1
    buf.writeFloatLE(r[5], o); o += 4;      // f_dc_2
    buf.writeFloatLE(r[6], o); o += 4;      // opacity
    buf.writeFloatLE(Math.log(SCALE), o); o += 4;  // scale_0 (存 ln)
    buf.writeFloatLE(Math.log(SCALE), o); o += 4;  // scale_1
    buf.writeFloatLE(Math.log(SCALE), o); o += 4;  // scale_2
    buf.writeFloatLE(1, o); o += 4;         // rot_0 (w)
    buf.writeFloatLE(0, o); o += 4;         // rot_1 (x)
    buf.writeFloatLE(0, o); o += 4;         // rot_2 (y)
    buf.writeFloatLE(0, o); o += 4;         // rot_3 (z)
}

fs.writeFileSync(OUT, Buffer.from(header, 'ascii'));
fs.appendFileSync(OUT, buf);

console.log(`[gen-tone-chart] ${OUT}`);
console.log(`  splats = ${N_SPLATS}`);
console.log(`  extent = ${EXTENT}  gap = ${GAP}  scale = ${SCALE}`);
console.log(`  灰阶 (sRGB 0-255) = [${STEPS.join(', ')}]`);
console.log(`  alpha = [${ALPHAS.join(', ')}]  (前排 alpha=1，后排 alpha=0.5)`);
console.log(`  SH 语义: color = 0.5 + SH_C0*f_dc  ⇒  期望输出像素 == 目标 sRGB 值`);
