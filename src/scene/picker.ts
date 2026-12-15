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

class Picker {
    private device: GraphicsDevice;
    private scene: Scene;

    // Render targets (provided by camera)
    private depthRenderTarget: RenderTarget | null = null;
    private idRenderTarget: RenderTarget | null = null;

    /**
     * unified（引擎 GPU 排序）通路专用的 id 目标。
     *
     * 为什么不能直接用上面那个：引擎在这条通路上的绘制管线是**两个颜色附件**
     * （cameraColor + workColor，见 camera.ts 的 splatTarget），而 camera 交给我们的
     * id 目标是**单附件**的（就是 work 贴图本身）。附件数不匹配 ⇒ 引擎那一遍绘制记不进去
     * ⇒ 读回来的是 work 贴图里的**残留数据**（实测：38160 个像素里 0 个合法 id，
     * 值恒为 workColor 的残留）。所以这里按同样的附件结构单独建一个 MRT，读第 0 个附件。
     */
    private unifiedPickTarget: RenderTarget | null = null;

    /** unified 通路上"这次要拾取哪个元素"（prepareId 记下，readIds 用） */
    private cpuPickSplat: Splat | null = null;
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
     * 拾取用的目标：主线就是 camera 给的那一个。
     *
     * 这里**曾经**给 unified（引擎 GPU 排序）建过一个"与引擎同构的两附件 MRT"、并用
     * `gsplatDirector` 里那个相机驱动引擎的拾取 pass —— 但那条路**结构上走不通**，证据（探针
     * 54~64，见 docs/进度存档.md）：引擎拾取那一遍用的是**它自己的拾取材质**（绘制瞬间读到
     * `matIsOurs = false`），写的是来自 `pcId` 流的 `vPickId`；而 `GSplatResource` 的流列表是写死的
     * （没有 pcId），引擎自带的 id 又是 `placementId`（按元素、不是按高斯）⇒ 读回来恒为 0。
     * unified 因此改走 `src/splat/cpu-pick.ts` 的 CPU 实现，这里不再需要那条分支。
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

        // unified（引擎 GPU 排序）通路：**不走**这里的 GPU id pass。
        // 引擎在这条路上的拾取那一遍用的是它自己的材质（`matIsOurs = false`），写的是来自
        // `pcId` 流的 `vPickId`，而资源格式里根本没有 pcId 流、引擎自带的 id 又是 placementId
        // —— 实测读回来恒为 0（探针 54~64，见 docs/进度存档.md）。所以这条路改走 CPU 实现：
        // 这里只记下"要拾取哪个元素"，真正的计算在 readIds 里（见 cpu-pick.ts）。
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
     * unified 通路的 **GPU id 拾取**（SuperSplat 3.3.0 同款）。
     *
     * 为什么必须走 GPU（2026-10-27 读 SuperSplat 源码后的结论）：
     *   SuperSplat 的拾取是"**渲染一遍 id 缓冲 + 读回**"，命中判定、遮挡、取最前全部由
     *   GPU 完成（id pass 只 `radius > 1` 才 discard，不做 alpha 阈值；每像素由绘制顺序
     *   决定谁赢 ⇒ 天然是"最前面的那个"）。**零 CPU 数学** ⇒ 永远与画面一致。
     *   我们此前在 CPU 上重新实现这套语义（2σ/2√2σ、alpha 阈值、遮挡、排序），
     *   每一处细节都会与 GPU 的实际光栅化/排序有偏差 ⇒ 这就是"越修越乱"的根源。
     *
     * 落地要点（引擎侧，见 src/splat/unified-material.ts 的 enableUnifiedGpuIdPicking）：
     *   ① `scene.gsplat.enableIds = true` ⇒ work buffer 格式里有 pcId 流；
     *   ② 资源侧补一条 pcId 流并填 `[0..numSplats)`（探针 64 的死路由此突破）；
     *   ③ 强制 work buffer 重建，让投影器读到新的 pcId。
     *   之后引擎的 SHADER_PICK 那一遍就用**我们的 unified 材质**（PICK_PASS + srPickMode）
     *   把高斯行号写进 id 缓冲。
     */
    private unifiedGpuIdReady = false;
    private unifiedGpuIdSplat: Splat | null = null;
    /** GPU id 路线已判定不可用（unified 的 gsplat 绘制不走 layer mesh instance 路径 ⇒ 引擎 picker 抓不到）*/
    private unifiedGpuIdDisabled = false;

    /** 渲染引擎的 id pass（我们的 unified 材质在 PICK_PASS 下写高斯行号）。 */
    private renderUnifiedIdPass(splat: Splat): boolean {
        const target = this.pickTarget;
        if (!target) {
            return false;
        }
        const splats = this.scene.getElementsByType(ElementType.splat) as Splat[];
        splats.forEach((s) => {
            s.entity.enabled = (s === splat);
        });
        try {
            // 让这次绘制走"写高斯行号"那条分支（材质每帧会被 update 钩子重置，
            // 但 pick pass 是同步提交，render 之后立刻恢复即可）。
            const mat = (globalThis as any).__SPLATROOM_UNIFIED_MATERIAL__ as any;
            const prev = mat?.getParameter?.('srPickMode')?.data;
            if (mat?.setParameter) {
                mat.setParameter('srPickMode', 1);
            }
            this.device.scope.resolve('pickOp').setValue(2);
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
            splats.forEach((s) => {
                s.entity.enabled = true;
            });
        }
    }

    /** unified 通路读 id 缓冲（RGBA8，每像素 = 一个高斯行号）。 */
    private async readIdsUnifiedGpu(x: number, y: number, width: number, height: number): Promise<number[] | null> {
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
        //    （unified 的 gsplat 绘制不走 layer mesh instance 路径 ⇒ 引擎 RenderPassPicker
        //      抓不到它 ⇒ 连 clear 都不执行）。此时永久退回 CPU，别每次点选都重建 work buffer。
        const rt = this.pickTarget;
        if (!rt) {
            return null;
        }
        const px = Math.floor(x * rt.width);
        const py = Math.floor(y * rt.height);
        const pw = Math.max(1, Math.min(rt.width - px, Math.ceil((x + width) * rt.width) - px));
        const ph = Math.max(1, Math.min(rt.height - py, Math.ceil((y + height) * rt.height) - py));
        const texY = this.device.isWebGL2 ? rt.height - py - ph : py;
        let pixels: Uint8Array | Uint32Array | Float32Array | Uint16Array;
        try {
            pixels = await rt.colorBuffer.read(px, texY, pw, ph, { renderTarget: rt, immediate: true });
        } catch (e) {
            this.unifiedGpuIdDisabled = true;
            return null;
        }
        const out: number[] = [];
        let anyNonZero = false;
        for (let i = 0; i < pixels.length; i += 4) {
            const id = ((pixels[i] | (pixels[i + 1] << 8) | (pixels[i + 2] << 16) | (pixels[i + 3] << 24)) >>> 0);
            if (id !== 0) {
                anyNonZero = true;
            }
            out.push(id);
        }
        if (!anyNonZero) {
            this.unifiedGpuIdDisabled = true;
            return null;
        }
        return out;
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

        const rt = this.pickTarget;
        if (!rt) {
            return [];
        }

        const colorBuffer = rt.colorBuffer;

        // Convert normalized coordinates to render target pixels
        const px = Math.floor(x * rt.width);
        const py = Math.floor(y * rt.height);
        const pw = Math.max(1, Math.ceil((x + width) * rt.width) - px);
        const ph = Math.max(1, Math.ceil((y + height) * rt.height) - py);

        // Flip Y for texture read on WebGL (texture origin is bottom-left)
        const texY = this.device.isWebGL2 ? rt.height - py - ph : py;

        // Read pixels using texture.read() API.
        // `immediate: true` matters on the WebGPU backend: the copy is recorded into the
        // current command encoder, which PlayCanvas only submits at a frame boundary, so a
        // deferred map can resolve before the pick pass has actually been submitted and
        // return an empty buffer (picking came back as all zeros on WebGPU).
        const pixels = await colorBuffer.read(px, texY, pw, ph, {
            renderTarget: rt,
            immediate: true
        });

        const result: number[] = [];
        for (let i = 0; i < pw * ph; i++) {
            // Use >>> 0 to convert signed 32-bit to unsigned (so 0xffffffff instead of -1)
            result.push(
                (pixels[i * 4] |
                (pixels[i * 4 + 1] << 8) |
                (pixels[i * 4 + 2] << 16) |
                (pixels[i * 4 + 3] << 24)) >>> 0
            );
        }

        return result;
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
