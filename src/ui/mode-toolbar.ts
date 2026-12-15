import { BooleanInput, Button, Container, Element, Label, SliderInput } from '@playcanvas/pcui';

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

// press duration that opens a button's flyout instead of pressing it
const HOLD_MS = 400;

type ToggleRow = {
    kind: 'toggle';
    labelKey: string;
    id: string;
    get: () => boolean;
    set: (value: boolean) => void;
    eventName: string;
};

type SliderRow = {
    kind: 'slider';
    labelKey: string;
    id: string;
    get: () => number;
    set: (value: number) => void;
    eventName: string;
    min: number;
    max: number;
    precision: number;
};

type FlyoutRow = ToggleRow | SliderRow;

type FlyoutMenu = {
    panel: Container;
    sync: () => void;
};

// The mode strip: an icon toolbar in the top-right corner, against the view
// cube, matching SuperSplat's mode strip. It carries the editing mode (centers
// or rings) as a two-option switch, the markers toggle (Tab) and the X-Ray
// toggle. Press-and-hold menus expose the mode's marker options and the
// selection display options (Markers Only / Tint Selection / Outline
// Selection), like SuperSplat. The actual state lives in the editor and is
// reflected back through the camera.mode / camera.overlay / selection.useDepth
// and display-option events.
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

        // A control's tooltip: its name and shortcut, description, and for
        // controls with a hold-to-open menu a short hint.
        const tip = (localeKey: string, shortcutId: string, holdForOptions = false) => () => {
            const name = i18n.t(localeKey);
            const shortcut = shortcutManager?.formatShortcut(shortcutId);
            const lines = [shortcut ? i18n.formatTooltipWithShortcut(name, shortcut) : name];
            const description = i18n.t(`${localeKey}.tooltip`);
            if (description && description !== `${localeKey}.tooltip`) {
                lines.push(description);
            }
            if (holdForOptions) {
                lines.push(i18n.t('mode-toolbar.hold-for-options'));
            }
            return lines.join('\n');
        };

        const setActive = (element: Element, active: boolean) => {
            element.class[active ? 'add' : 'remove']('active');
            element.dom.setAttribute('aria-pressed', String(active));
        };

        const buildMenu = (id: string, rows: FlyoutRow[]): FlyoutMenu => {
            const panel = new Container({
                id,
                class: ['menu-panel', 'mode-toolbar-menu'],
                hidden: true
            });
            const syncs: (() => void)[] = [];

            for (const row of rows) {
                const rowEl = new Container({ id: `${row.id}-row`, class: 'menu-row' });
                const label = new Label({ class: 'menu-row-text' });
                i18n.bindText(label, row.labelKey);
                rowEl.append(label);

                if (row.kind === 'toggle') {
                    const toggle = new BooleanInput({
                        id: row.id,
                        type: 'toggle',
                        class: 'mode-toolbar-menu-switch',
                        value: false
                    });
                    // the row handles the press; the switch only shows the state
                    toggle.dom.style.pointerEvents = 'none';
                    rowEl.append(toggle);
                    const sync = () => {
                        toggle.value = row.get();
                    };
                    events.on(row.eventName, sync);
                    syncs.push(sync);
                    rowEl.dom.addEventListener('pointerup', (event: PointerEvent) => {
                        if (event.button !== 0) {
                            return;
                        }
                        event.stopPropagation();
                        row.set(!row.get());
                    });
                } else {
                    const slider = new SliderInput({
                        id: row.id,
                        class: 'mode-toolbar-menu-slider',
                        min: row.min,
                        max: row.max,
                        precision: row.precision,
                        value: row.min
                    });
                    let syncing = false;
                    const sync = () => {
                        syncing = true;
                        slider.value = row.get();
                        syncing = false;
                    };
                    events.on(row.eventName, sync);
                    syncs.push(sync);
                    slider.on('change', (value: number) => {
                        if (!syncing) {
                            row.set(value);
                        }
                    });
                    rowEl.append(slider);
                }

                panel.append(rowEl);
            }

            return {
                panel,
                sync: () => {
                    for (const sync of syncs) {
                        sync();
                    }
                }
            };
        };

        // press and hold opens a button's flyout below the strip; a short
        // press runs the button's own action. Pressing the button again while
        // its flyout is open closes it.
        const holdToOpen = (button: Element, menu: FlyoutMenu, shortPress: () => void) => {
            const { panel } = menu;
            button.class.add('toolbar-flyout');
            this.append(panel);

            let timer = -1;
            let suppress = false;

            const cancelHold = () => {
                if (timer !== -1) {
                    clearTimeout(timer);
                    timer = -1;
                }
            };

            const hide = () => {
                panel.hidden = true;
                button.dom.setAttribute('aria-expanded', 'false');
            };

            const show = () => {
                tooltips.hide();
                menu.sync();
                panel.dom.style.left = 'auto';
                panel.dom.style.right = '0px';
                panel.dom.style.top = `${this.dom.offsetHeight + 8}px`;
                panel.hidden = false;
                button.dom.setAttribute('aria-expanded', 'true');
            };

            button.dom.addEventListener('pointerdown', (event: PointerEvent) => {
                if (event.button !== 0) {
                    return;
                }
                suppress = !panel.hidden;
                if (suppress) {
                    hide();
                    return;
                }
                if (button.dom.hasPointerCapture(event.pointerId)) {
                    button.dom.releasePointerCapture(event.pointerId);
                }
                timer = window.setTimeout(() => {
                    timer = -1;
                    show();
                }, HOLD_MS);
            });

            button.dom.addEventListener('pointerup', (event: PointerEvent) => {
                if (event.button !== 0) {
                    return;
                }
                if (timer !== -1) {
                    cancelHold();
                    if (!suppress) {
                        shortPress();
                    }
                }
            });

            // keyboard activation arrives as a click with detail 0
            button.dom.addEventListener('click', (event: MouseEvent) => {
                if (event.detail === 0) {
                    shortPress();
                }
            });

            button.dom.addEventListener('pointerleave', cancelHold);
            button.dom.addEventListener('pointercancel', cancelHold);

            // close on a press anywhere outside the flyout and its button
            window.addEventListener(
                'pointerdown',
                (event: PointerEvent) => {
                    const target = event.target as Node;
                    if (!panel.hidden && !panel.dom.contains(target) && !button.dom.contains(target)) {
                        hide();
                    }
                },
                true
            );

            button.dom.setAttribute('aria-expanded', 'false');
        };

        // the mode: one two-option switch. Each option handles its own presses
        // below so a hold can open that option's flyout.
        const modeSwitch = createSwitch<'centers' | 'rings'>(
            'horizontal',
            [
                { id: 'mode-toolbar-centers', value: 'centers', svg: centersSvg, localeKey: 'mode-toolbar.centers' },
                { id: 'mode-toolbar-rings', value: 'rings', svg: ringsSvg, localeKey: 'mode-toolbar.rings' }
            ],
            (mode) => {
                events.fire('camera.setMode', mode);
            },
            false
        );
        const modeGroup = modeSwitch.container;
        modeGroup.dom.setAttribute('role', 'group');

        tooltips.register(modeSwitch.buttons[0], tip('mode-toolbar.centers', 'camera.toggleMode', true), 'bottom');
        tooltips.register(modeSwitch.buttons[1], tip('mode-toolbar.rings', 'camera.toggleMode', true), 'bottom');

        const centersMenu = buildMenu('mode-toolbar-centers-menu', [
            {
                kind: 'slider',
                id: 'mode-toolbar-center-size',
                labelKey: 'mode-toolbar.center-size',
                min: 0,
                max: 10,
                precision: 1,
                get: () => events.invoke('camera.splatSize') as number,
                set: value => events.fire('camera.setSplatSize', value),
                eventName: 'camera.splatSize'
            },
            {
                kind: 'toggle',
                id: 'mode-toolbar-centers-splat-colors',
                labelKey: 'mode-toolbar.splat-colors',
                get: () => events.invoke('view.centersUseGaussianColor') === true,
                set: value => events.fire('view.setCentersUseGaussianColor', value),
                eventName: 'view.centersUseGaussianColor'
            }
        ]);
        const ringsMenu = buildMenu('mode-toolbar-rings-menu', [
            {
                kind: 'slider',
                id: 'mode-toolbar-ring-thickness',
                labelKey: 'mode-toolbar.ring-thickness',
                min: 1,
                max: 50,
                precision: 1,
                get: () => events.invoke('view.ringSize') as number,
                set: value => events.fire('view.setRingSize', value),
                eventName: 'view.ringSize'
            },
            {
                kind: 'toggle',
                id: 'mode-toolbar-rings-splat-colors',
                labelKey: 'mode-toolbar.splat-colors',
                get: () => events.invoke('view.ringsUseGaussianColor') === true,
                set: value => events.fire('view.setRingsUseGaussianColor', value),
                eventName: 'view.ringsUseGaussianColor'
            }
        ]);
        holdToOpen(modeSwitch.buttons[0], centersMenu, () => events.fire('camera.setMode', 'centers'));
        holdToOpen(modeSwitch.buttons[1], ringsMenu, () => events.fire('camera.setMode', 'rings'));

        // an icon toggle, named for assistive tech
        const toggle = (id: string, svg: string, localeKey: string) => {
            const button = new Button({ id, class: 'toolbar-toggle' });
            button.dom.appendChild(createSvg(svg));
            i18n.onChange(() => button.dom.setAttribute('aria-label', i18n.t(localeKey)), button);
            return button;
        };

        const markers = toggle('mode-toolbar-markers', markersSvg, 'mode-toolbar.markers');
        tooltips.register(markers, tip('mode-toolbar.markers', 'camera.toggleOverlay', true), 'bottom');
        const markersMenu = buildMenu('mode-toolbar-markers-menu', [
            {
                kind: 'toggle',
                id: 'mode-toolbar-markers-only',
                labelKey: 'mode-toolbar.markers-only',
                get: () => events.invoke('view.markersOnly') === true,
                set: value => events.fire('view.setMarkersOnly', value),
                eventName: 'view.markersOnly'
            },
            {
                kind: 'toggle',
                id: 'mode-toolbar-selection-tint',
                labelKey: 'mode-toolbar.selection-tint',
                get: () => events.invoke('view.selectionColor') !== false,
                set: value => events.fire('view.setSelectionColor', value),
                eventName: 'view.selectionColor'
            },
            {
                kind: 'toggle',
                id: 'mode-toolbar-selection-outline',
                labelKey: 'mode-toolbar.selection-outline',
                get: () => events.invoke('view.outlineSelection') === true,
                set: value => events.fire('view.setOutlineSelection', value),
                eventName: 'view.outlineSelection'
            }
        ]);
        holdToOpen(markers, markersMenu, () => events.fire('camera.toggleOverlay'));

        const xray = toggle('mode-toolbar-xray', xraySvg, 'mode-toolbar.xray');
        tooltips.register(xray, tip('mode-toolbar.xray', 'selection.toggleUseDepth'), 'bottom');
        xray.on('click', () => events.fire('selection.toggleUseDepth'));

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
