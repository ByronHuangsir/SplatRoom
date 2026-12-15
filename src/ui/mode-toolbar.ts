import { Button, Container, Element } from '@playcanvas/pcui';

import { i18n } from './localization';
import { Events } from '../core/events';
import { ShortcutManager } from '../core/shortcut-manager';
import centersSvg from './svg/centers.svg';
import markersSvg from './svg/markers.svg';
import ringsSvg from './svg/rings.svg';
import xraySvg from './svg/xray.svg';
import { createSwitch } from './toolbar-switch';
import { Tooltips } from './tooltips';

const createSvg = (svgString: string) => {
    const decodedStr = decodeURIComponent(svgString.substring('data:image/svg+xml,'.length));
    return new DOMParser().parseFromString(decodedStr, 'image/svg+xml').documentElement;
};

// The mode strip: an icon toolbar in the top-right corner, against the view
// cube, matching SuperSplat's mode strip. It carries the editing mode (centers
// or rings) as a two-option switch, the markers toggle (Tab) and the X-Ray
// toggle. The actual state lives in the editor and is reflected back through
// the camera.mode / camera.overlay / selection.useDepth events.
class ModeToolbar extends Container {
    constructor(events: Events, tooltips: Tooltips, args = {}) {
        args = {
            ...args,
            id: 'mode-toolbar',
            class: 'mode-toolbar'
        };

        super(args);

        this.dom.addEventListener('pointerdown', (event) => {
            event.stopPropagation();
        });

        const shortcutManager: ShortcutManager = events.invoke('shortcutManager');

        // A control's tooltip: its name and shortcut.
        const tip = (localeKey: string, shortcutId: string) => () => {
            const name = i18n.t(localeKey);
            const shortcut = shortcutManager?.formatShortcut(shortcutId);
            return shortcut ? i18n.formatTooltipWithShortcut(name, shortcut) : name;
        };

        const setActive = (element: Element, active: boolean) => {
            element.class[active ? 'add' : 'remove']('active');
            element.dom.setAttribute('aria-pressed', String(active));
        };

        const modeSwitch = createSwitch<'centers' | 'rings'>(
            'horizontal',
            [
                { id: 'mode-toolbar-centers', value: 'centers', svg: centersSvg, localeKey: 'mode-toolbar.centers' },
                { id: 'mode-toolbar-rings', value: 'rings', svg: ringsSvg, localeKey: 'mode-toolbar.rings' }
            ],
            (mode) => {
                events.fire('camera.setMode', mode);
                events.fire('camera.setOverlay', true);
            },
            true
        );
        const modeGroup = modeSwitch.container;
        modeGroup.dom.setAttribute('role', 'group');

        tooltips.register(modeSwitch.buttons[0], tip('mode-toolbar.centers', 'camera.toggleMode'), 'bottom');
        tooltips.register(modeSwitch.buttons[1], tip('mode-toolbar.rings', 'camera.toggleMode'), 'bottom');

        const toggle = (id: string, svg: string, localeKey: string, onClick: () => void) => {
            const button = new Button({ id, class: 'toolbar-toggle' });
            button.dom.appendChild(createSvg(svg));
            i18n.onChange(() => button.dom.setAttribute('aria-label', i18n.t(localeKey)), button);
            button.on('click', onClick);
            return button;
        };

        const markers = toggle('mode-toolbar-markers', markersSvg, 'mode-toolbar.markers', () => {
            events.fire('camera.toggleOverlay');
        });
        tooltips.register(markers, tip('mode-toolbar.markers', 'camera.toggleOverlay'), 'bottom');

        const xray = toggle('mode-toolbar-xray', xraySvg, 'mode-toolbar.xray', () => {
            events.fire('selection.toggleUseDepth');
        });
        tooltips.register(xray, tip('mode-toolbar.xray', 'selection.toggleUseDepth'), 'bottom');

        this.append(modeGroup);
        this.append(markers);
        this.append(xray);

        // Start from the editor's defaults; stored preferences and later changes
        // arrive as the events below.
        modeSwitch.setValue('centers');
        setActive(markers, false);
        setActive(xray, true);

        events.on('camera.mode', (mode: string) => {
            modeSwitch.setValue(mode === 'rings' ? 'rings' : 'centers');
        });
        events.on('camera.overlay', (value: boolean) => {
            setActive(markers, value);
        });
        events.on('selection.useDepth', (value: boolean) => {
            // X-Ray is the inverse of the editor's useDepth flag.
            setActive(xray, !value);
        });
    }
}

export { ModeToolbar };
