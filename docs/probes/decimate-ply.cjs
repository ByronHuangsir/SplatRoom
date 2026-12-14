// 抽稀 PLY（保留每 N 条顶点），用于 SuperSplat 对照（1.24GB 在 headless SS 里导不进去）。
// 只在顶点数上抽稀，属性逐字节拷贝 ⇒ 与"同一份数据少一些高斯"等价，便于比较**渲染通路**的差异。
//
// usage: node docs/probes/decimate-ply.cjs <in.ply> <out.ply> [step=16]
const fs = require('fs');

const [inPath, outPath, stepArg] = process.argv.slice(2);
if (!inPath || !outPath) {
    console.log('usage: node docs/probes/decimate-ply.cjs <in.ply> <out.ply> [step=16]');
    process.exit(1);
}
const step = Math.max(1, parseInt(stepArg || '16', 10));

// ---- 读头 ----
const fd = fs.openSync(inPath, 'r');
const head = Buffer.alloc(1 << 16);
const headLen = fs.readSync(fd, head, 0, head.length, 0);
const headText = head.subarray(0, headLen).toString('latin1');
const endIdx = headText.indexOf('end_header');
if (endIdx < 0) {
    throw new Error('no end_header');
}
const bodyStart = endIdx + 'end_header'.length + 1;   // 跳过换行
const header = headText.slice(0, endIdx + 'end_header'.length);

let vertexCount = 0;
let stride = 0;
for (const line of header.split('\n')) {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'element' && t[1] === 'vertex') {
        vertexCount = parseInt(t[2], 10);
    } else if (t[0] === 'property') {
        // float=4, uchar=1, double=8, int=4 ...（本工具只处理常见类型）
        const type = t[1];
        stride += { char: 1, uchar: 1, int8: 1, uint8: 1, short: 2, ushort: 2, int16: 2, uint16: 2, int: 4, uint: 4, int32: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8 }[type] || 4;
    }
}
const outCount = Math.ceil(vertexCount / step);
console.log(`in: ${vertexCount} verts, stride ${stride} B, header ${bodyStart} B → out: ${outCount} verts`);

const outHeader = header.replace(/(element\s+vertex\s+)\d+/, `$1${outCount}`) + '\n';
const wfd = fs.openSync(outPath, 'w');
fs.writeSync(wfd, Buffer.from(outHeader, 'latin1'));

// ---- 逐块抽稀 ----
const CHUNK_VERTS = 200000;
const chunkBytes = CHUNK_VERTS * stride;
const buf = Buffer.allocUnsafe(chunkBytes);
let outBuf = Buffer.allocUnsafe(Math.ceil(CHUNK_VERTS / step + 2) * stride);
let outLen = 0;
let read = 0;
let kept = 0;
let index = 0;          // 全局顶点序号
const t0 = Date.now();

while (read < vertexCount) {
    const want = Math.min(CHUNK_VERTS, vertexCount - read);
    const got = fs.readSync(fd, buf, 0, want * stride, bodyStart + read * stride);
    if (got <= 0) break;
    const n = Math.floor(got / stride);
    for (let i = 0; i < n; i++) {
        if (index % step === 0) {
            buf.copy(outBuf, outLen, i * stride, (i + 1) * stride);
            outLen += stride;
            kept++;
        }
        index++;
    }
    if (outLen > 0) {
        fs.writeSync(wfd, outBuf, 0, outLen);
        outLen = 0;
    }
    read += n;
    if ((read % (CHUNK_VERTS * 10)) === 0) {
        console.log(`  ${read}/${vertexCount}  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
}
if (outLen > 0) fs.writeSync(wfd, outBuf, 0, outLen);
fs.closeSync(fd);
fs.closeSync(wfd);
const size = fs.statSync(outPath).size;
console.log(`done: kept ${kept} verts, ${(size / 1048576).toFixed(1)} MB, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
