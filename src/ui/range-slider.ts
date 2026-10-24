import { Container, Label } from '@playcanvas/pcui';

import { i18n } from './localization';
import { MIN_THICKNESS } from '../core/selection-flags';

/**
 * 选区范围的一行（一个轴）：一条轨道 + **两个带字的方块滑块**，块里写轴标签（最近/最远、左/右、上/下）。
 *
 *   ----■------------■----
 *
 * **两个滑块永远停在固定位置**（轨道 20% / 80%），拖动是"推一下"：按住往一边推，值跟着变，
 * **松手滑块自动回到原位**，值留在你推到的地方。所以面板看起来永远一样，新手不用找把手。
 *
 * **推得越远越快、越近越精确**：值的变化量不是指针位移的直线，而是
 *
 *     offset(dx) = sign(dx) · BASE · ( |dx| + dx² / (2·GROWTH) )
 *
 * 起点附近 ≈ BASE 值/px（BASE = 0.02，即 0.1 需要一个 5px 的小动作，能一格一格地抠），
 * 推到轨道端点（440px）已经是 ~57 个单位 —— 想快就多推一点，想慢就少推一点，同一手势里都做得到。
 *
 * 拖动过程中**比例尺一动不动**（窗口在 pointerdown 冻结），松手才按新的选区把轨道重新排好，
 * 于是两个滑块回到固定位置 —— 用户看到的只有"滑块归位"，没有尺度在手里变。
 *
 * 一行里没有任何数字（没有数字框、也没有浮出来的读数），块里的字是唯一文字。
 */
export interface RangeValue {
    /** 低端边界（方块） */
    low: number;
    /** 高端边界（方块） */
    high: number;
    /** 扩边到哪（默认等于 low / high = 不扩边）。面板不再画它，语义仍由 API / 选择逻辑使用 */
    outerLow: number;
    outerHigh: number;
}

export interface RangeSliderOptions {
    /** data-axis 属性值（验证脚本用它定位某一轴） */
    axis: string;
    /** 低端 / 高端标签的本地化键 */
    lowKey: string;
    highKey: string;
    /** 轨道值域上下限 */
    min: number;
    max: number;
    /** 初始值 */
    value: RangeValue;
    /** 拖动时回调（已夹好范围、按 step 吸附、链式约束修好） */
    onChange: (value: RangeValue) => void;
}

type HandleName = 'low' | 'high';

const HANDLES: HandleName[] = ['low', 'high'];

const STEP = 0.1;
/** 两个滑块的固定停靠位置（轨道比例） */
const HOME_LOW = 0.2;
const HOME_HIGH = 0.8;
/** 推杆手感：起点灵敏度（值/px）与"加速度"（推到多远灵敏度翻倍） */
const NUDGE_BASE = 0.02;
const NUDGE_GROWTH = 40;
/** 方块宽度 = 标签宽度 + 这个内边距 */
const BLOCK_PADDING = 14;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const snap = (value: number) => Math.round(value / STEP) * STEP;

/** 指针位移 -> 值的变化量（非线性：越远越快） */
const nudge = (dx: number) => {
    const magnitude = Math.abs(dx);
    return Math.sign(dx) * NUDGE_BASE * (magnitude + (magnitude * magnitude) / (2 * NUDGE_GROWTH));
};

class RangeSlider {
    /** 整行（PCUI Container 的 dom），调用方把它 append 进面板 */
    row: HTMLElement;

    private track: HTMLDivElement;

    private core: HTMLDivElement;

    private blocks: Record<'low' | 'high', HTMLDivElement>;

    private labels: Record<'low' | 'high', Label>;

    private handles: Record<HandleName, HTMLDivElement>;

    /**
     * "外扩段"（翅膀）：core 之外、outer 之内的那一段。**更细更淡**地画在橙带同一水平线上，
     * 让"往外推过的距离"看得见 —— 否则滑块钉在 20% / 80%、带被 46px 宽的方块遮住，
     * 小幅扩边（< 半个块宽）在画面上完全没反馈（2026-10-22 用户反馈）。
     */
    private wings: Record<'low' | 'high', HTMLDivElement>;

    private min: number;

    private max: number;

    private _value: RangeValue;

    private onChange: (value: RangeValue) => void;

    private dragging: HandleName | null = null;

    // 拖动期间比例尺冻结：pointerdown 时的窗口整张留用，松手才重新排版（滑块归位）
    private dragView: { min: number, max: number } | null = null;

    private dragGrabX = 0;

    private dragGrabValue = 0;

    /** 被拖的滑块在轨道上的临时位置（比例），松手就回 HOME */
    private dragFraction: number | null = null;

    /** 手势起点快照（core + outer）。往外推/往里收都从它算，保证拖动过程中每一步都幂等 */
    private dragGrab: RangeValue | null = null;

    // 值 -> 轨道的窗口（拖动期间冻结）
    private view = { min: 0, max: 100 };

    constructor(options: RangeSliderOptions) {
        const { axis, lowKey, highKey, min, max } = options;

        const row = new Container({ class: 'select-range-row' });
        row.dom.setAttribute('data-axis', axis);

        const track = document.createElement('div');
        track.classList.add('select-range-track');

        const core = document.createElement('div');
        core.classList.add('select-range-band', 'select-range-core');

        this.blocks = {} as Record<'low' | 'high', HTMLDivElement>;
        this.labels = {} as Record<'low' | 'high', Label>;
        this.handles = {} as Record<HandleName, HTMLDivElement>;
        this.wings = {} as Record<'low' | 'high', HTMLDivElement>;

        const makeBlock = (side: HandleName, key: string) => {
            const block = document.createElement('div');
            block.classList.add('select-range-block', `select-range-block-${side}`);
            block.setAttribute('data-block', side);
            const label = new Label({ class: 'select-range-label', text: '' });
            i18n.bindText(label, key);
            block.appendChild(label.dom);
            return { block, label };
        };

        const lowBlock = makeBlock('low', lowKey);
        const highBlock = makeBlock('high', highKey);
        this.blocks.low = lowBlock.block;
        this.blocks.high = highBlock.block;
        this.labels.low = lowBlock.label;
        this.labels.high = highBlock.label;

        for (const name of HANDLES) {
            const handle = document.createElement('div');
            handle.classList.add('select-range-handle');
            handle.setAttribute('data-handle', name);
            handle.tabIndex = 0;
            handle.title = i18n.t('select-toolbar.rangeHandleHint');
            this.handles[name] = handle;

            const wing = document.createElement('div');
            wing.classList.add('select-range-wing', `select-range-wing-${name}`);
            this.wings[name] = wing;
        }

        // paint order: rail, the two faded "wings" (outer beyond core), the selected band,
        // the two labelled blocks, then the grips
        track.appendChild(this.wings.low);
        track.appendChild(core);
        track.appendChild(this.wings.high);
        track.appendChild(this.blocks.low);
        track.appendChild(this.blocks.high);
        track.appendChild(this.handles.low);
        track.appendChild(this.handles.high);

        const wrap = document.createElement('div');
        wrap.classList.add('select-range-track-wrap');
        wrap.appendChild(track);
        row.dom.appendChild(wrap);

        this.row = row.dom;
        this.track = track;
        this.core = core;
        this.min = min;
        this.max = max;
        this._value = { ...options.value };
        this.onChange = options.onChange;

        this.commit(this._value, false);

        const beginDrag = (name: HandleName) => (e: PointerEvent) => {
            e.preventDefault();
            e.stopPropagation();
            this.dragging = name;
            this.computeView();
            // 比例尺在按下的一刻冻结，整个拖动过程不变
            this.dragView = { ...this.view };
            this.dragGrabX = e.clientX;
            this.dragGrabValue = this._value[name];
            // 整个手势的**基点快照**：往外推以 outer 为基线（否则已有外扩段时第一下会跳），
            // 往内推以 core 为基线（这样"先收外扩段、再收 core"的分配每帧都从同一个原点算，幂等）
            this.dragGrab = { ...this._value };
            this.dragFraction = name === 'low' ? HOME_LOW : HOME_HIGH;
            track.setPointerCapture(e.pointerId);
            this.handles[name].classList.add('dragging');
            this.blocks[name].classList.add('dragging');
            this.render();
        };

        this.blocks.low.addEventListener('pointerdown', beginDrag('low'));
        this.blocks.high.addEventListener('pointerdown', beginDrag('high'));
        this.handles.low.addEventListener('pointerdown', beginDrag('low'));
        this.handles.high.addEventListener('pointerdown', beginDrag('high'));

        track.addEventListener('pointermove', (e: PointerEvent) => {
            if (!this.dragging) {
                return;
            }
            // 自愈（2026-10-21 夜，用户报"滑块回不到原位、之后滚轮缩放就混乱"）：
            // 如果按键已经全部松开却还在收 pointermove（pointerup 丢失 / 滚轮缩放把捕获抢走），
            // 原来会把**悬停**当成拖拽继续改选区 —— 手柄钉在最后位置、选区随鼠标乱跳，
            // 再滚轮缩放就彻底乱套。这里就地收尾，下一次移动恢复正常。
            if (e.pointerType === 'mouse' && e.buttons === 0) {
                this.clearDragState();
                return;
            }
            const rect = this.trackRect();
            if (rect.width <= 0) {
                return;
            }
            const dx = e.clientX - this.dragGrabX;
            // 值按非线性手感走（越远越快）；滑块本身 1:1 跟手，但停在轨道里不会跑出去。
            // 方向决定语义：背离抓取点（近端向左 / 远端向右）= 向外扩边，朝抓取点 = 向内收芯。
            const expand = this.dragging === 'low' ? dx < 0 : dx > 0;
            // 推杆推的是**同一条线**（起点取 outer 的外沿），只是方向不同：
            //   往外 → 线往外走，只拉长外扩段（core 钉住）；
            //   往内 → 线往内走，先收外扩段，越过 core 之后才带着 core 一起收。
            // 这样"外扩多少、就要收多少"完全对称，且每帧都从手势起点快照算（幂等）。
            const grab = this.dragGrab;
            const grabLine = grab ? (this.dragging === 'low' ? grab.outerLow : grab.outerHigh) : this.dragGrabValue;
            this.setHandle(this.dragging, grabLine + nudge(dx), expand, grab ?? undefined);
            const home = this.dragging === 'low' ? HOME_LOW : HOME_HIGH;
            this.dragFraction = clamp(home + dx / rect.width, 0, 1);
            this.render();
        });

        const endDrag = (e: PointerEvent) => {
            if (this.dragging) {
                this.clearDragState();
                if (e && typeof e.pointerId === 'number' && track.hasPointerCapture(e.pointerId)) {
                    track.releasePointerCapture(e.pointerId);
                }
            }
        };

        track.addEventListener('pointerup', endDrag);
        track.addEventListener('pointercancel', endDrag);
        // 捕获被浏览器/别处抢走时同样要收尾（否则 dragging 永远留着 -> 手柄钉住）
        track.addEventListener('lostpointercapture', endDrag);

        // 兜底（2026-10-21，用户报"滑块不退回"）：指针在轨道外抬起 / 捕获丢失 / 窗口失焦时，
        // track 上的 pointerup 可能收不到 —— `dragging` 与 `dragFraction` 就会永远留着，手柄
        // 钉在拖动位置、之后任何 render 都不再回固定位。窗口级监听做最后一道清理。
        const cancelDrag = () => this.clearDragState();
        window.addEventListener('pointerup', cancelDrag, true);
        window.addEventListener('pointercancel', cancelDrag, true);
        window.addEventListener('blur', cancelDrag);

        for (const name of HANDLES) {
            this.handles[name].addEventListener('keydown', (e: KeyboardEvent) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') {
                    return;
                }
                e.preventDefault();
                e.stopPropagation();
                const step = (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 1 : STEP);
                // 基线取 outer 的外沿（有外扩段时）：这样 ← 是继续往外扩、→ 是先把外扩段收回来，
                // 与鼠标推杆的语义一致；没有外扩段时 outer == core，行为与以前完全相同。
                const cur = this._value;
                const base = name === 'low' ? cur.outerLow : cur.outerHigh;
                this.setHandle(name, base + step);
            });
        }
    }

    /** 外部写值（手势/复位回写），不回调 onChange。 */
    set value(value: RangeValue) {
        // ⚠️ 2026-10-21 教训：这里**绝不能**解除拖动状态。
        // 拖动中 `setHandle` → onChange → editor 应用选区 → 回发 `selection.depthRange` →
        // `selection-depth-bar.sync()` 调 `slider.value = …`。之前在这里把 `dragging` 清掉，
        // 于是"按下后移动一下就再也拖不动"（用户报"几个滑块都动不了了"）。
        // 拖动中被外部回写是**常态**（同步的是同一个值），保留 dragging / dragView / dragFraction。
        // 真正需要兜底的是"指针在轨道外抬起 / 捕获丢失"——那由窗口级监听与
        // `lostpointercapture` 负责（见上面的 cancelDrag）。
        this.commit(value, false);
    }

    get value(): RangeValue {
        return { ...this._value };
    }

    private trackRect() {
        return this.track.getBoundingClientRect();
    }

    private trackWidth() {
        const rect = this.trackRect();
        return rect.width > 0 ? rect.width : 440;
    }

    private blockWidth() {
        const width = Math.max(this.labels.low.dom.offsetWidth, this.labels.high.dom.offsetWidth);
        return width + BLOCK_PADDING;
    }

    /**
     * 窗口：**让两个滑块永远落在固定的两个位置上**（HOME_LOW / HOME_HIGH），也就是
     * `track * (HOME_HIGH - HOME_LOW)` 恒定宽的一段。值域不再铺满轨道，轨道显示的是选区附近，
     * 于是面板的样子在任何厚度下都一样。只在没拖动时算；拖动期间用冻结的窗口。
     */
    private computeView() {
        const inner = Math.max(this._value.high - this._value.low, MIN_THICKNESS);
        const span = inner / (HOME_HIGH - HOME_LOW);
        this.view = { min: this._value.low - span * HOME_LOW, max: this._value.low + span * (1 - HOME_LOW) };
    }

    /** 值 -> 轨道位置（0..1）：窗口内线性。 */
    private fractionOf(value: number) {
        const span = this.view.max - this.view.min;
        if (span <= 0) {
            return 0.5;
        }
        return (value - this.view.min) / span;
    }

    /**
     * 移动一个边界，维持 `outerLow ≤ low ≤ high ≤ outerHigh`。芯不许薄过一个步长：顶到对面就推着走。
     *
     * **2026-09-21：加了"向外 = 扩边、向内 = 收芯"的双语义**（用户报"范围滑块只能收缩、不能扩展"，
     * 并同意按这个方案修）。为什么必须是两个值分别动：
     * 判定规则（`selection-core.ts`：外窗之外直接丢；**core 与 outer 之间的带**不看形状直接选；
     * core 之内才由画出的形状决定）意味着"选中框外的东西"**只可能来自那条带**。面板只有两个方块，
     * 原来它们同时带动 core 与 outer（margin 恒为 0）⇒ 带永远为空 ⇒ 向框外扩展在结构上不可能
     * （实测：屏幕轴向外推 −40/140，选中数 8506 → 8506 不变；向内推 40/60 → 174 有效）。
     * 现在：
     *   • **向外**（`expand = true`）：只动 outer，core 钉在框上 ⇒ 带长出来 ⇒ 框外那圈按矩形被选中，
     *     框内仍然由画出的形状决定（套索/多边形/笔刷的形状语义不变）；
     *   • **向内**：沿用原来的行为（core 与 outer 一起收，margin 保持）⇒ 收缩语义、含"首个小平移
     *     就能看到变化"的手感完全不变。
     */
    private setHandle(name: HandleName, rawValue: number, expand = false, grab?: RangeValue) {
        const limitMin = Math.min(this.min, this.max);
        const limitMax = Math.max(this.min, this.max);
        const value = clamp(snap(rawValue), limitMin, limitMax);
        const next = { ...this._value };

        if (name === 'low') {
            if (expand) {
                // 向外：只扩 outer（core 不动）⇒ 带长出"翅膀"
                next.outerLow = Math.max(limitMin, Math.min(value, next.low));
            } else {
                // 向内：**先收外扩段、收干净了才收 core**（2026-10-22）。
                // 为什么：往外推只长 outer，如果往内推时 margin 原样保留（旧行为），那条"带"永远收不掉
                // ⇒ 选区缩不干净、带永远比滑块宽，只能靠"重置"清。现在把推杆当成**一条线**：
                // 线从 outer 外沿出发往里走，碰到 core 之前只收外扩段，越过之后 core 与 outer 同步走。
                // 基点用抓取快照（grab），否则每帧都基于已经改过的值二次分配，会越收越多。
                const coreBase = grab ? grab.low : next.low;
                next.low = Math.max(coreBase, value);
                if (next.low > next.high - MIN_THICKNESS) {
                    next.high = Math.min(limitMax, next.low + MIN_THICKNESS);
                }
                next.outerLow = Math.max(limitMin, Math.min(value, next.low));
                next.outerHigh = Math.max(next.outerHigh, next.high);
            }
        } else if (expand) {
            // 向外：只扩 outer（core 不动）
            next.outerHigh = Math.min(limitMax, Math.max(value, next.high));
        } else {
            // 向内：先收外扩段、再收 core（同 low 侧，见上面的说明：线从 outer 外沿往里走）
            const coreBase = grab ? grab.high : next.high;
            next.high = Math.min(coreBase, value);
            if (next.high < next.low + MIN_THICKNESS) {
                next.low = Math.max(limitMin, next.high - MIN_THICKNESS);
            }
            next.outerHigh = Math.min(limitMax, Math.max(value, next.high));
            next.outerLow = Math.min(next.outerLow, next.low);
        }

        this.commit(next);
    }

    private commit(value: RangeValue, notify = true) {
        const previous = this._value ?? { low: this.min, high: this.max, outerLow: this.min, outerHigh: this.max };
        const limitMin = Math.min(this.min, this.max);
        const limitMax = Math.max(this.min, this.max);
        const pick = (candidate: number, fallback: number) => {
            return Number.isFinite(candidate) ? clamp(snap(candidate), limitMin, limitMax) : fallback;
        };
        const next: RangeValue = {
            outerLow: pick(value.outerLow, previous.outerLow),
            low: pick(value.low, previous.low),
            high: pick(value.high, previous.high),
            outerHigh: pick(value.outerHigh, previous.outerHigh)
        };

        next.low = Math.max(next.low, next.outerLow);
        next.high = Math.min(next.high, next.outerHigh);
        next.outerLow = Math.min(next.outerLow, next.low);
        next.outerHigh = Math.max(next.outerHigh, next.high);

        // 保险：芯不许薄过一个步长。先试着把高端顶出去；顶不动（已经贴到值域上限）就把低端收回来，
        // 否则在 150 这种边界上两端会一起夹到同一个值、厚度变 0。
        if (next.high - next.low < MIN_THICKNESS) {
            next.high = Math.min(limitMax, snap(next.low + MIN_THICKNESS));
            if (next.high - next.low < MIN_THICKNESS) {
                next.low = Math.max(limitMin, snap(next.high - MIN_THICKNESS));
            }
        }
        // 修完再兜一次链式约束：外窗不许比芯更窄（否则下游会把芯拖回去、又塌成 0）
        next.outerLow = Math.min(next.outerLow, next.low);
        next.outerHigh = Math.max(next.outerHigh, next.high);

        this._value = next;
        this.render();
        if (notify) {
            this.onChange({ ...next });
        }
    }

    /**
     * 清掉拖动/冻结状态并重绘。
     *
     * 三条路径共用：正常松手之外的「捕获丢失」「按键已经松开却还在收 pointermove」——
     * 后两者若不清，`dragging` 会留到下一次交互：手柄钉在最后位置，而且**悬停**会被当成
     * 拖拽继续改选区（用户报"回不到原位、之后滚轮缩放就混乱"）。
     */
    private clearDragState() {
        if (!this.dragging) {
            return;
        }
        this.dragging = null;
        this.dragView = null;
        this.dragFraction = null;
        this.dragGrab = null;
        for (const name of HANDLES) {
            this.handles[name].classList.remove('dragging');
        }
        this.blocks.low.classList.remove('dragging');
        this.blocks.high.classList.remove('dragging');
        this.render();
    }

    private render() {
        if (this.dragView) {
            this.view = { ...this.dragView };
        } else {
            this.computeView();
        }

        // 选中带按 **outer** 画：向外扩边时带要跟着长出来（否则用户看不到"扩展"这件事发生了），
        // 收芯时先收外扩段、再收 core（见 setHandle），看起来与以前完全一致。
        const { low, high, outerLow, outerHigh } = this._value;
        const width = this.trackWidth();
        const blockWidth = this.blockWidth();
        const half = blockWidth / 2;

        // --- 滑块停靠位置：**永远 HOME**（只有被按住的那个跟着指针） ---
        //
        // ⚠️ 2026-10-22 修（用户第二次报"滑块不回到原位"，附截图三行滑块各停在不同位置）：
        // 2026-09-21 给推杆加"向外 = 扩边 / 向内 = 收芯"双语义后，向外推**只动 outer**（core 钉住），
        // 而这里原来用 `fractionOf(outer*)` 定位滑块 —— 窗口却是按 **core** 算的（computeView）⇒
        // outer ≠ core 时滑块就停在推到的位置、**再也不回 HOME**，三行各扩各的 ⇒ 各停一处。
        // 之前的回归探针只往内推（contract 时 outer 跟着 core 走）所以一直"通过"，漏掉了扩边这条路径。
        // 现在：滑块只认 HOME / dragFraction；**值只体现在选中带上**（扩边时带会伸出滑块外侧当"翅膀"）。
        const draggingLow = this.dragging === 'low' && this.dragFraction !== null;
        const draggingHigh = this.dragging === 'high' && this.dragFraction !== null;
        let blockLow = draggingLow ? (this.dragFraction as number) : HOME_LOW;
        let blockHigh = draggingHigh ? (this.dragFraction as number) : HOME_HIGH;

        // 选中带按 **outer** 画（扩边时要能看见），被按住的那一端 1:1 跟手（拖动全程 1:1 的既有手感）
        let bandLow = draggingLow ? (this.dragFraction as number) : this.fractionOf(outerLow);
        let bandHigh = draggingHigh ? (this.dragFraction as number) : this.fractionOf(outerHigh);

        blockLow = clamp(blockLow, 0, 1);
        blockHigh = clamp(blockHigh, 0, 1);
        bandLow = clamp(bandLow, 0, 1);
        bandHigh = clamp(bandHigh, 0, 1);

        const lowPx = blockLow * width;
        const highPx = blockHigh * width;
        const bandFrom = Math.min(bandLow, bandHigh) * width;
        const bandTo = Math.max(bandLow, bandHigh) * width;

        this.core.style.left = `${bandFrom}px`;
        this.core.style.width = `${Math.max(0, bandTo - bandFrom)}px`;

        this.blocks.low.style.left = `${lowPx - half}px`;
        this.blocks.low.style.width = `${blockWidth}px`;
        this.blocks.high.style.left = `${highPx - half}px`;
        this.blocks.high.style.width = `${blockWidth}px`;

        this.handles.low.style.left = `${lowPx - half}px`;
        this.handles.low.style.width = `${blockWidth}px`;
        this.handles.high.style.left = `${highPx - half}px`;
        this.handles.high.style.width = `${blockWidth}px`;

        // --- 外扩段（翅膀）：core 之外、outer 之内的部分，用更细更淡的一条画出来 ---
        //
        // 为什么需要它：滑块钉在 20% / 80%，方块宽约 46px（= 轨道的 ~10%）。扩边量小于半个块宽时，
        // 带伸出去的那一点点**整个躲在方块下面** ⇒ 用户推了但画面毫无变化（2026-10-22 用户反馈）。
        // 这里把 core 与 outer 的差单独画一条淡色细线，并且在**块的上方**露出 1px 边线，小幅扩边也有反馈。
        const coreLow = clamp(this.fractionOf(low), 0, 1);
        const coreHigh = clamp(this.fractionOf(high), 0, 1);
        // 拖动中"被按住的那一端"跟手，另一端取 core：翅膀区间永远介于 pointer 与 core 之间，恒非负
        const edgeLow = clamp(draggingLow ? (this.dragFraction as number) : this.fractionOf(outerLow), 0, 1);
        const edgeHigh = clamp(draggingHigh ? (this.dragFraction as number) : this.fractionOf(outerHigh), 0, 1);
        const wingLowFrom = Math.min(edgeLow, coreLow);
        const wingLowW = Math.max(0, (coreLow - edgeLow) * width);
        const wingHighW = Math.max(0, (edgeHigh - coreHigh) * width);

        this.wings.low.style.left = `${wingLowFrom * width}px`;
        this.wings.low.style.width = `${wingLowW}px`;
        this.wings.low.classList.toggle('visible', wingLowW > 0.5);
        this.wings.high.style.left = `${coreHigh * width}px`;
        this.wings.high.style.width = `${wingHighW}px`;
        this.wings.high.classList.toggle('visible', wingHighW > 0.5);

        // 滑块上的"已外扩"标记：即使翅膀被方块挡住，也能从块的描边看出外扩还在；
        // 小舌的长度随外扩量增长（3px → 22px），所以"还扩着多少"也有个粗读。
        const wingEps = 1e-6;
        const tabLen = (wing: number) => `${clamp(wing * 0.6, 3, 22).toFixed(1)}px`;
        this.blocks.low.classList.toggle('expanded', low - outerLow > wingEps);
        this.blocks.high.classList.toggle('expanded', outerHigh - high > wingEps);
        this.blocks.low.style.setProperty('--wing-len', tabLen(wingLowW));
        this.blocks.high.style.setProperty('--wing-len', tabLen(wingHighW));
    }
}

export { RangeSlider };
