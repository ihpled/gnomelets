import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export const UPDATE_INTERVAL_MS = 50; // Update loop runs every 50ms (~20 FPS)
export const GRAVITY = 2;             // Vertical acceleration per frame
export const WALK_SPEED = 3;          // Horizontal pixels per frame
export const CLIMB_SPEED = 4;         // Vertical pixels per frame when climbing

export const State = {
    FALLING: 'FALLING',
    WALKING: 'WALKING',
    IDLE: 'IDLE',
    JUMPING: 'JUMPING',
    DRAGGING: 'DRAGGING',
    CLIMBING: 'CLIMBING',
    PLACING_GIFT: 'PLACING_GIFT',
};

/**
 * Utility to check if a window is maximized or full-screen
 */
export function isWindowMaximized(window) {
    if (!window) return false;
    const isMax = window.maximized_horizontally && window.maximized_vertically;
    const isFull = typeof window.is_fullscreen === 'function' ? window.is_fullscreen() : false;
    return isMax || isFull;
}

/**
 * Checks whether floor/spawn actors should currently live in the background layer
 * based on the `floor-z-order` setting and maximized windows.
 */
export function shouldUseBackgroundLayer(settings) {
    const floorMode = settings.get_string('floor-z-order');
    if (floorMode === 'allow') return false;

    const focusWindow = global.display.focus_window;
    const focusedIsMaximized = !!(focusWindow &&
        focusWindow.get_window_type() === Meta.WindowType.NORMAL &&
        isWindowMaximized(focusWindow));

    if (floorMode === 'partial') {
        return focusedIsMaximized;
    }

    if (focusedIsMaximized) return true;

    const actors = global.window_group.get_children();
    for (const actor of actors) {
        const w = actor.meta_window;
        if (actor.visible && w && !w.minimized &&
            w.get_window_type() === Meta.WindowType.NORMAL &&
            isWindowMaximized(w)) {
            return true;
        }
    }
    return false;
}

/**
 * Moves `child` directly above `sibling` only if it is not already there,
 * avoiding redundant Clutter container restacks and stage redraws.
 */
export function setChildAboveSiblingSafe(parent, child, sibling) {
    if (!parent || !child || !sibling || child === sibling) return;
    if (child.get_parent() !== parent || sibling.get_parent() !== parent) return;
    if (child.get_previous_sibling() !== sibling) {
        parent.set_child_above_sibling(child, sibling);
    }
}

/**
 * Moves `child` directly below `sibling` only if it is not already there.
 */
export function setChildBelowSiblingSafe(parent, child, sibling) {
    if (!parent || !child || !sibling || child === sibling) return;
    if (child.get_parent() !== parent || sibling.get_parent() !== parent) return;
    if (child.get_next_sibling() !== sibling) {
        parent.set_child_below_sibling(child, sibling);
    }
}

/**
 * Keeps an actor in Main.layoutManager.uiGroup behind the GNOME top bar (panelBox)
 * without triggering redundant restacks when it is already below panelBox.
 */
export function keepBelowTopPanel(actor) {
    const uiGroup = Main.layoutManager.uiGroup;
    const panelBox = Main.layoutManager.panelBox;
    if (!actor || !panelBox ||
        actor.get_parent() !== uiGroup ||
        panelBox.get_parent() !== uiGroup) {
        return;
    }

    // Walk siblings below `actor`; if we encounter `panelBox`, `actor` is above it and must be lowered.
    let prev = actor.get_previous_sibling();
    while (prev) {
        if (prev === panelBox) {
            uiGroup.set_child_below_sibling(actor, panelBox);
            return;
        }
        prev = prev.get_previous_sibling();
    }
}
