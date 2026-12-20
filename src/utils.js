import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export const RESOURCE_PREFIX = '/org/gnome/Shell/Extensions/gnomelets';
export const RESOURCE_URI = `resource://${RESOURCE_PREFIX}`;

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
 * Returns true if a MetaWindowActor has been queued for destruction (e.g. while
 * its close animation is still playing in global.window_group).
 */
export function isWindowActorDestroyed(actor) {
    return !!(actor && typeof actor.is_destroyed === 'function' && actor.is_destroyed());
}

/**
 * Returns true if `window` is a transient popup/menu/tooltip/override-redirect
 * window that should not be treated as a standalone focused application window.
 */
export function isTransientPopupWindow(window) {
    if (!window) return false;
    if (typeof window.is_override_redirect === 'function' && window.is_override_redirect()) {
        return true;
    }
    const winType = window.get_window_type();
    return winType === Meta.WindowType.MENU ||
        winType === Meta.WindowType.DROPDOWN_MENU ||
        winType === Meta.WindowType.POPUP_MENU ||
        winType === Meta.WindowType.TOOLTIP ||
        winType === Meta.WindowType.COMBO ||
        winType === Meta.WindowType.DND ||
        winType === Meta.WindowType.NOTIFICATION ||
        winType === Meta.WindowType.SPLASHSCREEN;
}

/**
 * Resolves transient popup/context-menu focus back to its owning window so opening
 * a menu inside a maximized window never flips `partial` floor mode out of background.
 */
export function resolveEffectiveFocusWindow(focusWindow, actors = null) {
    if (!focusWindow || !isTransientPopupWindow(focusWindow)) {
        return focusWindow;
    }

    let parent = focusWindow;
    for (let depth = 0; depth < 8 && parent && isTransientPopupWindow(parent); depth++) {
        parent = typeof parent.get_transient_for === 'function'
            ? parent.get_transient_for()
            : null;
    }
    if (parent) {
        return parent;
    }

    const list = actors || global.window_group.get_children();
    for (let i = list.length - 1; i >= 0; i--) {
        const a = list[i];
        const w = a.meta_window;
        if (a.visible && !isWindowActorDestroyed(a) && w && !w.minimized && !isTransientPopupWindow(w) &&
            w.get_window_type() === Meta.WindowType.NORMAL) {
            return w;
        }
    }
    return null;
}

/**
 * Checks whether floor/spawn actors should currently live in the background layer
 * based on the `floor-z-order` setting and maximized windows.
 */
export function shouldUseBackgroundLayer(settings) {
    const floorMode = settings.get_string('floor-z-order');
    if (floorMode === 'allow') return false;

    const actors = global.window_group.get_children();
    const focusWindow = resolveEffectiveFocusWindow(global.display.focus_window, actors);
    const focusedIsMaximized = !!(focusWindow &&
        focusWindow.get_window_type() === Meta.WindowType.NORMAL &&
        isWindowMaximized(focusWindow));

    if (floorMode === 'partial') {
        return focusedIsMaximized;
    }

    if (focusedIsMaximized) return true;

    for (const actor of actors) {
        const w = actor.meta_window;
        if (actor.visible && !isWindowActorDestroyed(actor) && w && !w.minimized &&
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
 * Returns the effective floor Y coordinate for a given monitor, using the
 * cached bottom work-area edge (e.g. top of Window List or another full-width
 * bottom panel) when present, or falling back to the raw monitor bottom.
 */
export function getMonitorFloorY(monitor, floorYByMonitor = null, monitorIndex = null) {
    if (!monitor) return global.stage.height;
    if (floorYByMonitor && floorYByMonitor.size > 0) {
        const idx = (monitorIndex !== null && monitorIndex !== undefined)
            ? monitorIndex
            : monitor.index;
        if (idx !== undefined && floorYByMonitor.has(idx)) {
            return floorYByMonitor.get(idx);
        }
    }
    return monitor.y + monitor.height;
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

/**
 * Converts a decoded GdkPixbuf into a GPU-backed St.ImageContent texture,
 * handling the GNOME 48+ CoglContext signature change cleanly across GNOME 45–51.
 */
export function createImageContentFromPixbuf(pixbuf) {
    if (!pixbuf) return null;

    const width = pixbuf.get_width();
    const height = pixbuf.get_height();
    const rowstride = pixbuf.get_rowstride();
    const pixelFormat = pixbuf.get_has_alpha()
        ? Cogl.PixelFormat.RGBA_8888
        : Cogl.PixelFormat.RGB_888;
    const pixelBytes = pixbuf.read_pixel_bytes();

    const imageContent = new St.ImageContent({
        preferred_width: width,
        preferred_height: height,
    });

    // GNOME 48+ requires CoglContext as the 1st argument to set_bytes() (6 args vs 5 in 45–47)
    try {
        if (St.ImageContent.prototype.set_bytes.length >= 6) {
            const coglContext = global.stage.context?.get_backend?.()?.get_cogl_context?.()
                ?? global.stage.get_context?.()?.get_backend?.()?.get_cogl_context?.();
            if (!coglContext) return null;
            imageContent.set_bytes(coglContext, pixelBytes, pixelFormat, width, height, rowstride);
        } else {
            imageContent.set_bytes(pixelBytes, pixelFormat, width, height, rowstride);
        }
    } catch (e) {
        console.error('[Gnomelets] Failed creating St.ImageContent:', e);
        return null;
    }

    return imageContent;
}

/**
 * Applies pixel-crisp (NEAREST) or smooth (TRILINEAR/LINEAR) content scaling
 * filters to a Clutter.Actor displaying an St.ImageContent sprite.
 */
export function applySpriteScalingFilters(actor, mode = 'crisp') {
    if (!actor) return;
    if (mode === 'smooth') {
        actor.set_content_scaling_filters(
            Clutter.ScalingFilter.TRILINEAR,
            Clutter.ScalingFilter.LINEAR
        );
    } else {
        actor.set_content_scaling_filters(
            Clutter.ScalingFilter.NEAREST,
            Clutter.ScalingFilter.NEAREST
        );
    }
}
