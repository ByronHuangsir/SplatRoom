import { Events } from '../core/events';
import { opFromModifiers } from '../core/select-op';

type Point = { x: number, y: number };

class LassoSelection {
    activate: () => void;
    deactivate: () => void;

    constructor(events: Events, parent: HTMLElement, mask: { canvas: HTMLCanvasElement, context: CanvasRenderingContext2D, busy?: boolean }) {
        // create svg
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.classList.add('tool-svg', 'hidden');
        svg.id = 'lasso-select-svg';
        parent.appendChild(svg);

        // create polygon element
        const polygon = document.createElementNS(svg.namespaceURI, 'polygon') as SVGPolygonElement;
        svg.appendChild(polygon);

        const { canvas, context } = mask;
        let points: Point[] = [];
        let currentPoint: Point = null;
        let lastPointTime = 0;

        const dist = (a: Point, b: Point) => {
            return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2);
        };

        const isClosed = () => {
            return points.length > 1 && currentPoint && dist(currentPoint, points[0]) < 8;
        };

        const paint = () => {
            // currentPoint 可能为 null（收尾时清空）—— 不能直接塞进数组里，否则访问 .x 抛错
            const all = currentPoint ? [...points, currentPoint] : points;
            polygon.setAttribute('points', all.reduce((prev, current) => `${prev}${current.x}, ${current.y} `, ''));
            polygon.setAttribute('stroke', isClosed() ? '#fa6' : '#f60');
        };

        let dragId: number | undefined;

        const update = (e: PointerEvent) => {
            currentPoint = { x: e.offsetX, y: e.offsetY };

            const distance = points.length === 0 ? 0 : dist(currentPoint, points[points.length - 1]);
            const millis = Date.now() - lastPointTime;
            const preventCorners = distance > 20;
            const slowNarrowSpacing = millis > 500 && distance > 2;
            const fasterMediumSpacing = millis > 200 && distance > 10;
            const firstPoints = points.length === 0;

            if (dragId !== undefined && (preventCorners || slowNarrowSpacing || fasterMediumSpacing || firstPoints)) {
                points.push(currentPoint);
                lastPointTime = Date.now();
            }
            paint();
        };

        const commitSelection = async (e: PointerEvent, pts: { x: number, y: number }[]) => {
            // initialize canvas
            if (canvas.width !== parent.clientWidth || canvas.height !== parent.clientHeight) {
                canvas.width = parent.clientWidth;
                canvas.height = parent.clientHeight;
            }

            // clear canvas
            context.clearRect(0, 0, canvas.width, canvas.height);

            context.beginPath();
            context.fillStyle = '#f60';
            context.beginPath();
            pts.forEach((p, idx) => {
                if (idx === 0) {
                    context.moveTo(p.x, p.y);
                } else {
                    context.lineTo(p.x, p.y);
                }
            });
            context.closePath();
            context.fill();

            // wait for selection to complete
            mask.busy = true;
            try {
                await events.invoke(
                    'select.byMask',
                    opFromModifiers(e),
                    canvas,
                    context
                );
            } finally {
                mask.busy = false;
            }
        };

        const pointerdown = (e: PointerEvent) => {
            if (dragId === undefined && (e.pointerType === 'mouse' ? e.button === 0 : e.isPrimary)) {
                e.preventDefault();
                e.stopPropagation();

                // a stroke attempted while the previous selection is still
                // pending is swallowed rather than left to orbit the camera
                if (mask.busy) {
                    return;
                }

                dragId = e.pointerId;
                parent.setPointerCapture(dragId);

                update(e);
            }
        };

        const pointermove = (e: PointerEvent) => {
            // 自愈（2026-10-21 夜）：按键已经松开却还在收 pointermove（pointerup 丢失 /
            // 滚轮缩放抢走捕获）⇒ 就地收尾，否则套索会一直跟着光标画下去。
            if (dragId !== undefined && e.pointerType === 'mouse' && e.buttons === 0) {
                dragEnd();
                points = [];
                currentPoint = null;
                paint();
                return;
            }
            if (dragId !== undefined) {
                e.preventDefault();
                e.stopPropagation();
            }

            update(e);
        };

        const dragEnd = () => {
            // a touch that has lifted, or was cancelled, no longer holds the
            // capture and releasing it throws
            if (dragId !== undefined && parent.hasPointerCapture(dragId)) {
                try {
                    parent.releasePointerCapture(dragId);
                } catch (err) {
                    /* 捕获已丢失：忽略 */
                }
            }
            dragId = undefined;
        };

        const pointerup = async (e: PointerEvent) => {
            if (e.pointerId === dragId) {
                e.preventDefault();
                e.stopPropagation();

                // ⚠️ 2026-10-21 夜：原来是 `await commitSelection(e)` **之后**才 dragEnd + 清点。
                // 选区是异步的，等待期间 dragId 仍然有效 ⇒ 鼠标已松开、pointermove 仍在
                // 往 points 里追加并重绘，套索看起来"黏在光标上"；滚轮缩放会拉长这段等待，
                // 所以最容易在那时出现。
                // 现在：先把点集快照下来、立刻收尾（dragId 清空 + 画面清空），再异步等选区。
                const pts = points.slice();
                dragEnd();
                points = [];
                currentPoint = null;
                paint();

                await commitSelection(e, pts);
            }
        };

        // a cancelled touch gets no pointerup, and a drag left open blocks every
        // later one
        const pointercancel = (e: PointerEvent) => {
            if (e.pointerId === dragId) {
                dragEnd();
                points = [];
                currentPoint = null;
                paint();
            }
        };

        // 捕获被抢走（滚轮缩放会重建渲染目标）时不会有 pointerup
        const lostCapture = () => {
            if (dragId !== undefined) {
                dragEnd();
                points = [];
                currentPoint = null;
                paint();
            }
        };

        // 窗口级兜底：在画布外松开时 parent 收不到 pointerup。
        // ⚠️ 冒泡阶段（默认）—— capture 会抢在 parent 之前清掉 dragId，正常点击就选不中了。
        const windowRelease = (e: PointerEvent) => {
            if (dragId !== undefined && e.pointerId === dragId) {
                dragEnd();
                points = [];
                currentPoint = null;
                paint();
            }
        };

        this.activate = () => {
            svg.classList.remove('hidden');
            parent.style.display = 'block';
            parent.addEventListener('pointerdown', pointerdown);
            parent.addEventListener('pointermove', pointermove);
            parent.addEventListener('pointerup', pointerup);
            parent.addEventListener('pointercancel', pointercancel);
            parent.addEventListener('lostpointercapture', lostCapture);
            window.addEventListener('pointerup', windowRelease);
            window.addEventListener('pointercancel', windowRelease);
            window.addEventListener('blur', lostCapture);
        };

        this.deactivate = () => {
            // cancel active operation
            if (dragId !== undefined) {
                dragEnd();
            }
            svg.classList.add('hidden');
            parent.style.display = 'none';
            parent.removeEventListener('pointerdown', pointerdown);
            parent.removeEventListener('pointermove', pointermove);
            parent.removeEventListener('pointerup', pointerup);
            parent.removeEventListener('pointercancel', pointercancel);
            parent.removeEventListener('lostpointercapture', lostCapture);
            window.removeEventListener('pointerup', windowRelease);
            window.removeEventListener('pointercancel', windowRelease);
            window.removeEventListener('blur', lostCapture);
        };
    }
}

export { LassoSelection };
