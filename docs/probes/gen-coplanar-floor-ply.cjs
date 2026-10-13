// 「共面地板 + 地下标记层」夹具：专门用来复现 ±Y 顶视的排序并列问题。
//
// 为什么要这个夹具：真实扫描里地板/墙面上的高斯**深度真值并列**（都垂直于视线），
// GPU 基数排序是稳定排序 ⇒ 并列项只能靠"并列决胜位"拆开。Patch 13 用 8 位（splatId & 255）
// 决胜 ⇒ 只能拆出 256 组。当并列组远大于 256（大面积地板必然如此）时必然残留并列，
// 残留部分退回"atomicAdd 槽位序" ⇒ 逐帧抖动 / 后面的高斯切入。
//
// 布局（binary_little_endian，与 gen-synth-large-splat.cjs 同列序）：
//   x y z f_dc_0 f_dc_1 f_dc_2 opacity scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3
//   （sh=0，不写 f_rest；opacity 是 logit，scale_* 是 log，rot 是 (w,x,y,z)，
//     颜色按 SH DC 编码 = (v-0.5)/SH_C0）
//
//   layer A 地板：y = 0（可用 --jitter 加厚度），数量 = --floor，蓝色
//   layer B 地下：y = --under-y（负，更远），数量 = --under，红色
// 从 +Y 往下看：A 在前、B 在后 ⇒ 正确画面应几乎全蓝；红点大面积出现 = 排序切入。
//
// usage: node docs/probes/gen-coplanar-floor-ply.cjs [--out=...] [--floor=1000000] [--under=200000]
//                    [--extent=25] [--jitter=0] [--scale=0.6] [--under-y=-3] [--seed=1]
const fs = require('fs');
const path = require('path');

const arg = (n, d) => { const h = process.argv.slice(2).find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const FLOOR = parseInt(arg('floor', '1000000'), 10);
const UNDER = parseInt(arg('under', '200000'), 10);
const EXTENT = parseFloat(arg('extent', '25'));
const JITTER = parseFloat(arg('jitter', '0'));
const SCALE = parseFloat(arg('scale', '0.6'));
const UNDER_Y = parseFloat(arg('under-y', '-3'));
const SEED = parseInt(arg('seed', '1'), 10);
const OUT = arg('out', path.join(__dirname, '..', '..', '_tmp', 'coplanar-floor.ply'));

const SH_C0 = 0.28209479177387814;
const enc = (v) => (v - 0.5) / SH_C0;
let s = SEED >>> 0;
const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };

const N = FLOOR + UNDER;
const FLOATS_PER_ROW = 14;                 // x y z dc0..2 opacity scale0..2 rot0..3
const ROW = FLOATS_PER_ROW * 4;
const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${N}\n` +
    ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3']
        .map(n => `property float ${n}\n`).join('') + 'end_header\n';
const headerBytes = Buffer.byteLength(header, 'ascii');

const fd = fs.openSync(OUT, 'w');
fs.writeSync(fd, Buffer.from(header, 'ascii'));
const blockPoints = 65536;
const buf = Buffer.alloc(blockPoints * ROW);
let written = 0;
const writeRow = (o, x, y, z, r, g, b, opLogit, sc) => {
    buf.writeFloatLE(x, o); buf.writeFloatLE(y, o + 4); buf.writeFloatLE(z, o + 8);
    buf.writeFloatLE(enc(r), o + 12); buf.writeFloatLE(enc(g), o + 16); buf.writeFloatLE(enc(b), o + 20);
    buf.writeFloatLE(opLogit, o + 24);
    const ls = Math.log(sc);
    buf.writeFloatLE(ls, o + 28); buf.writeFloatLE(ls, o + 32); buf.writeFloatLE(ls, o + 36);
    buf.writeFloatLE(1, o + 40); buf.writeFloatLE(0, o + 44); buf.writeFloatLE(0, o + 48); buf.writeFloatLE(0, o + 52);
};
let cursor = 0;
for (let i = 0; i < N; i++) {
    const isFloor = i < FLOOR;
    const x = (rnd() * 2 - 1) * EXTENT;
    const z = (rnd() * 2 - 1) * EXTENT;
    const y = isFloor ? (JITTER ? (rnd() * 2 - 1) * JITTER : 0) : UNDER_Y + (JITTER ? (rnd() * 2 - 1) * JITTER : 0);
    // 地板：冷蓝；地下：暖红。两者都不透明（logit 3 ⇒ sigmoid≈0.95）
    const r = isFloor ? 0.25 : 0.92, g = isFloor ? 0.45 : 0.16, b = isFloor ? 0.95 : 0.12;
    writeRow(cursor, x, y, z, r, g, b, 3.0, isFloor ? SCALE : SCALE * 1.3);
    cursor += ROW;
    if (cursor === buf.length) { fs.writeSync(fd, buf); written += cursor / ROW; cursor = 0; }
}
if (cursor) { fs.writeSync(fd, buf.subarray(0, cursor)); written += cursor / ROW; }
fs.closeSync(fd);
console.log(JSON.stringify({ out: OUT, points: written, headerBytes, bytes: headerBytes + N * ROW, floor: FLOOR, under: UNDER, extent: EXTENT, jitter: JITTER, scale: SCALE, underY: UNDER_Y }));
