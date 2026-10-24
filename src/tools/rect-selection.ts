import { Events } from '../core/events';
import { opFromModifiers } from '../core/select-op';

class RectSelection {
    activate: () => void;
    deactivate: () => void;

    constructor(events: Events, parent: HTMLElement) {
        // create svg
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.classList.add('tool-svg', 'hidden');
        svg.id = 'rect-select-svg';
        parent.appendChild(svg);

        // create rect element
        const rect = document.createElementNS(svg.namespaceURI, 'rect') as SVGRectElement;
        svg.appendChild(rect);

        const start = { x: 0, y: 0 };
        const end = { x: 0, y: 0 };
        let dragId: number | undefined;
        let dragMoved = false;

        const updateRect = () => {
            const x = Math.min(start.x, end.x);
            const y = Math.min(start.y, end.y);
            const width = Math.abs(start.x - end.x);
            const height = Math.abs(start.y - end.y);

            rect.setAttribute('x', x.toString());
            rect.setAttribute('y', y.toString());
            rect.setAttribute('width', width.toString());
            rect.setAttribute('height', height.toString());
        };

        const pointerdown = (e: PointerEvent) => {
            if (dragId === undefined && (e.pointerType === 'mouse' ? e.button === 0 : e.isPrimary)) {
                e.preventDefault();
                e.stopPropagation();

                dragId = e.pointerId;
                dragMoved = false;
                parent.setPointerCapture(dragId);

                start.x = end.x = e.offsetX;
                start.y = end.y = e.offsetY;

                updateRect();

                svg.classList.remove('hidden');
            }
        };

        const pointermove = (e: PointerEvent) => {
            if (e.pointerId === dragId) {
                // 自愈（2026-10-21 夜）：如果按键已经全部松开（pointerup/pointercancel 丢失、
                // 或滚轮缩放期间捕获被抢走），这里必须就地收尾 —— 否则选框会一直跟着光标。
                if (e.pointerType === 'mouse' && e.buttons === 0) {
                    dragEnd();
                    return;
                }
                e.preventDefault();
                e.stopPropagation();

                dragMoved = true;
                end.x = e.offsetX;
                end.y = e.offsetY;

                updateRect();
            }
        };

        const dragEnd = () => {
            // a touch that has lifted, or was cancelled, no longer holds the
            // capture and releasing it throws.
            // 2026-10-21：dragId 可能已经是 undefined（重复调用/异常路径），而
            // `hasPointerCapture(undefined)` 会抛错 —— 那样 dragId 清不掉、画布永久卡死，
            // 所以这里先判空、再吞掉 release 的异常。
            if (dragId !== undefined && parent.hasPointerCapture(dragId)) {
                try {
                    parent.releasePointerCapture(dragId);
                } catch (err) {
                    /* 捕获已丢失：忽略 */
                }
            }
            dragId = undefined;
            svg.classList.add('hidden');
        };

        const pointerup = async (e: PointerEvent) => {
            if (e.pointerId === dragId) {
                e.preventDefault();
                e.stopPropagation();

                const w = parent.clientWidth;
                const h = parent.clientHeight;
                const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

                // 先把这次手势的几何快照下来（dragEnd 之后 dragMoved / start / end 都不再可信）
                const moved = dragMoved;
                const box = {
                    start: { x: clamp01(Math.min(start.x, end.x) / w), y: clamp01(Math.min(start.y, end.y) / h) },
                    end: { x: clamp01(Math.max(start.x, end.x) / w), y: clamp01(Math.max(start.y, end.y) / h) }
                };
                const point = { x: clamp01(e.offsetX / w), y: clamp01(e.offsetY / h) };
                const op = opFromModifiers(e);

                // ⚠️ 2026-10-21 夜（用户报"滚轮缩放后选框一直跟着光标、无法取消"）：
                // 原来是 `await events.invoke(...)` **之后**才 dragEnd()。选区是异步的
                // （worker/队列），等待期间 `dragId` 仍然有效 ⇒ 鼠标已经松开，但每次
                // `pointermove` 仍然命中 `e.pointerId === dragId` 继续画框 —— 看起来就是
                // 选框黏在光标上。滚轮缩放会让这段等待变长（要重算），所以特别容易撞上；
                // 若那次 invoke 一直不落地，就永久卡死。
                // 现在：**先收尾（隐藏选框 + 清 dragId），再异步等选区**。视觉上只是选框
                // 早一点消失，选区高亮随后照常出现。
                dragEnd();

                try {
                    if (moved) {
                        await events.invoke('select.rect', op, box);
                    } else {
                        await events.invoke('select.point', op, point);
                    }
                } catch (err) {
                    console.error('[v3] rect selection failed:', err);
                }
            }
        };

        // a cancelled touch gets no pointerup, and a drag left open blocks every
        // later one
        const pointercancel = (e: PointerEvent) => {
            if (e.pointerId === dragId) {
                dragEnd();
            }
        };

        // 捕获被抢走/元素被替换时不会有 pointerup（滚轮缩放会重建渲染目标，是常见触发点）
        const lostCapture = () => {
            if (dragId !== undefined) {
                dragEnd();
            }
        };

        // 窗口级兜底：指针在画布外松开时 parent 收不到 pointerup
        const windowRelease = (e: PointerEvent) => {
            if (dragId !== undefined && e.pointerId === dragId) {
                // 不在窗口内触发选区（那需要用事件里的坐标），只保证状态不残留
                dragEnd();
            }
        };
        const windowCancel = (e: PointerEvent) => {
            if (dragId !== undefined && (e.pointerId === dragId || e.type === 'pointercancel')) {
                dragEnd();
            }
        };

        this.activate = () => {
            parent.style.display = 'block';
            parent.addEventListener('pointerdown', pointerdown);
            parent.addEventListener('pointermove', pointermove);
            parent.addEventListener('pointerup', pointerup);
            parent.addEventListener('pointercancel', pointercancel);
            parent.addEventListener('lostpointercapture', lostCapture);
            // ⚠️ 必须是**冒泡**阶段（默认）：capture 会抢在 parent 的 pointerup 之前把 dragId 清掉，
            // 那样正常点击就永远选不中。parent 处理完（同步 dragEnd）之后这里只剩兜底作用。
            window.addEventListener('pointerup', windowRelease);
            window.addEventListener('pointercancel', windowCancel);
            window.addEventListener('blur', lostCapture);
        };

        this.deactivate = () => {
            if (dragId !== undefined) {
                dragEnd();
            }
            parent.style.display = 'none';
            parent.removeEventListener('pointerdown', pointerdown);
            parent.removeEventListener('pointermove', pointermove);
            parent.removeEventListener('pointerup', pointerup);
            parent.removeEventListener('pointercancel', pointercancel);
            parent.removeEventListener('lostpointercapture', lostCapture);
            window.removeEventListener('pointerup', windowRelease);
            window.removeEventListener('pointercancel', windowCancel);
            window.removeEventListener('blur', lostCapture);
        };
    }

    destroy() {

    }
}

export { RectSelection };
