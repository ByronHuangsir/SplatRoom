import {
    EVENT_POSTRENDER_LAYER,
    EVENT_PRERENDER_LAYER,
    LAYERID_DEPTH,
    SORTMODE_CUSTOM,
    ASPECT_MANUAL,
    BoundingBox,
    CameraComponent,
    Color,
    Entity,
    Layer,
    GraphicsDevice,
    MeshInstance,
    Mat4,
    Vec3
} from 'playcanvas';

import { Element, ElementType, ElementTypeList } from './element';
import { InfiniteGrid as Grid } from './infinite-grid';
import { Outline } from './outline';
import { SceneConfig } from './scene-config';
import { SceneState } from './scene-state';
import { Underlay } from './underlay';
import { AssetLoader } from '../app/asset-loader';
import { Camera } from '../camera/camera';
import { CameraPath3D } from '../camera/camera-path-3d';
import { CameraPathControl } from '../camera/camera-path-control';
import { CameraPreview } from '../camera/camera-preview';
import { BrowseBudget } from '../core/browse-budget';
import { CameraMotion } from '../core/camera-motion';
import { CommandQueue } from '../core/command-queue';
import { readDeviceFacts } from '../core/device-facts';
import { Events } from '../core/events';
import { GpuFrameTiming } from '../core/gpu-frame-timing';
import { MotionQuality } from '../core/motion-quality';
import { deviceClass, runtimePolicy, splatTier, type DeviceFacts, type RuntimePolicy } from '../core/splat-tier';
import { DataProcessor } from '../data-processor/index';
import { getLodDistances, planLodFractions } from '../lod/lod';
import { PCApp } from '../pc-app';
import { fillSplatColorParams, splatColorParamsScratch } from '../splat/color-params';
import { GroupRenderer } from '../splat/group-renderer';
import { Splat } from '../splat/splat';
import { GroupManager } from '../splat/splat-group';
import { SplatOverlay } from '../splat/splat-overlay';
import { ensureUnifiedMaterial, ensureUnifiedWorkBuffer, getUnifiedEffect } from '../splat/unified-material';
import { i18n } from '../ui/localization';

// unified 钩子每帧算裁剪盒矩阵用的临时对象（避免每帧新建 Mat4）
const clipToBoxLocal = new Mat4();
const worldToBox = new Mat4();
const invView = new Mat4();
const invProj = new Mat4();
// 特效用：view-projection 与它的逆（世界位移 → clip 位移 / clip → 世界中心）
const viewProj = new Mat4();
const invViewProj = new Mat4();
// M2-3：unified 钩子的选中/锁定色 scratch（缓存侧持有自己的持久副本，这些只是源）
const _unifiedSelected4 = [0, 0, 0, 0];
const _unifiedRingSelected4 = [0, 0, 0, 0];
const _unifiedRingUnselected4 = [0, 0, 0, 0];
const _unifiedLocked4 = [0, 0, 0, 0];
// M2-3：onUpdate 的"变化类型集合"复用（每帧 clear 而不是 new Set）
const _changedTypesScratch = new Set<ElementType>();

// sort meshInstances by the aabb corner furthest from the camera
const corner = new Vec3();

// SplatRoom patch: scratch buffers for per-frame group-entity sort fallback.
// Mirrors engine's transform math with tightened epsilon to bypass the
// equalsApprox(1e-3) gating that drops slow rotation frames.
const _groupSortCamPos = new Vec3();
const _groupSortCamDir = new Vec3();
const _groupSortLocalPos = new Vec3();
const _groupSortLocalDir = new Vec3();
const _groupSortInvModel = new Mat4();
const _groupSortLastPos = new Vec3();
const _groupSortLastDir = new Vec3();

// 合并（组）实体的排序派发合并器 —— 与 `Splat.dispatchSort` 同一套语义，只是状态挂在这里。
//
// ⚠️ **为什么不能用引擎的字段**：这里原来判 `ws._sortInFlight` / 写 `ws._pendingCamera`，
// 而**这两个字段在 playcanvas 2.21.3 里根本不存在**（`grep _sortInFlight node_modules/playcanvas`
// 零命中）。第一次派发把 `ws._sortInFlight = true` 之后**没有任何代码会清它** ⇒ 此后每帧都走进
// `_pendingCamera` 分支"只记录、不发送"，**合并渲染的排序从此冻结在第一次的位姿上**。
// 主通路（`src/splat/splat.ts` 的 `dispatchSort`/`_onSortUpdated`）2026-09-21 已经修过同一个坑，
// 这里当时漏了 —— 现在改成**自己的**在飞时刻（完成事件清零 + 3 s 超时兜底）与**自己的**待办位姿。
const GROUP_SORT_INFLIGHT_TIMEOUT_MS = 3000;
class GroupSorterCoalescer {
    private inFlightSince = 0;
    private hasPending = false;
    private readonly pendingPos = new Vec3();
    private readonly pendingDir = new Vec3();

    /** 派发（或在飞时只记最新位姿）。与 splat 侧一致：每次派发都带 `forceUpdate: true`。 */
    dispatch(sorter: any, localPos: Vec3, localDir: Vec3) {
        const now = performance.now();
        if (this.inFlightSince !== 0 && now - this.inFlightSince < GROUP_SORT_INFLIGHT_TIMEOUT_MS) {
            this.pendingPos.copy(localPos);
            this.pendingDir.copy(localDir);
            this.hasPending = true;
            return;
        }
        if (this.inFlightSince !== 0) {
            // 超时兜底：上一次排序的回包没来（worker 认为"没动够"就不回包），别把自己锁死
            this.inFlightSince = 0;
        }
        this.hasPending = false;
        this.send(sorter, localPos, localDir);
    }

    /** 排序回包（`sorter` 的 `'updated'` 事件）：清在飞，并把攒下的最新位姿补发一次。 */
    onUpdated(sorter: any) {
        if (this.inFlightSince === 0) {
            return;
        }
        this.inFlightSince = 0;
        if (this.hasPending) {
            this.hasPending = false;
            this.send(sorter, this.pendingPos, this.pendingDir);
        }
    }

    /** 合并实体被销毁/替换时调用，避免把新实例当成"有排序在飞"。 */
    reset() {
        this.inFlightSince = 0;
        this.hasPending = false;
    }

    private send(sorter: any, localPos: Vec3, localDir: Vec3) {
        try {
            if (!sorter?.worker) {
                return;
            }
            sorter.worker.postMessage({
                cameraPosition: { x: localPos.x, y: localPos.y, z: localPos.z },
                cameraDirection: { x: localDir.x, y: localDir.y, z: localDir.z },
                forceUpdate: true
            });
            this.inFlightSince = performance.now();
        } catch (e) {
            // best-effort：排序失败不该影响渲染（也不该把自己标成"在飞"）
            this.inFlightSince = 0;
        }
    }
}
const _groupSorter = new GroupSorterCoalescer();

const specialSort = (instances: MeshInstance[], numInstances: number, cameraPos: Vec3, cameraDir: Vec3) => {
    const distances = new Map<MeshInstance, number>();

    for (let i = 0; i < numInstances; i++) {
        const instance = instances[i];
        const { aabb } = instance;
        const { center, halfExtents } = aabb;

        // loop over all 8 aabb corners and find the furthest distance along the camera view direction
        let maxDist = -Infinity;
        for (let cx = -1; cx <= 1; cx += 2) {
            for (let cy = -1; cy <= 1; cy += 2) {
                for (let cz = -1; cz <= 1; cz += 2) {
                    corner.set(
                        center.x + cx * halfExtents.x,
                        center.y + cy * halfExtents.y,
                        center.z + cz * halfExtents.z
                    );
                    // project camera-to-corner vector onto camera direction
                    const dist = (corner.x - cameraPos.x) * cameraDir.x +
                                    (corner.y - cameraPos.y) * cameraDir.y +
                                    (corner.z - cameraPos.z) * cameraDir.z;
                    if (dist > maxDist) {
                        maxDist = dist;
                    }
                }
            }
        }

        // store in map for reuse during sort
        distances.set(instance, maxDist);
    }

    // sort instances back-to-front by calculated distance (furthest first)
    instances.sort((a, b) => distances.get(b) - distances.get(a));
};

class Scene {
    events: Events;
    config: SceneConfig;
    canvas: HTMLCanvasElement;
    app: PCApp;
    worldLayer: Layer;
    splatLayer: Layer;
    overlayLayer: Layer;
    gizmoLayer: Layer;
    pathLayer: Layer;
    sceneState = [new SceneState(), new SceneState()];
    elements: Element[] = [];
    boundStorage = new BoundingBox();
    boundDirty = true;
    forceRender = false;
    forceRenderFrames = 0;

    lockedRenderMode = false;
    lockedRender = false;

    // 粒子特效激活标志：粒子是持续动画，需要每帧渲染（按需渲染架构下
    // 粒子实体不参与 state diff，必须显式强制渲染）。
    effectsActive = false;

    // eyedropper pick request
    private pickColorRequest: { x: number, y: number } | null = null;

    canvasResize: {width: number; height: number} | null = null;
    targetSize = {
        width: 0,
        height: 0
    };

    // 一次性告警标记：渲染循环异常 / 合并排序兜底相机缺失只提示一次，避免每帧刷屏。
    _warnedRenderError = false;
    _warnedGroupNoMainCam = false;
    // 合并实体当前的 sorter（用来登记/摘除 'updated' 监听，见 _syncGroupSorterListener）
    private _groupSorterRef: any = null;
    private readonly _onGroupSortUpdated = () => {
        _groupSorter.onUpdated(this._groupSorterRef);
    };

    // 相机是否正在动（指针按下 / 位姿变化 / 未超过 settle 窗口）。两个消费者：
    // GPU 每帧计时给帧打"动/静"标签，交互期降级只在 moving 时启用。见 src/core/camera-motion.ts。
    readonly cameraMotion = new CameraMotion();
    // GPU 每帧耗时（引擎 timestamp query 的异步回报，按 renderVersion 归属到帧）。
    // 默认关闭（开启会让引擎每帧 resolve 一次 timestamp + map staging buffer）；
    // 探针与自适应质量控制器按需打开。见 src/core/gpu-frame-timing.ts。
    readonly gpuFrameTiming: GpuFrameTiming;
    // 交互期降级策略（运动时降渲染分辨率，停手恢复）。见 src/core/motion-quality.ts。
    readonly motionQuality = new MotionQuality();

    /**
     * 指针是否正按在画布上（工具交互中：涂抹 / 框选 / 拖手柄）。
     * 用途见 `motionQuality.update(...)` 那处调用：相机不动时的工具交互也要允许降级，
     * 否则大模型上画笔圆圈跟不上手（实测 20M：事件延迟 p50 48.9ms、rAF 71.6ms）。
     */
    private _pointerActive = false;
    private _pointerListenersBound = false;

    /** 挂一次全局指针监听（懒绑定，第一次 update 时执行）。 */
    private bindPointerActivity() {
        if (this._pointerListenersBound) return;
        if (typeof window === 'undefined') return;
        this._pointerListenersBound = true;
        // ⚠️ 挂 **window + 捕获阶段**，不要挂画布：事件目标可能是画布之上的容器/覆盖层
        // （实测挂在画布上时 pointerdown 收不到，降级条件一直为 false）。
        window.addEventListener('pointerdown', () => {
            this._pointerActive = true;
        }, { capture: true, passive: true });
        const release = () => {
            this._pointerActive = false;
        };
        window.addEventListener('pointerup', release, { capture: true, passive: true });
        window.addEventListener('pointercancel', release, { capture: true, passive: true });
        window.addEventListener('blur', release, { passive: true });
    }
    // 浏览态帧预算（M3-3）：浏览态下按实测 rAF 帧时选择"比全分辨率粗几档"的代理层，
    // 目标是 60 fps；编辑态恒为 0（全分辨率）。见 src/core/browse-budget.ts。
    readonly browseBudget = new BrowseBudget();
    // 浏览态代理层切换期间还要出的帧数（按需渲染下静止不出帧，切换会卡在 waitForRender）
    private _browseSwitchFrames = 0;

    /**
     * 主动要求接下来至少 n 帧都出帧（M3-4）。
     *
     * `Splat.applyLod` → `replaceData` 里要 `await waitForRender()`；而本应用是按需渲染，
     * 静止时可以几百毫秒不出一帧 —— 那时切换会**挂在那里等到天荒地老**（M3-3 排查过的
     * 鸡生蛋问题）。浏览态的切换此前已经在 `updateLodSwitching` 里自己补帧，M3-4 又多了
     * 一条切换路径（op 执行前强制回全分辨率），所以把这个能力开成公共方法，两条路共用。
     */
    requestFrames(n: number) {
        this._browseSwitchFrames = Math.max(this._browseSwitchFrames, n | 0);
    }

    /** 设备事实缓存（分级用；适配器不会中途变化） */
    private _deviceFacts: DeviceFacts | null = null;
    /** 上一次应用的分级键（`tier|device`），避免每帧重算策略 */
    private _tierPolicyKey = '';
    // 当前实际生效的渲染分辨率缩放（1 = 全分辨率），用于幂等地施加/恢复 targetSizeOverride
    private _appliedRenderScale = 1;
    // 施加缩放时用的基准 targetSize：窗口在降级期间变了要重算覆盖值（见 applyRenderScale）
    private _appliedRenderScaleBaseWidth = 0;
    private _appliedRenderScaleBaseHeight = 0;
    // 上一次调用是否因为"导出/锁定渲染模式"而跳过（跳过之后必须重新施加一次，见 applyRenderScale）
    private _renderScaleSkippedForLock = false;
    // 当前实际生效的 minContribution（NaN = 从未施加；基线 = 引擎默认 3，见 MIN_CONTRIBUTION_BASE）。
    // 用于幂等地施加/恢复 unified 通路的贡献剔除（v2 第二杠杆）
    private _appliedMinContribution = NaN;
    // 上一次调用是否因为锁定渲染模式而跳过（解锁后必须把当前值重新施加一遍）
    private _minContributionSkippedForLock = false;
    // 上一帧相机是否在动，用于检测"运动 → 停手"这一次跳变（停手时要补一帧干净排序）
    private _wasMoving = false;
    // 停手补帧的武装时刻（0 = 没有欠着的补帧）；用于在补帧落地前持续出帧，并给它一个上限
    private _settleSortArmedAt = 0;
    // "手势静默后再要一帧"的一次性定时器句柄（见 onPreRenderInner 里的说明）
    private _settleFrameTimer: any = 0;

    dataProcessor: DataProcessor;
    assetLoader: AssetLoader;
    groupManager: GroupManager;
    groupRenderer: GroupRenderer;
    camera: Camera;
    cameraPath3D: CameraPath3D;
    cameraPathControl: CameraPathControl;
    cameraPreview: CameraPreview;
    splatOverlay: SplatOverlay;
    grid: Grid;
    outline: Outline;
    underlay: Underlay;

    // shared queue for serialising async splat work. exposed so subsystems that
    // need to order their async work alongside edit-history operations can do so
    // without going through edit-history directly.
    commandQueue: CommandQueue;

    contentRoot: Entity;
    cameraRoot: Entity;

    // Virtual animation camera — independent from the viewport orbit camera.
    // Driven directly by the spline via setLocalPosition + lookAt (no azim/elev
    // round-trip). Used as the data source for animation playback, PiP preview,
    // and video/image export.
    animCameraRoot: Entity;
    animCameraEntity: Entity;

    constructor(
        events: Events,
        config: SceneConfig,
        canvas: HTMLCanvasElement,
        graphicsDevice: GraphicsDevice,
        commandQueue: CommandQueue
    ) {
        this.events = events;
        this.config = config;
        this.canvas = canvas;
        this.commandQueue = commandQueue;
        this.gpuFrameTiming = new GpuFrameTiming(graphicsDevice);

        // configure the playcanvas application. we render to an offscreen buffer so require
        // only the simplest of backbuffers.
        this.app = new PCApp(canvas, { graphicsDevice });

        // only render the scene when instructed
        this.app.autoRender = false;
        // @ts-ignore
        this.app._allowResize = false;
        this.app.scene.clusteredLightingEnabled = false;

        // ⚠️ playcanvas 2.24.3：场景级 splatBudget 默认从 0（不限）变成 1e6，且组件级
        //    splatBudget 的 setter 已是空实现（静默失效，见 gsplat/component.js）。
        //    引擎的预算只约束 octree 实例（普通 placement 是 fixed，不会被裁），所以我们
        //    接入 engine octree LOD 后可以设一个真实目标预算：大 streamed SOG 在未编辑态
        //    由引擎按此预算流式升降 LOD。SplatRoom 自己的导入预算/LOD 仍由 core/splat-tier.ts
        //    与 lod/ 管理；运行时覆盖用 __SPLATROOM_ENGINE_SPLAT_BUDGET__（>0）。
        //    splatBudgetMode 保持引擎默认 TARGET（按预算尽量抬高质量，不是硬砍）。
        const engineGsplat = (this.app.scene as any).gsplat;
        if (engineGsplat) {
            const budgetOverride = Number((globalThis as any).__SPLATROOM_ENGINE_SPLAT_BUDGET__ ?? 0);
            engineGsplat.splatBudget = Number.isFinite(budgetOverride) && budgetOverride > 0 ?
                budgetOverride : Scene.ENGINE_SPLAT_BUDGET;
            // RT1（workBuffer）归 SplatRoom 的描边/衬底：2.24.3 的引擎在
            // SCENE_TEXTURE_DEPTH 开启时也会写 color1（frag/gsplat.js 的
            // writeSceneTextureDepth），与我们的 RT1 语义冲突。本项目不用引擎
            // CameraFrame 的 scene depth，这里显式关掉，防止宿主把 sceneTextures
            // 喂进相机后两个消费者抢同一个槽（默认本就是 false，写明是裁决）。
            engineGsplat.sceneDepthWrite = false;
        }

        // hack: disable lightmapper first bake until we expose option for this
        // @ts-ignore
        this.app.off('prerender', this.app._firstBake, this.app);

        // @ts-ignore
        this.app.loader.getHandler('texture').imgParser.crossOrigin = 'anonymous';

        // this is required to get full res AR mode backbuffer
        this.app.graphicsDevice.maxPixelRatio = window.devicePixelRatio;

        // configure application canvas
        const observer = new ResizeObserver((entries: ResizeObserverEntry[]) => {
            if (entries.length > 0) {
                const entry = entries[0];
                if (entry) {
                    let newW = 0, newH = 0;
                    if (entry.devicePixelContentBoxSize) {
                        // on non-safari browsers, we are given the pixel-perfect canvas size
                        newW = entry.devicePixelContentBoxSize[0].inlineSize;
                        newH = entry.devicePixelContentBoxSize[0].blockSize;
                    } else if (entry.contentBoxSize.length > 0) {
                        // on safari browsers we must calculate pixel size from CSS size ourselves
                        // and hope the browser performs the same calculation.
                        const pixelRatio = window.devicePixelRatio;
                        newW = Math.ceil(entry.contentBoxSize[0].inlineSize * pixelRatio);
                        newH = Math.ceil(entry.contentBoxSize[0].blockSize * pixelRatio);
                    }
                    if (newW > 0 && newH > 0 && (this.canvas.width !== newW || this.canvas.height !== newH)) {
                        this.canvasResize = {
                            width: newW,
                            height: newH
                        };
                    }
                }
                this.forceRender = true;
            }
        });

        observer.observe(window.document.getElementById('canvas-container'));

        // configure depth layers to handle dynamic refraction
        const depthLayer = this.app.scene.layers.getLayerById(LAYERID_DEPTH);
        this.app.scene.layers.remove(depthLayer);
        this.app.scene.layers.insertOpaque(depthLayer, 2);

        // register application callbacks
        this.app.on('update', (deltaTime: number) => this.onUpdate(deltaTime));
        this.app.on('prerender', () => this.onPreRender());
        this.app.on('postrender', () => this.onPostRender());

        // eyedropper: accept pick request from UI
        this.events.on('pickColor.request', (x: number, y: number) => {
            const dpr = this.canvas.width / this.canvas.clientWidth;
            this.pickColorRequest = {
                x: Math.floor(x * dpr),
                y: Math.floor((this.canvas.clientHeight - y) * dpr)
            };
            this.forceRender = true;
        });

        // force render on device restored
        this.app.graphicsDevice.on('devicerestored', () => {
            this.forceRender = true;
        });

        // A lost WebGL context means the GPU driver crashed (TDR) and the
        // renderer is gone — the app cannot self-recover. Tell the user instead
        // of leaving a permanently black view.
        this.app.graphicsDevice.on('contextlost', () => {
            console.error('[GPU] WebGL context lost — graphics driver crashed');
            try {
                // popups are event *functions* (Events.function), so firing the
                // event reaches no handler and shows nothing
                this.events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('doc.gpu-crashed'),
                    message: i18n.t('doc.gpu-crashed-message')
                });
            } catch { /* popup may be unavailable during teardown */ }
        });

        // fire pre and post render events on the camera
        this.app.scene.on(EVENT_PRERENDER_LAYER, (camera: CameraComponent, layer: Layer, transparent: boolean) => {
            camera.fire('preRenderLayer', layer, transparent);
        });

        this.app.scene.on(EVENT_POSTRENDER_LAYER, (camera: CameraComponent, layer: Layer, transparent: boolean) => {
            camera.fire('postRenderLayer', layer, transparent);
        });

        // get the world layer
        this.worldLayer = this.app.scene.layers.getLayerByName('World');

        // splat layer - dedicated layer for splat rendering with MRT
        this.splatLayer = new Layer({
            name: 'Splat',
            opaqueSortMode: SORTMODE_CUSTOM,
            transparentSortMode: SORTMODE_CUSTOM
        });
        this.splatLayer.customCalculateSortValues = specialSort;

        // tool overlay layer - drawn after the splats (e.g. ghost passes of the
        // measure/orient tool overlays, which show through occluding gaussians)
        this.overlayLayer = new Layer({ name: 'ToolOverlay' });

        // gizmo layer
        this.gizmoLayer = new Layer({ name: 'Gizmo' });

        // camera path layer - separate from worldLayer so PiP camera
        // (which only renders worldLayer + splatLayer) never shows the path
        this.pathLayer = new Layer({ name: 'CameraPath' });

        const layers = this.app.scene.layers;
        layers.push(this.splatLayer);
        layers.push(this.overlayLayer);
        layers.push(this.gizmoLayer);
        layers.push(this.pathLayer);

        this.dataProcessor = new DataProcessor(this.app.graphicsDevice);
        this.assetLoader = new AssetLoader(this.app, events);

        // create root entities
        this.contentRoot = new Entity('contentRoot');
        this.app.root.addChild(this.contentRoot);

        this.cameraRoot = new Entity('cameraRoot');
        this.app.root.addChild(this.cameraRoot);

        // Virtual animation camera — a completely separate Entity that the spline
        // drives directly using setLocalPosition + lookAt, bypassing the orbit
        // state machine entirely. This follows Blender's "virtual camera" pattern
        // where the animation camera and the viewport camera are independent.
        // The anim camera does NOT render — it is a pure data container whose
        // transform is consumed by PiP, video/image export, and optionally the
        // viewport in Camera View Mode.
        this.animCameraRoot = new Entity('animCameraRoot');
        this.app.root.addChild(this.animCameraRoot);

        this.animCameraEntity = new Entity('animCamera');
        this.animCameraEntity.addComponent('camera', {
            enabled: true,
            nearClip: 0.01,
            farClip: 5000,
            fov: 60
        });
        (this.animCameraEntity.camera as CameraComponent).aspectRatioMode = ASPECT_MANUAL;
        this.animCameraEntity.camera.layers = [];
        this.animCameraEntity.camera.framePasses = [];
        this.animCameraRoot.addChild(this.animCameraEntity);

        // create elements
        this.camera = new Camera();
        this.add(this.camera);

        this.cameraPath3D = new CameraPath3D();
        this.add(this.cameraPath3D);

        this.cameraPathControl = new CameraPathControl();
        this.add(this.cameraPathControl);

        events.function('camera.setPathControlEnabled', (enabled: boolean) => {
            this.cameraPathControl.setPathControlEnabled(enabled);
            const splats = this.getElementsByType(ElementType.splat) as Splat[];
            for (const s of splats) {
                s.transparency = Math.exp(enabled ? -2 : 0);
            }
        });

        this.cameraPreview = new CameraPreview();
        this.add(this.cameraPreview);

        this.splatOverlay = new SplatOverlay();
        this.add(this.splatOverlay);

        this.grid = new Grid();
        this.add(this.grid);

        this.outline = new Outline();
        this.add(this.outline);
        this.underlay = new Underlay();
        this.add(this.underlay);

        this.groupManager = new GroupManager(events);
        this.groupRenderer = new GroupRenderer(this, events);

        // Group-mode real-time transform feedback: whenever a splat in the
        // active group moves (drag gizmo / keyboard / transform panel / undo),
        // update the merged GSPlatData directly so the change is reflected in
        // the merged entity in real time — the dragged model stays INSIDE the
        // unified render, preserving its position relative to the other group
        // members (the whole point of aligning two models). To keep the drag
        // smooth, the render resolution is temporarily halved during the drag
        // (pivot.started → pivot.ended): quality loss is fine while moving,
        // since the goal is judging relative placement.
        events.on('pivot.started', () => {
            if (this.groupRenderer.isActive) {
                this.beginDragLowRes();
            }
        });

        events.on('splat.moved', (splat: Splat) => {
            if (this.groupRenderer.isActive && splat) {
                this.groupRenderer.updateSplatTransform(splat);
            }
        });

        events.on('pivot.ended', () => {
            this.endDragLowRes();
            if (this.groupRenderer.isActive) {
                // Full rebuild to ensure the merged entity is consistent
                // (build matrices, offsets, and GPU data all in sync)
                this.groupRenderer.markDirty();
            }
        });

        // 粒子特效激活/清空时切换持续渲染模式
        events.on('effects.activeChanged', (active: boolean) => {
            this.effectsActive = active;
            this.forceRender = true;
        });
    }

    // ---- 拖拽临时降分辨率（组内移动时 GPU 减负，保证统一渲染下流畅） ----

    private dragLowRes = false;
    private dragOriginalRes = { w: 0, h: 0 };

    private beginDragLowRes(): void {
        const device = this.app.graphicsDevice;
        this.dragOriginalRes = { w: device.width, h: device.height };
        const w = Math.max(1, Math.round(this.dragOriginalRes.w / 2));
        const h = Math.max(1, Math.round(this.dragOriginalRes.h / 2));
        if (this.dragOriginalRes.w !== w || this.dragOriginalRes.h !== h) {
            device.setResolution(w, h);
            this.dragLowRes = true;
        }
    }

    private endDragLowRes(): void {
        if (!this.dragLowRes) return;
        this.dragLowRes = false;
        try {
            this.app.graphicsDevice.setResolution(this.dragOriginalRes.w, this.dragOriginalRes.h);
        } catch (_) { /* best-effort */ }
    }

    start() {
        // start the app
        this.app.start();
    }

    clear() {
        const splats = this.getElementsByType(ElementType.splat);
        splats.forEach((splat) => {
            this.remove(splat);
            (splat as Splat).destroy();
        });
    }

    // add a scene element
    async add(element: Element) {
        if (!element.scene) {
            // add the new element
            element.scene = this;
            try {
                await element.add();
            } catch (error) {
                // failed initialization leaves the element half-registered:
                // unset scene so it can be retried or cleaned up instead of
                // lingering as a phantom "in-scene" element
                element.scene = null;
                throw error;
            }

            // remove() may have run while element.add() was awaiting (e.g. the
            // user deleted the splat mid-load or the scene was cleared). It sets
            // element.scene = null and fires elementRemoved, so this element must
            // NOT be pushed — otherwise it becomes an orphan: listed in
            // this.elements but absent from the scene graph, never removable.
            if (element.scene !== this) {
                return;
            }

            this.elements.push(element);

            // notify all elements of scene addition
            this.forEachElement(e => e !== element && e.onAdded(element));

            // notify listeners
            this.events.fire('scene.elementAdded', element);
        }
    }

    // remove an element from the scene
    remove(element: Element) {
        if (element.scene === this) {
            // remove from list. guard the index: if add() hasn't completed its
            // await yet the element isn't registered, and splice(-1) would
            // evict an unrelated element
            const index = this.elements.indexOf(element);
            if (index !== -1) {
                this.elements.splice(index, 1);
            }

            // notify listeners
            this.events.fire('scene.elementRemoved', element);

            // notify all elements of scene removal
            this.forEachElement(e => e.onRemoved(element));

            element.remove();
            element.scene = null;
        }
    }

    // get the scene bound
    get bound() {
        if (this.boundDirty) {
            let valid = false;
            this.forEachElement((e) => {
                const bound = e.worldBound;
                if (bound) {
                    if (!valid) {
                        valid = true;
                        this.boundStorage.copy(bound);
                    } else {
                        this.boundStorage.add(bound);
                    }
                }
            });

            this.boundDirty = false;
            this.events.fire('scene.boundChanged', this.boundStorage);
        }

        return this.boundStorage;
    }

    getElementsByType(elementType: ElementType) {
        return this.elements.filter(e => e.type === elementType);
    }

    get graphicsDevice() {
        return this.app.graphicsDevice;
    }

    private forEachElement(action: (e: Element) => void) {
        this.elements.forEach(action);
    }

    private onUpdate(deltaTime: number) {
        // 浏览态代理层切换期间主动出帧：静止时本应用按需渲染（不出帧），
        // 而 `replaceData` 要 `waitForRender()` —— 没有帧它就推不动。
        if (this._browseSwitchFrames > 0) {
            this._browseSwitchFrames--;
            this.forceRender = true;
        }

        // Fire global update FIRST so the animation timeline advances and
        // animCameraEntity receives the current frame's position/rotation
        // BEFORE Camera.onUpdate reads it in Camera View Mode.
        // Previously, Camera.onUpdate ran first and always read the
        // PREVIOUS frame's animCameraEntity state, causing a 1-frame
        // render lag that produced visible glitches with narrow FOVs (10°).
        this.events.fire('update', deltaTime);

        // allow elements to update
        this.forEachElement(e => e.onUpdate(deltaTime));

        // fire a 'serialize' event which listers will use to store their state. we'll use
        // this to decide if the view has changed and so requires rendering.
        const i = this.app.frame % 2;
        const state = this.sceneState[i];
        state.reset();
        this.forEachElement(e => state.pack(e));

        // diff with previous state
        const result = state.compare(this.sceneState[1 - i]);

        // generate the set of all element types that changed
        // M2-3：复用同一个 Set（以前每帧 4 个临时数组展开 + 1 个新 Set）
        const all = _changedTypesScratch;
        all.clear();
        for (const t of result.added) all.add(t);
        for (const t of result.removed) all.add(t);
        for (const t of result.moved) all.add(t);
        for (const t of result.changed) all.add(t);

        // 粒子特效激活时强制每帧渲染（持续动画，不参与 state diff，
        // 否则按需渲染架构下粒子永远不更新）。
        if (this.effectsActive) {
            this.app.renderNextFrame = true;
            this.forceRender = false;
            this.forceRenderFrames = 0;
        } else if (this.lockedRenderMode) {
            // **只有在真的会被渲染时才清旗标**：原来无条件 `lockedRender = false`，
            // 而这一帧的 `renderNextFrame` 可能已经被别处（上一帧残留、或 `forceRenderFrames`）
            // 置真 ⇒ 请求被静默吞掉。视频/360 导出等的是"下一帧的 postrender"，
            // 吞一帧就意味着编码进一个位姿已经变了的画面（360 还会是错的那个立方体面）。
            this.app.renderNextFrame = this.lockedRender || this.app.renderNextFrame;
            if (this.app.renderNextFrame) {
                this.lockedRender = false;
            }
        } else if (!this.app.renderNextFrame) {
            this.app.renderNextFrame = this.forceRender || all.size > 0;
        }

        // multi-frame force render for operations that need several frames
        // to complete (e.g. group rebuild where GSplat pipeline needs
        // warm-up frames for texture uploads and sorting).
        if (this.forceRenderFrames > 0) {
            this.app.renderNextFrame = true;
            this.forceRenderFrames--;
        }
        // Engine octree LOD loads chunks asynchronously; in on-demand rendering
        // keep frames coming while an active octree still has pending work so
        // the engine can poll file resources / apply LOD updates.
        if (!this.app.renderNextFrame && this.engineOctreeNeedsFrames()) {
            this.app.renderNextFrame = true;
        }
        this.forceRender = false;

        // raise per-type update events
        ElementTypeList.forEach((type) => {
            if (all.has(type)) {
                this.events.fire(`updated:${type}`);
            }
        });

        // allow elements to postupdate
        this.forEachElement(e => e.onPostUpdate());

        // V3: distance-adaptive runtime LOD switching (browsing only — gated
        // by events 'lod.allowProxy' registered by the editor).
        //
        // M3-3: 浏览态帧预算要先吃这一帧的帧间隔（它决定"该粗几档"），
        // 所以必须在切换判定**之前**喂。
        this.updateBrowseBudget(deltaTime);
        this.updateLodSwitching();
    }

    /**
     * 浏览态帧预算（M3-3）：把本帧的 rAF 帧间隔喂给预算控制器。
     *
     * 两个刻意的取舍：
     *   · **只在相机运动时采信帧时**：本应用按需渲染，静止时可能几百毫秒才出一帧，
     *     那个 `deltaTime` 是"没画东西"而不是"画得慢"，采信它会让控制器一路粗化到最粗档。
     *   · **档位上限用"预期层数"而不是"已建好的层数"**：代理层是按需构建的，
     *     构建完成前 `lodAssets.length` 是 0，若按它算上限，控制器永远停在 0 档 ⇒
     *     永远不触发构建（先有鸡还是先有蛋）。用 `planLodFractions` 的层数，
     *     控制器能在"还没有代理层"时就要求粗化，从而触发构建。
     */
    private updateBrowseBudget(deltaTime: number) {
        const enabled = (globalThis as any).__SPLATROOM_BROWSE_BUDGET__ !== false;
        this.browseBudget.enabled = enabled;
        const browse = this.events.invoke('browse.active') === true;
        this.browseBudget.setActive(browse);
        if (!enabled || !browse) return;
        // 静止帧的 deltaTime 不代表帧率（见上面的取舍）
        if (!this.cameraMotion.moving) return;

        const splats = this.getElementsByType(ElementType.splat) as Splat[];
        let levelCount = 0;
        let haveAny = false;
        for (let i = 0; i < splats.length; i++) {
            const s = splats[i];
            const have = s.lodAssets?.length ?? 0;
            if (have > 0) haveAny = true;
            const planned = planLodFractions(s.splatData?.numSplats ?? 0).length;
            const n = Math.max(have, planned);
            if (n > levelCount) levelCount = n;
        }
        // 代理层还在构建时**封在 1 档**：构建是异步的（20M 上要几秒），这期间画面仍是
        // 全分辨率的慢帧，不封住的话控制器会照着这些慢帧一路爬到最粗档，等代理层建好
        // 直接落在 2M 上 —— 而实测 7M 那层就已经能满帧（GPU 15 ms），白丢一半细节。
        if (!haveAny) levelCount = Math.min(levelCount, 1);
        this.browseBudget.note(deltaTime * 1000, levelCount, performance.now());
    }

    /**
     * Whether any active engine-octree splat still has async streaming work.
     * Used only to keep frames flowing in on-demand rendering; cheap and safe
     * when no octree is active.
     */
    private engineOctreeNeedsFrames(): boolean {
        let active = false;
        const splats = this.getElementsByType(ElementType.splat) as Splat[];
        for (let i = 0; i < splats.length; i++) {
            if (splats[i].engineOctreeActive) {
                active = true;
                break;
            }
        }
        if (!active) return false;
        const director: any = (this.app.renderer as any).gsplatDirector;
        if (!director?.camerasMap) return false;
        let needs = false;
        for (const cameraData of director.camerasMap.values()) {
            for (const layerData of cameraData.layersMap.values()) {
                const manager = layerData.gsplatManager;
                if (!manager) continue;
                if (manager.hasPendingSort || manager.world?.pendingLoadCount > 0 || manager.world?.awaitingLodUpdate) {
                    needs = true;
                    break;
                }
            }
            if (needs) break;
        }
        return needs;
    }

    /**
     * V3 runtime LOD: for each splat with proxy levels, compare the camera
     * distance to the model radius and swap to the appropriate level via
     * Splat.applyLod. Only runs while the editor's 'lod.allowProxy' gate
     * reports a non-editing browsing state; forced back to full resolution
     * otherwise. Switch cooldown lives on the splat.
     */
    private updateLodSwitching() {
        const allow = this.events.invoke('lod.allowProxy') !== false;
        // engine native octree LOD (streamed SOG, unified/WebGPU): only for an
        // unedited model in a non-export / non-selection state. When active the
        // engine streams LOD chunks itself; SplatRoom's proxy switching is skipped.
        const allowEngineOctree = this.events.invoke('lod.allowEngineOctree') === true;
        const cam = (this.camera as any)?.mainCamera;
        if (!cam) return;
        // M3-3：浏览态把"距离"这一个选择依据扩成"距离 ∪ 帧预算"（取更粗的那个）。
        const browse = this.events.invoke('browse.active') === true;
        const camPos = cam.getPosition();
        const splats = this.getElementsByType(ElementType.splat) as Splat[];
        for (let i = 0; i < splats.length; i++) {
            const s = splats[i];
            if (s.engineOctreeAsset) {
                if (s.engineOctreeActive !== allowEngineOctree) {
                    s.setEngineOctreeActive(allowEngineOctree);
                }
                if (allowEngineOctree) {
                    continue;
                }
            }
            if (!allow) {
                // editing context: never leave a proxy level active
                if (s.lodLevel !== -1) void s.applyLod(-1);
                continue;
            }
            if (performance.now() - s._lodLastSwitchAt < 1000) continue;

            // 浏览态下"预算要代理层、当前还是全分辨率"时**持续出帧**，直到切过去为止。
            // 否则会卡死在鸡生蛋里：静止 ⇒ 按需渲染不出帧 ⇒ `cameraMotion.moving` 保持上一帧的
            // true（它在 onPreRender 里更新，而没有帧就不更新）⇒ 静止切换的条件永远不成立。
            // 这段只在"等待一次停顿"期间生效，切完就停（不长期破坏按需渲染）。
            if (browse && this.browseBudget.coarseness > 0 && s.lodAssets.length > 0 && s.lodLevel < 0) {
                this._browseSwitchFrames = Math.max(this._browseSwitchFrames, 10);
            }

            const wb = s.worldBound;
            if (!wb) continue;
            const radius = wb.halfExtents.length();
            if (!(radius > 1e-6)) continue;
            const dx = wb.center.x - camPos.x;
            const dy = wb.center.y - camPos.y;
            const dz = wb.center.z - camPos.z;
            const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
            const ratio = dist / radius;

            // 代理层**按需构建**（2026-09-25）：没有代理层时先看"相机是不是真的远到需要它"，
            // 只有需要才 fire 一次 `lod.needs`（每个 splat 一次，见 Splat._lodBuildRequested）。
            // 原来是导入后立刻抢建：实测 2000 万点真实扫描件要多花约 2.9GB JS 堆
            // （10.3 → 13.1GB，`_tmp/probe-big-workflow.cjs`），而那段开销正好压在
            // "导入刚结束、用户开始框选/删除"的窗口上。
            if (!s.lodEnabled || s.lodAssets.length === 0) {
                const { near } = getLodDistances();
                // M3-3：浏览态下"预算已经要求粗化"本身就是构建理由，不必等相机拉远
                // （近距离看大模型恰恰是最需要代理层的场景 —— 实测 20M 在 focus 距离上
                //   distRatio 只有 0.06，距离判据永远不触发，而那里正是 22 fps 的地方）。
                const wantByBudget = browse && this.browseBudget.coarseness > 0;
                if (!s._lodBuildRequested && (ratio >= near || wantByBudget)) {
                    const levels = planLodFractions(s.splatData?.numSplats ?? 0).length;
                    if (levels > 0) {
                        s._lodBuildRequested = true;
                        this.events.fire('lod.needs', s);
                    }
                }
                continue;
            }

            const n = s.lodAssets.length;
            const distLevel = s.suggestLodLevel(ratio);
            let target = distLevel;
            if (browse) {
                // 两个建议取**更粗**的那个。层级语义：-1 = 全分辨率（最细），
                // 0..n-1 = 代理层（0 最粗），所以先把 -1 折算成 n 再比小。
                const fineness = (lv: number) => (lv < 0 ? n : lv);
                const f = Math.min(fineness(distLevel), fineness(this.browseBudget.levelFor(n)));
                target = f >= n ? -1 : f;
            }
            if (target !== s.lodLevel) {
                // ⚠️ 浏览态的切换**只在相机静止时执行**（M3-3 实测约束）。
                //
                // unified（引擎 GPU 排序）通路上，**运动中换数据**会让 world 的 work buffer
                // 停在旧尺寸上：20M 切到 2M 之后帧时不降反升（44.8 → 49.8 ms），而且把 splat
                // 隐藏、相机完全静止，GPU 仍稳在 45.6 ms —— 那份开销与"画了什么"无关，
                // 是每帧按旧容量整块上传（`_tmp/diag-browse-residue.cjs`）。
                // 静止时切换则干净：2M 层 16.7 ms / 59.8 fps，lit 与全分辨率一致。
                // 所以这里要求 `moving === false` —— 用户浏览时总会有停顿，代价是第一次
                // 切换要等一次停顿，换来的是"切完之后的每一帧都是真的快"。
                if (browse && target >= 0 && this.cameraMotion.moving) continue;
                // 静止时按需渲染可能根本不出帧，而 `replaceData` 里要 `waitForRender()`；
                // 主动要几帧把这次切换推完，否则它会挂在那里、下一帧又被重复发起。
                if (browse) this._browseSwitchFrames = 12;
                void s.applyLod(target);
            }
        }
    }

    // unified（引擎 GPU 排序）通路的开关：**只认 `__SPLATROOM_UNIFIED__` 这一个全局**。
    // `main.ts` 启动时把 `?unified=` 归一化成它（唯一判定来源；3.23.58 起默认开启，
    // 设备非 WebGPU 时 main.ts 会把它关回 false），探针也可以在场景构造前直接设。
    //
    // ⚠️ 必须是**读取时判定**（getter），不能在字段初始化时算一次 —— Scene 在页面加载早期就构造完，
    // 那时 `__SPLATROOM_UNIFIED__` 还没被探针/脚本设上，算一次就永远为 false
    // （实测踩过：钩子一次都不跑、句柄永远拿不到）。
    // ⚠️ 也**不要**在这里再读一次 `location.search`：两处判定来源不同、时机不同，
    // "开关到底生效没有"就取决于谁先读到（这正是 2026-09-25 踩到的那个坑）。
    private get _unifiedMaterialEnabled(): boolean {
        return (globalThis as any).__SPLATROOM_UNIFIED__ === true;
    }
    private _unifiedMaterialInstalledLogged = false;
    private _unifiedWorkBufferLogged = false;
    /** 上一次见到的"每 splat 变换"指纹（见 ensureUnifiedTransformRefresh） */
    private _unifiedTransformKey = '';

    /**
     * unified 通路：**每 splat 变换改了就必须强制重传 work buffer**。
     *
     * 为什么：unified 的 work buffer 存的是 **世界空间 center**（copy-to-workbuffer 那一步算出来的），
     * 而变换调色板（`transformPalette` 矩阵 + `transformTexture` 索引）是**运行时按帧改的纹理**。
     * 引擎只在 world「首次排序」或显式 `invalidate({workBuffer:true})` 时才重传，
     * 于是拖变换 gizmo 改完纹理、work buffer 却还是旧快照 ⇒ 画面纹丝不动
     * （这是 WebGPU 上"变换无效果"的**第二个**原因；第一个是索引纹理没绑上，
     * 见 docs/verify-套件排查结论-2026-10-08.md §1 第十一轮）。
     *
     * 指纹取 `transformPalette.version`（alloc/free/setTransform 各 +1）+
     * `transformTexture.uploadVersion`（`unlock()`/`upload()` 才会变，不会每帧抖），
     * 两者任一变化就 `force = true` 重传一次（force 绕过"每个 world 每版本只强制一次"，
     * 因为同一个 world 版本内变换可以连续改很多次 —— 拖拽就是每帧一改）。
     */
    private ensureUnifiedTransformRefresh(): boolean {
        if (!this._unifiedMaterialEnabled) {
            return false;
        }
        const splats = this.getElementsByType(ElementType.splat) as any[];
        if (!splats.length) {
            return false;
        }
        let key = '';
        for (const s of splats) {
            key += `${s.transformPalette?.version ?? 0}:${s.transformTexture?.uploadVersion ?? 0}|`;
        }
        if (key === this._unifiedTransformKey) {
            return false;
        }
        this._unifiedTransformKey = key;
        // 还要让**投影器不再复用上一帧的结果**：Patch 7 的复用 key（相机位姿/视口/world 版本/
        // 投影参数）里没有"每 splat 变换"这一项，而变换改的是**纹理** ⇒ world 版本、相机、
        // 视口全都不变 ⇒ `projector.dispatch()` 被跳过 ⇒ work buffer 明明已按新变换重传，
        // 投影仍是旧的 ⇒ 画面纹丝不动。这是"WebGPU 上拖 gizmo 无反应"的**最后一层**原因
        // （前两层：索引纹理不是引擎的流、work buffer 不重建）。
        // 这个全局被 Patch 7 的 srSortKey 读走，只在变换指纹真的变化时 +1。
        const g = globalThis as any;
        g.__SPLATROOM_TRANSFORM_VERSION__ = (Number(g.__SPLATROOM_TRANSFORM_VERSION__) || 0) + 1;
        return ensureUnifiedWorkBuffer(this, true);
    }

    private onPreRender() {
        try {
            this.onPreRenderInner();
            this.ensureUnifiedMaterialHook();
            this.ensureUnifiedTransformRefresh();
        } catch (e) {
            // 渲染循环全局防崩溃：onPreRender 内的任何异常都不允许向上抛给
            // PlayCanvas 渲染循环（否则整个 app.render() 中断，画面冻结黑屏）。
            // 记录告警并清理关键状态，让下一帧恢复。
            this.reportRenderError('prerender', e);
            this.canvasResize = null;
        }
    }

    /**
     * unified（引擎 GPU 排序）通路：每帧渲染前确保那条路用的是我们的材质。
     *
     * 为什么必须**每帧**：引擎的 `GSplatManager.update()` 每帧都会拿自己新建的 source material
     * 去覆盖 hybrid renderer 的材质（`copyMaterialSettings`），一次性装会在下一帧被冲掉。
     * 为什么放这里而不是 element：那个材质是**按 layer** 建的
     * （`app.renderer.gsplatDirector → camerasMap → layersMap → gsplatManager`），
     * 不属于任何一个 splat 元素。
     *
     * 开关关闭时（`?unified=0` / 非 WebGPU 设备）直接早退，主线行为零变化。
     */
    private ensureUnifiedMaterialHook() {
        if (!this._unifiedMaterialEnabled) {
            return;
        }
        // 一期：把 splat 元素上的调色参数喂给 unified 材质。
        // 材质是**按 layer** 的，而元素是多个 —— 单模型场景取最后一个（绝大多数情况只有一个）；
        // 多模型时这条通路目前只反映最后一个（一期已知边界，二期再谈聚合）。
        const splats = this.getElementsByType(ElementType.splat) as any[];
        const s = splats.length ? splats[splats.length - 1] : null;
        // 调色参数：**与 per-instance 同一份推导**（`src/splat/color-params.ts` 是唯一实现），
        // 曲线 LUT 纹理也从元素上取（`uCurveEnabled = 0` 时着色器整段跳过，纹理内容无所谓）。
        //
        // 二期补上 per-splat 状态（选中/锁定/删除）：状态贴图就是元素那一张（两条通路共用），
        // 取值口径**逐条对齐** `Splat.onPreRender` 里给 per-instance 材质的那几行：
        //   没有选中这个元素、或者 Tint Selection 关了 ⇒ selectedClr 传中性 (0,0,0,0)；
        //   否则用全局选中色，alpha 再乘元素自己的 selectionAlpha。
        //   Outline Selection 现在是独立开关，不再反过来关掉 Tint。
        const selectedClr = this.events.invoke('selectedClr') as { r: number, g: number, b: number, a: number };
        const unselectedClr = this.events.invoke('unselectedClr') as { r: number, g: number, b: number, a: number };
        const lockedClr = this.events.invoke('lockedClr') as { r: number, g: number, b: number, a: number };
        const isSelectedElement = !!s && this.events.invoke('selection') === s;
        const outlineSelection = this.events.invoke('view.outlineSelection') === true;
        const selectionColor = this.events.invoke('view.selectionColor') !== false;
        const cameraOverlay = this.events.invoke('camera.overlay') === true;
        const markersOnly = cameraOverlay && this.events.invoke('view.markersOnly') === true;
        const fallbackMarkers = !cameraOverlay && !selectionColor && !outlineSelection;
        // M2-3：复用模块级 scratch（缓存侧会拷到自己的持久副本，这里只是源）。
        const tintSelected = _unifiedSelected4;
        if (!isSelectedElement || !selectionColor) {
            tintSelected[0] = 0; tintSelected[1] = 0; tintSelected[2] = 0; tintSelected[3] = 0;
        } else {
            tintSelected[0] = selectedClr.r; tintSelected[1] = selectedClr.g; tintSelected[2] = selectedClr.b;
            tintSelected[3] = selectedClr.a * (s?.selectionAlpha ?? 1);
        }
        _unifiedRingSelected4[0] = selectedClr.r; _unifiedRingSelected4[1] = selectedClr.g;
        _unifiedRingSelected4[2] = selectedClr.b; _unifiedRingSelected4[3] = selectedClr.a;
        _unifiedRingUnselected4[0] = unselectedClr.r; _unifiedRingUnselected4[1] = unselectedClr.g;
        _unifiedRingUnselected4[2] = unselectedClr.b; _unifiedRingUnselected4[3] = unselectedClr.a;
        // 二期：裁剪盒。取值口径**逐条对齐** `Splat.onPreRender` 里给 per-instance 材质的那几行
        // （同一个 `events.invoke('cropBox')`、同样的 shape 枚举与半径字段），
        // 只是这里多给一个合成矩阵：`inverse(盒世界) × inverse(视图) × inverse(投影)`
        // —— 片元那边没有视空间位置可用，由顶点用它把 clip 位置换算成盒局部坐标（见着色器里的说明）。
        const crop = this.events.invoke('cropBox') as any;
        let cropParams: any = { enabled: 0 };
        if (crop && crop.enabled) {
            const cam = this.camera?.camera as any;
            if (cam) {
                clipToBoxLocal.copy(crop.pivot.getWorldTransform()).invert();
                invView.copy(cam.viewMatrix).invert();
                invProj.copy(cam.projectionMatrix).invert();
                clipToBoxLocal.mul2(clipToBoxLocal, invView);
                clipToBoxLocal.mul2(clipToBoxLocal, invProj);
                // ⚠️ 2026-10-09：上面那个 `inv(盒世界)·inv(视图)·inv(投影)` 只能用来算**角点相对中心
                // 的偏移**了 —— 它反投影的是**引擎投影器**写的 clip，而这里的视图/投影矩阵来自组件，
                // 两套一旦不一致，反投影出的世界点就偏，再被**盒子最薄的那个轴**放大：真机扫描件上
                // 盒子装得下 100% 的高斯中心，探针却读到 max|盒内坐标| = 1.02（本该 ≤0.5），关掉预览
                // 后模型成片被 discard（视口底行 99/100/100/100 → 47/68/77/59），WebGL2 同盒子纹丝不动。
                // 所以硬判内外改用**不含相机**的 `worldToBox` + 投影器写在 projCache 槽 9..11 的
                // 世界中心（见 unified-shaders.ts 的 srWorldToBox 与 Patch 10 的说明）。
                worldToBox.copy(crop.pivot.getWorldTransform()).invert();
                cropParams = {
                    enabled: 1,
                    matrix: clipToBoxLocal.data,
                    worldToBox: worldToBox.data,
                    preview: crop.preview ? 1 : 0,
                    softEdge: crop.softEdge,
                    shape: crop.shape === 'box' ? 0 : crop.shape === 'cylinder' ? 1 : 2,
                    radiusX: crop.radiusX,
                    radiusY: crop.radiusY,
                    radiusZ: crop.radiusZ,
                    height: crop.height,
                    capWidth: 0.03,
                    capAlpha: 0.25,
                    // 中心/角点混合比例：0.5 是标定出来的折中（见着色器里 srCropMix 的说明）。
                    // 探针可用 `__SPLATROOM_CROP_MIX__` 覆盖。
                    cornerMix: (globalThis as any).__SPLATROOM_CROP_MIX__ ?? 0.5
                };
            }
        }
        // 二期：粒子特效。特效值由 `Splat.setScatterProgress` 通过 `setUnifiedEffect` 写进模块状态，
        // 这里每帧补上两个**随相机变化**的矩阵（特效顶点要用它们把世界位移换算成 clip 位移）。
        // M2-3：直接挂在模块状态对象上（每帧重写这两个字段），不再每帧 spread 一份新对象；
        // `setUnifiedEffect` 重赋对象时这两个字段丢失，下一帧这里又会补上，语义不变。
        const effectParams: any = getUnifiedEffect();
        const effCam = this.camera?.camera as any;
        if (effCam) {
            viewProj.copy(effCam.projectionMatrix);
            viewProj.mul(effCam.viewMatrix);
            invViewProj.copy(viewProj).invert();
            effectParams.viewProj = viewProj.data;
            effectParams.clipToWorld = invViewProj.data;
        }
        _unifiedLocked4[0] = lockedClr.r; _unifiedLocked4[1] = lockedClr.g; _unifiedLocked4[2] = lockedClr.b; _unifiedLocked4[3] = lockedClr.a;
        const ok = ensureUnifiedMaterial(this, s ? {
            // M2-3：fill 进 per-splat 持久 scratch（零分配），缓存侧逐分量比较。
            color: fillSplatColorParams(s, splatColorParamsScratch(s)),
            curveTexture: s.curveTexture,
            stateTexture: s.stateTexture,
            stateWidth: s.stateTexture?.width ?? 1,
            selectedClr: tintSelected,
            lockedClr: _unifiedLocked4,
            showDeleted: s.showDeleted ? 1 : 0,
            // 轮廓选区开关：RT1 的两个消费者语义互斥（描边 vs 衬底），片元必须知道是哪一种。
            // 它与 Tint Selection 独立：轮廓开着时主色仍可保留染色。
            outlineMode: (outlineSelection && !markersOnly) ? 1 : 0,
            // Markers Only：保留标记，隐藏高斯本体。只画中心点（中心模式）或
            // 环带（环模式）；主线与 unified 用同一个参数名。
            markersOnly: markersOnly ? 1 : 0,
            ringSelectedOnly: fallbackMarkers ? 1 : 0,
            // 环模式（unified 侧由我们自己的着色器实现，原因见 unified-shaders.ts 里那段）：
            // ⚠️ 2026-10-24（用户明确两点需求之一："透明的雾不显示环，那环模式就没有意义了"）：
            // 环必须画在**每一个**高斯上（尤其未选中的雾），不能只画"选中元素"。unified 的材质是
            // **按 layer 全局**的（srRingSize 对所有 splat 统一生效），所以条件里不能再有
            // `isSelectedElement` —— 否则"刚开环模式、还没选中任何东西"时整个场景一个环都没有。
            // 顶层模式条的 Markers 开关统一控制中心点/环叠加层；默认关闭（与
            // SuperSplat 一致），此时选区以黄色填充显示，而不是高斯边界。
            ringSize: ((cameraOverlay || fallbackMarkers) && this.events.invoke('camera.mode') === 'rings') ?
                ((this.events.invoke('view.ringSize') as number) * 0.01) : 0,
            ringSelectedClr: _unifiedRingSelected4,
            ringUnselectedClr: _unifiedRingUnselected4,
            ringsUseGaussianColor: this.events.invoke('view.ringsUseGaussianColor') !== false ? 1 : 0,
            // All center markers (WebGL2 and unified WebGPU) are drawn by
            // SplatOverlay now. The old in-shader center path collapsed every
            // gaussian to a dot; keeping it off lets SplatOverlay draw dots
            // over the scene instead, matching SuperSplat's Markers behavior.
            centersSize: 0,
            crop: cropParams,
            effect: effectParams
        } : {});

        // 拾取：这条通路**不用**引擎的 id pass（它给不出逐高斯 id，理由与证据见
        // `src/splat/cpu-pick.ts` 的文件头 + docs/进度存档.md 探针 54~64），
        // 改由 Picker 走 CPU 实现。所以这里不再打开 `scene.gsplat.enableIds`
        // —— 那会给每个高斯多申请一条 R32U 流（2000 万点就是 80MB 显存），换不来任何东西。
        if (ok && !this._unifiedMaterialInstalledLogged) {
            this._unifiedMaterialInstalledLogged = true;
            console.log('[SplatRoom] unified 通路材质已装（引擎 GPU 排序 + 我们的着色器）');
        }
        // 同一条通路上还有一个**必须补的一次性动作**：让引擎把 splat 数据真正传进 work buffer。
        // 引擎只在 `GSplatWorld.markSorted()` 里做这件事，且条件苛刻：
        //     if (worldState && !worldState.sortedBefore) { ... rebuildWorkBuffer(...) }
        // 我们是"导入完成后再把 comp.unified 翻成 true"，那一刻 worldState 已经 sortedBefore = true，
        // 于是首传被永久跳过，之后每帧只走增量路径 ⇒ 三张数据贴图全空 ⇒ 投影器把每个 splat 都判无效
        // （实测 renderCounter = 0）⇒ 间接绘制参数 instanceCount = 0 ⇒ **一个图元都没有**。
        // 强制入口是 `world.invalidate({ workBuffer: true })`（下一帧走 forceFullRebuild 那条路）；
        // 幂等靠"每个 world 每版本只强制一次"。
        if (ensureUnifiedWorkBuffer(this) && !this._unifiedWorkBufferLogged) {
            this._unifiedWorkBufferLogged = true;
            console.log('[SplatRoom] unified 通路：已请求引擎全量重建 work buffer（补上被跳过的首传）');
        }
    }

    // 交互期降级的"施加/恢复"：幂等地把渲染分辨率缩放设成给定量。
    // 用 camera.targetSizeOverride（PiP 预览用的同一机制，camera.ts 的 setTargetSizeOverride）
    // 而不是 config.camera.pixelScale —— 后者会改画布/设备分辨率并触发 resize 反馈（实测
    // 0.5/0.35 时帧时间反而涨到 242/472 ms 且画面整体变化），不能当交互旋钮用。
    // 缩放为 1 时置回 null，恢复是逐像素精确的（实测 mean|ΔRGB| = 0）。
    private applyRenderScale(scale: number) {
        // 导出/360/快照期间**不要碰分辨率**：`startOffscreenMode()` 已经把 `targetSizeOverride`
        // 设成目标尺寸、并关掉了最终 blit，此时若发生"相机停手恢复"（导出的动画相机一直在动，
        // 降级阶梯每 300 ms 就可能走一级），这里会把覆盖值改回视口尺寸 ⇒ 导出画面分辨率不对、
        // 尺寸与内容对不上。别的每帧子系统都做了这道守卫（splat.ts / camera-preview.ts /
        // editor-lod.ts 都在 `lockedRenderMode` 时早退），这里补齐。
        if (this.lockedRenderMode) {
            // 缓存按"未施加"记账：这样离开锁定模式后第一帧会重新施加一次，不会把锁定期的
            // 值当成已生效（那会让下面的强制出帧条件恒真、按需渲染退化成持续渲染）。
            // `applyRenderScale` 的早退只看缩放值，所以还要记住"这次是跳过的"：否则锁定模式
            // 结束时若降级档位没变（同一档恢复），那一次施加会被早退吃掉、低分辨率覆盖值要等
            // 下一次档位变化才回来。
            this._renderScaleSkippedForLock = true;
            this._appliedRenderScale = 1;
            this._appliedRenderScaleBaseWidth = 0;
            this._appliedRenderScaleBaseHeight = 0;
            return;
        }
        // 锁定模式刚结束：上一档缩放必须重新施加一遍（可能被上面的跳过分录掩盖了）
        if (this._renderScaleSkippedForLock) {
            this._renderScaleSkippedForLock = false;
            this._appliedRenderScale = NaN;
        }

        // 覆盖值是按**当时**的 targetSize 算出来的绝对像素，所以判"是否已施加"必须把基准尺寸也算进去：
        // 原来只比 scale ⇒ 降级期间改窗口大小（拖动时间线面板、改窗口尺寸）时这里会早退，
        // 覆盖值留在旧尺寸上 ⇒ 画面被拉伸 + 过度模糊；而且 `_appliedRenderScale !== 1` 会让
        // 上面那条"强制出帧"恒真 ⇒ 按需渲染悄悄退化成持续渲染（白烧电）。
        const baseWidth = this.targetSize.width;
        const baseHeight = this.targetSize.height;
        const sameScale = Math.abs(scale - this._appliedRenderScale) < 1e-3;
        const sameBase = this._appliedRenderScaleBaseWidth === baseWidth &&
            this._appliedRenderScaleBaseHeight === baseHeight;
        if (sameScale && sameBase) {
            return;
        }
        this._appliedRenderScale = scale;
        this._appliedRenderScaleBaseWidth = baseWidth;
        this._appliedRenderScaleBaseHeight = baseHeight;

        const cam = this.camera;
        if (scale >= 1) {
            cam.targetSizeOverride = null;
        } else {
            cam.targetSizeOverride = {
                width: Math.max(1, Math.round(baseWidth * scale)),
                height: Math.max(1, Math.round(baseHeight * scale))
            };
        }
        cam.rebuildRenderTargets();
    }

    // 贡献剔除（M2-1 v2 第二杠杆）的"施加/恢复"：幂等地把引擎 `scene.gsplat.minContribution`
    // 设成给定量。只对 unified 通路有意义（projector compute 里的剔除判据
    // `opacity * 2π * sqrt(det) < minContribution`，被剔的点不进排序键也不进绘制）；
    // 主线（per-instance）通路没有这个消费者，开关关着时这里直接早退 —— 主线行为零变化。
    //
    // 静止值 = 引擎默认（MIN_CONTRIBUTION_BASE = 3）：v2 **不改变静止画面**，运动期只往上加，
    // 停手后精确回到基线。和 applyRenderScale 一样，导出/360/快照（lockedRenderMode）期间不碰：
    // 导出动画相机一直在动，若此时抬高剔除，导出视频会丢淡 splat。
    /**
     * 静止观察档的"最小像素尺寸剔除"阈值（引擎默认 2 px，见 playcanvas gsplat-params.js:44）。
     * 交互期（相机在动 / 降级框架已接管）一律用引擎默认值 —— 放宽只服务"停下来看"这个场景。
     */
    private static readonly MIN_PIXEL_SIZE_ENGINE_DEFAULT = 2;
    private static readonly MIN_PIXEL_SIZE_OBSERVE = 1;
    private _appliedMinPixelSize = NaN;

    /**
     * 引擎场景级 splat 预算（playcanvas 2.24.3 默认 1e6；见构造函数里的说明）。
     * 只影响 engine octree 实例的流式 LOD，不裁普通 placement。4M 对齐
     * PlayCanvas viewer 的常规目标预算（桌面 / 性能模式关闭）；覆盖见构造函数。
     */
    private static readonly ENGINE_SPLAT_BUDGET = 4_000_000;

    /** 当前该施加的阈值（含逃生门）。 */
    private observeMinPixelSize(): number {
        const override = (globalThis as any).__SPLATROOM_MIN_PIXEL_SIZE__;
        if (override === false) {
            return Scene.MIN_PIXEL_SIZE_ENGINE_DEFAULT;
        }
        const observe = typeof override === 'number' && Number.isFinite(override) && override >= 0 ?
            override : Scene.MIN_PIXEL_SIZE_OBSERVE;
        return (this.cameraMotion.moving || this.motionQuality.engaged || this.lockedRenderMode) ?
            Scene.MIN_PIXEL_SIZE_ENGINE_DEFAULT : observe;
    }

    /**
     * 施加最小像素尺寸剔除阈值（与 `applyMinContribution` 同一套记账约定：
     * 只在 unified 生效、锁定期跳过并记账、幂等早退）。
     */
    private applyMinPixelSize(value: number) {
        if (!this._unifiedMaterialEnabled) {
            return;
        }
        const gsplat = (this.app.scene as any)?.gsplat;
        if (this.lockedRenderMode) {
            // 导出/360/关键帧/旋转台（lockedRenderMode）期：**主动写导出基线**，而不是"不碰"。
            //
            // 为什么（2026-10-09 实测，`_tmp/probe-frozen-culling-impact.cjs`）：原来这里只记账、
            // 不写引擎，于是引擎保留"导出开始那一刻"的值 —— 静止观察档是 **1**（放宽值），
            // 与导出该用的引擎默认 **2** 不一致。实测这份不一致本身**看不出差别**
            // （1920x1200、776k 扫描件：1 vs 2 改了 **0.00%** 的像素；要 4 才 1.07%、8 才 6.04%），
            // 所以它不是画面问题；改成一并写下去是为了让**记账值与引擎值一致** ——
            // 否则解锁后若"想要的值"恰好也是 2（相机在动），下面的幂等早退会吃掉那次写入，
            // 引擎一直停在 1，直到状态再变一次才纠正。
            if (gsplat && gsplat.minPixelSize !== Scene.MIN_PIXEL_SIZE_ENGINE_DEFAULT) {
                gsplat.minPixelSize = Scene.MIN_PIXEL_SIZE_ENGINE_DEFAULT;
            }
            this._appliedMinPixelSize = Scene.MIN_PIXEL_SIZE_ENGINE_DEFAULT;
            return;
        }
        if (Math.abs(value - this._appliedMinPixelSize) < 1e-6) {
            return;
        }
        this._appliedMinPixelSize = value;
        if (gsplat) {
            gsplat.minPixelSize = value;
        }
    }

    private applyMinContribution(value: number) {
        if (!this._unifiedMaterialEnabled) {
            return;
        }
        const gsplat = (this.app.scene as any)?.gsplat;
        if (this.lockedRenderMode) {
            // 导出/360/关键帧/旋转台（lockedRenderMode）期：**主动把引擎值写回基线**，而不是"不碰"。
            //
            // 为什么必须写（2026-10-09 实测，`_tmp/probe-frozen-culling-impact.cjs`）：
            // 运动降级会把这个阈值从基线 3 每 50 ms ×2 往上抬，档位上限高达 800/1500/4000；
            // 只记账不写引擎 ⇒ 若**导出开始那一刻相机还在动**（指针按在画布上，或位姿在
            // `settleMs = 200 ms` 内变过 —— 视口开着「自动旋转」时位姿每帧都在变，恒真），
            // 抬高值会被冻进**整段导出**：被判掉的是淡/暗高斯，画面因此变薄、发透，
            // 正是导出视频丢淡 splat 的那个症状。实测同一帧 1920x1200（相对 mc=3）：
            //   mc=27   → 12.16% 像素变、平均 |ΔRGB| 5.7
            //   mc=300  → 21.28%、15.1
            //   mc=1500 → 29.27%、27.7
            //   mc=4000 → 32.08%、36.6（模型占屏率几乎不变、模型区平均亮度反而升高
            //            —— 被剔掉的是"薄处"的暗高斯）
            // 走菜单+对话框的路径通常早已回基线（松手到点确定远超 200 ms）⇒ 平时良性，
            // 但"导出结果不该取决于按下导出那一刻相机在不在动"，所以这里显式写回。
            // 记账仍按"锁定期跳过"记（`_minContributionSkippedForLock`），解锁后第一帧再施加一次。
            if (gsplat && gsplat.minContribution !== this.motionQuality.contributionBase) {
                gsplat.minContribution = this.motionQuality.contributionBase;
            }
            this._minContributionSkippedForLock = true;
            this._appliedMinContribution = this.motionQuality.contributionBase;
            return;
        }
        if (this._minContributionSkippedForLock) {
            this._minContributionSkippedForLock = false;
            this._appliedMinContribution = NaN;
        }
        if (Math.abs(value - this._appliedMinContribution) < 1e-6) {
            return;
        }
        this._appliedMinContribution = value;
        if (gsplat) {
            gsplat.minContribution = value;
        }
    }

    /**
     * 合并实体的 sorter 会在组建立/解散时换掉，所以按实例登记 `'updated'` 监听：
     * 没听过就登记，实例换了就换监听，组没了就摘掉并清掉"在飞"状态
     * （否则新实例会继承旧实例的"在飞"标记，又变成一发不发的死路）。
     */
    private _syncGroupSorterListener(sorter: any) {
        if (this._groupSorterRef === sorter) {
            return;
        }
        if (this._groupSorterRef?.off) {
            this._groupSorterRef.off('updated', this._onGroupSortUpdated, this);
        }
        this._groupSorterRef = sorter ?? null;
        _groupSorter.reset();
        if (sorter?.on) {
            sorter.on('updated', this._onGroupSortUpdated, this);
        }
    }

    // 场景里的高斯点总数（没有 timestamp query 时，降级只能按模型规模判断，见 MotionQuality）
    private splatCount() {
        let total = 0;
        const elements = this.getElementsByType(ElementType.splat) as Splat[];
        for (let i = 0; i < elements.length; i++) {
            total += elements[i].numSplats ?? 0;
        }
        return total;
    }

    /**
     * 分级策略接线（2026-09-22）：模型规模档位或设备档位一变，就按 `runtimePolicy()` 重设
     * 交互期降级的阶梯与门槛。设备事实只读一次（适配器不会中途变），档位用"键"比较避免每帧重算。
     */
    private applyTierPolicy() {
        const info = this.tierPolicy();
        const key = `${info.tier}|${info.device}`;
        if (key === this._tierPolicyKey) {
            return;
        }
        this._tierPolicyKey = key;
        this.motionQuality.applyPolicy(info.policy);
        this.events.fire('tier.policyChanged', info);
    }

    /**
     * 当前分级（模型规模档位 × 设备档位）与对应策略。
     * 既能给 UI 显示，也能给探针/套件断言（`scene.events.invoke('tier.policy')`）。
     *
     * @returns 点数、模型档位、设备档位与完整运行时策略
     */
    tierPolicy(): { numSplats: number; tier: string; device: string; policy: RuntimePolicy } {
        // 设备事实缓存：只有"强制档位"这个开关变化时才重读（真机上适配器不会变）
        const forced = (globalThis as any).__SPLATROOM_DEVICE_CLASS__ ?? null;
        if (!this._deviceFacts || this._deviceFacts.forcedClass !== forced) {
            this._deviceFacts = readDeviceFacts(this.app.graphicsDevice);
        }
        const numSplats = this.splatCount();
        return {
            numSplats,
            tier: splatTier(numSplats),
            device: deviceClass(this._deviceFacts),
            policy: runtimePolicy(numSplats, this._deviceFacts)
        };
    }

    private onPreRenderInner() {
        // P2 主渲染前校验：PiP 的 sorter/orderTexture swap 只在 onPostRender 的
        // try/finally 窗口内存在，正常时主渲染永远看不到 PiP 状态。若上一帧
        // finally 未执行（异常逃逸/竞态），这里会在主渲染前发现残留并强制恢复，
        // 防止主视角用 PiP 相机排序结果渲染（"PiP 入侵主视角"）。
        if (this.cameraPreview?.pipSwapActive) {
            console.error('[Scene.onPreRender] 检测到 PiP sorter swap 残留（上一帧未恢复），强制恢复主管线，防止 PiP 入侵主视角！');
            this.cameraPreview.forceRestorePipState();
        }

        // IMPORTANT: do NOT set canvas.width/height directly. The browser
        // automatically resizes the WebGL framebuffer on canvas.width writes,
        // but PlayCanvas's `graphicsDevice.width/height` and render-target
        // caches are NOT updated to match. The next splat/material draw then
        // uses a stale viewport, producing "near small / far big" / FOV
        // distortion / blank regions in the rendered output. Resizing the
        // bottom time-line panel triggers a ResizeObserver on the contentRoot
        // → canvasResize set → next prerender fires this branch → the canvas
        // gets resized → graphicsDevice diverges from canvas. Always go
        // through PlayCanvas's `graphicsDevice.setResolution()` which updates
        // BOTH the canvas and the device atomically and fires 'resizecanvas'
        // so every subsystem (splat layer, group renderer, targetSize,
        // projection matrices) re-syncs.
        if (this.canvasResize) {
            this.app.graphicsDevice.setResolution(this.canvasResize.width, this.canvasResize.height);
            this.canvasResize = null;
        }

        // sync group renderer (may create/destroy merged entity)
        this.groupRenderer.sync();

        // 合并渲染兜底：与 src/splat.ts onPreRender 的主视图排序兜底一致。
        // 引擎排序链路依赖 culler 每帧把主相机 push 进 instance.cameras[]，
        // 但大模型/特定场景下 cameras 可能不填充 → update() 的 sort() 分支
        // 不执行 → worker 排序冻结在初始相机 → 相机移动后"近小远大"。
        // 这里每帧用主相机强制排序合并实体（合并/在飞/超时由 _groupSorter 负责）。
        if (this.groupRenderer.isActive) {
            const mergedInst = (this.groupRenderer as any).mergedEntity?.gsplat?.instance;
            const mainCamNode = (this.camera as any)?.mainCamera as any;
            // 排序回包（引擎 GSplatSorter 收到 worker 结果时 fire 'updated'）：
            // `_groupSorter` 靠它清"在飞"并把攒下的最新位姿补发一次。
            // 合并实例会被创建/销毁，所以按实例登记/摘除监听，并同时 reset 状态。
            this._syncGroupSorterListener(mergedInst?.sorter);
            if (!mainCamNode) {
                // 主相机引用缺失：合并实体排序兜底无法取相机姿态 → worker 排序
                // 冻结在初始相机（"近小远大"）。异常状态，一次性告警暴露。
                if (!this._warnedGroupNoMainCam) {
                    this._warnedGroupNoMainCam = true;
                    console.warn('[Scene.onPreRender] mainCamNode 缺失：合并实体排序兜底被跳过，相机移动时深度排序可能冻结（近小远大）。camera.mainCamera 未就绪？');
                }
            }
            if (mergedInst?.sorter && mainCamNode) {
                // Per-frame sort with tightened epsilon (same rationale as
                // splat.ts onPreRender). Engine's 1e-3 epsilon drops slow
                // rotation frames; we mirror the math with 1e-6 epsilon so
                // every frame dispatches a fresh sort request.
                const camWorld = mainCamNode.getWorldTransform();
                camWorld.getTranslation(_groupSortCamPos);
                camWorld.getZ(_groupSortCamDir);
                const modelWorld = mergedInst.meshInstance.node.getWorldTransform();
                _groupSortInvModel.copy(modelWorld).invert();
                _groupSortInvModel.transformPoint(_groupSortCamPos, _groupSortLocalPos);
                _groupSortInvModel.transformVector(_groupSortCamDir, _groupSortLocalDir);
                const dx = _groupSortLocalPos.x - _groupSortLastPos.x;
                const dy = _groupSortLocalPos.y - _groupSortLastPos.y;
                const dz = _groupSortLocalPos.z - _groupSortLastPos.z;
                const ddx = _groupSortLocalDir.x - _groupSortLastDir.x;
                const ddy = _groupSortLocalDir.y - _groupSortLastDir.y;
                const ddz = _groupSortLocalDir.z - _groupSortLastDir.z;
                if (dx * dx + dy * dy + dz * dz > 1e-12 ||
                    ddx * ddx + ddy * ddy + ddz * ddz > 1e-12) {
                    _groupSortLastPos.copy(_groupSortLocalPos);
                    _groupSortLastDir.copy(_groupSortLocalDir);
                    // Direct worker dispatch (same rationale as splat.ts:
                    // engine sorter.setCamera doesn't accept forceUpdate, and
                    // worker epsilon 1e-3 short-circuits our 1e-6 detections).
                    // 合并/在飞/超时/补发全部交给 _groupSorter —— 与主通路同一套语义，
                    // 不再碰引擎里不存在的 _sortInFlight / _pendingCamera（见上面的说明）。
                    _groupSorter.dispatch(mergedInst.sorter, _groupSortLocalPos, _groupSortLocalDir);
                }
            }
        }

        // update render target size
        this.targetSize.width = Math.ceil(this.app.graphicsDevice.width / this.config.camera.pixelScale);
        this.targetSize.height = Math.ceil(this.app.graphicsDevice.height / this.config.camera.pixelScale);

        // 相机运动状态（本帧位姿对比 + 指针按下），必须在元素渲染之前更新：
        // 交互期降级（motion-quality）与 GPU 计时的帧标签都读它。
        this.cameraMotion.update(
            this.camera.position,
            this.camera.forward,
            !!this.camera.userDragging,
            performance.now()
        );

        // ---- "停手"这一帧必须真的到来（2026-09-21 第六轮）------------------------------------
        // 本应用按需渲染，而"相机停了"只能由**下一帧**观察到（cameraMotion.moving 是时间戳判定）。
        // 用户松手后不再有指针事件 ⇒ 没有自然帧 ⇒ `_wasMoving && !moving` 那段永远不执行：
        // 既不补"停手后的干净排序"，也没有帧去消费已完成排序的结果。
        // 大模型上这条被"降级期间一直出帧到恢复"掩盖了，不降级（小模型/快机器）时才暴露：
        // 实测 2000 点夹具在 2.2 s 快转结束后 1.2 s 内 `worker.postMessage` = **0** 次。
        // 这里给手势挂一个一次性定时器：落在静默点之后要一帧；若那一帧发现还在动，就再挂一次
        // （程序化旋转期间 ≈4 fps 的兜底帧，代价可忽略；真拖拽本来每帧都有指针事件）。
        if (this.cameraMotion.moving) {
            if (this._settleFrameTimer === 0) {
                this._settleFrameTimer = setTimeout(() => {
                    this._settleFrameTimer = 0;
                    this.forceRender = true;
                }, 260);
            }
        } else if (this._settleFrameTimer !== 0) {
            clearTimeout(this._settleFrameTimer);
            this._settleFrameTimer = 0;
        }

        // 交互期降级：需要 GPU 每帧耗时来判断"值不值得降"，所以策略开着时就把 profiler 打开。
        // 实测代价可忽略（20M 上开/关的帧 p50 都是 ~69.6ms）；排障可整体关掉：
        //   window.__SPLATROOM_MOTION_QUALITY__ = false
        const qualityEnabled = (globalThis as any).__SPLATROOM_MOTION_QUALITY__ !== false;
        this.motionQuality.enabled = qualityEnabled;
        if (qualityEnabled && !this.gpuFrameTiming.enabled) {
            this.gpuFrameTiming.setEnabled(true);
        } else if (!qualityEnabled && this.gpuFrameTiming.enabled) {
            this.gpuFrameTiming.setEnabled(false);
        }

        // 贡献剔除（v2 第二杠杆）的总开关，与上面同一个约定：
        //   window.__SPLATROOM_MOTION_CONTRIBUTION__ = false
        // 只关贡献剔除、保留分辨率阶梯 —— 两杠杆可独立回归。
        this.motionQuality.contributionEnabled =
            qualityEnabled && (globalThis as any).__SPLATROOM_MOTION_CONTRIBUTION__ !== false;

        this.gpuFrameTiming.noteFrame(this.cameraMotion.moving);
        this.bindPointerActivity();

        // 分级策略：模型规模/设备档位变了才重设阶梯与门槛（见 src/core/splat-tier.ts）
        this.applyTierPolicy();

        const qualityChanged = this.motionQuality.update(
            // ⚠️ 工具交互（在画布上按住指针：涂抹/框选/拖拽手柄）**也要**算"在交互"。
            // 为什么（2026-10-02 实测，`_tmp/probe-paint-lag.cjs`）：降级条件原本是 `... && moving`
            // （见 core/motion-quality.ts:257），只有**相机在动**才降级。而画笔/选框恰恰是
            // **相机不动**时操作的 ⇒ 20M 模型上实测：鼠标按住涂抹时逐帧 rAF **71.6ms（≈14fps）**、
            // pointermove 事件延迟 p50 **48.9ms（61/61 次超 33ms）**，画笔圆圈肉眼可见地跟不上手；
            // 同期的 `motionQuality.autoEngaged` 已经是 **true**（系统知道慢），只差这一个条件。
            // 安全性：自动降级仍受 `autoEngaged` 把关（小模型/够快的机器不会进这条），
            // 所以这里只是把"已经武装好的降级"在工具交互期间放行。
            // 逃生门：`window.__SPLATROOM_POINTER_QUALITY__ = false` 可关掉这条附加条件。
            (this.cameraMotion.moving ||
                ((globalThis as any).__SPLATROOM_POINTER_QUALITY__ !== false && this._pointerActive)),
            this.splatCount(),
            this.gpuFrameTiming.supported,
            // 用"最近若干静止帧的峰值"而不是最后一帧：本应用按需渲染，空闲时可能只出几帧空转帧
            // （实测 0.075 ms），拿最后一帧当依据会在用户一停手就解除武装
            this.gpuFrameTiming.settledSpanPeak,
            this.gpuFrameTiming.lastMovingGpuMs,
            performance.now(),
            // 运动帧峰值：判"要不要降级"也必须看运动帧 —— 静止帧在补丁 7 之后不付排序/投影的钱，
            // 只按它判会漏掉"静止看着还行、一拖就掉帧"（用户报的飞行模式顿挫）。
            // 详见 src/core/motion-quality.ts 的 update() 与 src/core/gpu-frame-timing.ts。
            this.gpuFrameTiming.movingSpanPeak
        );
        if (qualityChanged) {
            this.applyRenderScale(this.motionQuality.renderScale);
        }
        // 贡献剔除：与分辨率不同，它的步进频率高（50 ms），不能只在 qualityChanged 时施加 ——
        // 每帧幂等地对一次当前值即可（未变化时早退，代价是浮点比较）
        this.applyMinContribution(this.motionQuality.minContribution);

        // 静止观察档：放宽"最小像素尺寸剔除"（引擎默认 2 px）。为什么需要（2026-10-02 现场实测）：
        // 用户那份 2000 万点模型尺度 ~8600 单位，为了看到裁剪盒必须把相机拉远；而拉远后绝大多数
        // 高斯的投影尺寸跌到 2 px 以下被引擎成片剔除 —— 现场实测画出的高斯数
        // 754,834 → 153,682 → 93,018 → 44,926 → 17,686 → **7,701**（24 倍塌陷），模型因此"看不见了"，
        // 拉近才回来。静止时放宽这个阈值不花交互帧的代价（要求交互时仍是引擎默认）。
        // 逃生门：`window.__SPLATROOM_MIN_PIXEL_SIZE__ = <number>` 覆盖静止档；
        //         置为 `false` 完全关闭这条放宽（回到引擎默认，行为与之前一致）。
        this.applyMinPixelSize(this.observeMinPixelSize());

        // 停手后的收尾：给每个 splat 补一帧"干净排序"，让静止画面用的是最终位姿的顺序。
        // 为什么要显式做：`_sortSettleAt` 那套启发式只在"被闸门挡下的帧"里才会武装，
        // 实测存在"整段手势结束却没有补帧"的情况（`verify-motion-quality.cjs` 抓到的就是它）。
        if (this._wasMoving && !this.cameraMotion.moving) {
            const splats = this.getElementsByType(ElementType.splat) as Splat[];
            for (let i = 0; i < splats.length; i++) {
                if (splats[i].visible) {
                    splats[i].forceSettleSort();
                }
            }
            this._settleSortArmedAt = performance.now();
        }
        this._wasMoving = this.cameraMotion.moving;

        // 补帧欠着的时候必须继续出帧：本应用按需渲染，而"停手"那一刻正好是它想停的时候，
        // 不强制的话那一帧永远不会到来（实测：武装了 deadline 却 0 次派发）。
        // 加一个上限，避免 sorter 异常时无限出帧。
        let settleSortPending = false;
        if (this._settleSortArmedAt !== 0) {
            const splats = this.getElementsByType(ElementType.splat) as Splat[];
            for (let i = 0; i < splats.length; i++) {
                if (splats[i].visible && splats[i].sortSettlePending) {
                    settleSortPending = true;
                    break;
                }
            }
            if (!settleSortPending || performance.now() - this._settleSortArmedAt > 1500) {
                this._settleSortArmedAt = 0;
                settleSortPending = false;
            }
        }

        // 降级期间保持渲染，直到"恢复全分辨率"那一帧真正发生：本应用是按需渲染的，
        // 相机停手后不再有自然帧，若就此停住，画面会一直停在低分辨率（实测：不加这一条时
        // verify-motion-quality 的"停手恢复"一项失败，override 一直挂在 896x537）。
        // 恢复施加完（engaged=false 且缩放回到 1）就不再强制渲染，不会白烧电。
        //
        // 2026-09-21 第六轮补上"排序在飞也要出帧"：排序结果是**异步**回来的，本应用按需渲染，
        // 若最后一次派发之后不再出帧，那份排序永远不会被 applyPendingSorted 消费
        // （小模型上实测：停手后 0 次派发、顺序停在旧值）。在飞标记有 3 s 超时兜底，不会无限出帧。
        let sortInFlight = false;
        {
            const splats = this.getElementsByType(ElementType.splat) as Splat[];
            for (let i = 0; i < splats.length; i++) {
                if (splats[i].visible && splats[i].sortInFlight) {
                    sortInFlight = true;
                    break;
                }
            }
        }
        // （贡献剔除的恢复：applyMinContribution 在本帧 prerender 里就把引擎参数放回基线，
        // 本帧即按全量渲染，不需要额外的补帧条件；"engaged 期间持续出帧"已被上面覆盖，
        // 这里只兜"贡献单独生效、分辨率一直是 1"的场合 —— 停手后最后一帧必须真正发生。）
        if (settleSortPending || sortInFlight || this.motionQuality.engaged || this._appliedRenderScale !== 1 ||
            (!Number.isNaN(this._appliedMinContribution) &&
                Math.abs(this._appliedMinContribution - this.motionQuality.contributionBase) > 1e-6)) {
            this.forceRender = true;
        }

        this.forEachElement(e => e.onPreRender());

        this.events.fire('prerender', this.camera.displayTransform);

        // debug - display scene bound
        // ⚠️ playcanvas 2.24：`app.drawWireAlignedBox()` / `drawWireSphere()` / `drawMesh()` 等
        //    在 AppBase 上已变成**空壳 no-op**（framework/app-base.js:673-686），
        //    必须直接走 `scene.immediate.drawWireAlignedBox(min, max, color, depthTest, layer, mat)`。
        if (this.config.debug.showBound) {
            const imm = this.app.scene.immediate;
            const defLayer = this.app.scene.defaultDrawLayer;
            // when a group is active, show unified group bound instead of per-splat
            if (this.groupRenderer.isActive) {
                const gb = this.groupRenderer.worldBound;
                if (gb) {
                    imm.drawWireAlignedBox(gb.getMin(), gb.getMax(), Color.YELLOW, true, defLayer, undefined);
                }
            } else {
                // draw element bounds
                this.forEachElement((e: Element) => {
                    if (e.type === ElementType.splat) {
                        const splat = e as Splat;

                        const local = splat.localBound;
                        imm.drawWireAlignedBox(
                            local.getMin(),
                            local.getMax(),
                            Color.RED,
                            true,
                            defLayer,
                            splat.entity.getWorldTransform());

                        const world = splat.worldBound;
                        imm.drawWireAlignedBox(world.getMin(), world.getMax(), Color.GREEN, true, defLayer, undefined);
                    }
                });
            }

            // draw scene bound
            imm.drawWireAlignedBox(this.bound.getMin(), this.bound.getMax(), Color.BLUE, true, defLayer, undefined);
        }
    }

    private onPostRender() {
        try {
            this.onPostRenderInner();
        } catch (e) {
            // 渲染循环全局防崩溃：同 onPreRender，异常不向上抛，避免渲染中断。
            this.reportRenderError('postrender', e);
        }
    }

    private onPostRenderInner() {
        this.forEachElement(e => e.onPostRender());

        // handle eyedropper pick request
        if (this.pickColorRequest) {
            // **先取走请求再读像素**：原来清标志在读取之后，`gl` 在 WebGPU 上不存在 ⇒
            // `readPixels` 抛异常 ⇒ 标志永远不清、每帧重入（`pickColor.request` 还会置
            // forceRender）⇒ 吸管一直没反应 + 控制台每 5 s 一条渲染异常。
            const request = this.pickColorRequest;
            this.pickColorRequest = null;

            const device = this.app.graphicsDevice as any;
            if (!device.isWebGL2 || !device.gl) {
                // WebGPU 后端没有 gl.readPixels。**明确不做**而不是静默失败：告诉调用方这次
                // 取色不可用（走 picker 那条 GPU 回读通路是另一件事，见 docs/待办）。
                console.warn('[Scene] 吸管取色在 WebGPU 后端不可用（gl.readPixels 不存在），本次请求已丢弃');
            } else {
                const gl = device.gl as WebGL2RenderingContext;
                const pixels = new Uint8Array(4);
                gl.readPixels(request.x, request.y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
                this.events.fire('pickColor.result', {
                    r: pixels[0] / 255,
                    g: pixels[1] / 255,
                    b: pixels[2] / 255
                });
            }
        }

        this.events.fire('postrender');
    }

    // 渲染循环异常告警：节流输出（同一阶段 5 秒内最多打印一次），避免
    // 异常持续发生时每帧刷屏拖垮控制台。
    private _lastRenderErrorTime: Record<string, number> = {};
    private reportRenderError(phase: 'prerender' | 'postrender', e: unknown) {
        const now = Date.now();
        const last = this._lastRenderErrorTime[phase] ?? 0;
        if (now - last < 5000) {
            return;
        }
        this._lastRenderErrorTime[phase] = now;
        const detail = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
        console.error(`[Scene.on${phase === 'prerender' ? 'Pre' : 'Post'}Render] 渲染循环异常（已捕获防止崩溃，5s 内不再重复）:\n${detail}`);
    }
}

export { SceneConfig, Scene };
