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
 * 为什么"每槽一个矩阵"能表达连续弯曲：
 *   轴向上，第 i 环与第 i+1 环之间用 `AXIAL_BINS` 档线性插值；径向上，从轴线到影响半径用
 *   `RADIAL_BINS` 档向单位矩阵衰减（衰减时**只缩位移、旋转往单位四元数 slerp**，
 *   而不是把矩阵线性加权 —— 后者会让边缘的高斯整体缩小，出现"收缩环"）。
 *   这样"每槽一个矩阵"就足以近似 LBS/DQS 的连续形变，完全不用改 shader。
 *
 * 单位：全部是 splat 的**数据空间**（`splatData` 的 x/y/z，未乘 entity/palette 变换）。
 */

import { Quat, Vec3 } from 'playcanvas';

// 轴向、径向各分多少档（槽数 = 环数 × AXIAL_BINS × RADIAL_BINS）
const AXIAL_BINS = 8;
const RADIAL_BINS = 8;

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

// 刚体仿射的逆（[R|t] -> [R^T | -R^T t]）。旋转部分必须正交，所以直接转置即可，
// 比通用 4x4 求逆稳且便宜。
const invertRigid = (m: Float32Array, out: Float32Array) => {
    const r00 = m[0], r01 = m[1], r02 = m[2];
    const r10 = m[4], r11 = m[5], r12 = m[6];
    const r20 = m[8], r21 = m[9], r22 = m[10];
    const tx = m[3], ty = m[7], tz = m[11];
    out[0] = r00; out[1] = r10; out[2] = r20;
    out[4] = r01; out[5] = r11; out[6] = r21;
    out[8] = r02; out[9] = r12; out[10] = r22;
    out[3] = -(r00 * tx + r10 * ty + r20 * tz);
    out[7] = -(r01 * tx + r11 * ty + r21 * tz);
    out[11] = -(r02 * tx + r12 * ty + r22 * tz);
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

/**
 * 刚体变换的**分数次幂** M^f（螺旋插值），用于径向衰减。
 *
 * 为什么不能简单地"往单位阵插值"：
 *   - `(1-f)·I + f·M` 的旋转部分在 f=0.5、转角 90° 时尺度只有 cos45° ≈ 0.707 ⇒
 *     影响半径中段的高斯整体缩小 30%，画面上出现一圈"收缩环"；
 *   - 把旋转 slerp 回单位四元数、平移按 f 缩放也不对：旋转中心会漂移，
 *     位移对 f **不单调**（实测边缘反而比轴线动得多）。
 *
 * 正确做法：把刚体变换拆成螺旋量（轴 n、转角 θ、轴上一点 c、沿轴平移 d），
 * 只把 θ 和 d 按 f 缩放。于是 f=0 是单位阵、f=1 是原变换、位移随 f 单调增加，
 * 且全程保持刚体（高斯不会被拉伸、不会剪切）。
 */
const rigidPower = (m: Float32Array, f: number, out: Float32Array) => {
    if (f >= 1 - 1e-9) {
        out.set(m);
        return out;
    }
    if (f <= 1e-9) {
        out.fill(0);
        out[0] = out[5] = out[10] = 1;
        return out;
    }

    const q = new Quat();
    rotationOf(m, q);
    // w < 0 时整体取反，保证 θ ∈ [0, π]
    const sign = q.w < 0 ? -1 : 1;
    const theta = 2 * Math.acos(clamp(q.w * sign, -1, 1));

    const tx = m[3], ty = m[7], tz = m[11];

    if (theta < 1e-7) {
        // 纯平移
        out.set(m);
        out[3] = tx * f;
        out[7] = ty * f;
        out[11] = tz * f;
        return out;
    }

    const s = Math.sin(theta * 0.5);
    const nx = (q.x * sign) / s;
    const ny = (q.y * sign) / s;
    const nz = (q.z * sign) / s;

    // 沿轴的平移量 d = n·t，其余由"轴经过某点 c"提供
    const d = nx * tx + ny * ty + nz * tz;
    const px = tx - d * nx;
    const py = ty - d * ny;
    const pz = tz - d * nz;

    // 在 ⟂ n 的平面里解 (I - R)c = t_perp，取 c = a·u + b·v
    let ux = 1, uy = 0, uz = 0;
    if (Math.abs(nx) >= 0.9) {
        ux = 0; uy = 1; uz = 0;
    }
    // u = 归一化(n × u0)，保证 u ⟂ n
    let ax = ny * uz - nz * uy;
    let ay = nz * ux - nx * uz;
    let az = nx * uy - ny * ux;
    const alen = Math.hypot(ax, ay, az) || 1;
    ux = ax / alen; uy = ay / alen; uz = az / alen;
    ax = ux; ay = uy; az = uz;
    // v = n × u
    const vx = ny * az - nz * ay;
    const vy = nz * ax - nx * az;
    const vz = nx * ay - ny * ax;

    const alpha = px * ux + py * uy + pz * uz;
    const beta = px * vx + py * vy + pz * vz;

    const c1 = 1 - Math.cos(theta);
    const s1 = Math.sin(theta);
    // [c1 s1; -s1 c1]·[a b]ᵀ = [alpha beta]ᵀ，det = 2(1-cosθ)
    const det = c1 * c1 + s1 * s1;
    const ca = (alpha * c1 - beta * s1) / det;
    const cb = (alpha * s1 + beta * c1) / det;

    const cx = ca * ux + cb * vx;
    const cy = ca * uy + cb * vy;
    const cz = ca * uz + cb * vz;

    // R' = rot(n, f·θ)，t' = c - R'c + (f·d)·n
    const hf = f * theta * 0.5;
    const qf = new Quat(nx * Math.sin(hf), ny * Math.sin(hf), nz * Math.sin(hf), Math.cos(hf));
    const rc = new Vec3();
    qf.transformVector(new Vec3(cx, cy, cz), rc);
    return toAffine(qf, new Vec3(
        cx - rc.x + f * d * nx,
        cy - rc.y + f * d * ny,
        cz - rc.z + f * d * nz
    ), out);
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

// 每个受影响高斯的分档结果（紧凑存储：4 字节/高斯，30 万点也才 1.2 MB）
class BendAffect {
    rows: Uint32Array;      // 受影响的 splat 行号
    ring: Uint8Array;       // 环号（0..rings-1）
    axial: Uint8Array;      // 环内轴向档（0..AXIAL_BINS-1）
    radial: Uint8Array;     // 径向衰减档（0..RADIAL_BINS-1）

    constructor(n: number) {
        this.rows = new Uint32Array(n);
        this.ring = new Uint8Array(n);
        this.axial = new Uint8Array(n);
        this.radial = new Uint8Array(n);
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
        const axialIdx: number[] = [];
        const radialIdx: number[] = [];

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

            // 轴向：落在第 bestSeg 与 bestSeg+1 环之间
            // 存成 (环号, 环内档) 两段，环号取靠前一环，轴向档 = t * (AXIAL_BINS-1)
            const axial = Math.round(bestT * (AXIAL_BINS - 1));
            // 径向：0 = 轴线上（形变最强），AXIAL/RADIAL_BINS-1 = 边缘（形变归零）
            const radial = Math.round(smoothstep(Math.sqrt(bestD2) / this.radius) * (RADIAL_BINS - 1));

            rows.push(i);
            ringIdx.push(bestSeg);
            axialIdx.push(axial);
            radialIdx.push(radial);
        }

        const affect = new BendAffect(rows.length);
        affect.rows.set(rows);
        affect.ring.set(ringIdx);
        affect.axial.set(axialIdx);
        affect.radial.set(radialIdx);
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

    /** 手动添加的锚点，按弧长参数 s∈[0,1] 排序。位移在同一坐标系（splat 局部坐标）。 */
    anchors: { s: number, disp: Vec3 }[] = [];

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
        this.anchors.push({ s: clamped, disp: new Vec3() });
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
     * 当前（拖动锚点之后）的环中心。
     *
     * knot 序列 = [0(位移0), ...所有锚点, 1(位移0)]，相邻 knot 之间用 smoothstep 混合。
     * 两端作为固定边界，所以：
     *   · 只有 1 个锚点 → 中间动、两头固定；
     *   · 2 个锚点   → 拖一个，另一个不动，中间按远近分配；
     *   · 多个锚点   → 拖中间那个，位移向两侧传递到相邻锚点为止。
     */
    deformedRings(out: Vec3[]) {
        const n = this.rings.length;
        const s = this.arcParams();

        // knot: 弧长 + 位移（两端位移恒为 0）
        const ks: number[] = [0];
        const kd: Vec3[] = [new Vec3()];
        for (const a of this.anchors) {
            if (a.s > 1e-6 && a.s < 1 - 1e-6) {
                ks.push(a.s);
                kd.push(a.disp);
            }
        }
        ks.push(1);
        kd.push(new Vec3());

        for (let i = 0; i < n; i++) {
            const si = s[i];
            // 找 si 落在哪两个 knot 之间
            let k = 0;
            while (k < ks.length - 2 && si > ks[k + 1]) {
                k++;
            }
            const s0 = ks[k];
            const s1 = ks[k + 1];
            const u = s1 > s0 ? clamp((si - s0) / (s1 - s0), 0, 1) : 0;
            const w = smoothstep(u);
            out[i].copy(this.rings[i])
            .addScaled(kd[k], 1 - w)
            .addScaled(kd[k + 1], w);
        }
        return out;
    }

    /** 由"变形后的中心线"反解每环刚体变换（位置 + 切向对齐）。 */
    ringTransformsFromAnchors(out: Float32Array[]) {
        const n = this.rings.length;
        const def = this.rings.map(() => new Vec3());
        this.deformedRings(def);

        // 变形后的切线（中心差分）
        for (let i = 0; i < n; i++) {
            const a = def[Math.max(0, i - 1)];
            const b = def[Math.min(n - 1, i + 1)];
            const d = new Vec3().sub2(b, a);
            if (d.lengthSq() < 1e-18) {
                d.copy(this.tangents[i] ?? new Vec3(0, 1, 0));
            }
            d.normalize();
            this.alignRing(i, def[i], d, out);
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
     * 槽布局：`slot = (ring * AXIAL_BINS + axial) * RADIAL_BINS + radial`
     *
     * @param ringMats - 每环的 3x4 矩阵
     * @param oldMats - 每个"旧调色板索引槽"的 3x4 矩阵（用于叠加已有变换），长度 = oldSlotCount
     * @param out - 长度 = oldSlotCount * slotCount * 12
     */
    buildMatrices(ringMats: Float32Array[], oldMats: Float32Array[], out: Float32Array) {
        const n = this.rings.length;
        const id = new Float32Array(12);
        id[0] = id[5] = id[10] = 1;

        const tmp = new Float32Array(12);
        const tmp2 = new Float32Array(12);
        const tmp3 = new Float32Array(12);
        const rel = new Float32Array(12);
        const pow = new Float32Array(12);

        let slot = 0;
        for (let k = 0; k < oldMats.length; k++) {
            const old = oldMats[k] ?? id;
            for (let i = 0; i < n; i++) {
                const Ti = ringMats[i] ?? id;
                const Tj = ringMats[Math.min(n - 1, i + 1)] ?? id;
                // 第 i 环 → 第 i+1 环的**相对**变换，以及它的分数次幂
                // D = T_{i+1} ∘ T_i^{-1}；T(w) = D^w ∘ T_i
                const same = i === n - 1;
                if (!same) {
                    invertRigid(Ti, tmp3);
                    mulAffine(Tj, tmp3, rel);
                }

                for (let a = 0; a < AXIAL_BINS; a++) {
                    const wa = same || n < 2 ? 0 : a / (AXIAL_BINS - 1);
                    if (wa === 0) {
                        tmp2.set(Ti);
                    } else {
                        // 螺旋插值：**不能**把两个绝对矩阵的旋转 slerp、平移 lerp 直接混。
                        // 绝对矩阵的平移量 t = P - R·P 正比于"旋转中心离局部原点的距离"；
                        // 这份数据物体中心离局部原点约 0.10 m、一根柄只有 0.03 m，
                        // 线性混出来的中间变换会把高斯甩到几十厘米外（实测"弯曲部分飞出去"）。
                        rigidPower(rel, wa, pow);
                        mulAffine(pow, Ti, tmp2);
                    }

                    for (let r = 0; r < RADIAL_BINS; r++) {
                        // 径向：0 = 轴线（全量形变），RADIAL_BINS-1 = 边缘（归零）
                        const f = 1 - smoothstep(r / (RADIAL_BINS - 1));
                        // 用**刚体的分数次幂**做衰减（见 rigidPower 的说明）：
                        // 既不会把高斯整体缩小，位移也随 f 单调
                        rigidPower(tmp2, f, tmp);
                        // 叠加该行原有的调色板变换
                        const dst = slot * 12;
                        const m = mulAffine(tmp, old, tmp3);
                        for (let j = 0; j < 12; j++) {
                            out[dst + j] = m[j];
                        }
                        slot++;
                    }
                }
            }
        }
        return out;
    }

    static axialBins() {
        return AXIAL_BINS;
    }

    static radialBins() {
        return RADIAL_BINS;
    }
}

export {
    BendPath,
    BendAffect,
    AXIAL_BINS,
    RADIAL_BINS,
    identity,
    mulAffine,
    toAffine,
    rotationOf,
    transformPoint
};
