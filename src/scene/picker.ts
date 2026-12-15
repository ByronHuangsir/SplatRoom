import {
    BLENDEQUATION_ADD,
    BLENDMODE_ONE,
    BLENDMODE_ZERO,
    BLENDMODE_ONE_MINUS_SRC_ALPHA,
    BlendState,
    Color,
    GraphicsDevice,
    RenderPassPicker,
    RenderTarget,
    Texture
} from 'playcanvas';

import { ElementType } from './element';
import { Scene } from './scene';
import { cpuPickNearest, cpuPickRect } from '../splat/cpu-pick';
import { preparePickRadius, workerPickDepths, workerPickNearest, workerPickRect, type WorkerPickCommon } from '../splat/selection-worker-client';
import { Splat } from '../splat/splat';
import { computeSplatEllipse2D } from '../splat/splat-ellipse2d';
import { invert3x3, pixelRayDirection, splatFrontDistance, viewDepthRate } from '../splat/splat-front-depth';
import { enableUnifiedGpuIdPicking } from '../splat/unified-material';

const idClearColor = new Color(1, 1, 1, 1);
const depthClearColor = new Color(0, 0, 0, 1);

// Shared buffer for half-to-float conversion
const float32 = new Float32Array(1);
const uint32 = new Uint32Array(float32.buffer);

// Convert 16-bit half-float to 32-bit float using bit manipulation
const half2Float = (h: number): number => {
    const sign = (h & 0x8000) << 16;           // Move sign to bit 31
    const exponent = (h & 0x7C00) >> 10;       // Extract 5-bit exponent
    const mantissa = h & 0x03FF;               // Extract 10-bit mantissa

    if (exponent === 0) {
        if (mantissa === 0) {
            // Zero
            uint32[0] = sign;
        } else {
            // Denormalized: convert to normalized float32
            let e = -1;
            let m = mantissa;
            do {
                e++;
                m <<= 1;
            } while ((m & 0x0400) === 0);
            uint32[0] = sign | ((127 - 15 - e) << 23) | ((m & 0x03FF) << 13);
        }
    } else if (exponent === 31) {
        // Infinity or NaN
        uint32[0] = sign | 0x7F800000 | (mantissa << 13);
    } else {
        // Normalized: adjust exponent bias from 15 to 127
        uint32[0] = sign | ((exponent + 127 - 15) << 23) | (mantissa << 13);
    }

    return float32[0];
};

/**
 * Does a rotated screen-space ellipse overlap an axis-aligned pixel-center
 * rectangle? Used by the through-depth ring footprint query so it no longer
 * depends on a coarse 48x48 cell sample (which could miss thin footprints
 * intersecting the marquee by only a few pixels).
 *
 * Both shapes are convex: if the ellipse center is in the rectangle, any
 * rectangle corner is in the ellipse, or any rectangle edge crosses the
 * ellipse boundary, the two overlap.
 */
const ellipseRectHit = (
    cx: number, cy: number,
    ax: number, ay: number,
    bx: number, by: number,
    rA: number, rB: number,
    rx0: number, ry0: number, rx1: number, ry1: number
): boolean => {
    if (rA <= 0 || rB <= 0) {
        return false;
    }
    if (cx >= rx0 && cx <= rx1 && cy >= ry0 && cy <= ry1) {
        return true;
    }
    const inside = (x: number, y: number) => {
        const dx = x - cx;
        const dy = y - cy;
        const u = (dx * ax + dy * ay) / rA;
        const v = (dx * bx + dy * by) / rB;
        return u * u + v * v <= 1;
    };
    if (inside(rx0, ry0) || inside(rx1, ry0) || inside(rx0, ry1) || inside(rx1, ry1)) {
        return true;
    }
    const segmentHit = (x0: number, y0: number, x1: number, y1: number) => {
        const u0 = ((x0 - cx) * ax + (y0 - cy) * ay) / rA;
        const v0 = ((x0 - cx) * bx + (y0 - cy) * by) / rB;
        const du = ((x1 - x0) * ax + (y1 - y0) * ay) / rA;
        const dv = ((x1 - x0) * bx + (y1 - y0) * by) / rB;
        const a = du * du + dv * dv;
        if (a < 1e-18) {
            return false;
        }
        const b = 2 * (u0 * du + v0 * dv);
        const c = u0 * u0 + v0 * v0 - 1;
        const disc = b * b - 4 * a * c;
        if (disc < 0) {
            return false;
        }
        const sq = Math.sqrt(disc);
        const t0 = (-b - sq) / (2 * a);
        const t1 = (-b + sq) / (2 * a);
        return (t0 >= 0 && t0 <= 1) || (t1 >= 0 && t1 <= 1);
    };
    return segmentHit(rx0, ry0, rx1, ry0) ||
        segmentHit(rx1, ry0, rx1, ry1) ||
        segmentHit(rx1, ry1, rx0, ry1) ||
        segmentHit(rx0, ry1, rx0, ry0);
};

/**
 * Rasterize an arbitrary region predicate to per-row runs of covered pixels.
 * Used by the through-depth footprint query for lasso/polygon masks, where a
 * single rectangle test is not enough (SuperSplat represents these regions the
 * same way, as x-intervals per render-target row).
 */
const buildRegionRuns = (
    region: (px: number, py: number) => boolean,
    x0: number, y0: number, w: number, h: number
): number[][] => {
    const rows: number[][] = new Array(h);
    for (let r = 0; r < h; r++) {
        const runs: number[] = [];
        let start = -1;
        const py = y0 + r + 0.5;
        for (let c = 0; c < w; c++) {
            const on = region(x0 + c + 0.5, py);
            if (on) {
                if (start < 0) {
                    start = c;
                }
            } else if (start >= 0) {
                runs.push(start, c - 1);
                start = -1;
            }
        }
        if (start >= 0) {
            runs.push(start, w - 1);
        }
        rows[r] = runs;
    }
    return rows;
};

/** Test a projected ellipse against per-row mask runs (pixel centers). */
const ellipseRowRunsHit = (
    cx: number, cy: number,
    ax: number, ay: number,
    bx: number, by: number,
    rA: number, rB: number,
    x0: number, y0: number, w: number, h: number,
    rows: number[][]
): boolean => {
    if (rA <= 0 || rB <= 0) {
        return false;
    }
    const extentY = Math.abs(ay) * rA + Math.abs(by) * rB;
    const yMin = Math.max(0, Math.floor(cy - extentY - y0 - 0.5) - 1);
    const yMax = Math.min(h - 1, Math.ceil(cy + extentY - y0 - 0.5) + 1);
    const aq = (ax * ax) / (rA * rA) + (bx * bx) / (rB * rB);
    if (aq < 1e-18) {
        return false;
    }
    for (let r = yMin; r <= yMax; r++) {
        const runs = rows[r];
        if (!runs || runs.length === 0) {
            continue;
        }
        const yc = y0 + r + 0.5;
        const dy = yc - cy;
        const u = (dy * ay) / rA;
        const v = (dy * by) / rB;
        const bq = 2 * (u * ax / rA + v * bx / rB);
        const cq = u * u + v * v - 1;
        const disc = bq * bq - 4 * aq * cq;
        if (disc < 0) {
            continue;
        }
        const sq = Math.sqrt(disc);
        const ex0 = cx + (-bq - sq) / (2 * aq);
        const ex1 = cx + (-bq + sq) / (2 * aq);
        for (let i = 0; i < runs.length; i += 2) {
            const ix0 = x0 + runs[i] + 0.5;
            const ix1 = x0 + runs[i + 1] + 0.5;
            if (ex1 >= ix0 && ex0 <= ix1) {
                return true;
            }
        }
    }
    return false;
};

class Picker {
    private device: GraphicsDevice;
    private scene: Scene;

    // Render targets (provided by camera)
    private depthRenderTarget: RenderTarget | null = null;
    private idRenderTarget: RenderTarget | null = null;

    /** unified 通路上"这次要拾取哪个元素"（prepareId 记下，readIds 用） */
    private cpuPickSplat: Splat | null = null;
    /** Last selection op (add/remove/set) for op-aware id picking (SuperSplat parity). */
    private pickOpMode: 'add' | 'remove' | 'set' | 'intersect' = 'set';
    /** 最近一次 CPU 拾取的耗时（ms）—— 探针/性能记录用 */
    lastCpuPickMs = 0;

    // Render pass (shared for depth and ID picking)
    private renderPass: RenderPassPicker;

    // Blend state for depth accumulation
    private depthBlendState: BlendState;

    constructor(scene: Scene) {
        this.scene = scene;
        this.device = scene.graphicsDevice;

        // Create shared render pass for picking
        this.renderPass = new RenderPassPicker(this.device, this.scene.app.renderer);

        // Blend state for depth accumulation:
        // RGB: additive depth accumulation (ONE, ONE_MINUS_SRC_ALPHA)
        // Alpha: multiplicative transmittance (ZERO, ONE_MINUS_SRC_ALPHA) -> T = T * (1 - alpha)
        this.depthBlendState = new BlendState(
            true,
            BLENDEQUATION_ADD, BLENDMODE_ONE, BLENDMODE_ONE_MINUS_SRC_ALPHA,           // RGB blend
            BLENDEQUATION_ADD, BLENDMODE_ZERO, BLENDMODE_ONE_MINUS_SRC_ALPHA           // Alpha blend (transmittance)
        );
    }

    // Set render targets from camera
    setRenderTargets(depthRT: RenderTarget, idRT: RenderTarget) {
        this.depthRenderTarget = depthRT;
        this.idRenderTarget = idRT;
    }

    /**
     * 拾取用的目标：camera 提供的专用 RGBA8 render target（见 camera.pickTarget）。
     * 它与正常渲染的 workBuffer 分开，id pass 写入后不会被下一帧画面覆盖。
     */
    private get pickTarget(): RenderTarget | null {
        return this.idRenderTarget;
    }

    // The color buffer of the last ID pass (front-most splat index per pixel,
    // RGBA8-encoded).
    get idTexture(): Texture | null {
        const rt = this.pickTarget;
        return rt ? rt.colorBuffer : null;
    }

    // Prepare for ID picking by rendering the specified splat
    prepareId(splat: Splat, mode: 'add' | 'remove' | 'set' | 'intersect') {
        // The CPU picker is used by the unified id path and by the X-Ray
        // "through all depths" footprint path on both backends.
        this.cpuPickSplat = splat;
        this.pickOpMode = mode;

        // unified（引擎 GPU 排序）通路：id pass 在 readIds / pickVisibleIds 里由
        // renderUnifiedIdPass 触发（引擎 pick 材质经补丁 17/18/19 写源行号、完整足迹和
        // state/op 过滤）。主线才在这里同步渲染 id pass。两条路都先记下目标 splat 和 op。
        if ((globalThis as any).__SPLATROOM_UNIFIED__ === true) {
            return;
        }

        const target = this.pickTarget;
        if (!target) {
            return;
        }

        const { splatLayer } = this.scene;

        // Hide non-selected elements
        const splats = this.scene.getElementsByType(ElementType.splat) as Splat[];
        splats.forEach((s) => {
            s.entity.enabled = s === splat;
        });

        try {
            // 'intersect' picks against the currently-selected set (same render as
            // 'remove') so unselected splats can't occlude selected ones and skew it.
            const pickOp = mode === 'intersect' ? 'remove' : mode;

            // Set picker uniforms
            this.device.scope.resolve('pickOp').setValue(['add', 'remove', 'set'].indexOf(pickOp));
            this.device.scope.resolve('pickMode').setValue(0);

            // Render ID picking pass
            const emptyMap = new Map();
            this.renderPass.blendState = BlendState.NOBLEND;
            this.renderPass.init(target);
            this.renderPass.setClearColor(idClearColor);
            this.renderPass.update(this.scene.camera.camera, this.scene.app.scene, [splatLayer], emptyMap, false);
            this.renderPass.render();
        } finally {
            // Re-enable all splats — even if the render pass throws, otherwise a
            // failed pick leaves every splat disabled and the viewport blank
            splats.forEach((s) => {
                s.entity.enabled = true;
            });
        }
    }

    // Read single splat ID at normalized screen position (after prepareId)
    async readId(x: number, y: number): Promise<number> {
        if ((globalThis as any).__SPLATROOM_UNIFIED__ === true) {
            const { width, height } = this.scene.targetSize;
            const ids = await this.readIds(x, y, 1 / Math.max(width, 1), 1 / Math.max(height, 1));
            return ids.length ? ids[0] : -1;
        }
        const rt = this.pickTarget;
        if (!rt) {
            return -1;
        }
        // For single pixel read, use a minimal normalized size
        const ids = await this.readIds(x, y, 1 / rt.width, 1 / rt.height);
        return ids[0];
    }

    /**
     * unified 通路的拾取：CPU 版"每像素最前表面"（实现与理由见 `src/splat/cpu-pick.ts`）。
     * 坐标口径与 GPU 那条路完全一致：入参是归一化 (0-1)、y 向下，返回行主序 id（背景 = 0xFFFFFFFF）。
     *
     * O(n) 循环优先在 **selection worker** 里跑（与框选共用常驻 x/y/z 槽位，20M 点上把这 ~1s
     * 从主线程拿走）；worker 不可用 / 超预算 / 出错时**原样退回主线程实现**——两边跑的是
     * 同一份 `cpu-pick.ts`，结果逐位相同。
     */
    private async readIdsCpu(x: number, y: number, width: number, height: number, footprint = false): Promise<{ ids: number[], cover: Uint32Array | null }> {
        const splat = this.cpuPickSplat;
        const data = splat?.splatData as any;
        if (!data) {
            return { ids: [], cover: null };
        }
        const { width: tw, height: th } = this.scene.targetSize;
        if (!(tw > 0 && th > 0)) {
            return { ids: [], cover: null };
        }
        const px = Math.max(0, Math.floor(x * tw));
        const py = Math.max(0, Math.floor(y * th));
        const pw = Math.max(1, Math.min(tw - px, Math.ceil((x + width) * tw) - px));
        const ph = Math.max(1, Math.min(th - py, Math.ceil((y + height) * th) - py));

        const camera = this.scene.camera;
        const state = data.getProp('state') as Uint8Array | null;
        const common: WorkerPickCommon = {
            showDeleted: !!splat.showDeleted,
            projection: camera.camera.projectionMatrix.data,
            view: camera.camera.viewMatrix.data,
            worldTransform: splat.entity.getWorldTransform().data,
            width: tw,
            height: th
        };

        const t0 = performance.now();
        let ids: Uint32Array | null = null;
        let cover: Uint32Array | null = null;
        // footprint（环模式框选）：先把 2σ 最大轴半径列惰性送到 worker；送不进去就自己算
        const radiusReady = footprint ? await preparePickRadius(splat) : false;
        if (pw <= 2 && ph <= 2) {
            // 单像素（`readId`）：走"半径内最近的候选里取最前"那条 —— 只按中心点写像素的话，
            // 点画面正中经常落在两个中心之间 ⇒ 返回背景（见 cpu-pick.ts 的说明）。
            if (state) {
                const r = await workerPickNearest(splat, common, state, px + 0.5, py + 0.5, 6);
                if (r) {
                    ids = new Uint32Array([r.id >= 0 ? r.id : 0xFFFFFFFF]);
                }
            }
        } else if (state && (!footprint || radiusReady)) {
            // ⚠️ footprint 但半径列没送进 worker（预算满/失败）时**不要**跑 worker 的普通拾取 ——
            // 那样会静默丢掉"覆盖档"，看起来就是"框选还是选不中大球"。直接落到下面的主线程回退，
            // 由它自己算半径（同一份 cpu-pick.ts，结果一致）。
            const r = await workerPickRect(splat, common, state, px, py, pw, ph, footprint);
            if (r) {
                ids = r.ids;
                cover = r.coverIds;
            }
        }
        if (!ids) {
            // 回退：worker 不可用/失败 —— 与原主线程实现完全一致
            const fallback = {
                numSplats: data.numSplats as number,
                x: data.getProp('x') as Float32Array,
                y: data.getProp('y') as Float32Array,
                z: data.getProp('z') as Float32Array,
                state,
                showDeleted: !!splat.showDeleted,
                projection: camera.camera.projectionMatrix.data,
                view: camera.camera.viewMatrix.data,
                worldTransform: splat.entity.getWorldTransform().data,
                width: tw,
                height: th
            };
            if (pw <= 2 && ph <= 2) {
                const pick = cpuPickNearest({ ...fallback, px: px + 0.5, py: py + 0.5, radius: 6 });
                ids = new Uint32Array([pick.id >= 0 ? pick.id : 0xFFFFFFFF]);
            } else {
                const r = cpuPickRect({
                    ...fallback,
                    px0: px,
                    py0: py,
                    pw,
                    ph,
                    footprint,
                    maxRadius: footprint ? this.maxRadiusColumn(splat) : null
                });
                ids = r.ids;
                cover = r.coverIds;
            }
        }
        this.lastCpuPickMs = performance.now() - t0;
        if (!footprint) {
            return { ids: Array.from(ids), cover: null };
        }
        // footprint：这里只交出**圆形预筛候选**（coverIds）。真正的选择集合由主线程的
        // selectVisibleCover 用**真椭圆**重算覆盖 + 可见性 —— 极扁高斯的"2σ 最大轴圆"能罩住
        // 半个屏幕，按圆判会把椭圆完全在框外的也算成覆盖（用户 2026-10-23 录屏：空白处框选，
        // 右下角的大高斯被选中）。
        const out = new Set<number>();
        if (cover && cover.length) {
            for (let i = 0; i < cover.length; i++) {
                out.add(cover[i]);
            }
        } else {
            // 极端回退：没有 cover 数据（worker 异常/半径缺失）时退回逐像素 id，至少不比老行为差
            for (let i = 0; i < ids.length; i++) {
                if (ids[i] !== 0xFFFFFFFF) {
                    out.add(ids[i]);
                }
            }
        }
        return { ids: Array.from(out), cover: cover };
    }

    /**
     * 主线程版的 2σ 最大轴世界半径列（只在 worker 送不进半径时用）。
     * 按 `scale_0` 列对象身份缓存：换数据 → 新列 → 失效重算（与 editor.ts 的 getMaxScales 同款）。
     */
    private radiusCache = new WeakMap<Float32Array, Float32Array>();
    private maxRadiusColumn(splat: Splat): Float32Array | null {
        const data = splat?.splatData as any;
        const s0 = data?.getProp?.('scale_0') as Float32Array | null;
        const s1 = data?.getProp?.('scale_1') as Float32Array | null;
        const s2 = data?.getProp?.('scale_2') as Float32Array | null;
        if (!s0 || !s1 || !s2) {
            return null;
        }
        const cached = this.radiusCache.get(s0);
        if (cached && cached.length === data.numSplats) {
            return cached;
        }
        const n = data.numSplats as number;
        const out = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            const a = s0[i], b = s1[i], c = s2[i];
            // 2√2σ × 三轴模长（√(σ₀²+σ₁²+σ₂²)）= 投影椭圆长轴的**精确上界**。
            // ⚠️ 不能用 2√2σ 最大轴：协方差特征值 λ1 可大于单轴 σ_max²（三轴在屏幕上投影叠加），
            // 极扁/斜向高斯的椭圆长轴会超过"最大轴圆"，候选预筛按圆判会漏掉它们（框选漏 56 的根因）。
            const ea = Math.exp(a), eb = Math.exp(b), ec = Math.exp(c);
            out[i] = 2 * Math.SQRT2 * Math.sqrt(ea * ea + eb * eb + ec * ec);
        }
        this.radiusCache.set(s0, out);
        return out;
    }


    async readIdsFootprint(x: number, y: number, width: number, height: number, region?: (px: number, py: number) => boolean): Promise<number[]> {
        if ((globalThis as any).__SPLATROOM_UNIFIED__ === true) {
            const r = await this.readIdsCpu(x, y, width, height, true);
            // 覆盖与可见性都用**真椭圆**在主线程定（见 selectVisibleCover 的说明）。
            // worker 的圆形预筛只当候选生成器：极扁高斯的"2σ 最大轴圆"能罩住半个屏幕，
            // 按圆判会把椭圆完全在框外的也收进来（用户 2026-10-23 录屏：空白处框选，
            // 右下角的大高斯被选中）。
            const cover = r.cover && r.cover.length ? Array.from(r.cover) : [];
            return this.selectVisibleCover(this.cpuPickSplat, cover, x, y, width, height, region);
        }
        // 主线（WebGL2）：GPU 拾取本来就把椭圆栅格化，直接去重即可
        const ids = await this.readIds(x, y, width, height);
        const out = new Set<number>();
        for (let i = 0; i < ids.length; i++) {
            if (ids[i] !== 0xFFFFFFFF) {
                out.add(ids[i]);
            }
        }
        return Array.from(out);
    }

    /**
     * Front-most ids from the CPU picker, bypassing the experimental unified
     * GPU id pass. Used by the centers + X-Ray-off (visible surface) mode,
     * where the front-most surface must be intersected with the center mask.
     */
    async pickRectCpu(x: number, y: number, width: number, height: number): Promise<number[]> {
        return (await this.readIdsCpu(x, y, width, height, false)).ids;
    }

    /**
     * X-Ray / all-depths footprint pick: every Gaussian whose projected 2σ
     * ellipse intersects the normalized rectangle (and optional alpha region),
     * without the per-pixel front-surface visibility test. This is the
     * footprint counterpart of the analytic "through all layers" center mask.
     *
     * Both backends use the CPU picker here: the GPU id pass can only report the
     * front-most id per pixel and cannot answer a through-depth footprint query.
     */
    async pickRectFootprintAll(x: number, y: number, width: number, height: number, region?: (px: number, py: number) => boolean): Promise<number[]> {
        const r = await this.readIdsCpu(x, y, width, height, true);
        const candidates = r.cover && r.cover.length ? Array.from(r.cover) : r.ids;
        return this.selectVisibleCover(this.cpuPickSplat, candidates, x, y, width, height, region, false);
    }

    /**
     * 环模式框选的最终裁决：**覆盖与可见性都按真椭圆**算（主线程，候选集合上）。
     *
     * 为什么不用 worker 的圆形结果：极扁高斯（本模型很多 rA=20px / rB=0.3px）的
     * "2σ 最大轴圆"能罩住半个屏幕 —— 用户 2026-10-23 录屏：在空白处框选，右下角一个
     * 大高斯被选中，就是它的圆盖住了框、而它的椭圆根本没到。
     *
     * 做法（候选几千~几万个，不是全量，主线程可承受）：
     *   1. 每候选把三条主轴（2σ 世界长度）投影成屏幕向量，得 2×2 协方差 C；
     *   2. 特征分解得长短半轴 rA/rB 与方向（次轴钳到 0.5px —— 视觉上就是 1px 宽的线段）；
     *   3. ≤48×48 粗 z-buffer：按**椭圆**把候选深度铺进格子取 min；
     *   4. 保留"在某一格里就是最近（±2%）"的候选 ⇒ 不穿透。
     * 没有 rot/scale 列的异常数据：无从做椭圆，退回圆形候选（老行为）。
     */
    private selectVisibleCover(
        splat: Splat | null,
        candidates: number[],
        x: number,
        y: number,
        width: number,
        height: number,
        region?: (px: number, py: number) => boolean,
        visibleOnly = true
    ): number[] {
        if (!splat || !candidates.length) {
            return [];
        }
        const data = splat.splatData as any;
        const n = data?.numSplats ?? 0;
        const xs = data?.getProp?.('x') as Float32Array | null;
        const ys = data?.getProp?.('y') as Float32Array | null;
        const zs = data?.getProp?.('z') as Float32Array | null;
        const r0 = data?.getProp?.('rot_0') as Float32Array | null;
        const r1 = data?.getProp?.('rot_1') as Float32Array | null;
        const r2 = data?.getProp?.('rot_2') as Float32Array | null;
        const r3 = data?.getProp?.('rot_3') as Float32Array | null;
        const s0 = data?.getProp?.('scale_0') as Float32Array | null;
        const s1 = data?.getProp?.('scale_1') as Float32Array | null;
        const s2 = data?.getProp?.('scale_2') as Float32Array | null;
        // ⚠️ opacity 列是 pre-sigmoid logit：minContribution 剔除（渲染不画 ⇒ 拾取不认）需要它
        const op = data?.getProp?.('opacity') as Float32Array | null;
        if (!xs || !ys || !zs) {
            return [];
        }
        const hasCov = !!(r0 && r1 && r2 && r3 && s0 && s1 && s2);
        if (!hasCov) {
            // 异常数据：没有形状信息，退回"圆形候选"（老行为）
            return candidates;
        }
        const camera = this.scene.camera;
        const { width: tw, height: th } = this.scene.targetSize;
        if (!(tw > 0 && th > 0)) {
            return [];
        }
        const p = camera.camera.projectionMatrix.data;
        const v = camera.camera.viewMatrix.data;
        const w = splat.entity.getWorldTransform().data;
        const m = new Array(16).fill(0);
        for (let c2 = 0; c2 < 4; c2++) {
            for (let r = 0; r < 4; r++) {
                let acc = 0;
                for (let k = 0; k < 4; k++) {
                    acc += p[k * 4 + r] * v[c2 * 4 + k];
                }
                m[c2 * 4 + r] = acc;
            }
        }
        // modelView = view × world：引擎渲染高斯用它，椭圆判定必须同源。
        // ⚠️ 2026-10-25（用户真实模型绕 X 转 90° 后"空白框选选中远处高斯"）：之前直接传
        // 世界系 viewMatrix，**实体旋转被完全忽略**，细长雾高斯的椭圆朝向/形状全错。
        const mv = new Array(16).fill(0);
        for (let c2 = 0; c2 < 4; c2++) {
            for (let r = 0; r < 4; r++) {
                let acc = 0;
                for (let k = 0; k < 4; k++) {
                    acc += v[k * 4 + r] * w[c2 * 4 + k];
                }
                mv[c2 * 4 + r] = acc;
            }
        }
        const px0 = Math.max(0, Math.floor(x * tw));
        const py0 = Math.max(0, Math.floor(y * th));
        const px1 = Math.min(tw, Math.ceil((x + width) * tw));
        const py1 = Math.min(th, Math.ceil((y + height) * th));
        if (!(px1 > px0 && py1 > py0)) {
            return [];
        }
        const near = (camera as any).near as number;
        const CELL = Math.max(2, Math.ceil(Math.max(px1 - px0, py1 - py0) / 48));
        const gw = Math.max(1, Math.ceil((px1 - px0) / CELL));
        const gh = Math.max(1, Math.ceil((py1 - py0) / CELL));
        const cellMin = new Float64Array(gw * gh).fill(Infinity);
        const m2 = candidates.length;
        const geo = new Float64Array(m2 * 8);   // sx, sy, ax, ay, bx, by, rA, rB
        const gBbox = new Int32Array(m2 * 4);   // gx0, gx1, gy0, gy1
        const depth = new Float64Array(m2);
        const covers = new Uint8Array(m2);
        const project = (wx2: number, wy2: number, wz2: number, out: number[]) => {
            const cw = m[3] * wx2 + m[7] * wy2 + m[11] * wz2 + m[15];
            if (!(cw > near)) {
                return false;
            }
            out[0] = ((m[0] * wx2 + m[4] * wy2 + m[8] * wz2 + m[12]) / cw * 0.5 + 0.5) * tw;
            out[1] = (1 - ((m[1] * wx2 + m[5] * wy2 + m[9] * wz2 + m[13]) / cw * 0.5 + 0.5)) * th;
            return true;
        };
        const center = [0, 0];
        const probe = [0, 0];
        // ===== 前表面深度口径（2026-10-26 用户要求："框内只选取靠近摄像机的所有被框选的高斯球"）=====
        // z-buffer 的深度键从"高斯中心深度"改成"**该候选中心像素处的前表面深度**"
        // （射线 × 2σ 椭球面求交，见 splat-front-depth.ts）。眼睛看到的是最前面的表面，
        // 不是中心 —— 对沿视线延伸的大高斯两者差很远，用中心排会穿透/选错层。
        const wInv = new Float64Array(9);
        // ⚠️ worldTransform 是列主序（data[c*4+r] = M[r][c]）⇒ 左上 3×3 按行主序取：
        //    第 r 行 = (data[r], data[4+r], data[8+r])。取 data[0..8] 会把行列搞反，
        //    实体带缩放时前表面深度算错 ⇒ 选错层。
        if (!invert3x3([w[0], w[4], w[8], w[1], w[5], w[9], w[2], w[6], w[10]], wInv)) {
            wInv.set([1, 0, 0, 0, 1, 0, 0, 0, 1]);
        }
        const camPos = (camera as any).mainCamera?.getPosition ?
            (camera as any).mainCamera.getPosition() :
            (camera as any).camera?.entity?.getPosition?.();
        const rayDir = new Float64Array(3);
        // Through-depth footprint: a rectangle uses an exact ellipse/rect test;
        // an arbitrary alpha/lasso region is rasterized to per-row runs and tested
        // exactly against the ellipse (SuperSplat's footprintIntersect semantics).
        const exactRect = !visibleOnly && !region;
        const exactMaskRows = (!visibleOnly && !exactRect && region) ?
            buildRegionRuns(region, px0, py0, px1 - px0, py1 - py0) : null;
        const rectX0 = px0 + 0.5;
        const rectY0 = py0 + 0.5;
        const rectX1 = px1 - 0.5;
        const rectY1 = py1 - 0.5;
        let kept = 0;
        for (let ci = 0; ci < m2; ci++) {
            const id = candidates[ci];
            if (!(id >= 0 && id < n)) {
                continue;
            }
            const lx = xs[id], ly = ys[id], lz = zs[id];
            const wx = w[0] * lx + w[4] * ly + w[8] * lz + w[12];
            const wy = w[1] * lx + w[5] * ly + w[9] * lz + w[13];
            const wz = w[2] * lx + w[6] * ly + w[10] * lz + w[14];
            if (!project(wx, wy, wz, center)) {
                continue;
            }
            // 贴脸退化高斯排除（与 ellipsePickAll 同口径）：cw 贴着 near 的采集垃圾，
            // 投影数值发散、GPU 端也被 clip 成碎片，CPU 无法复刻其可见区域
            const cwC = m[3] * wx + m[7] * wy + m[11] * wz + m[15];
            if (cwC < Math.max(near, 0.01) * 5) {
                continue;
            }
            // 罩屏幕布排除（2026-10-24 用户录屏"点天空选中黑雾"的根治）：中心远离视口
            // 超过 1.2 倍对角线（合法盖框大球中心屏外 ≤1 倍视口，不受影响）、而投影椭圆罩屏几十倍的高斯，是采集时糊在相机位置的垃圾层
            // （黑天空/雾幕）—— 它们不是视觉实体，渲染 pick pass 里也统治一切。合法的
            // "盖住框的大球"（语义 A）中心屏外通常在 1 倍视口内，不受影响。
            const diag3 = 1.2 * Math.hypot(tw, th);
            if (center[0] < -diag3 || center[0] > tw + diag3 || center[1] < -diag3 || center[1] > th + diag3) {
                continue;
            }
            // ===== 2D 投影椭圆（**逐字复刻引擎雅可比法**，与 ellipsePickAll 同一实现）=====
            // ⚠️ 2026-10-25：旧"3 主轴端点投影"对深度方向延伸的大高斯发散（CPU 椭圆远大于渲染环，
            // 框选天空黑区却命中完全不相交的大雾高斯 —— 用户录屏）。必须与渲染逐字同源。
            const ell = computeSplatEllipse2D(
                mv, p[0], tw, th,
                r0[id], r1[id], r2[id], r3[id],
                s0[id], s1[id], s2[id],
                lx, ly, lz,   // ⚠️ 实体**局部**坐标（mv 已含实体变换）
                op ? 1 / (1 + Math.exp(-op[id])) : null
            );
            if (!ell.ok) {
                continue;
            }
            const ax1 = ell.dirX;
            const ay1 = ell.dirY;
            const bx1 = ell.dirY;
            const by1 = -ell.dirX;
            const rA = ell.rA;
            const rB = ell.rB;
            if (exactRect) {
                if (ellipseRectHit(
                    center[0], center[1], ax1, ay1, bx1, by1, rA, rB,
                    rectX0, rectY0, rectX1, rectY1
                )) {
                    covers[ci] = 1;
                }
                continue;
            }
            if (exactMaskRows) {
                if (ellipseRowRunsHit(
                    center[0], center[1], ax1, ay1, bx1, by1, rA, rB,
                    px0, py0, px1 - px0, py1 - py0, exactMaskRows
                )) {
                    covers[ci] = 1;
                }
                continue;
            }
            const o = ci * 8;
            geo[o] = center[0];
            geo[o + 1] = center[1];
            geo[o + 2] = ax1;
            geo[o + 3] = ay1;
            geo[o + 4] = bx1;
            geo[o + 5] = by1;
            geo[o + 6] = rA;
            geo[o + 7] = rB;
            depth[ci] = (m[3] * wx + m[7] * wy + m[11] * wz + m[15]);
            {
                // 前表面深度（取代上面的中心深度作为 z-buffer 键）
                const sg0 = Math.exp(s0[id]), sg1 = Math.exp(s1[id]), sg2 = Math.exp(s2[id]);
                pixelRayDirection(v, p[0], tw, th, center[0], center[1], rayDir);
                const dzRate = viewDepthRate(v, rayDir[0], rayDir[1], rayDir[2]);
                const tFront = splatFrontDistance(
                    rayDir[0], rayDir[1], rayDir[2],
                    camPos.x - wx, camPos.y - wy, camPos.z - wz,
                    wInv,
                    r0[id], r1[id], r2[id], r3[id],
                    1 / sg0, 1 / sg1, 1 / sg2
                );
                if (tFront >= 0) {
                    depth[ci] += tFront * dzRate;
                }
            }
            const halfW = Math.abs(ax1) * rA + Math.abs(bx1) * rB;
            const halfH = Math.abs(ay1) * rA + Math.abs(by1) * rB;
            gBbox[ci * 4] = Math.max(0, Math.floor((center[0] - halfW - px0) / CELL));
            gBbox[ci * 4 + 1] = Math.min(gw - 1, Math.floor((center[0] + halfW - px0) / CELL));
            gBbox[ci * 4 + 2] = Math.max(0, Math.floor((center[1] - halfH - py0) / CELL));
            gBbox[ci * 4 + 3] = Math.min(gh - 1, Math.floor((center[1] + halfH - py0) / CELL));
            // 铺：整个 2σ 椭圆（nrm ≤ 1）参与 z-buffer 取 min —— 前表面语义（2026-10-25 用户：
            // "最近的高斯环边界内框选必选，不穿透"）。被更近高斯挡住的（深度更大）自动被 min 压掉。
            for (let gy = gBbox[ci * 4 + 2]; gy <= gBbox[ci * 4 + 3]; gy++) {
                const row = gy * gw;
                for (let gx = gBbox[ci * 4]; gx <= gBbox[ci * 4 + 1]; gx++) {
                    const gcx = (gx + 0.5) * CELL + px0;
                    const gcy = (gy + 0.5) * CELL + py0;
                    if (region && !region(gcx, gcy)) {
                        continue;
                    }
                    const dx = gcx - center[0];
                    const dy = gcy - center[1];
                    const u = (dx * ax1 + dy * ay1) / rA;
                    const vv = (dx * bx1 + dy * by1) / rB;
                    const n2 = u * u + vv * vv;
                    if (n2 > 1) {
                        continue;
                    }
                    covers[ci] = 1;
                    const kk = row + gx;
                    if (depth[ci] < cellMin[kk]) {
                        cellMin[kk] = depth[ci];
                    }
                }
            }
            kept++;
        }
        // 选：前表面语义 —— 该高斯的 2σ 椭圆内存在一个格子，它在该格是**深度最前**
        // （d ≤ cellMin×1.02，2% 容差吸收同格内深度接近的高斯），即"眼睛看到的最靠前"，不穿透。
        const keep: number[] = [];
        if (!visibleOnly) {
            for (let ci = 0; ci < m2; ci++) {
                if (covers[ci]) {
                    keep.push(candidates[ci]);
                }
            }
            return keep;
        }
        for (let ci = 0; ci < m2; ci++) {
            const o = ci * 8;
            const sx = geo[o], sy = geo[o + 1];
            const ax1 = geo[o + 2], ay1 = geo[o + 3], bx1 = geo[o + 4], by1 = geo[o + 5];
            const rA = geo[o + 6], rB = geo[o + 7];
            const d = depth[ci];
            let visible = false;
            for (let gy = gBbox[ci * 4 + 2]; gy <= gBbox[ci * 4 + 3] && !visible; gy++) {
                const row = gy * gw;
                for (let gx = gBbox[ci * 4]; gx <= gBbox[ci * 4 + 1]; gx++) {
                    const gcx = (gx + 0.5) * CELL + px0;
                    const gcy = (gy + 0.5) * CELL + py0;
                    if (region && !region(gcx, gcy)) {
                        continue;
                    }
                    const dx = gcx - sx;
                    const dy = gcy - sy;
                    const u = (dx * ax1 + dy * ay1) / rA;
                    const vv = (dx * bx1 + dy * by1) / rB;
                    const n2 = u * u + vv * vv;
                    if (n2 <= 1 && d <= cellMin[row + gx] * 1.02) {
                        visible = true;
                        break;
                    }
                }
            }
            if (visible) {
                keep.push(candidates[ci]);
            }
        }
        void kept;
        return keep;
    }

    /**
     * unified 通路的深度 pass：CPU 版"每像素前表面归一化深度"。
     *
     * 语义与 GPU 那条对齐（`decodeDepth`：R = Σ depth·α、A = 透射率，结果 = R / (1 - A)；
     * 归一化是 `(linear - near) / (far - near)`，见 `uSplatCameraParams`）。做法与读 id 一样：
     * 只算**这些点并集包围盒**那一小块（GPU 那条也是并集读取），然后按点取样。
     *
     * O(n) 循环同样优先在 selection worker 里跑（opacity 列惰性同步一次）；失败退回主线程原实现。
     */
    private async readDepthsCpu(points: { x: number, y: number }[]): Promise<(number | null)[]> {
        const splat = this.cpuPickSplat;
        const data = splat?.splatData as any;
        const { width: tw, height: th } = this.scene.targetSize;
        const result: (number | null)[] = new Array(points.length).fill(null);
        if (!data || !(tw > 0 && th > 0) || points.length === 0) {
            return result;
        }

        // 归一化 -> 像素（y 向下，与 GPU 那条一致），并求并集包围盒
        const pxs = new Int32Array(points.length);
        const pys = new Int32Array(points.length);
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        const valid: number[] = [];
        for (let i = 0; i < points.length; i++) {
            const { x, y } = points[i];
            if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
                continue;
            }
            const px = Math.min(Math.floor(x * tw), tw - 1);
            const py = Math.min(Math.floor(y * th), th - 1);
            pxs[i] = px;
            pys[i] = py;
            valid.push(i);
            minX = Math.min(minX, px);
            maxX = Math.max(maxX, px);
            minY = Math.min(minY, py);
            maxY = Math.max(maxY, py);
        }
        if (valid.length === 0) {
            return result;
        }

        const px0 = minX;
        const py0 = minY;
        const pw = Math.max(1, maxX - minX + 1);
        const ph = Math.max(1, maxY - minY + 1);
        const camera = this.scene.camera;
        const state = data.getProp('state') as Uint8Array | null;
        const t0 = performance.now();

        if (state) {
            const depths = await workerPickDepths(splat, {
                showDeleted: !!splat.showDeleted,
                projection: camera.camera.projectionMatrix.data,
                view: camera.camera.viewMatrix.data,
                worldTransform: splat.entity.getWorldTransform().data,
                near: (camera as any).near,
                far: (camera as any).far,
                width: tw,
                height: th
            }, state, pxs, pys, Int32Array.from(valid), px0, py0, pw, ph);
            if (depths) {
                this.lastCpuPickMs = performance.now() - t0;
                for (let k = 0; k < valid.length; k++) {
                    const v = depths[k];
                    result[valid[k]] = Number.isFinite(v) ? v : null;
                }
                return result;
            }
        }

        // 回退：worker 不可用/失败 —— 与原主线程实现完全一致
        const out = cpuPickRect({
            numSplats: data.numSplats as number,
            x: data.getProp('x') as Float32Array,
            y: data.getProp('y') as Float32Array,
            z: data.getProp('z') as Float32Array,
            state,
            showDeleted: !!splat.showDeleted,
            projection: camera.camera.projectionMatrix.data,
            view: camera.camera.viewMatrix.data,
            worldTransform: splat.entity.getWorldTransform().data,
            // 深度通道：需要 alpha 与裁剪面
            opacity: data.getProp('opacity') as Float32Array,
            activated: !!data.activated,
            near: (camera as any).near,
            far: (camera as any).far,
            width: tw,
            height: th,
            px0,
            py0,
            pw,
            ph
        });
        this.lastCpuPickMs = performance.now() - t0;
        // 中心点覆盖为空时退回"半径内最近的候选"（否则任意采样点经常全落空 —— 实测三个采样点
        // 都是 null，球刷/深度带会以为这一片没有表面）。
        const nearestParams = {
            numSplats: data.numSplats as number,
            x: data.getProp('x') as Float32Array,
            y: data.getProp('y') as Float32Array,
            z: data.getProp('z') as Float32Array,
            state,
            showDeleted: !!splat.showDeleted,
            projection: camera.camera.projectionMatrix.data,
            view: camera.camera.viewMatrix.data,
            worldTransform: splat.entity.getWorldTransform().data,
            near: (camera as any).near,
            far: (camera as any).far,
            width: tw,
            height: th
        };
        for (const i of valid) {
            const v = out.normalizedDepth[(pys[i] - py0) * pw + (pxs[i] - px0)];
            if (Number.isFinite(v)) {
                result[i] = v;
                continue;
            }
            const nearest = cpuPickNearest({ ...nearestParams, px: pxs[i] + 0.5, py: pys[i] + 0.5, radius: 6 });
            result[i] = Number.isFinite(nearest.depth) ? nearest.depth : null;
        }
        return result;
    }

    // Read rectangle of splat IDs using normalized coordinates (0-1 range) (after prepareId)
    /**
     * unified 通路的 **GPU id 拾取**（SuperSplat 同款：渲染一遍 id 缓冲再按像素读回）。
     *
     * 引擎侧三处补丁让这条路径真正可用（scripts/apply-patches.js）：
     *   17. copyToWorkbuffer 把 **源行号** 写进 pcId（原先写 placementId，所有高斯同 id）；
     *   18. id pick 用完整足迹，不按 alphaClip 收缩/丢弃（与环的 A≤1 边缘一致）；
     *   19. 引擎 pick 材质读取 SplatRoom state 贴图和 pickOp，隐藏/锁定/未选中的行
     *       在绘制前就被 discard（add/remove/set 过滤与主线一致）。
     * 之后引擎的 SHADER_PICK 用 `_pickMaterial` 的 vPickId 把行号写进专用 id target。
     * SuperSplat 也用同一套 GPU 光栅化/可见性，因此命中与画面逐像素一致。
     */
    private unifiedGpuIdReady = false;
    private unifiedGpuIdSplat: Splat | null = null;
    /** GPU id 路线（shader/读回/初始化）失败后永久退回 CPU，避免每次点选都重建 work buffer。 */
    private unifiedGpuIdDisabled = false;

    /** 渲染引擎的 id pass（引擎 pick 材质经补丁 17/18/19 写源行号）。 */
    private renderUnifiedIdPass(splat: Splat): boolean {
        const target = this.pickTarget;
        if (!target) {
            return false;
        }
        const splats = this.scene.getElementsByType(ElementType.splat) as Splat[];
        splats.forEach((s) => {
            s.entity.enabled = (s === splat);
        });
        // 引擎 id pass 不知道 SplatRoom 的逐点状态；把当前 splat 的状态贴图交给引擎补丁
        // 19（RenderPassPicker → SR_STATE_PICK）。隐藏（locked）与未显示的 deleted 行
        // 在 pick 里直接丢弃，不参与遮挡。showDeleted 打开时 deleted 行仍可被拾取，
        // 与 SplatRoom 的现有选择语义一致。
        const prevPickState = (globalThis as any).__SPLATROOM_PICK_STATE__;
        const stateTexture = (splat as any).stateTexture;
        const pickOp = this.pickOpMode === 'add' ? 0 : this.pickOpMode === 'remove' || this.pickOpMode === 'intersect' ? 1 : 2;
        (globalThis as any).__SPLATROOM_PICK_STATE__ = stateTexture ? {
            texture: stateTexture,
            width: stateTexture.width || 1,
            skipMask: 2 | (splat.showDeleted ? 0 : 4),
            pickOp
        } : null;
        // 引擎的 pick 投影默认用 scene.gsplat.alphaClip（0.3）剔除峰值 alpha 不够的高斯，
        // 但正常前向（包括环模式）的可见性阈值是 alphaClipForward（1/255）。环模式下那些
        // 半透明高斯的环仍然显示，却会在 id pass 的投影阶段被整颗剔掉 ⇒ 点击近处的淡高斯
        // （尤其雾环）会穿透到更远的不透明高斯，看起来像“无法命中近处的高斯”。
        // 拾取这一遍临时改用与前向相同的阈值；它只影响 id pass 的投影，结束后立即恢复。
        const engineGsplat = (this.scene.app as any)?.scene?.gsplat;
        const prevPickAlphaClip = engineGsplat?.alphaClip;
        const forwardAlphaClip = Number(engineGsplat?.alphaClipForward);
        const pickAlphaClip = Number.isFinite(forwardAlphaClip) ? Math.max(1 / 255, forwardAlphaClip) : 1 / 255;
        try {
            if (engineGsplat) {
                engineGsplat.alphaClip = pickAlphaClip;
            }
            // 保留这个开关：如果有路径回落到我们的 unified 材质，srPickMode=1 会写行号；
            // 常态的引擎 pick 材质通过 pcId/补丁 17 得到同一行号。
            const mat = (globalThis as any).__SPLATROOM_UNIFIED_MATERIAL__ as any;
            const prev = mat?.getParameter?.('srPickMode')?.data;
            if (mat?.setParameter) {
                mat.setParameter('srPickMode', 1);
            }
            this.device.scope.resolve('pickOp').setValue(pickOp);
            this.device.scope.resolve('pickMode').setValue(0);
            this.renderPass.blendState = BlendState.NOBLEND;
            this.renderPass.init(target);
            this.renderPass.setClearColor(idClearColor);
            this.renderPass.update(this.scene.camera.camera, this.scene.app.scene, [this.scene.splatLayer], new Map(), false);
            this.renderPass.render();
            if (mat?.setParameter) {
                mat.setParameter('srPickMode', prev ?? 0);
            }
            return true;
        } catch (e) {
            console.warn('[Picker] unified GPU id pass 失败：', e);
            return false;
        } finally {
            if (engineGsplat && prevPickAlphaClip !== undefined) {
                engineGsplat.alphaClip = prevPickAlphaClip;
            }
            (globalThis as any).__SPLATROOM_PICK_STATE__ = prevPickState;
            splats.forEach((s) => {
                s.entity.enabled = true;
            });
        }
    }

    /** unified 通路读 id 缓冲（RGBA8，每像素 = 一个高斯行号）。 */
    private async readIdsUnifiedGpu(x: number, y: number, width: number, height: number): Promise<number[] | null> {
        const rect = this.idPixelRect(x, y, width, height);
        if (!rect) {
            return null;
        }
        return await this.readUnifiedGpuPixels(rect.px, rect.py, rect.pw, rect.ph);
    }

    /**
     * 把归一化矩形换算成 id pass 上的实际像素矩形。`pickVisibleIds` 与读回共用同一份换算，
     * 这样逐像素过滤区域时，数组下标和屏幕像素坐标不会错位。
     */
    private idPixelRect(x: number, y: number, width: number, height: number) {
        const rt = this.pickTarget;
        if (!rt) {
            return null;
        }
        const px = Math.max(0, Math.floor(x * rt.width));
        const py = Math.max(0, Math.floor(y * rt.height));
        if (px >= rt.width || py >= rt.height) {
            return null;
        }
        const pw = Math.max(1, Math.min(rt.width - px, Math.ceil((x + width) * rt.width) - px));
        const ph = Math.max(1, Math.min(rt.height - py, Math.ceil((y + height) * rt.height) - py));
        if (pw <= 0 || ph <= 0) {
            return null;
        }
        return { px, py, pw, ph };
    }

    /** Read the unified GPU id buffer for an explicit pixel rectangle. */
    private async readUnifiedGpuPixels(px: number, py: number, pw: number, ph: number): Promise<number[] | null> {
        const splat = this.cpuPickSplat;
        if (!splat || this.unifiedGpuIdDisabled) {
            return null;
        }
        // ① 前置条件（enableIds + 资源 pcId 流 + work buffer 重建）
        if (!this.unifiedGpuIdReady || this.unifiedGpuIdSplat !== splat) {
            const sceneAny = this.scene as any;
            if (!enableUnifiedGpuIdPicking(sceneAny, splat)) {
                this.unifiedGpuIdDisabled = true;
                return null;
            }
            // 引擎下一帧才重建 work buffer ⇒ 等两帧
            await new Promise<void>((resolve) => {
                requestAnimationFrame(() => {
                    requestAnimationFrame(() => resolve());
                });
            });
            this.unifiedGpuIdReady = true;
            this.unifiedGpuIdSplat = splat;
        }
        // ② 渲染 id pass
        if (!this.renderUnifiedIdPass(splat)) {
            this.unifiedGpuIdDisabled = true;
            return null;
        }
        // ③ 读回并校验：**全是 0（含没有背景 0xffffffff）= 这一遍根本没画**
        //    （shader/管线失败或 pick pass 没有初始化）。此时永久退回 CPU，别每次点选都重建。
        const rt = this.pickTarget;
        if (!rt) {
            return null;
        }
        const x0 = Math.max(0, Math.min(rt.width, Math.floor(px)));
        const y0 = Math.max(0, Math.min(rt.height, Math.floor(py)));
        const x1 = Math.max(x0, Math.min(rt.width, Math.ceil(px + pw)));
        const y1 = Math.max(y0, Math.min(rt.height, Math.ceil(py + ph)));
        const rw = x1 - x0;
        const rh = y1 - y0;
        if (rw <= 0 || rh <= 0) {
            return [];
        }
        const texY = this.device.isWebGL2 ? rt.height - y0 - rh : y0;
        let pixels: Uint8Array | Uint32Array | Float32Array | Uint16Array;
        try {
            pixels = await rt.colorBuffer.read(x0, texY, rw, rh, { renderTarget: rt, immediate: true });
        } catch (e) {
            this.unifiedGpuIdDisabled = true;
            return null;
        }
        const out: number[] = [];
        let anyNonZero = false;
        const reverseRows = this.device.isWebGL2 && rh > 1;
        for (let yy = 0; yy < rh; yy++) {
            const srcY = reverseRows ? rh - 1 - yy : yy;
            for (let xx = 0; xx < rw; xx++) {
                const i = (srcY * rw + xx) * 4;
                // Engine `encodePickOutput` packs as R=byte2, G=byte1, B=byte0, A=byte3
                // (see playcanvas wgsl/chunks/common/frag/pick). The main-line shader
                // writes the little-endian order instead, so this unified path needs
                // its own decode.
                const id = ((pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2] | (pixels[i + 3] << 24)) >>> 0;
                if (id !== 0) {
                    anyNonZero = true;
                }
                out.push(id);
            }
        }
        if (!anyNonZero) {
            this.unifiedGpuIdDisabled = true;
            return null;
        }
        return out;
    }

    /** Main-line (WebGL2 / non-unified) id pass read for an explicit pixel rectangle. */
    private async readMainlineGpuPixels(px: number, py: number, pw: number, ph: number): Promise<number[] | null> {
        const rt = this.pickTarget;
        if (!rt) {
            return null;
        }
        const x0 = Math.max(0, Math.min(rt.width, Math.floor(px)));
        const y0 = Math.max(0, Math.min(rt.height, Math.floor(py)));
        const x1 = Math.max(x0, Math.min(rt.width, Math.ceil(px + pw)));
        const y1 = Math.max(y0, Math.min(rt.height, Math.ceil(py + ph)));
        const rw = x1 - x0;
        const rh = y1 - y0;
        if (rw <= 0 || rh <= 0) {
            return [];
        }
        const texY = this.device.isWebGL2 ? rt.height - y0 - rh : y0;
        try {
            const pixels = await rt.colorBuffer.read(x0, texY, rw, rh, {
                renderTarget: rt,
                immediate: true
            });
            const out: number[] = [];
            // WebGL readPixels returns rows bottom-up. The pick target's y coordinate is
            // already flipped above, so re-order the rows to the same top-down convention
            // the rest of the picker uses (region filters, lasso masks, etc.).
            const reverseRows = this.device.isWebGL2 && rh > 1;
            for (let yy = 0; yy < rh; yy++) {
                const srcY = reverseRows ? rh - 1 - yy : yy;
                const base = srcY * rw * 4;
                for (let xx = 0; xx < rw; xx++) {
                    const i = base + xx * 4;
                    out.push(
                        (pixels[i] |
                        (pixels[i + 1] << 8) |
                        (pixels[i + 2] << 16) |
                        (pixels[i + 3] << 24)) >>> 0
                    );
                }
            }
            return out;
        } catch {
            return null;
        }
    }

    /** GPU id buffer for a pixel rectangle; null = GPU path unavailable (caller falls back). */
    private async readGpuIdPixels(px: number, py: number, pw: number, ph: number): Promise<number[] | null> {
        if ((globalThis as any).__SPLATROOM_UNIFIED__ === true) {
            return await this.readUnifiedGpuPixels(px, py, pw, ph);
        }
        return await this.readMainlineGpuPixels(px, py, pw, ph);
    }

    /**
     * SuperSplat-style visible-surface pick: read the id buffer over a normalized
     * screen region, optionally filtered by a per-pixel region test, and return
     * the unique front-most splat rows. `null` means the GPU id path is unavailable
     * and the caller should use the legacy CPU approximation.
     *
     * This is what "X-Ray off" selection must use in BOTH Centers and Rings mode:
     * the id buffer is the same rasterization/visibility the frame itself used, so
     * the picked Gaussians are exactly the visible ones under the gesture.
     */
    async pickVisibleIds(
        x: number,
        y: number,
        width: number,
        height: number,
        region?: (px: number, py: number) => boolean
    ): Promise<number[] | null> {
        const rect = this.idPixelRect(x, y, width, height);
        if (!rect) {
            return null;
        }
        const ids = await this.readGpuIdPixels(rect.px, rect.py, rect.pw, rect.ph);
        if (!ids) {
            return null;
        }
        const numSplats = this.cpuPickSplat?.splatData?.numSplats ?? 0;
        const set = new Set<number>();
        for (let yy = 0; yy < rect.ph; yy++) {
            const row = yy * rect.pw;
            for (let xx = 0; xx < rect.pw; xx++) {
                const id = ids[row + xx];
                if (id === 0xFFFFFFFF || id < 0 || id >= numSplats) {
                    continue;
                }
                if (region && !region(rect.px + xx + 0.5, rect.py + yy + 0.5)) {
                    continue;
                }
                set.add(id);
            }
        }
        return Array.from(set);
    }

    /** Front-most visible id at one render-target pixel (SuperSplat surface click). */
    async pickVisibleIdAtPixel(px: number, py: number): Promise<number | null> {
        const rt = this.pickTarget;
        if (!rt) {
            return null;
        }
        const x = Math.max(0, Math.min(rt.width - 1, Math.floor(px)));
        const y = Math.max(0, Math.min(rt.height - 1, Math.floor(py)));
        const ids = await this.readGpuIdPixels(x, y, 1, 1);
        if (!ids) {
            return null;
        }
        const id = ids[0];
        const numSplats = this.cpuPickSplat?.splatData?.numSplats ?? 0;
        if (id === 0xFFFFFFFF || id < 0 || id >= numSplats) {
            return -1;
        }
        return id;
    }

    async readIds(x: number, y: number, width: number, height: number): Promise<number[]> {
        // unified 通路：优先走 **GPU id 拾取**（SuperSplat 3.3.0 同款），失败才退回 CPU。
        if ((globalThis as any).__SPLATROOM_UNIFIED__ === true) {
            const gpu = await this.readIdsUnifiedGpu(x, y, width, height);
            if (gpu) {
                return gpu;
            }
            return (await this.readIdsCpu(x, y, width, height)).ids;
        }
        const rect = this.idPixelRect(x, y, width, height);
        if (!rect) {
            return [];
        }
        const result = await this.readMainlineGpuPixels(rect.px, rect.py, rect.pw, rect.ph);
        return result ?? [];
    }

    // Prepare for depth picking by rendering the specified splat
    prepareDepth(splat: Splat) {
        // unified 通路：与 id 拾取同样走 CPU（引擎那条路给不出逐高斯结果，见 cpu-pick.ts 文件头）。
        // 这里只记下元素，真正的计算在 readDepths 里。
        if ((globalThis as any).__SPLATROOM_UNIFIED__ === true) {
            this.cpuPickSplat = splat;
            return;
        }
        if (!this.depthRenderTarget) {
            return;
        }

        const { scene } = this;
        const { app, camera, splatLayer } = scene;
        const emptyMap = new Map();

        // Hide non-selected elements
        const splats = scene.getElementsByType(ElementType.splat) as Splat[];
        splats.forEach((s) => {
            s.entity.enabled = s === splat;
        });

        try {
            // Set depth estimation mode uniform
            this.device.scope.resolve('pickOp').setValue(2); // 'set' mode - don't skip any visible splats
            this.device.scope.resolve('pickMode').setValue(1);

            // Render scene with depth pass
            this.renderPass.blendState = this.depthBlendState;
            this.renderPass.init(this.depthRenderTarget);
            this.renderPass.setClearColor(depthClearColor);
            this.renderPass.update(camera.camera, app.scene, [splatLayer], emptyMap, false);
            this.renderPass.render();
        } finally {
            // Re-enable all splats — even if the render pass throws, otherwise a
            // failed depth pick leaves every splat disabled and the viewport blank
            splats.forEach((s) => {
                s.entity.enabled = true;
            });
        }
    }

    // Read normalized depth (0-1) at normalized screen position (0-1 range) (after prepareDepth)
    async readDepth(x: number, y: number): Promise<number | null> {
        if (!this.depthRenderTarget) {
            return null;
        }

        const rt = this.depthRenderTarget;
        const colorBuffer = rt.colorBuffer;

        // Convert normalized coordinates to render target pixels
        const px = Math.floor(x * rt.width);
        const py = Math.floor(y * rt.height);

        // Flip Y for texture read on WebGL (texture origin is bottom-left)
        const texY = this.device.isWebGL2 ? rt.height - py - 1 : py;

        // Read the pixel using Texture.read() which handles RGBA16F format
        const pixels = await colorBuffer.read(px, texY, 1, 1, { renderTarget: rt, immediate: true });

        return this.decodeDepth(pixels, 0);
    }

    // Read normalized depth at many scattered screen positions (0-1 range, y
    // down) after a single prepareDepth.
    //
    // Every read is a SYNCHRONOUS GPU stall (the copy has to be submitted and mapped inline on WebGPU,
    // see readIds), which is by far the dominant cost of a brush stroke: measured in the packaged app on
    // a 931k-splat scan, one stroke's depth readbacks took 113-180 ms while the depth pass itself was
    // ~0.2 ms of CPU time, and a single-sample stroke still cost 135 ms for its one read.
    //
    // Tiles were introduced to read a few small regions instead of the whole screen bound, but with the
    // stall dominating that trades one big wait for many: measured 150.8 ms (tiled) against 76.1 ms
    // (one read of the union bound) on the same strokes. So the samples are read in ONE call whenever the
    // union of their pixels is not absurdly large, and only fall back to tiles above that.
    static MAX_UNION_READ_PX = 4 << 20;      // 4M pixels: an 8 MB RGBA16F-ish copy at most

    async readDepths(points: { x: number, y: number }[]): Promise<(number | null)[]> {
        // unified 通路：CPU 版深度 pass（与 id 拾取同一趟循环，见 cpu-pick.ts）
        if ((globalThis as any).__SPLATROOM_UNIFIED__ === true) {
            return this.readDepthsCpu(points);
        }

        if (!this.depthRenderTarget) {
            return new Array(points.length).fill(null);
        }

        const rt = this.depthRenderTarget;
        const pixelsX = new Int32Array(points.length);
        const pixelsY = new Int32Array(points.length);
        const result: (number | null)[] = new Array(points.length).fill(null);
        const valid: number[] = [];
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

        for (let i = 0; i < points.length; ++i) {
            const { x, y } = points[i];
            if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1 || rt.width < 1 || rt.height < 1) {
                continue;
            }

            const px = Math.min(Math.floor(x * rt.width), rt.width - 1);
            const py = Math.min(Math.floor(y * rt.height), rt.height - 1);
            pixelsX[i] = px;
            pixelsY[i] = py;
            valid.push(i);
            minX = Math.min(minX, px);
            maxX = Math.max(maxX, px);
            minY = Math.min(minY, py);
            maxY = Math.max(maxY, py);
        }

        if (valid.length === 0) {
            return result;
        }

        // Flip Y for texture reads on WebGL (texture origin is bottom-left):
        // read the flipped band and index its rows from the bottom
        const flip = this.device.isWebGL2;
        const unionWidth = maxX - minX + 1;
        const unionHeight = maxY - minY + 1;

        if (unionWidth * unionHeight <= Picker.MAX_UNION_READ_PX) {
            const texY = flip ? rt.height - maxY - 1 : minY;
            const pixels = await rt.colorBuffer.read(minX, texY, unionWidth, unionHeight, {
                renderTarget: rt,
                immediate: true
            });
            for (let k = 0; k < valid.length; ++k) {
                const i = valid[k];
                const row = flip ? maxY - pixelsY[i] : pixelsY[i] - minY;
                result[i] = this.decodeDepth(pixels, (row * unionWidth + pixelsX[i] - minX) * 4);
            }
            return result;
        }

        // very wide stroke: group the samples into tiles so the copy stays small
        const tiles = new Map<string, { indices: number[], minX: number, minY: number, maxX: number, maxY: number }>();
        const tileSize = 64;
        for (const i of valid) {
            const key = `${Math.floor(pixelsX[i] / tileSize)},${Math.floor(pixelsY[i] / tileSize)}`;
            const tile = tiles.get(key);
            if (tile) {
                tile.indices.push(i);
                tile.minX = Math.min(tile.minX, pixelsX[i]);
                tile.minY = Math.min(tile.minY, pixelsY[i]);
                tile.maxX = Math.max(tile.maxX, pixelsX[i]);
                tile.maxY = Math.max(tile.maxY, pixelsY[i]);
            } else {
                tiles.set(key, { indices: [i], minX: pixelsX[i], minY: pixelsY[i], maxX: pixelsX[i], maxY: pixelsY[i] });
            }
        }

        for (const tile of tiles.values()) {
            const width = tile.maxX - tile.minX + 1;
            const height = tile.maxY - tile.minY + 1;
            const texY = flip ? rt.height - tile.maxY - 1 : tile.minY;

            const pixels = await rt.colorBuffer.read(tile.minX, texY, width, height, {
                renderTarget: rt,
                immediate: true
            });

            for (const index of tile.indices) {
                const row = flip ? tile.maxY - pixelsY[index] : pixelsY[index] - tile.minY;
                result[index] = this.decodeDepth(pixels, (row * width + pixelsX[index] - tile.minX) * 4);
            }
        }

        return result;
    }

    // Decode a depth-pass pixel (RGBA16F): R channel is accumulated depth *
    // alpha, A channel is the transmittance (1 - alpha).
    private decodeDepth(pixels: any, offset: number): number | null {
        const r = half2Float(pixels[offset]);
        const transmittance = half2Float(pixels[offset + 3]);
        const alpha = 1 - transmittance;

        // transmittance close to 1 means nothing visible
        if (alpha < 1e-6) {
            return null;
        }

        // normalized depth (0-1 range)
        return r / alpha;
    }

    // Clean up resources
    destroy() {
        this.renderPass?.destroy();
    }
}

export { Picker };
