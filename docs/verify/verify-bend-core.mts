/**
 * verify-bend-core.mts -- 环控制点形变的**纯数学**验收（不需要浏览器 / GPU）。
 *
 * 为什么单独验数学：弯曲的可见效果很难用截图判定，但"变换是否合法"是可以判定死的：
 *   1. 单位环变换 ⇒ 矩阵必须是单位阵（否则一进工具模型就动，用户会以为是 bug）；
 *   2. 拖第 k 环 ⇒ k 之前的高斯**一个都不能动**（锚点侧），k 之后必须跟着走；
 *   3. 所有输出矩阵的旋转部分必须正交（R·Rᵀ=I，det=+1）—— 否则高斯椭球会被拉成
 *      剪切形，画面出现"碎屑感"，这正是"只改位置不改四元数"那类 bug 的另一种表现；
 *   4. 径向衰减必须单调：轴线处位移最大、影响半径边缘趋近 0（不能整体缩放）；
 *   5. 目标折线通道：源折线上的点必须落在目标折线上（误差 < 1e-6）。
 *
 * 运行：node --no-warnings --experimental-strip-types docs/verify/verify-bend-core.mts
 */
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

import { Vec3 } from 'playcanvas';

import { AXIAL_BINS, BendPath, RADIAL_BINS } from '../../src/splat/bend-core.ts';

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, '..', '..');

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
    if (!ok) {
        failures++;
        console.error(`  ✖ ${name}${detail ? `  (${detail})` : ''}`);
    } else {
        console.log(`  ✔ ${name}${detail ? `  (${detail})` : ''}`);
    }
};

// 3x3 正交性：R·Rᵀ 与单位阵的最大偏差
const orthoError = (m: Float32Array) => {
    const r = [
        [m[0], m[1], m[2]],
        [m[4], m[5], m[6]],
        [m[8], m[9], m[10]]
    ];
    let worst = 0;
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            const dot = r[i][0] * r[j][0] + r[i][1] * r[j][1] + r[i][2] * r[j][2];
            worst = Math.max(worst, Math.abs(dot - (i === j ? 1 : 0)));
        }
    }
    // det
    const det = r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1]) -
        r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0]) +
        r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0]);
    return { worst, det };
};

const applyM = (m: Float32Array, p: Vec3) => new Vec3(
    m[0] * p.x + m[1] * p.y + m[2] * p.z + m[3],
    m[4] * p.x + m[5] * p.y + m[6] * p.z + m[7],
    m[8] * p.x + m[9] * p.y + m[10] * p.z + m[11]
);

console.log('[bend-core] 数学验收');

// ---- 构造一根 100 mm 长的直柄（沿 +Y），环数 11 ----
const RINGS = 11;
const RADIUS = 0.004;
const points = [new Vec3(0, 0, 0), new Vec3(0, 0.05, 0), new Vec3(0, 0.1, 0)];
const path = new BendPath(points, RINGS, RADIUS);

check('环数 / 长度', path.length === RINGS && Math.abs(path.totalLength() - 0.1) < 1e-6,
    `rings=${path.length} len=${path.totalLength().toFixed(6)}`);

// 等弧长采样：相邻环间距应当一致
let spacingMin = Infinity;
let spacingMax = 0;
for (let i = 1; i < path.length; i++) {
    const d = path.rings[i].distance(path.rings[i - 1]);
    spacingMin = Math.min(spacingMin, d);
    spacingMax = Math.max(spacingMax, d);
}
check('等弧长采样', spacingMax - spacingMin < 1e-6, `min=${spacingMin.toFixed(6)} max=${spacingMax.toFixed(6)}`);

// ---- 合成高斯：轴上 200 个 + 半径 0 / 0.5R / R 三圈各 60 个 ----
const P: Vec3[] = [];
for (let i = 0; i < 200; i++) {
    P.push(new Vec3(0, (i / 199) * 0.1, 0));
}
for (const rf of [0.0, 0.5, 1.0]) {
    for (let i = 0; i < 60; i++) {
        const ang = (i / 60) * Math.PI * 2;
        for (const y of [0.02, 0.05, 0.08]) {
            P.push(new Vec3(Math.cos(ang) * RADIUS * rf, y, Math.sin(ang) * RADIUS * rf));
        }
    }
}
const xs = new Float32Array(P.length);
const ys = new Float32Array(P.length);
const zs = new Float32Array(P.length);
P.forEach((p, i) => {
    xs[i] = p.x;
    ys[i] = p.y;
    zs[i] = p.z;
});

const affect = path.computeAffect(xs, ys, zs, P.length);
check('影响集非空且不越界', affect.length > 0 && affect.length <= P.length, `affected=${affect.length}/${P.length}`);

// ---- 1) 单位变换：矩阵必须是单位阵 ----
const identityRing: Float32Array[] = [];
for (let i = 0; i < RINGS; i++) {
    const id = new Float32Array(12);
    id[0] = id[5] = id[10] = 1;
    identityRing.push(id);
}
const slotCount = RINGS * AXIAL_BINS * RADIAL_BINS;
const mats = new Float32Array(slotCount * 12);
path.buildMatrices(identityRing, [identityRing[0]], mats);

let maxDev = 0;
for (let s = 0; s < slotCount; s++) {
    const id = new Float32Array(12);
    id[0] = id[5] = id[10] = 1;
    const m = mats.subarray(s * 12, s * 12 + 12);
    for (let j = 0; j < 12; j++) {
        maxDev = Math.max(maxDev, Math.abs(m[j] - id[j]));
    }
}
check('单位环 ⇒ 单位矩阵', maxDev < 1e-6, `maxDev=${maxDev.toExponential(2)}`);

// ---- 2) 拖第 7 环：绕第 6 环转 90° ----
const HANDLE = 7;
const ringMats: Float32Array[] = identityRing.map(m => m.slice());
const pivot = path.rings[HANDLE - 1];
// 目标：把第 7 环从 (0, y7, 0) 甩到 (y7-y6, y6, 0)（绕 Z 轴 90°）
const y6 = path.rings[HANDLE - 1].y;
const y7 = path.rings[HANDLE].y;
const target = new Vec3(y7 - y6, y6, 0);
path.ringTransformsFromHandle(ringMats, HANDLE, target, ringMats);

check('拖动手柄：轴点未动（pivot 不动）',
    applyM(ringMats[HANDLE - 1], pivot).distance(pivot) < 1e-6);
check('拖动手柄：锚点侧（0..k-1）全部保持单位阵',
    ringMats.slice(0, HANDLE).every(m => Math.abs(m[0] - 1) < 1e-9 && Math.abs(m[3]) < 1e-12 && Math.abs(m[7]) < 1e-12));
check('拖动手柄：被拖的环正好落到目标位置',
    applyM(ringMats[HANDLE], path.rings[HANDLE]).distance(target) < 1e-6);
check('拖动手柄：k 之后跟着走（末环也动了）',
    applyM(ringMats[RINGS - 1], path.rings[RINGS - 1]).distance(path.rings[RINGS - 1]) > 1e-3);

// ---- 3) 全部矩阵旋转部分必须正交（det = +1）----
path.buildMatrices(ringMats, [identityRing[0]], mats);
let worstOrtho = 0;
let worstDet = 1;
for (let s = 0; s < slotCount; s++) {
    const m = mats.subarray(s * 12, s * 12 + 12);
    const { worst, det } = orthoError(m);
    worstOrtho = Math.max(worstOrtho, worst);
    worstDet = Math.min(worstDet, det);
}
check('矩阵旋转部分正交（R·Rᵀ=I）', worstOrtho < 1e-5, `maxErr=${worstOrtho.toExponential(2)}`);
check('矩阵行列式为 +1（无剪切/镜像）', worstDet > 0.999, `minDet=${worstDet.toFixed(6)}`);

// ---- 4) 径向衰减单调：轴线位移 >= 半轴 >= 边缘 ----
const slotMat = (ring: number, axial: number, radial: number) => {
    const s = (ring * AXIAL_BINS + axial) * RADIAL_BINS + radial;
    return mats.subarray(s * 12, s * 12 + 12);
};
const edgeTarget = path.rings[HANDLE];
const atCenter = applyM(slotMat(HANDLE, 0, 0), edgeTarget);
const atMid = applyM(slotMat(HANDLE, 0, Math.floor(RADIAL_BINS / 2)), edgeTarget);
const atEdge = applyM(slotMat(HANDLE, 0, RADIAL_BINS - 1), edgeTarget);
const dCenter = atCenter.distance(edgeTarget);
const dMid = atMid.distance(edgeTarget);
const dEdge = atEdge.distance(edgeTarget);
check('径向衰减单调（轴线 > 半轴 > 边缘）', dCenter > dMid && dMid > dEdge - 1e-9,
    `r0=${dCenter.toExponential(2)} rMid=${dMid.toExponential(2)} rEdge=${dEdge.toExponential(2)}`);
check('边缘位移接近 0（不产生收缩环）', dEdge < 1e-4, `rEdge=${dEdge.toExponential(2)}`);

// ---- 5) 目标折线通道：源环中心必须落到目标折线上 ----
const targets: Vec3[] = path.rings.map((p, i) => new Vec3(p.x + 0.01 * (i / (RINGS - 1)), p.y, p.z + 0.004));
const tMats: Float32Array[] = identityRing.map(m => m.slice());
path.ringTransformsFromTargets(targets, tMats);
let worstTarget = 0;
for (let i = 0; i < RINGS; i++) {
    worstTarget = Math.max(worstTarget, applyM(tMats[i], path.rings[i]).distance(targets[i]));
}
check('目标折线通道：源环 → 目标环（< 1e-6）', worstTarget < 1e-6, `maxErr=${worstTarget.toExponential(2)}`);

// ---- 7) 远离原点：插值不能把高斯甩出去（2026-11-07 实测 bug 的回归）----
//
// 真实数据里物体中心离局部原点约 0.10 m，一根柄只有 0.03 m。第一版实现用
// "旋转 slerp + 平移 lerp" 直接混**绝对**矩阵：绝对矩阵的平移量 t = P - R·P
// 正比于"旋转中心离原点的距离"，混出来的中间变换会把高斯甩到几十厘米外。
// 现在改成螺旋插值 T(w) = D^w ∘ T_i（D 是相邻环的相对变换），下面这几条盯着它。
{
    const C = new Vec3(0.15, -0.35, 0.42);
    const far = new BendPath([
        C.clone(),
        C.clone().add(new Vec3(0, 0.05, 0)),
        C.clone().add(new Vec3(0, 0.1, 0))
    ], RINGS, RADIUS);

    const farRings: Float32Array[] = [];
    for (let i = 0; i < RINGS; i++) {
        const m = new Float32Array(12);
        m[0] = m[5] = m[10] = 1;
        farRings.push(m);
    }

    // 拖第 7 环，绕第 6 环转 90°
    const pivotFar = far.rings[HANDLE - 1];
    const y6f = far.rings[HANDLE - 1].y;
    const y7f = far.rings[HANDLE].y;
    const targetFar = new Vec3(pivotFar.x + (y7f - y6f), pivotFar.y, pivotFar.z);
    far.ringTransformsFromHandle(farRings, HANDLE, targetFar, farRings);

    const farMats = new Float32Array(slotCount * 12);
    far.buildMatrices(farRings, [farRings[0]], farMats);
    const farSlot = (ring: number, axial: number, radial: number) =>
        farMats.subarray(((ring * AXIAL_BINS + axial) * RADIAL_BINS + radial) * 12,
            ((ring * AXIAL_BINS + axial) * RADIAL_BINS + radial) * 12 + 12);

    // 7a) 轴向两端必须精确落在环矩阵上
    let endErr = 0;
    for (let i = 0; i < RINGS - 1; i++) {
        const m0 = farSlot(i, 0, 0);
        const m1 = farSlot(i, AXIAL_BINS - 1, 0);
        for (let j = 0; j < 12; j++) {
            endErr = Math.max(endErr, Math.abs(m0[j] - farRings[i][j]));
            endErr = Math.max(endErr, Math.abs(m1[j] - farRings[i + 1][j]));
        }
    }
    check('远离原点：轴向插值两端精确等于环矩阵', endErr < 1e-5, `maxErr=${endErr.toExponential(2)}`);

    // 7b) 任何槽都不能把环心甩出去（合法上限：2·柄长都不该超过）
    let maxDisp = 0;
    for (let i = 0; i < RINGS; i++) {
        for (let a = 0; a < AXIAL_BINS; a++) {
            for (let r = 0; r < RADIAL_BINS; r++) {
                const m = farSlot(i, a, r);
                const moved = applyM(m, far.rings[i]);
                maxDisp = Math.max(maxDisp, moved.distance(far.rings[i]));
            }
        }
    }
    const legitMax = 2 * far.totalLength();
    check('远离原点：不会有高斯被甩到远处', maxDisp < legitMax,
        `maxDisp=${(maxDisp * 1000).toFixed(2)} mm < 上限 ${(legitMax * 1000).toFixed(0)} mm`);

    // 7c) 相邻轴向档之间位移要连续（不能跳变）
    let maxJump = 0;
    for (let i = 0; i < RINGS; i++) {
        for (let a = 0; a < AXIAL_BINS - 1; a++) {
            const p0 = applyM(farSlot(i, a, 0), far.rings[i]);
            const p1 = applyM(farSlot(i, a + 1, 0), far.rings[i]);
            maxJump = Math.max(maxJump, p0.distance(p1));
        }
    }
    check('远离原点：相邻轴向档位移连续', maxJump < far.totalLength() / 4,
        `maxJump=${(maxJump * 1000).toFixed(2)} mm < ${(far.totalLength() / 4 * 1000).toFixed(0)} mm`);
}

// ---- 6) 调色板布局一致性：把源文件里写死的布局与 core 的约定对齐 ----
const core = readFileSync(join(REPO, 'src', 'splat', 'bend-core.ts'), 'utf8');
check('bend-core 用行主序 3x4 布局（与 transform-palette / export 一致）',
    core.includes('[m00,m01,m02,tx') || core.includes('m00,m01,m02,tx'));

if (failures > 0) {
    console.error(`\n✖ bend-core: ${failures} 项失败`);
    process.exit(1);
}
console.log('\n✔ bend-core: 全部通过');
process.exit(0);
