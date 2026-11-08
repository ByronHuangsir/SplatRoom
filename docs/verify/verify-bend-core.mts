/**
 * verify-bend-core.mts -- 环控制点形变的**纯数学**验收（不需要浏览器 / GPU）。
 *
 * 2026-11-08 规则定稿：
 *   · 环 = 约束（只决定环内高斯怎么动），**生成时不自动产生锚点**，环本身拖不动；
 *   · 锚点只能手动加；拖一个锚点 ⇒ 位移向两侧衰减，到相邻锚点/柄的两端归零；
 *   · 环数与环距**自适应**（环距 = 影响半径 × 0.75）。
 * 判据随之改成这些"能判定死"的性质：
 *   1. 没有位移 ⇒ 全单位矩阵（一进工具模型不能动）；
 *   2. 拖锚点 j ⇒ 该环正好落在拖动位置，**其余锚点纹丝不动**；
 *   3. 两锚点之间的约束环：位移随离锚点的弧长**单调递减**，到锚点处为 0；
 *   4. 所有槽矩阵的旋转部分正交（R·Rᵀ=I，det=+1）—— 否则高斯被剪切，画面碎屑；
 *   5. 径向衰减单调（轴线最大、影响半径边缘为 0），不产生"收缩环"；
 *   6. 远离原点时不会把高斯甩出去（历史 bug：绝对矩阵线性插值把高斯甩出 90 mm）；
 *   7. 目标折线通道：源环必须落在目标折线上。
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

const identity12 = () => {
    const m = new Float32Array(12);
    m[0] = m[5] = m[10] = 1;
    return m;
};

// 3x3 正交性 + 行列式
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

const makePath = (origin: Vec3, length = 0.1, ringCount = 24, radius = 0.004) => new BendPath([
    origin.clone(),
    origin.clone().add(new Vec3(0, length * 0.5, 0)),
    origin.clone().add(new Vec3(0, length, 0))
], ringCount, radius);

const buildSlots = (path: BendPath, ringMats: Float32Array[]) => {
    const slots = new Float32Array(path.length * AXIAL_BINS * RADIAL_BINS * 12);
    path.buildMatrices(ringMats, [identity12()], slots);
    return {
        at: (ring: number, axial: number, radial: number) =>
            slots.subarray(((ring * AXIAL_BINS + axial) * RADIAL_BINS + radial) * 12,
                ((ring * AXIAL_BINS + axial) * RADIAL_BINS + radial) * 12 + 12)
    };
};

console.log('[bend-core] 数学验收（锚点模型）');

// ---- 基本几何 ----
const RADIUS = 0.004;
// 环数传 0 ⇒ 自适应（环距 = 半径 × 0.75）
const path = makePath(new Vec3(0, 0, 0), 0.1, 0, RADIUS);

check('路径总长', Math.abs(path.totalLength() - 0.1) < 1e-6, `len=${path.totalLength().toFixed(6)}`);

let spacingMin = Infinity;
let spacingMax = 0;
for (let i = 1; i < path.length; i++) {
    const d = path.rings[i].distance(path.rings[i - 1]);
    spacingMin = Math.min(spacingMin, d);
    spacingMax = Math.max(spacingMax, d);
}
check('等弧长采样', spacingMax - spacingMin < 1e-6, `min=${spacingMin.toFixed(6)} max=${spacingMax.toFixed(6)}`);

check('环数自适应：由半径推出（8..96 之间，且不是固定 24）',
    path.length >= 8 && path.length <= 96 && path.adaptive,
    `rings=${path.length}（半径 ${(RADIUS * 1000).toFixed(2)} mm，路径 100 mm）`);
check('生成后没有任何锚点（锚点必须手动加）', path.anchors.length === 0);

// ---- 影响集 ----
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

// ---- 1) 没有锚点 ⇒ 全单位矩阵 ----
const RN = path.length;
const ringMats: Float32Array[] = [];
for (let i = 0; i < RN; i++) {
    ringMats.push(identity12());
}
path.ringTransformsFromAnchors(ringMats);
let idErr = 0;
for (const m of ringMats) {
    const id = identity12();
    for (let j = 0; j < 12; j++) {
        idErr = Math.max(idErr, Math.abs(m[j] - id[j]));
    }
}
check('没有锚点 ⇒ 全单位矩阵', idErr < 1e-9, `maxErr=${idErr.toExponential(2)}`);

const disp = (i: number) => applyM(ringMats[i], path.rings[i]).distance(path.rings[i]);
const arc = path.arcParams();
const ringOf = (s: number) => {
    // 找弧长参数最接近 s 的环
    let best = 0;
    for (let i = 1; i < RN; i++) {
        if (Math.abs(arc[i] - s) < Math.abs(arc[best] - s)) {
            best = i;
        }
    }
    return best;
};

// ---- 2) 只加一个锚点：中间动、两端固定 ----
{
    const A1 = ringOf(0.5);
    path.toggleAnchorAt(arc[A1]);
    check('手动加一个锚点', path.anchors.length === 1);
    const D = new Vec3(0.002, 0, 0.001);
    path.anchors[0].disp.copy(D);
    path.ringTransformsFromAnchors(ringMats);

    const expected = path.rings[A1].clone().add(D);
    check('单锚点：锚点处正好落到拖动位置',
        applyM(ringMats[A1], path.rings[A1]).distance(expected) < 1e-8,
        `err=${applyM(ringMats[A1], path.rings[A1]).distance(expected).toExponential(2)}`);

    let monoL = true;
    for (let i = 1; i <= A1; i++) {
        if (!(disp(i) >= disp(i - 1) - 1e-12)) {
            monoL = false;
        }
    }
    let monoR = true;
    for (let i = A1 + 1; i < RN; i++) {
        if (!(disp(i) <= disp(i - 1) + 1e-12)) {
            monoR = false;
        }
    }
    check('单锚点：向两端单调衰减（中间动、两头固定）', monoL && monoR,
        `0 ${(disp(0) * 1000).toExponential(2)} → 锚点 ${(disp(A1) * 1000).toFixed(3)} → 末端 ${(disp(RN - 1) * 1000).toExponential(2)} mm`);
    check('单锚点：柄两端位移为 0', disp(0) < 1e-8 && disp(RN - 1) < 1e-8);
    path.clearAnchors();
}

// ---- 3) 两个锚点：拖一个，另一个固定，中间按远近分配 ----
{
    const A1 = ringOf(0.3);
    const A2 = ringOf(0.7);
    path.toggleAnchorAt(arc[A1]);
    path.toggleAnchorAt(arc[A2]);
    check('手动加两个锚点', path.anchors.length === 2, `s=${path.anchors.map(a => a.s.toFixed(2)).join(',')}`);

    const D = new Vec3(0.003, 0, 0);
    path.anchors[0].disp.copy(D);
    path.ringTransformsFromAnchors(ringMats);

    check('两锚点：被拖的锚点到位',
        applyM(ringMats[A1], path.rings[A1]).distance(path.rings[A1].clone().add(D)) < 1e-8);
    check('两锚点：另一个锚点固定不动', disp(A2) < 1e-8, `${(disp(A2) * 1000).toExponential(2)} mm`);
    check('两锚点：柄起点仍然是 0', disp(0) < 1e-8);

    let mono = true;
    for (let i = A1 + 1; i <= A2; i++) {
        if (!(disp(i) <= disp(i - 1) + 1e-12)) {
            mono = false;
        }
    }
    check('两锚点之间：位移单调衰减到另一个锚点', mono,
        `${(disp(A1) * 1000).toFixed(3)} → ${(disp(A2) * 1000).toExponential(2)} mm`);

    // ---- 3b) 三个锚点：拖中间那个，位移向两侧传递 ----
    const A3 = ringOf(0.9);
    path.toggleAnchorAt(arc[A3]);
    // 先把左右两个锚点的位移清零，只拖中间那个（上一个用例给 A1 留了位移）
    path.anchors[0].disp.set(0, 0, 0);
    path.anchors[2].disp.set(0, 0, 0);
    path.anchors[1].disp.set(0, 0.002, 0);   // 中间那个（s≈0.7）
    path.ringTransformsFromAnchors(ringMats);
    check('三锚点：拖中间锚点 ⇒ 两侧都动',
        disp(A2) > 1e-4 && disp(A1) < 1e-8 && disp(A3) < 1e-8,
        `左锚点 ${(disp(A1) * 1000).toExponential(2)} / 中间 ${(disp(A2) * 1000).toFixed(3)} / 右锚点 ${(disp(A3) * 1000).toExponential(2)} mm`);
    let mL = true;
    for (let i = A1 + 1; i <= A2; i++) {
        if (!(disp(i) >= disp(i - 1) - 1e-12)) {
            mL = false;
        }
    }
    let mR = true;
    for (let i = A2 + 1; i <= A3; i++) {
        if (!(disp(i) <= disp(i - 1) + 1e-12)) {
            mR = false;
        }
    }
    check('三锚点：以中间锚点为中心向两侧衰减', mL && mR);
}

const AI = ringOf(0.7);
const D = new Vec3(0.003, 0, 0);
// ---- 4) 槽矩阵必须保持刚体 ----
const { at } = buildSlots(path, ringMats);
let worstOrtho = 0;
let worstDet = 1;
for (let i = 0; i < RN; i++) {
    for (let a = 0; a < AXIAL_BINS; a++) {
        for (let r = 0; r < RADIAL_BINS; r++) {
            const { worst, det } = orthoError(at(i, a, r));
            worstOrtho = Math.max(worstOrtho, worst);
            worstDet = Math.min(worstDet, det);
        }
    }
}
check('矩阵旋转部分正交（R·Rᵀ=I）', worstOrtho < 1e-5, `maxErr=${worstOrtho.toExponential(2)}`);
check('矩阵行列式为 +1（无剪切/镜像）', worstDet > 0.999, `minDet=${worstDet.toFixed(6)}`);

// ---- 5) 径向衰减单调 + 边缘归零 ----
const target = path.rings[AI].clone().add(D);
const dCenter = applyM(at(AI, 0, 0), target).distance(target);
const dMid = applyM(at(AI, 0, Math.floor(RADIAL_BINS / 2)), target).distance(target);
const dEdge = applyM(at(AI, 0, RADIAL_BINS - 1), target).distance(target);
check('径向衰减单调（轴线 > 半轴 > 边缘）', dCenter > dMid && dMid > dEdge - 1e-12,
    `r0=${dCenter.toExponential(2)} rMid=${dMid.toExponential(2)} rEdge=${dEdge.toExponential(2)}`);
check('边缘位移为 0（不产生收缩环）', dEdge < 1e-9, `rEdge=${dEdge.toExponential(2)}`);

// ---- 6) 远离原点：位移仍受拖动量约束 ----
{
    const far = makePath(new Vec3(0.15, -0.35, 0.42), 0.1, 0, RADIUS);
    const farMats: Float32Array[] = [];
    for (let i = 0; i < far.length; i++) {
        farMats.push(identity12());
    }
    // 在中间手动加一个锚点再拖它
    far.toggleAnchorAt(0.5);
    const farD = new Vec3(0.003, 0.001, 0);
    far.anchors[0].disp.copy(farD);
    far.ringTransformsFromAnchors(farMats);

    const { at: farAt } = buildSlots(far, farMats);
    let maxDisp = 0;
    for (let i = 0; i < far.length; i++) {
        for (let a = 0; a < AXIAL_BINS; a++) {
            for (let r = 0; r < RADIAL_BINS; r++) {
                maxDisp = Math.max(maxDisp, applyM(farAt(i, a, r), far.rings[i]).distance(far.rings[i]));
            }
        }
    }
    const bound = 2 * farD.length();
    check('远离原点：位移仍受拖动量约束（不会甩出去）', maxDisp < bound,
        `maxDisp=${(maxDisp * 1000).toFixed(2)} mm < ${(bound * 1000).toFixed(2)} mm`);
}

// ---- 7) 目标折线通道 ----
{
    const targets = path.rings.map((p, i) => new Vec3(p.x + 0.01 * (i / (RN - 1)), p.y, p.z + 0.004));
    const tMats: Float32Array[] = [];
    for (let i = 0; i < RN; i++) {
        tMats.push(identity12());
    }
    path.ringTransformsFromTargets(targets, tMats);
    let worstTarget = 0;
    for (let i = 0; i < RN; i++) {
        worstTarget = Math.max(worstTarget, applyM(tMats[i], path.rings[i]).distance(targets[i]));
    }
    check('目标折线通道：源环 → 目标环（< 1e-6）', worstTarget < 1e-6,
        `maxErr=${worstTarget.toExponential(2)}`);
}

// ---- 8) 调色板布局一致性 ----
const core = readFileSync(join(REPO, 'src', 'splat', 'bend-core.ts'), 'utf8');
check('bend-core 用行主序 3x4 布局（与 transform-palette / export 一致）',
    core.includes('m00,m01,m02,tx') || core.includes('m00, m01, m02, tx'));

if (failures > 0) {
    console.error(`\n✖ bend-core: ${failures} 项失败`);
    process.exit(1);
}
console.log('\n✔ bend-core: 全部通过');
process.exit(0);
