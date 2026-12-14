// 录屏逐帧分析：运动量（帧间差）与色调（均值）时间线，找"相机基本不动但色调变了"的时刻。
const fs = require('fs');
const raw = fs.readFileSync('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/_tmp/rec/gray.raw');
const W = 96, H = 54, N = W * H, FPS = 30;
const frames = raw.length / N;
const mean = new Float64Array(frames);
const diff = new Float64Array(frames); // 与前一帧的平均绝对差
let prev = null;
for (let f = 0; f < frames; f++) {
    const off = f * N;
    let s = 0;
    const cur = new Float64Array(N);
    for (let i = 0; i < N; i++) {
        const v = raw[off + i];
        cur[i] = v;
        s += v;
        if (prev) diff[f] += Math.abs(v - prev[i]);
    }
    mean[f] = s / N;
    if (prev) diff[f] /= N;
    prev = cur;
}

// 运动量化：diff > 1.5 视为"在动"；连续 ≥0.4s（12 帧）diff < 0.8 视为"停顿"
const moving = (f) => diff[f] > 1.2;
console.log('帧数 ' + frames + '（' + (frames / FPS).toFixed(1) + 's）');
console.log('t(s)  mean   diff   状态');
let pauseStart = -1;
const pauses = [];
for (let f = 1; f < frames; f++) {
    if (!moving(f)) {
        if (pauseStart < 0) pauseStart = f;
    } else {
        if (pauseStart >= 0 && f - pauseStart >= 8) {
            pauses.push([pauseStart, f - 1]);
        }
        pauseStart = -1;
    }
}
if (pauseStart >= 0 && frames - pauseStart >= 8) pauses.push([pauseStart, frames - 1]);

console.log('\n停顿段（≥0.27s）:');
for (const [a, b] of pauses) {
    const m0 = mean[a], m1 = mean[b];
    // 段内最大色调漂移
    let maxDrift = 0, at = a;
    for (let f = a; f <= b; f++) {
        const d = Math.abs(mean[f] - m0);
        if (d > maxDrift) { maxDrift = d; at = f; }
    }
    console.log(`  ${ (a / FPS).toFixed(2) }s - ${ (b / FPS).toFixed(2) }s  mean ${ m0.toFixed(1) } → ${ mean[b].toFixed(1) }  段内最大漂移 ${ maxDrift.toFixed(1) } @ ${(at / FPS).toFixed(2)}s`);
}

// 全局色调跳变（相邻 0.5s 窗口均值差 > 4 且不在大幅运动中）
console.log('\n色调阶跃候选（0.5s 窗口均值差 > 4）:');
const WIN = 15;
for (let f = WIN; f < frames - WIN; f++) {
    let a = 0, b = 0;
    for (let k = f - WIN; k < f; k++) a += mean[k];
    for (let k = f; k < f + WIN; k++) b += mean[k];
    a /= WIN; b /= WIN;
    const d = Math.abs(b - a);
    if (d > 4) {
        // 运动水平：窗口内平均 diff
        let mv = 0;
        for (let k = f - WIN; k < f + WIN; k++) mv += diff[k];
        mv /= (2 * WIN);
        console.log(`  @${(f / FPS).toFixed(2)}s  ${a.toFixed(1)} → ${b.toFixed(1)}  Δ=${d.toFixed(1)}  窗口平均帧间差=${mv.toFixed(2)}${mv < 1.2 ? '  ← 相机基本静止' : ''}`);
        f += WIN; // 去重
    }
}

// 导出精简时间线
const lines = [];
for (let f = 0; f < frames; f += 3) {
    lines.push(`${(f / FPS).toFixed(2)},${mean[f].toFixed(2)},${diff[f].toFixed(2)}`);
}
fs.writeFileSync('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/_tmp/rec/timeline.csv', 't,mean,diff\n' + lines.join('\n'));
console.log('\ntimeline.csv 已写出');
