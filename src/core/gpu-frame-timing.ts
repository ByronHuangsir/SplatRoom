import type { GraphicsDevice } from 'playcanvas';

// Per-frame GPU time, measured with the engine's timestamp queries, kept as a small rolling window
// split by "camera moving / idle".
//
// Why this exists: the whole question of whether this app is GPU-bound or sort/upload-bound on a
// 20M-point model cannot be answered from frame gaps alone (a 16.7 ms rAF gap says nothing about
// where the time went). The engine already has the machinery — `device.gpuProfiler` collects
// timestamp queries around every named render pass and reports the frame span — but nothing in this
// codebase ever consumed it (`grep gpuProfiler src/` found no consumer before this file).
//
// How the report arrives (engine 2.21.3, verified against the source, not assumed):
//   - `WebgpuGpuProfiler.request()` resolves its query set asynchronously and then calls
//     `this.report(renderVersion, timings, frameTime)`
//     (node_modules/playcanvas/build/playcanvas/src/platform/graphics/webgpu/webgpu-gpu-profiler.js:24-32);
//     the WebGL2 profiler does the same from its poll (…/webgl/webgl-gpu-profiler.js:96).
//   - The frame span lands in `gpuProfiler._frameTime`, but the report callback carries the
//     `renderVersion` the timings belong to, which the `_frameTime` field does NOT once it is
//     overwritten. So the report is wrapped (same trick as SuperSplat 3.3.0,
//     ss330/src/scene.ts:286-295) to attribute each span to the frame that produced it.
//   - Attribution matters because the span is what the interaction-time quality drop steers by: a
//     moving frame's span adjusts the degradation level, an idle frame's span decides whether
//     degradation is worth engaging at all (`autoEngageMs` upstream, scene.ts:136, :688).
//
// Cost: enabling the profiler makes the engine resolve a timestamp query set and map a staging
// buffer every frame, so it is NOT free and stays off by default. Consumers turn it on only while
// they need it (measurement probes, or the adaptive quality controller while interacting).

type GpuFrameSample = {
    version: number;
    gpuMs: number;
    moving: boolean;
};

type GpuSpanStats = {
    count: number;
    p50: number | null;
    p95: number | null;
    max: number | null;
};

// Upper bound for a believable frame span. Anything above this is an uninitialised/garbage query
// result rather than a slow frame (see the guard in _onReport).
const MAX_PLAUSIBLE_FRAME_MS = 10000;

/**
 * 稳健分位数（`p` ∈ [0,1]）：先拷贝再排序，空数组返回 null。
 * 用在"运动帧贵不贵"的判据上，见 `movingSpanPeak` 的说明（取 max 会被一次性卡顿毒化）。
 */
const percentile = (values: number[], p: number): number | null => {
    if (values.length === 0) {
        return null;
    }
    const sorted = values.slice().sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
};

const _spanStats = (values: number[]): GpuSpanStats => {
    if (values.length === 0) {
        return { count: 0, p50: null, p95: null, max: null };
    }
    const sorted = values.slice().sort((a, b) => a - b);
    const pick = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
    return {
        count: sorted.length,
        p50: Math.round(pick(0.5) * 100) / 100,
        p95: Math.round(pick(0.95) * 100) / 100,
        max: Math.round(sorted[sorted.length - 1] * 100) / 100
    };
};

class GpuFrameTiming {
    /** the adapter/driver exposes timestamp queries (the engine checks this too) */
    readonly supported: boolean;

    /** samples kept; ~2 s at 60 fps */
    window = 120;

    /**
     * GPU span (ms) of the most recent frame tagged idle / moving, or null when none has arrived.
     * Kept as plain fields (not derived from `stats()`) so a per-frame consumer does not allocate
     * and sort the whole window 60 times a second.
     */
    lastSettledGpuMs: number | null = null;
    lastMovingGpuMs: number | null = null;

    /**
     * Peak GPU span over the recent settled frames (see `settledPeakWindow`).
     *
     * Why a peak and not the last sample: this app renders on demand, so an idle scene produces
     * almost no frames — and the few it does produce can be no-op frames that time at ~0.08 ms even
     * while the scene itself costs 70 ms to draw. Taking the last settled sample therefore disarms
     * the adaptive policy the moment the user stops moving (measured: the A/B run reported
     * `lastSettledGpuMs = 0.075` and never engaged). The peak over a short window answers the real
     * question — "can a settled frame of this scene be expensive?" — and it decays as genuinely fast
     * frames replace it.
     */
    settledSpanPeak: number | null = null;

    /**
     * Peak GPU span over the recent **moving** frames (same window as `settledSpanPeak`).
     *
     * 为什么需要它（2026-10-09，用户报"飞行模式右键拖拽有顿挫感、似乎掉帧"）：
     * 交互期降级的"要不要降"原本只看 `settledSpanPeak` —— 而**静止帧恰好是最便宜的那种帧**：
     * 补丁 7 之后相机不动时投影器与排序整段复用，静止帧根本不付排序/投影的钱。
     * 实测同一份 4M 模型：静止 3.0ms、运动 5.7ms（1.9 倍），重模型上差距更大。
     * 于是"静止帧 45ms（看着还行）但运动帧 90ms（拖拽一顿一顿）"这种场景**永远不会降级**：
     * 用一个探针把运动帧固定报成 60ms（预算 33ms 的 1.8 倍）而静止帧仍为 1.6ms，
     * 实测 `autoEngaged=false / engaged=false / level=[0]` —— 控制器知道超预算却一动不动。
     * 用户感到顿挫的正是**运动帧**，所以判据必须也看运动帧。
     *
     * ⚠️ **统计量必须是稳健分位数，不能取窗口最大值**（2026-10-10 实测教训）：
     * 取 max 时，导入/首帧那种一次性卡顿（用户 5M 扫描件实测 **406.9ms**，而稳态运动帧只有
     * **1~2.6ms**）会赖在 30 帧窗口里，把降级判据**一直武装着** —— 之后任何一次相机移动都会
     * 启动贡献剔除阶梯（tier B 上限 1500，每 50ms ×2 往上爬）。而那个阶梯在有些扫描件上是**悬崖**：
     * 同模型实测 `minContribution` 3→30→300→1500 时覆盖率 39.1%→33.1%→**3.8%**→**0%**，
     * 表现就是用户报的"转到顶视图时后面的高斯切入"（模型被掏薄，后面那层透出来了）。
     * 取 p80 后单个离群点完全不影响判据，而"真的一直很慢"的场景（多数帧超预算）依然会超阈值。
     */
    get movingSpanPeak(): number | null {
        return percentile(this._movingRecent, 0.8);
    }

    /** how many recent settled samples the peak is taken over */
    settledPeakWindow = 30;

    /**
     * A measurement consumer (probe, regression suite, A/B run) wants the profiler on regardless of
     * the adaptive policy's own decision, so that "policy off" can still be measured. Set by the
     * caller; `setEnabled(false)` is then ignored.
     */
    forceEnabled = false;

    private readonly _device: GraphicsDevice;
    private _enabled = false;
    private readonly _samples: GpuFrameSample[] = [];
    private readonly _modes = new Map<number, boolean>();
    private readonly _settledRecent: number[] = [];
    private readonly _movingRecent: number[] = [];
    private _reports = 0;
    private _nullReports = 0;
    private _rejectedReports = 0;

    constructor(device: GraphicsDevice) {
        this._device = device;
        this.supported = !!(device as any).supportsTimestampQuery;

        const profiler = (device as any).gpuProfiler;
        if (profiler && !profiler.__splatRoomTiming) {
            const originalReport = profiler.report.bind(profiler);
            profiler.report = (renderVersion: number, timings: number[] | null, frameTime?: number) => {
                originalReport(renderVersion, timings, frameTime);
                this._onReport(renderVersion, timings, frameTime);
            };
            profiler.__splatRoomTiming = true;
        }
    }

    get enabled() {
        return this._enabled;
    }

    /**
     * Turn the engine's GPU profiler on/off. Takes effect on the next frame (the engine applies it
     * in `frameStart()`), and is a no-op when the adapter has no timestamp queries.
     */
    setEnabled(value: boolean) {
        const next = (value || this.forceEnabled) && this.supported;
        if (next === this._enabled) {
            return;
        }
        this._enabled = next;
        const profiler = (this._device as any).gpuProfiler;
        if (profiler) {
            profiler.enabled = next;
        }
        if (!next) {
            this._modes.clear();
        }
    }

    /**
     * Label the frame being rendered right now. Called once per rendered frame by Scene; the label
     * is matched to the async report by render version.
     *
     * Note the map is deliberately NOT pruned here. Reports resolve one to two frames later than the
     * frame they measure, so pruning "anything older than the frame being rendered" would delete a
     * label before its report arrives — every frame would then be attributed to `false`. That bug was
     * in the first version of this file and showed up as "all frames idle" in a rotating measurement.
     * Labels are dropped when their report lands instead (see _onReport).
     */
    noteFrame(moving: boolean) {
        if (!this._enabled) {
            return;
        }
        const version = (this._device as any).renderVersion as number;
        if (typeof version !== 'number') {
            return;
        }
        this._modes.set(version, moving);
        // safety valve: if reports stop arriving (profiler switched off mid-flight, context loss)
        // the map would otherwise hold one entry per frame forever
        if (this._modes.size > 64) {
            const oldest = Math.min(...this._modes.keys());
            this._modes.delete(oldest);
        }
    }

    private _onReport(renderVersion: number, timings: number[] | null, frameTime?: number) {
        if (!this._enabled) {
            return;
        }
        // read the label BEFORE pruning, then drop this frame's label and any older one: reports
        // resolve in order, so a still-pending older version means its report was discarded
        const mode = this._modes.has(renderVersion) ?
            this._modes.get(renderVersion) :
            this._lastModeBefore(renderVersion);
        for (const key of this._modes.keys()) {
            if (key <= renderVersion) {
                this._modes.delete(key);
            }
        }
        if (!timings || timings.length === 0) {
            this._nullReports++;
            return;
        }
        const rawMs = typeof frameTime === 'number' ? frameTime : timings.reduce((sum, t) => sum + t, 0);
        // Sanity clamp. A frame that records no timestamped pass can report an uninitialised query
        // value instead of zero: enabling the engine's unified gsplat path by mistake produced
        // `frameTime = 1789900805800.25` (1.79e12 ms) with an empty viewport. Feeding that to the
        // adaptive policy would pin it at the coarsest level forever, so implausible spans are dropped
        // (they stay visible in `nullReports`/`rejectedReports` rather than in the statistics).
        if (!Number.isFinite(rawMs) || rawMs < 0 || rawMs > MAX_PLAUSIBLE_FRAME_MS) {
            this._rejectedReports++;
            return;
        }
        const gpuMs = rawMs;
        this._reports++;
        const moving = !!mode;
        if (moving) {
            this.lastMovingGpuMs = gpuMs;
            // 只记账：`movingSpanPeak` 是 getter，读的时候才算稳健分位数（见它的说明）
            this._movingRecent.push(gpuMs);
            if (this._movingRecent.length > this.settledPeakWindow) {
                this._movingRecent.shift();
            }
        } else {
            this.lastSettledGpuMs = gpuMs;
            this._settledRecent.push(gpuMs);
            if (this._settledRecent.length > this.settledPeakWindow) {
                this._settledRecent.shift();
            }
            this.settledSpanPeak = this._settledRecent.length ? Math.max(...this._settledRecent) : null;
        }
        this._samples.push({
            version: renderVersion,
            gpuMs,
            moving
        });
        if (this._samples.length > this.window) {
            this._samples.splice(0, this._samples.length - this.window);
        }
    }

    /** Fallback label for a report whose frame label was already evicted by the safety valve. */
    private _lastModeBefore(version: number) {
        let best = -1;
        let mode = false;
        for (const [key, value] of this._modes) {
            if (key < version && key > best) {
                best = key;
                mode = value;
            }
        }
        return mode;
    }

    /** Rolling stats, split by motion state. */
    stats() {
        const moving = this._samples.filter(s => s.moving).map(s => s.gpuMs);
        const idle = this._samples.filter(s => !s.moving).map(s => s.gpuMs);
        const last = this._samples.length ? this._samples[this._samples.length - 1] : null;
        return {
            supported: this.supported,
            enabled: this._enabled,
            reports: this._reports,
            nullReports: this._nullReports,
            rejectedReports: this._rejectedReports,
            samples: this._samples.length,
            lastGpuMs: last ? Math.round(last.gpuMs * 100) / 100 : null,
            lastWasMoving: last ? last.moving : null,
            idle: _spanStats(idle),
            moving: _spanStats(moving),
            // every kept sample, for probes that want the raw series
            series: this._samples.map(s => [s.version, Math.round(s.gpuMs * 100) / 100, s.moving ? 1 : 0])
        };
    }

    reset() {
        this._samples.length = 0;
        this._modes.clear();
        this._settledRecent.length = 0;
        this._movingRecent.length = 0;
        this.settledSpanPeak = null;
        // `movingSpanPeak` 是 getter（由 _movingRecent 算出）⇒ 清空数组即可
        this.lastSettledGpuMs = null;
        this.lastMovingGpuMs = null;
        this._reports = 0;
        this._nullReports = 0;
        this._rejectedReports = 0;
    }
}

export { GpuFrameTiming };
export type { GpuFrameSample, GpuSpanStats };
