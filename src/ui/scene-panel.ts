import { Button, Container, Element, Label } from '@playcanvas/pcui';

import { CameraPanel } from './camera-panel';
import { FloaterPanel } from './floater-panel';
import { GroundWaterPanel } from './ground-water-panel';
import { i18n } from './localization';
import { PreviewWindow } from './preview-window';
import { SplatList } from './splat-list';
import sceneImportSvg from './svg/import.svg';
import linkSvg from './svg/link.svg';
import mergeSvg from './svg/merge.svg';
import sceneNewSvg from './svg/new.svg';
import soloSvg from './svg/solo.svg';
import { Tooltips } from './tooltips';
import { Transform } from './transform';
import { Events } from '../core/events';

const createSvg = (svgString: string) => {
    const decodedStr = decodeURIComponent(svgString.substring('data:image/svg+xml,'.length));
    return new DOMParser().parseFromString(decodedStr, 'image/svg+xml').documentElement;
};

class ScenePanel extends Container {
    constructor(events: Events, tooltips: Tooltips, previewWindow: PreviewWindow, args = {}) {
        args = {
            ...args,
            id: 'scene-panel',
            class: 'panel'
        };

        super(args);

        // stop pointer events bubbling
        ['pointerdown', 'pointerup', 'pointermove', 'wheel', 'dblclick'].forEach((eventName) => {
            this.dom.addEventListener(eventName, (event: Event) => event.stopPropagation());
        });

        const sceneHeader = new Container({
            class: 'panel-header'
        });
        sceneHeader.dom.style.cursor = 'pointer';

        // ---- 折叠三角（"场景管理器"整节 = 标题栏 + 模型列表）----
        // 为什么需要：模型列表最长 300px，加上变换 178px 与摄像机 519px / 去浮云 566px，
        // 全展开时总高约 1300px，会把面板顶出屏幕（1920x1009 实测 bottom 超 490px）。
        const sceneCollapseArrow = new Label({
            class: 'scene-panel-collapse-arrow',
            text: '\u25BC'
        });

        const sceneIcon = new Label({
            text: '\uE344',
            class: 'panel-header-icon'
        });

        const sceneLabel = new Label({
            class: 'panel-header-label'
        });
        i18n.bindText(sceneLabel, 'panel.scene');

        let soloActive = false;

        const soloToggle = new Container({
            class: 'panel-header-button'
        });
        soloToggle.dom.appendChild(createSvg(soloSvg));

        soloToggle.on('click', () => {
            soloActive = !soloActive;
            if (soloActive) {
                soloToggle.class.add('active');
            } else {
                soloToggle.class.remove('active');
            }
            events.fire('scene.solo', soloActive);
        });

        // group/link toggle
        const groupToggle = new Container({
            class: 'panel-header-button'
        });
        groupToggle.dom.appendChild(createSvg(linkSvg));

        groupToggle.on('click', () => {
            events.fire('scene.group.toggle');
        });

        // update group button state based on selection or group changes
        const updateGroupToggle = () => {
            const hasSelection = events.invoke('selection.hasMultiple') as boolean;
            const hasGroup = events.invoke('group.hasActive') as boolean;
            if (hasGroup) {
                groupToggle.class.add('active');
            } else {
                groupToggle.class.remove('active');
            }
            groupToggle.dom.style.opacity = hasSelection || hasGroup ? '1' : '0.4';
        };

        events.on('selection.changedMulti', updateGroupToggle);
        events.on('group.created', updateGroupToggle);
        events.on('group.removed', updateGroupToggle);

        // merge selected models into a single new model
        const mergeToggle = new Container({
            class: 'panel-header-button'
        });
        mergeToggle.dom.appendChild(createSvg(mergeSvg));

        mergeToggle.on('click', () => {
            events.fire('scene.group.merge');
        });

        const updateMergeToggle = () => {
            const hasSelection = events.invoke('selection.hasMultiple') as boolean;
            mergeToggle.dom.style.opacity = hasSelection ? '1' : '0.4';
        };

        events.on('selection.changedMulti', updateMergeToggle);

        const sceneImport = new Container({
            class: 'panel-header-button'
        });
        sceneImport.dom.appendChild(createSvg(sceneImportSvg));

        const sceneNew = new Container({
            class: 'panel-header-button'
        });
        sceneNew.dom.appendChild(createSvg(sceneNewSvg));

        sceneHeader.append(sceneCollapseArrow);
        sceneHeader.append(sceneIcon);
        sceneHeader.append(sceneLabel);
        sceneHeader.append(soloToggle);
        sceneHeader.append(groupToggle);
        sceneHeader.append(mergeToggle);
        sceneHeader.append(sceneImport);
        sceneHeader.append(sceneNew);

        sceneImport.on('click', async () => {
            await events.invoke('scene.import');
        });

        sceneNew.on('click', () => {
            events.invoke('doc.new');
        });

        tooltips.register(soloToggle, () => i18n.t('tooltip.scene.solo'), 'top');
        tooltips.register(groupToggle, () => i18n.t('tooltip.scene.group'), 'top');
        tooltips.register(mergeToggle, () => i18n.t('tooltip.scene.merge'), 'top');
        tooltips.register(sceneImport, () => i18n.t('tooltip.scene.import'), 'top');
        tooltips.register(sceneNew, () => i18n.t('tooltip.scene.new'), 'top');

        const splatList = new SplatList(events);

        const splatListContainer = new Container({
            class: 'splat-list-container'
        });
        splatListContainer.append(splatList);

        // ---- 「场景管理器」整节折叠（标题栏 + 模型列表）----
        // 标题栏右侧那 5 个按钮是独立动作，点它们不该连带折叠整节（`closest` 判断来源）。
        let sceneCollapsed = false;
        const setSceneCollapsed = (collapsed: boolean) => {
            sceneCollapsed = collapsed;
            splatListContainer.hidden = collapsed;
            sceneCollapseArrow.text = collapsed ? '\u25B6' : '\u25BC';
        };
        sceneHeader.dom.addEventListener('click', (e: MouseEvent) => {
            if ((e.target as HTMLElement)?.closest?.('.panel-header-button')) {
                return;
            }
            setSceneCollapsed(!sceneCollapsed);
        });

        const transformHeader = new Container({
            class: 'panel-header'
        });
        transformHeader.dom.style.cursor = 'pointer';

        const transformCollapseArrow = new Label({
            class: 'transform-panel-collapse-arrow',
            text: '\u25BC'
        });

        const transformIcon = new Label({
            text: '\uE111',
            class: 'panel-header-icon'
        });

        const transformLabel = new Label({
            class: 'panel-header-label'
        });
        i18n.bindText(transformLabel, 'panel.scene.transform');

        transformHeader.append(transformCollapseArrow);
        transformHeader.append(transformIcon);
        transformHeader.append(transformLabel);

        const transformPanel = new Transform(events);

        // ---- 「变换」整节折叠 ----
        let transformCollapsed = false;
        const setTransformCollapsed = (collapsed: boolean) => {
            transformCollapsed = collapsed;
            // `#transform` 的 scss 用 `:not(.pcui-hidden)` 写 display:flex，
            // 否则 id 选择器会盖过 pcui 的 `.pcui-element.pcui-hidden{display:none}`。
            transformPanel.hidden = collapsed;
            transformCollapseArrow.text = collapsed ? '\u25B6' : '\u25BC';
        };
        transformHeader.dom.addEventListener('click', () => {
            setTransformCollapsed(!transformCollapsed);
        });

        this.append(sceneHeader);
        this.append(splatListContainer);
        this.append(transformHeader);
        this.append(transformPanel);
        this.append(new Element({
            class: 'panel-section-divider',
            height: 8
        }));
        const cameraPanel = new CameraPanel(events);
        const floaterPanel = new FloaterPanel(events);
        const groundwaterPanel = new GroundWaterPanel(events);
        this.append(cameraPanel);
        this.append(floaterPanel);
        this.append(groundwaterPanel);
        // 地面/水域平整工具按用户要求从左侧面板隐藏（实现与事件保留，仅不显示）。
        groundwaterPanel.hidden = true;
        this.append(new Element({
            class: 'panel-header',
            height: 4
        }));
        // Preview window as sidebar element (no absolute positioning)
        this.dom.appendChild(previewWindow.dom);
        this.append(new Element({
            class: 'panel-header',
            height: 20
        }));

        // ---- 展开互斥（手风琴）----
        // 实测展开高度：摄像机 490px、去浮云 537px、地面水域 272px（1920x1009 视口）。
        // 三个同时展开 ⇒ 面板总高约 1299px，bottom 超出屏幕 490px（用户报告的现象）。
        // 约定：这三个"高面板"同时只开一个；「场景管理器」与「变换」是常驻内容、各自独立折叠
        // （它们是搭配用的：先选模型再变换），由 `#scene-panel` 的 max-height + 滚动兜底。
        const tallPanels: Record<string, { collapse: () => void }> = {
            camera: cameraPanel,
            floater: floaterPanel,
            groundwater: groundwaterPanel
        };
        events.on('leftpanel.expanded', (id: string) => {
            for (const key of Object.keys(tallPanels)) {
                if (key !== id) {
                    tallPanels[key].collapse();
                }
            }
        });
    }
}

export { ScenePanel };
