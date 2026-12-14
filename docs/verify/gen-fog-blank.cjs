// 生成「雾场景」合成夹具：画面下方一组地面高斯 + 一个深度方向延伸的大雾高斯，上方留空白。
// 复现用户录屏："在空白处框选，选中下方高斯"（旧 3 主轴端点投影对深度延伸高斯发散）。
// 雾：中心 (0,-0.4,0)，scale=(0.25,0.25,2.5)，rot 绕 x 轴 45°（让深度轴在屏幕 y 方向有明显分量），
//      opacity 0.5 —— 深度方向延伸，横向截面正常。
const fs = require('fs');
const out = process.argv[2] || 'dist/test-fog.ply';

const header = [
    'ply',
    'format binary_little_endian 1.0',
    'element vertex 2',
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

const SH_C0 = 0.28209479177387814;
const dc = (v) => (v - 0.5) / SH_C0;
const logit = (p) => Math.log(p / (1 - p));

const data = new Float32Array(2 * 17);
let o = 0;
const write = (x, y, z, r, g, b, opacity, s0, s1, s2, qw, qx, qy, qz) => {
    data[o++] = x; data[o++] = y; data[o++] = z;
    data[o++] = 0; data[o++] = 0; data[o++] = 1;
    data[o++] = dc(r); data[o++] = dc(g); data[o++] = dc(b);
    data[o++] = logit(opacity);
    data[o++] = Math.log(s0); data[o++] = Math.log(s1); data[o++] = Math.log(s2);
    data[o++] = qw; data[o++] = qx; data[o++] = qy; data[o++] = qz;
};

// 两个各向同性高斯（环为正圆，几何完全受控）：A 大环在画面中心，B 远离用于对照。
write(0, 0, 0, 0.7, 0.5, 0.3, 0.9, 0.12, 0.12, 0.12, 1, 0, 0, 0);

// 1 个远离的对照高斯 B
write(0.8, 0.3, -0.5, 0.3, 0.5, 0.85, 0.9, 0.12, 0.12, 0.12, 1, 0, 0, 0);

fs.writeFileSync(out, Buffer.concat([Buffer.from(header, 'ascii'), Buffer.from(data.buffer)]));
console.log(`wrote ${out}: 1 fog (depth-extended) + 99 ground`);
