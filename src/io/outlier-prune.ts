/**
 * 导入期离群点剔除（2026-10-20）。
 *
 * 解决的问题：少数"漂移点"能把包围盒撑大几十倍，连带把**取景、LOD 距离判据、sceneRadius**
 * 一起带偏 —— 实测用户的 `zzbz_80k.ply`：99.9% 的点在半径 0.168 内，但约 1,000 个点散到 12.1，
 * 把 AABB 半径从 0.23 撑到 **13.11**（57 倍），导入后自动取景直接把相机放进模型内部。
 *
 * 判据（刻意保守，宁可漏删不可误删）：
 *   1. 取 x/y/z 的**坐标中位数**当中心（对离群点免疫，不像均值会被拉走）；
 *   2. 抽样算"到中心的距离"的 `percentile` 分位（默认 99.9%）；
 *   3. 删掉 `距离 > 该分位 × factor`（默认 2）的点。
 *
 * **误删保险**（`maxPruneFraction`，默认 5%）：如果按上面的判据要删的点超过这个比例，
 * 说明那不是离群点、而是模型主体的形状（细长条、多簇、环形），此时**一个都不删**，
 * 保持行为与今天完全一致。实测两组：用户模型删 0.02%、正常模型删 0.000%。
 *
 * 成本：抽样 ~20 万点求中位/分位 + 一遍全量距离扫描 + 一遍压缩搬移。
 * 5M 点约几百毫秒；删 0 个点时**零拷贝直接返回**（正常模型的常见路径）。
 *
 * 逃生门：主线程 `window.__SPLATROOM_OUTLIER_PRUNE__ = false` 导入时不再剔除。
 */

export type PruneColumns = { name: string; data: Float32Array | Uint32Array | Uint8Array }[];

export type PruneResult = {
    numPruned: number;
    numRows: number;
    /** 剔除前的 AABB 半径（粗算，只统计 x/y/z） */
    radiusBefore: number;
    /** 剔除后的 AABB 半径 */
    radiusAfter: number;
    /** 剔除后的范围（喂给 morton，形状与 morton-fast 的 Extent 一致） */
    extent: { mx: number; my: number; mz: number; Mx: number; My: number; Mz: number } | null;
};

export type PruneOptions = {
    /** 到中心距离的分位数（0.999 = 99.9%） */
    percentile?: number;
    /** 阈值 = 该分位距离 × factor */
    factor?: number;
    /** 误删保险：要删的比例超过它就整批放弃（0.05 = 5%） */
    maxPruneFraction?: number;
    /** 抽样上限（求中位/分位用；判定仍是全量） */
    sampleSize?: number;
};

const medianOfSorted = (a: ArrayLike<number>): number => a[a.length >> 1];

/** 无分配的就地压缩：把 keep 的行搬到前部，返回新行数。 */
const compactInPlace = <T extends Float32Array | Uint32Array | Uint8Array>(col: T, keep: Uint8Array, numRows: number): number => {
    // 只有确实有删除时才搬；用 copyWithin 整段搬（原生 memcpy，比逐元素快一个量级）
    let w = 0, segStart = 0;
    for (let i = 0; i <= numRows; i++) {
        if (i === numRows || keep[i] === 0) {
            if (i > segStart) {
                if (w !== segStart) (col as any).copyWithin(w, segStart, i);
                w += i - segStart;
            }
            segStart = i + 1;
        }
    }
    return w;
};

export const pruneOutliers = (
    columns: PruneColumns,
    numRows: number,
    opts: PruneOptions = {}
): PruneResult => {
    const percentile = opts.percentile ?? 0.999;
    const factor = opts.factor ?? 2;
    const maxPruneFraction = opts.maxPruneFraction ?? 0.05;
    const sampleSize = opts.sampleSize ?? 200_000;

    const empty: PruneResult = { numPruned: 0, numRows, radiusBefore: 0, radiusAfter: 0, extent: null };
    if (numRows <= 0) return empty;

    const x = columns.find(c => c.name === 'x')?.data as Float32Array | undefined;
    const y = columns.find(c => c.name === 'y')?.data as Float32Array | undefined;
    const z = columns.find(c => c.name === 'z')?.data as Float32Array | undefined;
    if (!x || !y || !z || x.length < numRows || y.length < numRows || z.length < numRows) return empty;

    // ---- 1. 中位中心（抽样，对离群点免疫）----
    const stride = Math.max(1, Math.floor(numRows / sampleSize));
    const nSample = Math.ceil(numRows / stride);
    const sx = new Float32Array(nSample), sy = new Float32Array(nSample), sz = new Float32Array(nSample);
    for (let i = 0, k = 0; i < numRows; i += stride, k++) {
        sx[k] = x[i]; sy[k] = y[i]; sz[k] = z[i];
    }
    const sxs = Float32Array.from(sx).sort();
    const sys = Float32Array.from(sy).sort();
    const szs = Float32Array.from(sz).sort();
    const cx = medianOfSorted(sxs), cy = medianOfSorted(sys), cz = medianOfSorted(szs);

    // ---- 2. 抽样求"到中心距离"的分位 ----
    const dists = new Float64Array(nSample);
    for (let i = 0; i < nSample; i++) {
        dists[i] = Math.hypot(sx[i] - cx, sy[i] - cy, sz[i] - cz);
    }
    const ds = Float64Array.from(dists).sort();
    const pDist = ds[Math.min(nSample - 1, Math.floor(nSample * percentile))];
    const threshold = pDist * factor;
    if (!(threshold > 0) || !Number.isFinite(threshold)) return empty;

    // ---- 3. 全量判定 + 误删保险 ----
    const keep = new Uint8Array(numRows);
    let numKept = 0;
    let bmx = Infinity, bmy = Infinity, bmz = Infinity, bMx = -Infinity, bMy = -Infinity, bMz = -Infinity;
    for (let i = 0; i < numRows; i++) {
        const d2 = (x[i] - cx) ** 2 + (y[i] - cy) ** 2 + (z[i] - cz) ** 2;
        const k = d2 <= threshold * threshold ? 1 : 0;
        keep[i] = k;
        numKept += k;
        if (x[i] < bmx) bmx = x[i]; if (x[i] > bMx) bMx = x[i];
        if (y[i] < bmy) bmy = y[i]; if (y[i] > bMy) bMy = y[i];
        if (z[i] < bmz) bmz = z[i]; if (z[i] > bMz) bMz = z[i];
    }
    const radiusBefore = Math.hypot((bMx - bmx) / 2, (bMy - bmy) / 2, (bMz - bmz) / 2);
    const numPruned = numRows - numKept;
    if (numPruned === 0) {
        // 没有可删的：零拷贝直接返回（正常模型的常见路径）
        return {
            numPruned: 0,
            numRows,
            radiusBefore: +radiusBefore.toFixed(4),
            radiusAfter: +radiusBefore.toFixed(4),
            extent: { mx: bmx, my: bmy, mz: bmz, Mx: bMx, My: bMy, Mz: bMz }
        };
    }
    if (numPruned / numRows > maxPruneFraction) {
        // 要删的比例过大 —— 那不是离群点而是主体形状（细长条/多簇/环），整批放弃
        return {
            numPruned: 0,
            numRows,
            radiusBefore: +radiusBefore.toFixed(4),
            radiusAfter: +radiusBefore.toFixed(4),
            extent: { mx: bmx, my: bmy, mz: bmz, Mx: bMx, My: bMy, Mz: bMz }
        };
    }

    // ---- 4. 压缩所有列（就地搬移，不整表新分配）----
    // 压缩后把 view 截断到 newNumRows —— 否则下游（dataTableToGSplatData / transfer）会把
    // 压缩留下的"垃圾尾巴"当成有效数据读。
    let newNumRows = -1;
    for (const c of columns) {
        const col = c.data;
        if (!col || col.length < numRows) continue;
        const w = compactInPlace(col, keep, numRows);
        if (w < numRows) {
            const Ctor = col.constructor as new (b: ArrayBufferLike, off: number, len: number) => typeof col;
            c.data = new Ctor(col.buffer, col.byteOffset, w);
        }
        if (newNumRows < 0) newNumRows = w;
    }
    if (newNumRows < 0) newNumRows = numKept;

    // ---- 5. 剔除后的范围（morton 用；x/y/z 已被压缩到前 newNumRows 行）----
    let mx = Infinity, my = Infinity, mz = Infinity, Mx = -Infinity, My = -Infinity, Mz = -Infinity;
    for (let i = 0; i < newNumRows; i++) {
        if (x[i] < mx) mx = x[i]; if (x[i] > Mx) Mx = x[i];
        if (y[i] < my) my = y[i]; if (y[i] > My) My = y[i];
        if (z[i] < mz) mz = z[i]; if (z[i] > Mz) Mz = z[i];
    }
    const radiusAfter = Math.hypot((Mx - mx) / 2, (My - my) / 2, (Mz - mz) / 2);

    return {
        numPruned,
        numRows: newNumRows,
        radiusBefore: +radiusBefore.toFixed(4),
        radiusAfter: +radiusAfter.toFixed(4),
        extent: { mx, my, mz, Mx, My, Mz }
    };
};
