// 夹具：三个球（用于验收用户的 4 条选择需求）。
//   S0 大而近（σ=0.45，实心）—— 遮挡者
//   S1 中等、右侧偏移（σ=0.28）—— 与 S0 部分重叠
//   S2 小、同轴更远（σ=0.22）—— 应当被 S0 挡住（"被遮挡的不被选中"）
// PLY 约定：rot_0..3 = 四元数 (w,x,y,z)（引擎 gsplat-data.js: rot_0=w, rot_1=x, rot_2=y, rot_3=z）；
//           opacity 是 pre-sigmoid logit；scale 是 log σ。
const fs = require('fs');
const path = require('path');

const out = process.argv[2] || path.join(__dirname, '..', '..', 'dist', 'test-spec.ply');
const logit = (p) => Math.log(p / (1 - p));

const SPH = [
    // x, y, z, sigma(3), opacity
    // ⚠️ 导入后 PLY z = 视线方向（z 越大越靠近相机）：S0 最近且大 → 挡住正后方的 S2。
    //    σ 要小（模型会被归一化到 ~1 单位，σ=0.2 的环会罩满全屏，测不出边界）。
    [0.00, 0.00, 0.55, 0.045, 0.97],    // S0：近、大、实心（遮挡者）
    [0.28, 0.06, 0.15, 0.032, 0.90],    // S1：中、与 S0 部分重叠
    [0.00, 0.00, -0.35, 0.028, 0.90]    // S2：远、与 S0 同轴 ⇒ 投影完全落在 S0 环内 ⇒ 应被遮挡
];

const header = [
    'ply',
    'format binary_little_endian 1.0',
    `element vertex ${SPH.length}`,
    'property float x',
    'property float y',
    'property float z',
    'property float nx',
    'property float ny',
    'property float nz',
    'property float f_dc_0',
    'property float f_dc_1',
    'property float f_dc_2',
    'property float opacity',
    'property float scale_0',
    'property float scale_1',
    'property float scale_2',
    'property float rot_0',
    'property float rot_1',
    'property float rot_2',
    'property float rot_3',
    'end_header',
    ''
].join('\n');

const N = 17;
const data = Buffer.alloc(N * SPH.length * 4);
let o = 0;
for (const [x, y, z, s, op] of SPH) {
    const vals = [
        x, y, z,           // position
        0, 0, 0,           // normal
        0.6, 0.45, 0.3,    // f_dc (颜色)
        logit(op),         // opacity (logit)
        Math.log(s), Math.log(s), Math.log(s),   // scale (log sigma)
        1, 0, 0, 0         // rot (w,x,y,z) = 恒等
    ];
    for (const v of vals) {
        data.writeFloatLE(v, o);
        o += 4;
    }
}
fs.writeFileSync(out, Buffer.concat([Buffer.from(header, 'ascii'), data]));
console.log(`wrote ${out}: ${SPH.length} spheres`);
