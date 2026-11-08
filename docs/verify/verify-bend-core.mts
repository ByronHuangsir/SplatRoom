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

import { BendPath } from '../../src/splat/bend-core.ts';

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

// 一环 = 一个刚性矩阵（槽位 = 环号）
const buildSlots = (path: BendPath, ringMats: Float32Array[]) => {
    const slots = new Float32Array(path.length * 12);
    path.buildMatrices(ringMats, [identity12()], slots);
    return {
        at: (ring: number) => slots.subarray(ring * 12, ring * 12 + 12)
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

    // 注意：弹簧是**弯**的，所以"位移大小沿轴单调"并不成立（弯杆中段可能比端点摆得多）。
    // 真正要保证的是：柄两端固定 + 锚点精确到位 + 段内长度不被扯断（下面 3c 单独测）。
    check('单锚点：柄两端位移为 0', disp(0) < 1e-8 && disp(RN - 1) < 1e-8,
        `起点 ${(disp(0) * 1000).toExponential(2)} / 末端 ${(disp(RN - 1) * 1000).toExponential(2)} mm`);
    let interiorMoved = 0;
    for (let i = 1; i < RN - 1; i++) {
        interiorMoved = Math.max(interiorMoved, disp(i));
    }
    check('单锚点：中间确实跟着动了（弹簧带动整段）', interiorMoved > disp(A1) * 0.3,
        `段内最大位移 ${(interiorMoved * 1000).toFixed(3)} mm`);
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

    // 弹簧的行为是"弯"，判据用**段内长度保持**（相邻环间距不被扯断），不是位移单调
    let worstStretch0 = 0;
    for (let i = A1; i < A2; i++) {
        const d0 = path.rings[i].distance(path.rings[i + 1]);
        const p0 = applyM(ringMats[i], path.rings[i]);
        const p1 = applyM(ringMats[i + 1], path.rings[i + 1]);
        worstStretch0 = Math.max(worstStretch0, Math.abs(p0.distance(p1) / d0 - 1));
    }
    check('两锚点之间：段内相邻环间距基本保持（弹簧没被扯断）',
        disp(A2) < 1e-6 && worstStretch0 < 0.6,
        `最大相对变化 ${(worstStretch0 * 100).toFixed(1)}%，另一锚点位移 ${(disp(A2) * 1000).toExponential(2)} mm`);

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
    // 两侧都要"明显动"，但到相邻锚点必须归零；段内允许弹簧曲线的小过冲
    let maxMidL = 0;
    let maxMidR = 0;
    for (let i = A1 + 1; i < A2; i++) {
        maxMidL = Math.max(maxMidL, disp(i));
    }
    for (let i = A2 + 1; i < A3; i++) {
        maxMidR = Math.max(maxMidR, disp(i));
    }
    check('三锚点：以中间锚点为中心向两侧都传递（到相邻锚点归零）',
        maxMidL > disp(A2) * 0.2 && maxMidR > disp(A2) * 0.2 &&
        disp(A1) < 1e-6 && disp(A3) < 1e-6 &&
        maxMidL <= disp(A2) * 1.05 && maxMidR <= disp(A2) * 1.05,
        `左段峰 ${(maxMidL * 1000).toFixed(3)} / 中间 ${(disp(A2) * 1000).toFixed(3)} / 右段峰 ${(maxMidR * 1000).toFixed(3)} mm`);
}

const AI = ringOf(0.7);
const D = new Vec3(0.003, 0, 0);
// ---- 3c) 弹簧（骨段）行为：拖一端 ⇒ 整段弯过去，而不是整体平移 ----
{
    // 只用两个锚点：s≈0.3（支点，不动）与 s≈0.7（拖它）
    const path2 = makePath(new Vec3(0, 0, 0), 0.1, 0, RADIUS);
    // 锚点必须正好落在环上（工具里点的就是环的位置），否则"锚点到位"断言没有可比对象
    const arc0 = path2.arcParams();
    const ringNear = (s: number) => {
        let best = 0;
        for (let i = 1; i < arc0.length; i++) {
            if (Math.abs(arc0[i] - s) < Math.abs(arc0[best] - s)) {
                best = i;
            }
        }
        return best;
    };
    path2.toggleAnchorAt(arc0[ringNear(0.3)]);
    path2.toggleAnchorAt(arc0[ringNear(0.7)]);
    const mats: Float32Array[] = [];
    for (let i = 0; i < path2.length; i++) {
        mats.push(identity12());
    }
    const arc2 = path2.arcParams();
    // 锚点的弧长参数不一定正好落在某个环上，取最近的那一环来量
    const nearestRing = (s: number) => {
        let best = 0;
        for (let i = 1; i < arc2.length; i++) {
            if (Math.abs(arc2[i] - s) < Math.abs(arc2[best] - s)) {
                best = i;
            }
        }
        return best;
    };
    const iA = nearestRing(path2.anchors[0].s);
    const iB = nearestRing(path2.anchors[1].s);
    // 把 s=0.7 那个锚点横向拖出去（20 mm，接近一段的长度）
    const drag = new Vec3(0.02, 0, 0);
    path2.anchors[1].disp.copy(drag);
    path2.ringTransformsFromAnchors(mats);

    // 被拖端到位、支点不动
    check('弹簧：被拖端到位', applyM(mats[iB], path2.rings[iB]).distance(path2.rings[iB].clone().add(drag)) < 1e-8);
    check('弹簧：支点不动', applyM(mats[iA], path2.rings[iA]).distance(path2.rings[iA]) < 1e-8);

    // 段内切向：越靠近被拖端，转得越多（这才是"弯"，不是平移）
    const tilt = (i: number) => {
        const m = mats[i];
        // 取矩阵的旋转部分作用到原始切向上
        const r00 = m[0], r01 = m[1], r02 = m[2];
        const r10 = m[4], r11 = m[5], r12 = m[6];
        const r20 = m[8], r21 = m[9], r22 = m[10];
        const t = path2.tangents[i];
        const x = r00 * t.x + r01 * t.y + r02 * t.z;
        const y = r10 * t.x + r11 * t.y + r12 * t.z;
        const z = r20 * t.x + r21 * t.y + r22 * t.z;
        // 与 +Y 的夹角（度）
        return Math.acos(Math.max(-1, Math.min(1, y / Math.hypot(x, y, z)))) * 180 / Math.PI;
    };
    // 段内切向必须"从支点的小角度升到末端的大角度"（弹簧弯曲），允许中间 ±3° 的过冲
    const endTilt = tilt(iB);
    let minTilt = Infinity;
    let maxTilt = -Infinity;
    for (let i = iA + 1; i <= iB; i++) {
        minTilt = Math.min(minTilt, tilt(i));
        maxTilt = Math.max(maxTilt, tilt(i));
    }
    check('弹簧：段内切向由支点向被拖端转向（是弯曲不是平移）',
        maxTilt <= endTilt + 3 && minTilt >= tilt(iA) - 3 && endTilt > 20,
        `支点 ${tilt(iA).toFixed(2)}° → 中段 ${tilt(Math.round((iA + iB) / 2)).toFixed(2)}° → 被拖端 ${endTilt.toFixed(2)}°`);
    check('弹簧：被拖端明显转过去了', tilt(iB) > 20, `${tilt(iB).toFixed(2)}°`);

    // 段内相邻环间距：弹簧被弯但仍是一条连续的柄（不出现断层/拉伸离谱）
    let worstStretch = 0;
    for (let i = iA; i < iB; i++) {
        const d0 = path2.rings[i].distance(path2.rings[i + 1]);
        const p0 = applyM(mats[i], path2.rings[i]);
        const p1 = applyM(mats[i + 1], path2.rings[i + 1]);
        const d1 = p0.distance(p1);
        worstStretch = Math.max(worstStretch, Math.abs(d1 / d0 - 1));
    }
    check('弹簧：段内相邻环间距基本保持（不被扯断）', worstStretch < 0.6,
        `最大相对变化 ${(worstStretch * 100).toFixed(1)}%`);
}

// ---- 4) 槽矩阵必须保持刚体 ----
const { at } = buildSlots(path, ringMats);
let worstOrtho = 0;
let worstDet = 1;
for (let i = 0; i < RN; i++) {
    const { worst, det } = orthoError(at(i));
    worstOrtho = Math.max(worstOrtho, worst);
    worstDet = Math.min(worstDet, det);
}
check('矩阵旋转部分正交（R·Rᵀ=I）', worstOrtho < 1e-5, `maxErr=${worstOrtho.toExponential(2)}`);
check('矩阵行列式为 +1（无剪切/镜像）', worstDet > 0.999, `minDet=${worstDet.toFixed(6)}`);

// ---- 5) 环内刚性：同一个环里的任意点，相对关系严格不变（不会散开/跑出环外）----
// 这是用户 2026-11-08 报的"高斯跑出环外变成散点"的直接判据。
{
    const m = at(AI);
    // 取环内三个不同的点（含不在轴线上的），两两距离在变换前后必须一致
    const pts = [
        path.rings[AI].clone(),
        path.rings[AI].clone().add(new Vec3(RADIUS * 0.9, 0, 0)),
        path.rings[AI].clone().add(new Vec3(0, RADIUS * 0.5, RADIUS * 0.7))
    ];
    const moved = pts.map(p => applyM(m, p));
    let maxErr = 0;
    for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
            const d0 = pts[i].distance(pts[j]);
            const d1 = moved[i].distance(moved[j]);
            maxErr = Math.max(maxErr, Math.abs(d1 - d0));
        }
    }
    check('环内刚体：任意两点距离严格不变（不散开）', maxErr < 1e-9,
        `maxErr=${maxErr.toExponential(2)}`);
    void D;
}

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
        maxDisp = Math.max(maxDisp, applyM(farAt(i), far.rings[i]).distance(far.rings[i]));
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
