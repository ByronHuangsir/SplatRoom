/**
 * bend-core.ts -- 细柄环控制点形变（bend）的纯数学部分。
 *
 * 只在 CPU 上算三件事，不碰 GPU、不碰 Splat：
 *   1. 控制点 → Catmull-Rom 采样 → 等距环（`BendPath.build()`）
 *   2. 每个高斯 → (环号, 轴向混合档, 径向衰减档)（`BendPath.computeAffect()`）
 *   3. 环变换 → 逐槽 3x4 仿射矩阵（`BendPath.buildMatrices()`）
 *
 * 矩阵布局与 `TransformPalette` / `splat-shader.ts` 的 `applyPaletteTransform` 一致：
 *   每槽 12 个 float = `[m00,m01,m02,tx, m10,m11,m12,ty, m20,m21,m22,tz]`
 * 也就是 3x4 仿射矩阵按**行**写。着色器里 `t[0..2]` 是这三行的转置，再把 `transpose(t)`
 * 乘进 model 矩阵 —— 位置和椭球朝向会一起被变换，导出时 `splat-serialize.ts` 也用同一套。
 *
 * 槽位模型（2026-11-08 定稿）：**一环 = 一个刚性变换**。
 *   环内所有高斯共用同一个矩阵 ⇒ 相对位置严格不变、绝不会跑出环外。
 *   环与环之间的差异由"环够密"来消化（环距 = 影响半径 × 0.75，自适应）。
 *   （早期版本做过"轴向 8 档 × 径向 8 档"的加权：环内每点位移不同，环会被拉开、
 *     高斯散成点，正是用户报的那个现象。）
 *
 * 单位：全部是 splat 的**数据空间**（`splatData` 的 x/y/z，未乘 entity/palette 变换）。
 */

import { Quat, Vec3 } from 'playcanvas';


// 每环最多用多少个子段做距离查询：环是等距采样的，段数 = 环数 - 1
const MIN_RING_SPACING_EPS = 1e-9;

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : (v > hi ? hi : v));

// 平滑衰减：0 -> 0，1 -> 1，两端一阶导为 0
const smoothstep = (t: number) => {
    const x = clamp(t, 0, 1);
    return x * x * (3 - 2 * x);
};

// ---------------------------------------------------------------------------
// 3x4 仿射（行主序，12 float）
// ---------------------------------------------------------------------------

const identity = (): Float32Array => {
    const m = new Float32Array(12);
    m[0] = m[5] = m[10] = 1;
    return m;
};

// a ∘ b（先 b 后 a）
const mulAffine = (a: Float32Array, b: Float32Array, out: Float32Array) => {
    for (let r = 0; r < 3; r++) {
        const a0 = a[r * 4 + 0], a1 = a[r * 4 + 1], a2 = a[r * 4 + 2], a3 = a[r * 4 + 3];
        out[r * 4 + 0] = a0 * b[0] + a1 * b[4] + a2 * b[8];
        out[r * 4 + 1] = a0 * b[1] + a1 * b[5] + a2 * b[9];
        out[r * 4 + 2] = a0 * b[2] + a1 * b[6] + a2 * b[10];
        out[r * 4 + 3] = a0 * b[3] + a1 * b[7] + a2 * b[11] + a3;
    }
    return out;
};

// 绕 pivot 旋转 q 的仿射
const rotAbout = (pivot: Vec3, q: Quat, out: Float32Array) => {
    const { x, y, z, w } = q;
    // 旋转矩阵（行主序）
    const m00 = 1 - 2 * (y * y + z * z), m01 = 2 * (x * y - z * w), m02 = 2 * (x * z + y * w);
    const m10 = 2 * (x * y + z * w), m11 = 1 - 2 * (x * x + z * z), m12 = 2 * (y * z - x * w);
    const m20 = 2 * (x * z - y * w), m21 = 2 * (y * z + x * w), m22 = 1 - 2 * (x * x + y * y);
    out[0] = m00; out[1] = m01; out[2] = m02;
    out[4] = m10; out[5] = m11; out[6] = m12;
    out[8] = m20; out[9] = m21; out[10] = m22;
    // t = pivot - R · pivot
    out[3] = pivot.x - (m00 * pivot.x + m01 * pivot.y + m02 * pivot.z);
    out[7] = pivot.y - (m10 * pivot.x + m11 * pivot.y + m12 * pivot.z);
    out[11] = pivot.z - (m20 * pivot.x + m21 * pivot.y + m22 * pivot.z);
    return out;
};

const transformPoint = (m: Float32Array, p: Vec3, out: Vec3) => {
    const x = p.x, y = p.y, z = p.z;
    out.set(
        m[0] * x + m[1] * y + m[2] * z + m[3],
        m[4] * x + m[5] * y + m[6] * z + m[7],
        m[8] * x + m[9] * y + m[10] * z + m[11]
    );
    return out;
};

// 取仿射的旋转部分（列正交化，去掉可能的轻微缩放/剪切）
const rotationOf = (m: Float32Array, out: Quat) => {
    // 行主序 3x3 -> 四元数（舍尔曼法，逐分支稳定）
    const m00 = m[0], m01 = m[1], m02 = m[2];
    const m10 = m[4], m11 = m[5], m12 = m[6];
    const m20 = m[8], m21 = m[9], m22 = m[10];
    const tr = m00 + m11 + m22;
    if (tr > 0) {
        const s = Math.sqrt(tr + 1) * 2;
        out.w = 0.25 * s;
        out.x = (m21 - m12) / s;
        out.y = (m02 - m20) / s;
        out.z = (m10 - m01) / s;
    } else if (m00 > m11 && m00 > m22) {
        const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
        out.w = (m21 - m12) / s;
        out.x = 0.25 * s;
        out.y = (m01 + m10) / s;
        out.z = (m02 + m20) / s;
    } else if (m11 > m22) {
        const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
        out.w = (m02 - m20) / s;
        out.x = (m01 + m10) / s;
        out.y = 0.25 * s;
        out.z = (m12 + m21) / s;
    } else {
        const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
        out.w = (m10 - m01) / s;
        out.x = (m02 + m20) / s;
        out.y = (m12 + m21) / s;
        out.z = 0.25 * s;
    }
    out.normalize();
    return out;
};

const toAffine = (q: Quat, t: Vec3, out: Float32Array) => {
    const { x, y, z, w } = q;
    out[0] = 1 - 2 * (y * y + z * z); out[1] = 2 * (x * y - z * w); out[2] = 2 * (x * z + y * w); out[3] = t.x;
    out[4] = 2 * (x * y + z * w); out[5] = 1 - 2 * (x * x + z * z); out[6] = 2 * (y * z - x * w); out[7] = t.y;
    out[8] = 2 * (x * z - y * w); out[9] = 2 * (y * z + x * w); out[10] = 1 - 2 * (x * x + y * y); out[11] = t.z;
    return out;
};


// ---------------------------------------------------------------------------
// Catmull-Rom 重采样
// ---------------------------------------------------------------------------

const catmullRom = (p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, t: number, out: Vec3) => {
    const t2 = t * t;
    const t3 = t2 * t;
    const b0 = 0.5 * (-t3 + 2 * t2 - t);
    const b1 = 0.5 * (3 * t3 - 5 * t2 + 2);
    const b2 = 0.5 * (-3 * t3 + 4 * t2 + t);
    const b3 = 0.5 * (t3 - t2);
    out.set(
        b0 * p0.x + b1 * p1.x + b2 * p2.x + b3 * p3.x,
        b0 * p0.y + b1 * p1.y + b2 * p2.y + b3 * p3.y,
        b0 * p0.z + b1 * p1.z + b2 * p2.z + b3 * p3.z
    );
    return out;
};

// ---------------------------------------------------------------------------
// BendPath
// ---------------------------------------------------------------------------

/**
 * 每个受影响高斯归属到**哪一环**。
 *
 * 2026-11-08 改版（用户要求"环内高斯位置关系保持相对、不许跑出环外"）：
 * 一环 = 一个刚性变换，环里的所有高斯**共用同一个矩阵**，所以它们的相对位置
 * 严格不变、永远待在环里。
 *
 * 之前是"轴向 8 档 × 径向 8 档"的加权混合：环内每个高斯拿到的位移都不一样
 * （越靠管壁越小），结果就是环被拉开、高斯散成一片 —— 那正是要修的现象。
 */
class BendAffect {
    rows: Uint32Array;      // 受影响的 splat 行号
    ring: Uint8Array;       // 归属的环号（0..rings-1，自适应环数 ≤ 96 放得下）

    constructor(n: number) {
        this.rows = new Uint32Array(n);
        this.ring = new Uint8Array(n);
    }

    get length() {
        return this.rows.length;
    }
}

class BendPath {
    // 控制点（数据空间）
    points: Vec3[] = [];
    // 采样后的环中心 / 切线
    rings: Vec3[] = [];
    tangents: Vec3[] = [];
    // 影响半径（环"大小"）：决定多粗的一条管被卷进形变
    radius = 0;
    // 环数。传 0 = **自适应**（按 路径长度 / (半径 × RING_SPACING_FACTOR) 定），
    // 生成后能实时改半径又不至于环太稀留折痕
    ringCount = 0;
    // 本次的环数是不是自适应算出来的
    adaptive = false;

    constructor(points: Vec3[], ringCount: number, radius: number) {
        this.points = points.map(p => p.clone());
        this.radius = Math.max(1e-9, radius);
        this.adaptive = !(ringCount > 0);
        this.ringCount = this.adaptive ? 0 : Math.max(2, Math.min(BendPath.MAX_RINGS, Math.round(ringCount)));
        this.build();
    }

    /**
     * Catmull-Rom 采样 → 等**弧长**重新分配成 ringCount 个环。
     *
     * 为什么不能直接等参数采样：控制点是手点的，间距可能差好几倍，等参数采样会让某个环
     * 之间跨过很长的柄、形变在那里被"拉直"。等弧长采样保证每环负责的长度一致。
     */
    build() {
        const pts = this.points;
        if (pts.length < 2) {
            this.rings = pts.map(p => p.clone());
            this.tangents = pts.map(() => new Vec3(0, 1, 0));
            return;
        }

        // 1) 细采样
        const DENSE = 24;
        const dense: Vec3[] = [];
        const p = new Vec3();
        const ext = (i: number) => pts[clamp(i, 0, pts.length - 1)];
        for (let i = 0; i < pts.length - 1; i++) {
            for (let k = 0; k < DENSE; k++) {
                catmullRom(ext(i - 1), ext(i), ext(i + 1), ext(i + 2), k / DENSE, p);
                dense.push(p.clone());
            }
        }
        dense.push(pts[pts.length - 1].clone());

        // 2) 弧长表
        const arc = new Float64Array(dense.length);
        for (let i = 1; i < dense.length; i++) {
            arc[i] = arc[i - 1] + dense[i].distance(dense[i - 1]);
        }
        const total = arc[arc.length - 1];
        if (total < MIN_RING_SPACING_EPS) {
            this.rings = [dense[0].clone(), dense[dense.length - 1].clone()];
            this.tangents = [new Vec3(0, 1, 0), new Vec3(0, 1, 0)];
            return;
        }

        // 3) 自适应环数：环距 = 影响半径 × RING_SPACING_FACTOR
        //    （半径小 → 管更细 → 需要更密的环才不在柄上留折痕；半径大 → 环可以稀一些）
        if (this.adaptive) {
            const spacing = Math.max(MIN_RING_SPACING_EPS, this.radius * BendPath.RING_SPACING_FACTOR);
            this.ringCount = Math.max(BendPath.MIN_RINGS,
                Math.min(BendPath.MAX_RINGS, Math.round(total / spacing)));
        }

        // 4) 等弧长重采样
        const rings: Vec3[] = [];
        let cursor = 0;
        const tmp = new Vec3();
        for (let i = 0; i < this.ringCount; i++) {
            const target = (i / (this.ringCount - 1)) * total;
            while (cursor < dense.length - 2 && arc[cursor + 1] < target) {
                cursor++;
            }
            const segLen = arc[cursor + 1] - arc[cursor];
            const t = segLen > MIN_RING_SPACING_EPS ? (target - arc[cursor]) / segLen : 0;
            tmp.lerp(dense[cursor], dense[cursor + 1], t);
            rings.push(tmp.clone());
        }
        this.rings = rings;

        // 4) 切线（中心差分，端点单侧）
        const tangents: Vec3[] = [];
        for (let i = 0; i < rings.length; i++) {
            const a = rings[Math.max(0, i - 1)];
            const b = rings[Math.min(rings.length - 1, i + 1)];
            const d = new Vec3().sub2(b, a);
            if (d.lengthSq() < 1e-18) {
                d.set(0, 1, 0);
            }
            tangents.push(d.normalize());
        }
        this.tangents = tangents;
    }

    get length() {
        return this.rings.length;
    }

    // 路径总长（米）
    totalLength() {
        let s = 0;
        for (let i = 1; i < this.rings.length; i++) {
            s += this.rings[i].distance(this.rings[i - 1]);
        }
        return s;
    }

    // 路径包围盒 + 影响半径（用于快速剔除，避免对全模型逐段求距离）
    bounds(outMin: Vec3, outMax: Vec3) {
        outMin.set(Infinity, Infinity, Infinity);
        outMax.set(-Infinity, -Infinity, -Infinity);
        for (const r of this.rings) {
            outMin.set(Math.min(outMin.x, r.x), Math.min(outMin.y, r.y), Math.min(outMin.z, r.z));
            outMax.set(Math.max(outMax.x, r.x), Math.max(outMax.y, r.y), Math.max(outMax.z, r.z));
        }
        outMin.subScalar(this.radius);
        outMax.addScalar(this.radius);
    }

    /**
     * 扫一遍 splat 数据，找出受影响的行并分档。
     *
     * @param x/y/z - splatData 的 x/y/z（数据空间）
     * @param numSplats - 行数
     * @param state - 可选：splatData 的 state（按位判 hidden/deleted/locked，见下）
     * @param hideMask - 可选：state 里哪些位算"跳过"（默认 deleted | locked）
     */
    computeAffect(x: Float32Array, y: Float32Array, z: Float32Array, numSplats: number, state?: Uint8Array, hideMask = 0) {
        const rows: number[] = [];
        const ringIdx: number[] = [];

        const min = new Vec3();
        const max = new Vec3();
        this.bounds(min, max);

        const rings = this.rings;
        const n = rings.length;
        if (n < 2) {
            return new BendAffect(0);
        }

        const r2 = this.radius * this.radius;
        const p = new Vec3();
        const ab = new Vec3();
        const ap = new Vec3();
        const closest = new Vec3();

        for (let i = 0; i < numSplats; i++) {
            if (state && hideMask && (state[i] & hideMask)) {
                continue;
            }
            const px = x[i], py = y[i], pz = z[i];
            // 包围盒快速剔除
            if (px < min.x || px > max.x || py < min.y || py > max.y || pz < min.z || pz > max.z) {
                continue;
            }
            p.set(px, py, pz);

            let bestD2 = Infinity;
            let bestSeg = 0;
            let bestT = 0;
            for (let s = 0; s < n - 1; s++) {
                const a = rings[s];
                const b = rings[s + 1];
                ab.sub2(b, a);
                const abLen2 = ab.lengthSq();
                if (abLen2 < MIN_RING_SPACING_EPS) {
                    const dd = p.distance(a);
                    const d2 = dd * dd;
                    if (d2 < bestD2) {
                        bestD2 = d2;
                        bestSeg = s;
                        bestT = 0;
                    }
                    continue;
                }
                ap.sub2(p, a);
                const t = clamp(ap.dot(ab) / abLen2, 0, 1);
                closest.copy(a).addScaled(ab, t);
                const dd = p.distance(closest);
                const d2 = dd * dd;
                if (d2 < bestD2) {
                    bestD2 = d2;
                    bestSeg = s;
                    bestT = t;
                }
            }

            if (bestD2 > r2) {
                continue;
            }

            // 归属到**最近的那一环**（线段内 t<0.5 归前一环，否则归后一环）。
            // 一环一个刚性变换 ⇒ 环内相对位置严格保持。
            const ring = bestT < 0.5 ? bestSeg : Math.min(n - 1, bestSeg + 1);

            rows.push(i);
            ringIdx.push(ring);
        }

        const affect = new BendAffect(rows.length);
        affect.rows.set(rows);
        affect.ring.set(ringIdx);

        return affect;
    }

    // ------------------------------------------------------------------
    // 锚点模型（2026-11-08 定稿版）
    //
    // 心智模型（用户定的规则）：
    //   · **环是约束**：沿柄等弧长铺开，只负责"环内的高斯怎么动"（分权重 + 约束方向），
    //     本身不能拖，也不会自动变成锚点；
    //   · **锚点只能手动加**：锚点 = 可以拖的点，加在某个弧长位置上；
    //   · 两个锚点之间：拖一个，另一个固定，中间的高斯按离两端的远近分配位移；
    //   · 多个锚点：拖中间那个，位移以它为中心**向两侧传递**，到各自的相邻锚点归零；
    //   · 路径两端是天然边界（位移为 0），所以只加一个锚点时也能"中间动、两端固定"。
    //
    // 数学：锚点位移沿弧长做"帐篷"插值（knot 序列 = 路径两端 + 所有手动锚点，
    // 两端位移恒为 0），用 smoothstep 保证在锚点处一阶导连续（否则折线在锚点打结）。
    // 因为插值的对象是**位移**（有界，最大就是拖动量），变形中心线不可能跑远；
    // 再由中心线反解每环刚体变换，相邻环之间只差一点点，用刚体分数次幂混合 ⇒
    // 结构上不可能把高斯甩出去。
    // ------------------------------------------------------------------

    /**
     * 锚点：由"用户点的控制点"构成（`initAnchorsFromPoints()`）。
     * 每个锚点 = 原始位置 p + 位移 disp（都在 splat 局部坐标里），s = 它在这条折线上的弧长参数。
     */
    anchors: { s: number, p: Vec3, disp: Vec3 }[] = [];

    /**
     * 用构造时的控制点建锚点表：第 i 个控制点 = 第 i 个锚点（位移清零）。
     *
     * 控制点就是锚点，也**就是这条折线本身** —— 用户沿柄点一串，点完按「生成」，
     * 环就铺在相邻锚点之间。s 用累积弧长归一化，保证升序（点的时候要从一端往另一端点）。
     */
    initAnchorsFromPoints() {
        const pts = this.points;
        const n = pts.length;
        const cum = new Float64Array(n);
        let total = 0;
        for (let i = 1; i < n; i++) {
            total += pts[i].distance(pts[i - 1]);
            cum[i] = total;
        }
        this.anchors = pts.map((p, i) => ({
            s: total > 0 ? cum[i] / total : (n > 1 ? i / (n - 1) : 0),
            p: p.clone(),
            disp: new Vec3()
        }));
    }

    // 锚点判定/增删用的容差（弧长参数）
    static readonly ANCHOR_EPS = 1e-4;
    // 自适应环数范围
    static readonly MIN_RINGS = 8;
    static readonly MAX_RINGS = 96;
    // 自适应环距 = 影响半径 × 这个系数（环太稀会在柄上留折痕，太密只是浪费槽位）
    static readonly RING_SPACING_FACTOR = 0.75;

    /** 清空所有锚点（生成环之后默认就是没有锚点，需要用户手动加）。 */
    clearAnchors() {
        this.anchors = [];
    }

    /** 在弧长参数 s 处加/删锚点，返回加完之后是否"已是锚点"。 */
    toggleAnchorAt(s: number) {
        const eps = BendPath.ANCHOR_EPS;
        const idx = this.anchors.findIndex(a => Math.abs(a.s - s) <= eps);
        if (idx >= 0) {
            this.anchors.splice(idx, 1);
            return false;
        }
        const clamped = clamp(s, 0, 1);
        const pt = this.pointAt(clamped);
        this.anchors.push({ s: clamped, p: pt, disp: new Vec3() });
        this.anchors.sort((a, b) => a.s - b.s);
        return true;
    }

    /** 该弧长位置是不是锚点；是则返回那个锚点，否则 null。 */
    anchorAt(s: number) {
        const eps = BendPath.ANCHOR_EPS;
        return this.anchors.find(a => Math.abs(a.s - s) <= eps) ?? null;
    }

    /**
     * 把锚点的弧长参数**吸附到最近的环**上。
     *
     * 为什么必须吸附：环数会随"环大小"自适应变化（46 环 → 20 环），锚点存的是弧长参数，
     * 重建之后它很可能落在两环之间 —— 那样 ringAnchor() 就找不到它，gizmo 也不出现，
     * 用户会以为"改了个大小锚点就没了"。
     */
    snapAnchorsToRings() {
        const arc = this.arcParams();
        for (const a of this.anchors) {
            let best = 0;
            for (let i = 1; i < arc.length; i++) {
                if (Math.abs(arc[i] - a.s) < Math.abs(arc[best] - a.s)) {
                    best = i;
                }
            }
            a.s = arc[best];
        }
        this.anchors.sort((x, y) => x.s - y.s);
    }

    /** 每个环对应的锚点（没有就是 null），供工具判断"这一环能不能拖"。 */
    ringAnchor(i: number, arc?: Float64Array) {
        const s = arc ?? this.arcParams();
        // 一个锚点只归属"离它最近的那一环"，避免同一锚点被两环同时认领
        for (const a of this.anchors) {
            let best = 0;
            for (let k = 1; k < s.length; k++) {
                if (Math.abs(s[k] - a.s) < Math.abs(s[best] - a.s)) {
                    best = k;
                }
            }
            if (best === i) {
                return a;
            }
        }
        return null;
    }

    /** 折线上弧长参数 s 处的点（线性插值，给"在任意位置加锚点"用）。 */
    pointAt(s: number) {
        const n = this.rings.length;
        if (n === 0) {
            return new Vec3();
        }
        const arc = this.arcParams();
        const t = clamp(s, 0, 1);
        for (let i = 1; i < n; i++) {
            if (arc[i] >= t) {
                const span = arc[i] - arc[i - 1];
                const u = span > 1e-12 ? (t - arc[i - 1]) / span : 0;
                return new Vec3().lerp(this.rings[i - 1], this.rings[i], u);
            }
        }
        return this.rings[n - 1].clone();
    }

    // 各环的弧长参数（0..1）
    arcParams() {
        const s = new Float64Array(this.rings.length);
        let total = 0;
        for (let i = 1; i < this.rings.length; i++) {
            total += this.rings[i].distance(this.rings[i - 1]);
            s[i] = total;
        }
        if (total > 0) {
            for (let i = 0; i < s.length; i++) {
                s[i] /= total;
            }
        }
        return s;
    }

    /**
     * 弧长参数 s 处的原始切线（在相邻两环的切线之间球面插值，够用且稳定）。
     */
    tangentAtArc(s: number, arc?: Float64Array) {
        const a = arc ?? this.arcParams();
        const n = this.rings.length;
        const t = clamp(s, 0, 1);
        for (let i = 1; i < n; i++) {
            if (a[i] >= t) {
                const span = a[i] - a[i - 1];
                const u = span > 1e-12 ? (t - a[i - 1]) / span : 0;
                const out = new Vec3();
                out.lerp(this.tangents[i - 1] ?? new Vec3(0, 1, 0), this.tangents[i] ?? new Vec3(0, 1, 0), u);
                if (out.lengthSq() < 1e-18) {
                    out.copy(this.tangents[i] ?? new Vec3(0, 1, 0));
                }
                return out.normalize();
            }
        }
        return (this.tangents[n - 1] ?? new Vec3(0, 1, 0)).clone();
    }

    /**
     * **弹簧（骨段）模型**：锚点把这条柄分成若干段，每段是一根弹簧。
     *
     * 拖某一端的锚点 ⇒ 整段弹簧以**另一端为支点**弯过去：段内的环按 Hermite 曲线重新
     * 分布位置和朝向，于是段内的高斯部件**整体跟着弯**（不是被剪切）。
     *
     * 具体做法（每段独立）：
     *   1. 端点：P0 = 该段起点（上一个锚点/柄起点，位置可能已被拖动），P1 = 该段终点；
     *   2. 旋转：把"原始弦 P0₀→P1₀"转到"当前弦 P0→P1"的最短弧 R；
     *   3. 端切向：T0 = R·原始切向(P0)，T1 = R·原始切向(P1)；
     *   4. 段内第 i 环：按它在段内的弧长比例 u 取 Hermite 曲线上的点，切向取曲线导数。
     * 这样锚点处位置精确（它是曲线端点），柄两端是固定边界；段内是**弯曲**而不是平移。
     */
    deformedRings(outPos: Vec3[], outTan: Vec3[]) {
        const n = this.rings.length;
        const s = this.arcParams();

        // knot：弧长 + 原始位置 + 当前位置（柄两端是固定边界，位移恒为 0）
        type Knot = { s: number, p0: Vec3, p1: Vec3 };
        const knots: Knot[] = [{ s: 0, p0: this.rings[0].clone(), p1: this.rings[0].clone() }];
        for (const a of this.anchors) {
            if (a.s > 1e-6 && a.s < 1 - 1e-6) {
                knots.push({ s: a.s, p0: a.p.clone(), p1: a.p.clone().add(a.disp) });
            }
        }
        knots.push({ s: 1, p0: this.rings[n - 1].clone(), p1: this.rings[n - 1].clone() });
        knots.sort((x, y) => x.s - y.s);

        // ---- 弹簧（等曲率弯曲）----
        //
        // 每一段：起点 P0（上一个锚点/柄起点）、终点 P1（锚点当前位置）。
        // 原始弧长 La、当前弦长 Lc；起点切向 T0（上一段传来的方向，第一段是原始方向）：
        //   φ = angle(T0, 弦方向)，圆弧的弦正好在 θ/2 处 ⇒ 总转角 θ = 2φ；
        //   弧长 L = Lc·(θ/2)/sin(θ/2)（弹簧可以被拉长/压短，这是它的自然行为）；
        //   半径 R = L/θ；段内 u 处：位置 = P0 + R(sin(θu)·u1 + (1-cos(θu))·u2)，
        //   切向 = T0 转 θu。
        // 这样：端点精确、切向沿段**线性**增长（0→θ，不会过冲）、位移单调，
        // 相邻段在锚点处方向连续（下一段的 T0 = 本段末端切向）。
        //
        // 拖到 >90° 属于"把弹簧折过头"，物理上做不到：这时退化成直线重定向
        // （仍是端点精确、方向连续），避免出现打结。
        const chord = new Vec3();
        const u1 = new Vec3();
        const u2 = new Vec3();
        const tangentCarry = new Vec3();
        const tmpA = new Vec3();

        // 每段的弧长（原始）
        const segArcLen: number[] = [];
        for (let k = 0; k < knots.length - 1; k++) {
            let len = 0;
            for (let i = 0; i < n - 1; i++) {
                const mid = 0.5 * (s[i] + s[i + 1]);
                if (mid >= knots[k].s && mid <= knots[k + 1].s) {
                    len += this.rings[i].distance(this.rings[i + 1]);
                }
            }
            segArcLen.push(Math.max(len, 1e-9));
        }

        // 第一段的起点切向 = 原始切向
        tangentCarry.copy(this.tangentAtArc(0, s));
        if (tangentCarry.lengthSq() < 1e-18) {
            tangentCarry.copy(this.tangents[0] ?? new Vec3(0, 1, 0));
        }

        // 预先算出每段的 (θ, R, L, u1, u2, 是否退化)，段内逐环取值
        type Segment = { A: typeof knots[0], B: typeof knots[0], theta: number, radius: number, u1: Vec3, u2: Vec3, straight: boolean, dir: Vec3 };
        const segs: Segment[] = [];
        for (let k = 0; k < knots.length - 1; k++) {
            const A = knots[k];
            const B = knots[k + 1];
            chord.sub2(B.p1, A.p1);
            const Lc = chord.length();
            const dir = chord.lengthSq() > 1e-18 ? chord.clone().mulScalar(1 / Lc) : tangentCarry.clone();
            // 起点切向
            u1.copy(tangentCarry).normalize();
            if (u1.lengthSq() < 1e-18) {
                u1.copy(this.tangentAtArc(A.s, s));
            }
            const cosPhi = clamp(u1.dot(dir), -1, 1);
            const phi = Math.acos(cosPhi);
            const theta = 2 * phi;

            // 侧面基向量 u2 ⟂ u1，且与弦同侧
            u2.sub2(dir, u1.clone().mulScalar(cosPhi));
            if (u2.lengthSq() < 1e-12) {
                // 弦与起点切向平行（直着拖）：随便取一个垂直方向，θ≈0 时用不到
                if (Math.abs(u1.x) < 0.9) {
                    u2.set(1, 0, 0);
                } else {
                    u2.set(0, 1, 0);
                }
                u2.sub(u1.clone().mulScalar(u1.dot(u2)));
            }
            u2.normalize();

            // 折过头就没有"弹簧"可言了（θ→180° 时半径→∞，中段会被甩出去很远）。
            // 超过 140° 认为"这一端被拽过了头"，退化成直线重定向：端点仍然精确、形状不折。
            const MAX_BEND = 140 * Math.PI / 180;
            const straight = !(theta > 1e-6) || Lc < 1e-9 || theta > MAX_BEND;
            let radius = 0;
            if (!straight) {
                const half = theta * 0.5;
                const L = Lc * half / Math.sin(half);
                radius = L / theta;
            }
            segs.push({
                A,
                B,
                theta: straight ? 0 : theta,
                radius,
                u1: u1.clone(),
                u2: u2.clone(),
                straight,
                dir
            });

            // 下一段的起点切向 = 本段末端切向
            if (straight) {
                tangentCarry.copy(dir);
            } else {
                tangentCarry.copy(u1).mulScalar(Math.cos(theta)).add(u2.clone().mulScalar(Math.sin(theta)));
                tangentCarry.normalize();
            }
            void segArcLen;
        }

        let k = 0;
        for (let i = 0; i < n; i++) {
            const si = s[i];
            while (k < segs.length - 1 && si > segs[k].B.s) {
                k++;
            }
            const seg = segs[k];
            const span = Math.max(1e-9, seg.B.s - seg.A.s);
            const u = clamp((si - seg.A.s) / span, 0, 1);

            if (seg.straight) {
                // 直线：位置沿弦均匀分布，切向取弦方向
                outPos[i].copy(seg.A.p1).addScaled(seg.dir, seg.A.p1.distance(seg.B.p1) * u);
                outTan[i].copy(seg.dir);
                if (i === 0) {
                    outPos[i].copy(seg.A.p1);
                }
            } else {
                const t = seg.theta * u;
                outPos[i].copy(seg.A.p1)
                .addScaled(seg.u1, seg.radius * Math.sin(t))
                .addScaled(seg.u2, seg.radius * (1 - Math.cos(t)));
                outTan[i].copy(seg.u1).mulScalar(Math.cos(t)).add(tmpA.copy(seg.u2).mulScalar(Math.sin(t))).normalize();
            }

            // 末端（u=1）精确落在终点上（去掉浮点漂移）
            if (u >= 1 - 1e-9) {
                outPos[i].copy(seg.B.p1);
            }
        }
        return outPos;
    }
    /** 由"变形后的中心线"反解每环刚体变换（位置 + 切向对齐）。 */
    ringTransformsFromAnchors(out: Float32Array[]) {
        const n = this.rings.length;
        const pos = this.rings.map(() => new Vec3());
        const tan = this.rings.map(() => new Vec3());
        this.deformedRings(pos, tan);

        for (let i = 0; i < n; i++) {
            this.alignRing(i, pos[i], tan[i], out);
        }
        return out;
    }

    /**
     * 半自动通道：给定目标折线（与数据空间同一串环一一对应），
     * 直接算出每环的刚性变换，让"源折线"贴到"目标折线"上。
     */
    ringTransformsFromTargets(targets: Vec3[], out: Float32Array[]) {
        const n = Math.min(this.rings.length, targets.length);
        const id = identity();

        // 目标折线的切线：先保证相邻切线方向连续。
        // 若某处切线突然反向，两环之间的相对变换就是一次接近 180° 的旋转，
        // 螺旋插值会把中间段甩得很远（"高斯飞出去"的另一个来源）。
        const tgtTan: Vec3[] = [];
        for (let i = 0; i < n; i++) {
            const a = targets[Math.max(0, i - 1)];
            const b = targets[Math.min(n - 1, i + 1)];
            const d = new Vec3().sub2(b, a);
            if (d.lengthSq() < 1e-18) {
                d.copy(this.tangents[i] ?? new Vec3(0, 1, 0));
            }
            d.normalize();
            if (tgtTan.length > 0 && d.dot(tgtTan[tgtTan.length - 1]) < 0) {
                d.mulScalar(-1);
            }
            tgtTan.push(d);
        }

        for (let i = 0; i < n; i++) {
            this.alignRing(i, targets[i], tgtTan[i], out);
        }
        for (let i = n; i < this.rings.length; i++) {
            out[i] = out[i - 1] ? out[i - 1].slice() : id.slice();
        }
        return out;
    }

    /**
     * 让第 i 环的 (中心, 切向) 落到 (targetPos, targetTan)：
     * 旋转 = 源切向到目标切向的最短弧，平移 = 目标心 - R·源心。
     * （只对齐切向，不做绕轴扭转 —— 细柄上扭转看不出、却容易打卷。）
     */
    private alignRing(i: number, targetPos: Vec3, targetTan: Vec3, out: Float32Array[]) {
        const srcTan = this.tangents[i] ?? new Vec3(0, 1, 0);
        const q = new Quat();
        const d = clamp(srcTan.dot(targetTan), -1, 1);
        if (d > 1 - 1e-9) {
            q.set(0, 0, 0, 1);
        } else if (d < -1 + 1e-9) {
            const axis = new Vec3();
            if (Math.abs(srcTan.x) < 0.9) {
                axis.set(1, 0, 0).cross(srcTan, axis);
            } else {
                axis.set(0, 1, 0).cross(srcTan, axis);
            }
            axis.normalize();
            q.setFromAxisAngle(axis, Math.PI);
        } else {
            const c = new Vec3().cross(srcTan, targetTan);
            q.set(c.x, c.y, c.z, 1 + d);
            q.normalize();
        }
        const rs = new Vec3();
        q.transformVector(this.rings[i], rs);
        const t = new Vec3().sub2(targetPos, rs);
        toAffine(q, t, out[i]);
    }

    /**
     * 把每环矩阵展开成"每槽一个矩阵"的扁平数组（供 `TransformPalette.setTransformsBulk`）。
     *
     * 槽布局：`slot = oldSlot * 环数 + ring`（一环一个刚性矩阵）。
     *
     * 环内所有高斯共用同一个矩阵 ⇒ 相对位置严格保持、不会跑出环外。
     * （旧实现是"轴向 8 档 × 径向 8 档"的加权：环内位移随到管壁的距离衰减，
     *   环被拉成扇形、高斯散成点 —— 2026-11-08 按用户要求删掉。）
     *
     * @param ringMats - 每环的 3x4 矩阵
     * @param oldMats - 每个"旧调色板索引槽"的 3x4 矩阵（用于叠加已有变换）
     * @param out - 长度 = oldMats.length * 环数 * 12
     */
    buildMatrices(ringMats: Float32Array[], oldMats: Float32Array[], out: Float32Array) {
        const n = this.rings.length;
        const id = new Float32Array(12);
        id[0] = id[5] = id[10] = 1;
        const tmp = new Float32Array(12);

        let slot = 0;
        for (let k = 0; k < oldMats.length; k++) {
            const old = oldMats[k] ?? id;
            for (let i = 0; i < n; i++) {
                const dst = slot * 12;
                const m = mulAffine(ringMats[i] ?? id, old, tmp);
                for (let j = 0; j < 12; j++) {
                    out[dst + j] = m[j];
                }
                slot++;
            }
        }
        return out;
    }
}

export {
    BendPath,
    BendAffect,

    identity,
    mulAffine,
    toAffine,
    rotationOf,
    transformPoint
};
