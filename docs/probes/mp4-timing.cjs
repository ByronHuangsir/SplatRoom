// MP4 成品体检：容器时间轴 + 逐帧体积分析（不需要 ffmpeg、不解码）。
//
// 用来回答三个最常见的问题：
//   ① 帧数与帧率对不对 —— `mdhd` 的 timescale 与 `stts` 的每帧 delta（注意 version=1 是 64 位字段，
//      按 v0 的偏移去读会把 timescale 读成垃圾，那正是本工具第一版踩过的坑）；
//   ② 有没有丢帧/重复帧 —— 重复帧在 H.264 里会被压到很小（4K 下一帧重复通常只有几 KB）；
//   ③ 画面推进是否均匀 —— 恒定速度的旋转台，逐帧编码体积应当基本恒定；按 `index mod N` 分组
//      可以看出是否存在周期性（例如"每 N 帧重排一次"留下的尖峰）。
//
// usage: node docs/probes/mp4-timing.cjs <path-to.mp4>
const fs = require('fs');

const path = process.argv[2];
if (!path) {
    console.error('usage: node docs/probes/mp4-timing.cjs <path-to.mp4>');
    process.exit(2);
}
const buf = fs.readFileSync(path);
const be32 = (o) => buf.readUInt32BE(o);
const be16 = (o) => buf.readUInt16BE(o);

const boxes = (start, end) => {
    const out = [];
    let o = start;
    while (o + 8 <= end) {
        let size = be32(o);
        const type = buf.toString('latin1', o + 4, o + 8);
        let header = 8;
        if (size === 1) { size = Number(buf.readBigUInt64BE(o + 8)); header = 16; } else if (size === 0) size = end - o;
        if (size < header || o + size > end) break;
        out.push({ type, start: o + header, end: o + size, boxStart: o, boxSize: size });
        o += size;
    }
    return out;
};
const find = (list, type) => list.find(b => b.type === type);
// ⚠️ 不要用"逐层 descend 再取 [0]"的写法：那拿到的是**最深层盒子的子盒**，不是目标盒本身
// （第一版就是这样把 mdhd 的 version 读成了 230）。逐层显式取盒。
const childBoxes = (parent) => boxes(parent.start, parent.end);

const top = boxes(0, buf.length);
const moov = find(top, 'moov');
if (!moov) { console.log(JSON.stringify({ error: 'no moov box (not an MP4/MOV?)' }, null, 2)); process.exit(1); }
const moovBoxes = boxes(moov.start, moov.end);

const mvhd = find(moovBoxes, 'mvhd');
const mvhdV = buf.readUInt8(mvhd.start);
const movieTimescale = mvhdV === 1 ? be32(mvhd.start + 20) : be32(mvhd.start + 12);
const movieDuration = mvhdV === 1 ? Number(buf.readBigUInt64BE(mvhd.start + 24)) : be32(mvhd.start + 16);

const trak = find(moovBoxes, 'trak');
const trakBoxes = childBoxes(trak);
const mdia = find(trakBoxes, 'mdia');
const mdiaBoxes = childBoxes(mdia);
const mdhd = find(mdiaBoxes, 'mdhd');
const mdhdV = buf.readUInt8(mdhd.start);
// duration 字段在 v1 下要按 BigInt 读（32 位读会溢出成 0）
const mediaTimescale = mdhdV === 1 ? be32(mdhd.start + 20) : be32(mdhd.start + 12);
const mediaDuration = mdhdV === 1 ? Number(buf.readBigUInt64BE(mdhd.start + 24)) : be32(mdhd.start + 16);

const minf = find(mdiaBoxes, 'minf');
const stbl = find(childBoxes(minf), 'stbl');
const stblBoxes = childBoxes(stbl);
const stsd = find(stblBoxes, 'stsd');
const entryStart = stsd.start + 8;
const codec = buf.toString('latin1', entryStart + 4, entryStart + 8);
const width = be16(entryStart + 32);
const height = be16(entryStart + 34);

const stts = find(stblBoxes, 'stts');
const entryCount = be32(stts.start + 4);
const entries = [];
for (let i = 0; i < entryCount; i++) {
    entries.push({ count: be32(stts.start + 8 + i * 8), delta: be32(stts.start + 12 + i * 8) });
}
const stsz = find(stblBoxes, 'stsz');
const uniform = be32(stsz.start + 4);
const sampleCount = be32(stsz.start + 8);
let sizes = null;
if (!uniform) {
    sizes = [];
    for (let i = 0; i < sampleCount; i++) sizes.push(be32(stsz.start + 12 + i * 4));
}
const stss = find(stblBoxes, 'stss');
const keyframeCount = stss ? be32(stss.start + 4) : null;

const deltas = [];
for (const e of entries) for (let i = 0; i < e.count; i++) deltas.push(e.delta);
const durationsMs = deltas.map(d => d * 1000 / mediaTimescale);
const dSorted = [...durationsMs].sort((a, b) => a - b);
const q = (arr, p) => arr.length ? +arr[Math.min(arr.length - 1, Math.floor(arr.length * p))].toFixed(4) : null;

let sizeAnalysis = null;
if (sizes && sizes.length) {
    const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    const overall = mean(sizes);
    const sortedSizes = [...sizes].sort((a, b) => a - b);
    const byMod = {};
    for (const n of [2, 3, 4, 5, 6, 8, 10, 12]) {
        const groups = Array.from({ length: n }, () => []);
        sizes.forEach((s, i) => groups[i % n].push(s));
        const means = groups.map(g => g.length ? mean(g) : 0);
        byMod[n] = { spreadPct: +((Math.max(...means) / Math.min(...means) - 1) * 100).toFixed(2), meansKB: means.map(m => +(m / 1024).toFixed(1)) };
    }
    sizeAnalysis = {
        meanKB: +(overall / 1024).toFixed(1),
        cvPct: +(Math.sqrt(mean(sizes.map(s => (s - overall) ** 2))) / overall * 100).toFixed(1),
        minKB: +(sortedSizes[0] / 1024).toFixed(1),
        p50KB: +(sortedSizes[Math.floor(sortedSizes.length / 2)] / 1024).toFixed(1),
        maxKB: +(sortedSizes[sortedSizes.length - 1] / 1024).toFixed(1),
        // 一帧真正的"重复/空帧"在 4K 下只有几 KB，这里给个粗筛
        duplicateOrEmptyLike: sizes.filter(s => s < 8192).length,
        first40KB: sizes.slice(0, 40).map(s => Math.round(s / 1024)),
        groupedByIndexMod: byMod
    };
}

console.log(JSON.stringify({
    file: path.replace(/^.*[\\/]/, ''),
    sizeMB: +(buf.length / 1048576).toFixed(1),
    codec, width, height,
    movie: { version: mvhdV, timescale: movieTimescale, durationSec: +(movieDuration / movieTimescale).toFixed(3) },
    media: { version: mdhdV, timescale: mediaTimescale, durationSec: +(mediaDuration / mediaTimescale).toFixed(3) },
    frameCount: sampleCount,
    sttsEntries: entries.map(e => ({ frames: e.count, delta: e.delta, ms: +(e.delta * 1000 / mediaTimescale).toFixed(4) })),
    distinctFrameDurations: new Set(deltas).size,
    frameDurationMs: { min: q(dSorted, 0), p50: q(dSorted, 0.5), max: q(dSorted, 1) },
    impliedFps: q(dSorted, 0.5) ? +(1000 / q(dSorted, 0.5)).toFixed(3) : null,
    keyframes: keyframeCount,
    sizeAnalysis
}, null, 2));
