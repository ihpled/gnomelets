import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';

import {
    GRAVITY,
    UPDATE_INTERVAL_MS,
    shouldUseBackgroundLayer,
    getMonitorFloorY,
    keepBelowTopPanel,
    setChildAboveSiblingSafe,
    setChildBelowSiblingSafe,
    createImageContentFromPixbuf,
    applySpriteScalingFilters,
} from './utils.js';

const TREE_SCALE_FACTOR = 1.15;
const GIFT_SCALE_FACTOR = 0.38;
const MAX_GIFTS_PER_TREE = 4;
const FULL_TREE_LIFETIME_TICKS = 240; // ~12 seconds before fading out
const FADE_OUT_TICKS = 24;

// Horizontal offsets (as fractions of tree width from tree center) for up to 4 gifts
const GIFT_SLOT_OFFSETS = [-0.36, 0.36, -0.14, 0.16];

/**
 * Helper to move an actor cleanly to a target parent container.
 */
function reparentActor(actor, targetParent, useChrome = false) {
    const currentParent = actor.get_parent();
    if (currentParent === targetParent) return;

    if (currentParent === Main.layoutManager.uiGroup) {
        Main.layoutManager.removeChrome(actor);
    } else if (currentParent) {
        currentParent.remove_child(actor);
    }

    if (useChrome && targetParent === Main.layoutManager.uiGroup) {
        Main.layoutManager.addChrome(actor);
    } else if (targetParent) {
        targetParent.add_child(actor);
    }
}

/**
 * A small pixel-art gift box placed under a ChristmasTree.
 */
class ChristmasGift {
    constructor(icon, slotIndex, settings) {
        this._settings = settings;
        this._slotIndex = slotIndex;
        this._popTicks = 8; // Cute pop-in bounce animation
        this._actorX = Number.NaN;
        this._actorY = Number.NaN;
        this._lastOpacity = 255;

        this._computeDimensions();
        this._sprite = new Clutter.Actor({
            visible: true,
            reactive: false,
            content: icon,
            width: this._displayW,
            height: this._displayH,
            content_gravity: Clutter.ContentGravity.RESIZE_FILL,
        });
        this.updateScalingFilter();

        this.actor = new St.Widget({
            visible: true,
            reactive: false,
            layout_manager: new Clutter.BinLayout(),
        });
        this.actor._gnomeletsOwned = true;
        this.actor.set_pivot_point(0.5, 1.0);
        this.actor.add_child(this._sprite);
    }

    _computeDimensions() {
        const settingsScale = this._settings.get_int('gnomelet-scale');
        const targetPx = Math.max(16, Math.round(settingsScale * GIFT_SCALE_FACTOR));
        this._displayH = targetPx;
        this._displayW = targetPx; // Gifts are square 96x96
    }

    updateScale() {
        this._computeDimensions();
        this._sprite.set_size(this._displayW, this._displayH);
    }

    updateScalingFilter() {
        applySpriteScalingFilters(this._sprite, this._settings.get_string('scaling-filter'));
    }

    syncToTree(tree, belowSibling = null) {
        if (!this.actor || !tree.actor) return;

        // Pop-in animation
        if (this._popTicks > 0) {
            this._popTicks--;
            const progress = 1 - (this._popTicks / 8);
            // Overshoot bounce: 0.3 -> 1.15 -> 1.0
            const s = progress < 0.7
                ? 0.3 + (progress / 0.7) * 0.85
                : 1.15 - ((progress - 0.7) / 0.3) * 0.15;
            this.actor.set_scale(s, s);
        } else if (this.actor.scale_x !== 1 || this.actor.scale_y !== 1) {
            this.actor.set_scale(1, 1);
        }

        const slotOffset = GIFT_SLOT_OFFSETS[this._slotIndex % GIFT_SLOT_OFFSETS.length];
        const centerX = tree.centerX + slotOffset * tree.displayW;
        const x = Math.floor(centerX - this._displayW / 2);
        const y = Math.floor(tree.feetY - this._displayH + 2);

        if (x !== this._actorX || y !== this._actorY) {
            this._actorX = x;
            this._actorY = y;
            this.actor.set_position(x, y);
        }

        const targetOpacity = tree.actor.opacity;
        if (targetOpacity !== this._lastOpacity) {
            this._lastOpacity = targetOpacity;
            this.actor.opacity = targetOpacity;
        }

        const treeParent = tree.actor.get_parent();
        if (treeParent) {
            const reparented = this.actor.get_parent() !== treeParent;
            reparentActor(this.actor, treeParent, treeParent === Main.layoutManager.uiGroup);
            const targetSibling = (belowSibling && belowSibling.get_parent() === treeParent)
                ? belowSibling
                : tree.actor;
            if (reparented || treeParent !== global.window_group) {
                setChildAboveSiblingSafe(treeParent, this.actor, targetSibling);
            }
        }
    }

    destroy() {
        if (this._sprite) {
            this._sprite.set_content(null);
            this._sprite.destroy();
            this._sprite = null;
        }
        if (this.actor) {
            const p = this.actor.get_parent();
            if (p === Main.layoutManager.uiGroup) {
                Main.layoutManager.removeChrome(this.actor);
            } else if (p) {
                p.remove_child(this.actor);
            }
            this.actor.destroy();
            this.actor = null;
        }
        this._settings = null;
    }
}

/**
 * A mini Christmas tree that falls from the top, lands on a window/dock/floor,
 * twinkles its lights, and collects gifts delivered by Santa.
 */
export class ChristmasTree {
    constructor(treeFrames, frameW, frameH, giftIcons, settings, existingTrees = [], forceBackground = null) {
        this._treeFrames = treeFrames;
        this._frameW = frameW;
        this._frameH = frameH;
        this._giftIcons = giftIcons;
        this._settings = settings;

        this._gifts = [];
        this._maxGifts = MAX_GIFTS_PER_TREE;
        this._animTick = Math.floor(Math.random() * 20);
        this._frameIndex = 0;

        this._vx = 0;
        this._vy = 0;
        this._falling = true;
        this._justLanded = false;
        this._dragging = false;
        this._draggable = null;
        this._dragBeginId = 0;
        this._dragEndId = 0;
        this._dragOverlay = null;
        this._dragHistory = [];
        this._dropTime = 0;
        this._anchorWindow = null; // Meta.Window when landed on a non-dock window
        this._anchorWindowActor = null;
        this._anchorPosId = 0;
        this._anchorSizeId = 0;
        this._anchorOffsetX = 0;
        this._landedOnDock = false;
        this._landedDockContainer = null;

        this._fullTimer = -1;
        this._fadeTimer = -1;
        this._expired = false;
        this._actorX = Number.NaN;
        this._actorY = Number.NaN;

        this._computeDimensions();
        this._pickSpawnPos(existingTrees);

        this._sprite = new Clutter.Actor({
            visible: true,
            reactive: false,
            content: this._treeFrames[0],
            width: this._displayW,
            height: this._displayH,
            content_gravity: Clutter.ContentGravity.RESIZE_FILL,
        });
        this.updateScalingFilter();

        this.actor = new St.Widget({
            visible: true,
            reactive: false,
            layout_manager: new Clutter.BinLayout(),
        });
        this.actor._gnomeletsOwned = true;
        this.actor.add_child(this._sprite);
        this.actor._delegate = this;

        const spawnInBackground = (forceBackground !== null)
            ? forceBackground
            : shouldUseBackgroundLayer(this._settings);

        if (spawnInBackground && Main.layoutManager._backgroundGroup) {
            Main.layoutManager._backgroundGroup.add_child(this.actor);
        } else {
            Main.layoutManager.addChrome(this.actor);
            keepBelowTopPanel(this.actor);
        }
        this._setActorPosIfChanged(this._x, this._y);
        this.updateInteraction();
    }

    // Mock 'app' property to prevent crashes with gtk4-ding during DND
    get app() { return null; }

    get x() { return this._x; }
    get y() { return this._y; }
    get displayW() { return this._displayW; }
    get displayH() { return this._displayH; }
    get centerX() { return this._x + this._displayW / 2; }
    get feetY() { return this._y + this._displayH; }
    get isLanded() { return !this._falling && !this._dragging && !this._expired; }
    get justLanded() { return this._justLanded; }
    get isFull() { return this._gifts.length >= this._maxGifts; }
    get isFading() { return this._fadeTimer >= 0; }
    get expired() { return this._expired; }
    get giftCount() { return this._gifts.length; }
    get maxGifts() { return this._maxGifts; }
    get surfaceWindow() { return this._anchorWindow; }
    get anchorWindowActor() { return this._anchorWindowActor; }
    get gifts() { return this._gifts; }
    get landedOnDock() { return this._landedOnDock; }

    _computeDimensions() {
        const settingsScale = this._settings.get_int('gnomelet-scale');
        this._displayH = Math.max(1, Math.round(settingsScale * TREE_SCALE_FACTOR));
        this._displayW = Math.max(1, Math.round(this._displayH * (this._frameW / this._frameH)));
    }

    updateScale() {
        const oldH = this._displayH;
        this._computeDimensions();
        this._sprite.set_size(this._displayW, this._displayH);
        this._y = this._y + oldH - this._displayH;
        this.actor.set_position(Math.floor(this._x), Math.floor(this._y));

        for (const gift of this._gifts) {
            gift.updateScale();
        }
        this._syncGifts();
    }

    updateScalingFilter() {
        applySpriteScalingFilters(this._sprite, this._settings.get_string('scaling-filter'));
        for (const gift of this._gifts) {
            gift.updateScalingFilter();
        }
    }

    _pickSpawnPos(existingTrees) {
        const monitors = Main.layoutManager.monitors;
        let m;
        if (monitors && monitors.length > 0) {
            m = monitors[Math.floor(Math.random() * monitors.length)];
        } else {
            m = { x: 0, y: 0, width: global.stage.width, height: global.stage.height };
        }

        const margin = Math.max(40, this._displayW);
        const minX = m.x + margin;
        const maxX = Math.max(minX + 10, m.x + m.width - this._displayW - margin);

        // Try up to 8 candidates to spread trees apart horizontally
        let bestX = minX + Math.random() * (maxX - minX);
        let bestMinDist = -1;
        for (let attempt = 0; attempt < 8; attempt++) {
            const candidate = minX + Math.random() * (maxX - minX);
            let minDist = Infinity;
            for (const other of existingTrees) {
                minDist = Math.min(minDist, Math.abs(candidate - other.x));
            }
            if (minDist > bestMinDist) {
                bestMinDist = minDist;
                bestX = candidate;
            }
        }

        this._x = Math.floor(bestX);
        this._y = m.y + this._settings.get_int('spawn-offset');
    }

    /**
     * Adds a gift box beneath this tree. Returns true if added.
     */
    addGift() {
        if (this.isFull || this.isFading || this._expired) return false;
        if (!this._giftIcons || this._giftIcons.length === 0) return false;

        const iconIdx = (this._gifts.length + Math.floor(Math.random() * this._giftIcons.length)) % this._giftIcons.length;
        const prevSibling = this._gifts.length > 0
            ? this._gifts[this._gifts.length - 1].actor
            : this.actor;
        const gift = new ChristmasGift(this._giftIcons[iconIdx], this._gifts.length, this._settings);
        this._gifts.push(gift);
        gift.syncToTree(this, prevSibling);

        if (this.isFull && this._fullTimer < 0) {
            this._fullTimer = FULL_TREE_LIFETIME_TICKS;
        }
        return true;
    }

    _getCurrentMonitor() {
        const feetX = this.centerX;
        const feetY = this.feetY;
        let monitors = Main.layoutManager.monitors.filter(m => feetX >= m.x && feetX < m.x + m.width);
        if (monitors.length === 0) return Main.layoutManager.primaryMonitor;
        if (monitors.length === 1) return monitors[0];
        monitors.sort((a, b) => a.y - b.y);
        return monitors.find(m => feetY < m.y + m.height) || monitors[monitors.length - 1];
    }

    _attachAnchorWindow(metaWin, offsetX) {
        this._detachAnchorWindow();
        this._anchorWindow = metaWin;
        this._anchorOffsetX = offsetX;
        if (metaWin) {
            this._anchorPosId = metaWin.connect('position-changed', () => this._syncAnchorImmediate());
            this._anchorSizeId = metaWin.connect('size-changed', () => this._syncAnchorImmediate());
        }
    }

    _detachAnchorWindow() {
        if (this._anchorWindow) {
            if (this._anchorPosId) {
                this._anchorWindow.disconnect(this._anchorPosId);
                this._anchorPosId = 0;
            }
            if (this._anchorSizeId) {
                this._anchorWindow.disconnect(this._anchorSizeId);
                this._anchorSizeId = 0;
            }
        }
        this._anchorWindow = null;
        this._anchorWindowActor = null;
    }

    _syncGifts() {
        const treeParent = this.actor ? this.actor.get_parent() : null;
        let sibling = this.actor;
        for (const gift of this._gifts) {
            gift.syncToTree(this, sibling);
            if (treeParent && gift.actor && gift.actor.get_parent() === treeParent) {
                sibling = gift.actor;
            }
        }
    }

    _setActorPosIfChanged(x, y) {
        const ix = Math.floor(x);
        const iy = Math.floor(y);
        if (ix !== this._actorX || iy !== this._actorY) {
            this._actorX = ix;
            this._actorY = iy;
            this.actor.set_position(ix, iy);
        }
    }

    _syncAnchorImmediate() {
        if (!this.actor || !this._anchorWindow || this._expired) return;
        const r = this._anchorWindow.get_frame_rect();
        if (r.width <= 0 || r.height <= 0) return;

        const maxOffset = Math.max(4, r.width - this._displayW - 4);
        this._anchorOffsetX = Math.max(4, Math.min(maxOffset, this._anchorOffsetX));
        this._x = r.x + this._anchorOffsetX;
        this._y = r.y - this._displayH;
        this._setActorPosIfChanged(this._x, this._y);

        this._syncGifts();
    }

    /**
     * Enables or disables mouse dragging on this tree based on `allow-interaction`.
     */
    updateInteraction() {
        if (!this.actor) return;
        const allowInteraction = this._settings.get_boolean('allow-interaction');

        if (allowInteraction) {
            if (!this._draggable) {
                this.actor.reactive = true;
                this._draggable = DND.makeDraggable(this.actor);
                this._dragBeginId = this._draggable.connect('drag-begin', this._onDragBegin.bind(this));
                this._dragEndId = this._draggable.connect('drag-end', this._onDragEnd.bind(this));
            } else {
                this.actor.reactive = true;
            }
        } else {
            this.actor.reactive = false;
        }
    }

    _onDragBegin() {
        this._dragging = true;
        this._falling = false;
        this._landedOnDock = false;
        this._landedDockContainer = null;
        this._detachAnchorWindow();
        this._vx = 0;
        this._vy = 0;
        this._dragHistory = [];
        this._dropTime = 0;

        // Hide gifts while the tree is being dragged so they don't interfere with DND picking
        for (const gift of this._gifts) {
            if (gift.actor) gift.actor.visible = false;
        }

        // Full-screen transparent overlay to capture drop events safely (matches Gnomelet DND)
        this._dragOverlay = new Clutter.Actor({
            width: global.stage.width,
            height: global.stage.height,
            reactive: true,
        });
        this._dragOverlay._gnomeletsOwned = true;
        this._dragOverlay._delegate = this;
        Main.layoutManager.uiGroup.add_child(this._dragOverlay);
    }

    handleDragOver(source, actor, x, y) {
        if (!this._dragHistory) this._dragHistory = [];
        const now = Date.now();
        this._dragHistory.push({ x, y, time: now });

        const HISTORY_LIMIT_MS = 200;
        while (this._dragHistory.length > 0 && now - this._dragHistory[0].time > HISTORY_LIMIT_MS) {
            this._dragHistory.shift();
        }
        return DND.DragMotionResult.MOVE_DROP;
    }

    acceptDrop(source, actor, x, y, time) {
        this._x = actor.x;
        this._y = actor.y;
        this._dropTime = time;

        // Reparent temporarily to window_group to save from dnd.js auto-destruction
        const parent = this.actor.get_parent();
        if (parent === Main.layoutManager.uiGroup) {
            Main.layoutManager.removeChrome(this.actor);
        } else if (parent) {
            parent.remove_child(this.actor);
        }
        global.window_group.add_child(this.actor);

        this._actorX = Math.floor(this._x);
        this._actorY = Math.floor(this._y);
        this.actor.set_position(this._actorX, this._actorY);
        return true;
    }

    _onDragEnd() {
        if (this._dragOverlay) {
            this._dragOverlay.destroy();
            this._dragOverlay = null;
        }

        this._dragging = false;
        this._x = this.actor.x;
        this._y = this.actor.y;
        this._actorX = Math.floor(this._x);
        this._actorY = Math.floor(this._y);

        // Reset transforms that DND might have altered
        this.actor.rotation_angle_z = 0;
        this.actor.scale_x = 1;
        this.actor.scale_y = 1;
        if (this._fadeTimer < 0) this.actor.opacity = 255;

        const momentum = this._calculateMomentum();
        this._vx = momentum.vx;
        this._vy = momentum.vy;
        this._falling = true;

        // Restore layer
        const useBg = shouldUseBackgroundLayer(this._settings);
        if (useBg && Main.layoutManager._backgroundGroup) {
            reparentActor(this.actor, Main.layoutManager._backgroundGroup, false);
        } else {
            reparentActor(this.actor, Main.layoutManager.uiGroup, true);
            keepBelowTopPanel(this.actor);
        }

        // Re-show gifts and sync them beneath the tree
        for (const gift of this._gifts) {
            if (gift.actor) gift.actor.visible = true;
        }
        this._syncGifts();
    }

    _calculateMomentum() {
        if (!this._dragHistory || this._dragHistory.length < 2) {
            return { vx: 0, vy: 0 };
        }
        const last = this._dragHistory[this._dragHistory.length - 1];
        if (this._dropTime && (this._dropTime - last.time > 100)) {
            return { vx: 0, vy: 0 };
        }

        let prev = this._dragHistory[0];
        for (let i = this._dragHistory.length - 2; i >= 0; i--) {
            const sample = this._dragHistory[i];
            const dt = last.time - sample.time;
            if (dt >= 50 && dt <= 150) {
                prev = sample;
                break;
            }
        }

        const dt = last.time - prev.time;
        if (dt <= 0) return { vx: 0, vy: 0 };

        const SCALE_FACTOR = 0.25;
        let vx = ((last.x - prev.x) / dt) * UPDATE_INTERVAL_MS * SCALE_FACTOR;
        let vy = ((last.y - prev.y) / dt) * UPDATE_INTERVAL_MS * SCALE_FACTOR;

        const MAX_VELOCITY = 42;
        vx = Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, vx));
        vy = Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, vy));
        return { vx, vy };
    }

    update(windows, forceBackground, dockContainer, floorYByMonitor = null) {
        this._justLanded = false;
        if (!this.actor || this._expired) return;
        if (this._dragging) return;

        const wasFalling = this._falling;
        const wasLandedOnDock = this._landedOnDock;

        // Twinkle lights animation
        this._animTick++;
        if (this._treeFrames.length > 1 && this._animTick % 12 === 0) {
            this._frameIndex = (this._frameIndex + 1) % this._treeFrames.length;
            this._sprite.set_content(this._treeFrames[this._frameIndex]);
        }

        // Lifecycle countdown once full of gifts
        if (this._fullTimer > 0) {
            this._fullTimer--;
            if (this._fullTimer === 0) {
                this._fadeTimer = FADE_OUT_TICKS;
            }
        }
        if (this._fadeTimer >= 0) {
            this._fadeTimer--;
            this.actor.opacity = Math.max(0, Math.floor((this._fadeTimer / FADE_OUT_TICKS) * 255));
            if (this._fadeTimer <= 0) {
                this._expired = true;
                return;
            }
        }

        let landedWinEntry = null;

        // If anchored to a window, check if it's still visible & valid
        if (this._anchorWindow) {
            landedWinEntry = windows.find(w => !w.isDock && w.metaWindow === this._anchorWindow) || null;
            if (landedWinEntry) {
                const r = landedWinEntry.rect;
                // Keep tree within window width
                const maxOffset = Math.max(4, r.width - this._displayW - 4);
                this._anchorOffsetX = Math.max(4, Math.min(maxOffset, this._anchorOffsetX));
                this._x = r.x + this._anchorOffsetX;
                this._y = r.y - this._displayH;
                this._vy = 0;
                this._falling = false;
            } else {
                // Window closed/minimized/maximized -> fall down!
                this._detachAnchorWindow();
                this._falling = true;
                this._vy = 0;
            }
        }

        if (!landedWinEntry) {
            const prevFeetY = this._y + this._displayH;

            if (this._falling) {
                this._vy = Math.min(28, this._vy + GRAVITY);
                this._x += this._vx;
                this._y += this._vy;
                this._vx *= 0.96;
                if (Math.abs(this._vx) < 0.1) this._vx = 0;

                // Keep thrown tree inside horizontal stage bounds
                const maxX = Math.max(0, global.stage.width - this._displayW);
                if (this._x < 0) {
                    this._x = 0;
                    this._vx *= -0.6;
                } else if (this._x > maxX) {
                    this._x = maxX;
                    this._vx *= -0.6;
                }
            }

            const feetX = this.centerX;
            const feetY = this._y + this._displayH;
            const monitor = this._getCurrentMonitor();
            const floorY = getMonitorFloorY(monitor, floorYByMonitor);
            const ceilingY = monitor ? monitor.y : 0;

            if (this._y < ceilingY) {
                this._y = ceilingY;
                this._vy = 0;
            }

            // Check landing on windows/docks only while falling downward (vy >= 0)
            let hitSurface = false;
            if (this._vy >= 0) {
                const maxStep = Math.max(30, this._vy + 6);
                for (let i = windows.length - 1; i >= 0; i--) {
                    const win = windows[i];
                    const r = win.rect;
                    const margin = win.isDock ? 2 : Math.min(12, r.width * 0.15);
                    const inX = (feetX >= r.x + margin) && (feetX <= r.x + r.width - margin);

                    // Ignore docks/panels whose top edge is at or below the monitor floor (e.g. fully slid out)
                    if (win.isDock && r.y >= floorY) {
                        continue;
                    }

                    let inY = (feetY >= r.y) && (prevFeetY <= r.y + maxStep);

                    // Auto-rise onto a reappearing bottom dock/panel when the tree is standing on the floor
                    // (or falling) behind it, even if the dock reveals faster than maxStep in a single tick.
                    // Top and lateral (left/right) panels never pull trees upward.
                    if (!inY && win.isDock && feetY >= r.y && r.y >= ceilingY) {
                        const isBottomDock = (win.dockSide !== undefined && win.dockSide !== null)
                            ? (win.dockSide === St.Side.BOTTOM)
                            : (r.width >= r.height && r.y + r.height >= floorY - 48);
                        const overlapsTreeOrFloorDock = (this._y < r.y + r.height) ||
                            (r.y + r.height >= floorY - 48 && feetY >= floorY - 4);
                        if (isBottomDock && overlapsTreeOrFloorDock) {
                            inY = true;
                        }
                    }

                    // Don't land on a window/panel whose top is too close to ceiling to fit the tree
                    if (inX && inY && (r.y - this._displayH >= ceilingY - 8)) {
                        this._y = r.y - this._displayH;
                        this._vx = 0;
                        this._vy = 0;
                        this._falling = false;
                        hitSurface = true;
                        landedWinEntry = win;

                        if (!win.isDock && win.metaWindow) {
                            this._attachAnchorWindow(win.metaWindow, this._x - r.x);
                            this._landedOnDock = false;
                            this._landedDockContainer = null;
                        } else {
                            this._detachAnchorWindow();
                            this._landedOnDock = !!win.isDock;
                            this._landedDockContainer = win.dockContainer || dockContainer || null;
                        }
                        break;
                    }
                }
            }

            if (!hitSurface) {
                this._landedOnDock = false;
                this._landedDockContainer = null;
                if (this._vy >= 0 && feetY >= floorY) {
                    this._y = floorY - this._displayH;
                    this._vx = 0;
                    this._vy = 0;
                    this._falling = false;
                } else {
                    // Nothing underneath (e.g. dock hid or floor moved)
                    this._falling = true;
                }
            }
        }

        if ((wasFalling && !this._falling) || (!wasLandedOnDock && this._landedOnDock)) {
            this._justLanded = true;
        }

        // Layering (matches Gnomelet layering rules, zero-thrash)
        if (landedWinEntry && !landedWinEntry.isDock && landedWinEntry.actor?.get_parent() === global.window_group) {
            this._anchorWindowActor = landedWinEntry.actor;
            const reparented = this.actor.get_parent() !== global.window_group;
            reparentActor(this.actor, global.window_group, false);
            if (reparented) {
                setChildAboveSiblingSafe(global.window_group, this.actor, landedWinEntry.actor);
            }
        } else if (forceBackground) {
            this._anchorWindowActor = null;
            const bgGroup = Main.layoutManager._backgroundGroup;
            if (bgGroup) reparentActor(this.actor, bgGroup, false);
        } else {
            this._anchorWindowActor = null;
            reparentActor(this.actor, Main.layoutManager.uiGroup, true);
            keepBelowTopPanel(this.actor);
            const activeDock = this._landedDockContainer || dockContainer;
            if (activeDock && this.actor.get_parent() === Main.layoutManager.uiGroup &&
                activeDock.get_parent() === Main.layoutManager.uiGroup) {
                // When perched ON TOP of the dock, stay above the dock so the tree, gifts, and DND work cleanly
                const dockOrder = this._landedOnDock || this._settings.get_boolean('dock-z-order');
                if (dockOrder) {
                    setChildAboveSiblingSafe(Main.layoutManager.uiGroup, this.actor, activeDock);
                } else {
                    setChildBelowSiblingSafe(Main.layoutManager.uiGroup, this.actor, activeDock);
                }
            }
        }

        this._setActorPosIfChanged(this._x, this._y);

        // Sync gifts beneath this tree
        this._syncGifts();
    }

    destroy() {
        this._detachAnchorWindow();
        if (this._dragOverlay) {
            this._dragOverlay.destroy();
            this._dragOverlay = null;
        }
        if (this._draggable) {
            if (this._dragBeginId) this._draggable.disconnect(this._dragBeginId);
            if (this._dragEndId) this._draggable.disconnect(this._dragEndId);
            this._draggable = null;
            this._dragBeginId = 0;
            this._dragEndId = 0;
        }
        for (const gift of this._gifts) {
            gift.destroy();
        }
        this._gifts = [];

        if (this._sprite) {
            this._sprite.set_content(null);
            this._sprite.destroy();
            this._sprite = null;
        }

        if (this.actor) {
            const p = this.actor.get_parent();
            if (p === Main.layoutManager.uiGroup) {
                Main.layoutManager.removeChrome(this.actor);
            } else if (p) {
                p.remove_child(this.actor);
            }
            this.actor.destroy();
            this.actor = null;
        }
        this._anchorWindowActor = null;
        this._landedDockContainer = null;
        this._treeFrames = [];
        this._giftIcons = [];
        this._settings = null;
    }
}

/**
 * Manages Christmas trees and gifts when Santa is active.
 */
export class ChristmasPropsManager {
    constructor(settings) {
        this._settings = settings;
        this._trees = [];
        this._treeFrames = [];
        this._treeW = 0;
        this._treeH = 0;
        this._giftIcons = [];
        this._assetsLoaded = false;
        this._loading = false;
        this._cancellable = null;
        this._respawnCooldown = 0;
        this._landingVersion = 0;
    }

    get landingVersion() {
        return this._landingVersion;
    }

    _shouldBeActive() {
        if (!this._settings.get_boolean('is-enabled')) return false;
        if (!this._settings.get_boolean('santa-christmas-behavior')) return false;

        const mode = this._settings.get_string('gnomelet-spawn-mode');
        if (mode === 'per-character') {
            try {
                const counts = this._settings.get_value('gnomelet-character-counts').deep_unpack();
                return (counts['Santa'] || 0) > 0;
            } catch (_e) {
                return false;
            }
        }

        let types = this._settings.get_strv('gnomelet-type');
        if (!types || types.length === 0) types = ['Santa'];
        return types.includes('Santa');
    }

    enable() {
        if (!this._cancellable) {
            this._cancellable = new Gio.Cancellable();
        }
        this.syncState();
    }

    syncState() {
        if (!this._shouldBeActive()) {
            this._destroyTrees();
            return;
        }

        if (!this._assetsLoaded && !this._loading) {
            this._loadAssetsAsync();
            return;
        }

        if (this._assetsLoaded) {
            this._syncTreeCount();
        }
    }

    async _loadAssetsAsync() {
        this._loading = true;
        if (!this._cancellable) this._cancellable = new Gio.Cancellable();

        const file = Gio.File.new_for_uri(import.meta.url);
        const xmasDir = file.get_parent().get_child('assets').get_child('christmas');

        const loadImage = (name) => new Promise((resolve) => {
            const imgFile = xmasDir.get_child(name);
            imgFile.read_async(GLib.PRIORITY_DEFAULT, this._cancellable, (f, res) => {
                try {
                    const stream = f.read_finish(res);
                    GdkPixbuf.Pixbuf.new_from_stream_async(stream, this._cancellable, (src, res2) => {
                        try {
                            const pixbuf = GdkPixbuf.Pixbuf.new_from_stream_finish(res2);
                            stream.close_async(GLib.PRIORITY_DEFAULT, null, null);
                            if (!this._cancellable || this._cancellable.is_cancelled()) {
                                resolve({ valid: false });
                                return;
                            }
                            const content = createImageContentFromPixbuf(pixbuf);
                            if (!content) {
                                resolve({ valid: false });
                                return;
                            }
                            resolve({
                                valid: true,
                                w: pixbuf.get_width(),
                                h: pixbuf.get_height(),
                                content,
                            });
                        } catch (e) {
                            try { stream.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_err) { }
                            resolve({ valid: false });
                        }
                    });
                } catch (e) {
                    resolve({ valid: false });
                }
            });
        });

        try {
            const [t0, t1, g0, g1, g2, g3] = await Promise.all([
                loadImage('tree_0.png'),
                loadImage('tree_1.png'),
                loadImage('gift_0.png'),
                loadImage('gift_1.png'),
                loadImage('gift_2.png'),
                loadImage('gift_3.png'),
            ]);

            if (!this._cancellable || this._cancellable.is_cancelled()) return;

            this._treeFrames = [];
            for (const t of [t0, t1]) {
                if (t.valid) {
                    this._treeFrames.push(t.content);
                    if (this._treeW === 0) {
                        this._treeW = t.w;
                        this._treeH = t.h;
                    }
                }
            }

            this._giftIcons = [];
            for (const g of [g0, g1, g2, g3]) {
                if (g.valid) this._giftIcons.push(g.content);
            }

            if (this._treeFrames.length > 0 && this._treeW > 0 && this._treeH > 0) {
                this._assetsLoaded = true;
                if (this._shouldBeActive()) {
                    this._syncTreeCount();
                }
            }
        } catch (e) {
            console.error('[Gnomelets] Failed loading Christmas assets:', e);
        } finally {
            this._loading = false;
        }
    }

    _syncTreeCount() {
        if (!this._assetsLoaded || !this._shouldBeActive()) return;
        const target = Math.max(1, Math.min(6, this._settings.get_int('christmas-tree-count')));

        while (this._trees.length < target) {
            const tree = new ChristmasTree(
                this._treeFrames,
                this._treeW,
                this._treeH,
                this._giftIcons,
                this._settings,
                this._trees
            );
            this._trees.push(tree);
        }

        while (this._trees.length > target) {
            const t = this._trees.pop();
            t.destroy();
        }
    }

    getTrees() {
        return this._trees;
    }

    getActiveTargetTrees() {
        return this._trees.filter(t => t.isLanded && !t.isFull && !t.isFading);
    }

    updateScale() {
        for (const tree of this._trees) {
            tree.updateScale();
        }
    }

    updateScalingFilter() {
        for (const tree of this._trees) {
            tree.updateScalingFilter();
        }
    }

    updateInteractions() {
        for (const tree of this._trees) {
            tree.updateInteraction();
        }
    }

    reset() {
        this._destroyTrees();
        this._respawnCooldown = 0;
        if (this._shouldBeActive() && this._assetsLoaded) {
            this._syncTreeCount();
        }
    }

    update(windows, forceBackground, dockContainer, floorYByMonitor = null) {
        if (!this._shouldBeActive()) {
            if (this._trees.length > 0) this._destroyTrees();
            return;
        }

        if (!this._assetsLoaded) {
            if (!this._loading) this._loadAssetsAsync();
            return;
        }

        for (let i = this._trees.length - 1; i >= 0; i--) {
            const tree = this._trees[i];
            tree.update(windows, forceBackground, dockContainer, floorYByMonitor);
            if (tree.justLanded) {
                this._landingVersion++;
            }
            if (tree.expired) {
                tree.destroy();
                this._trees.splice(i, 1);
                this._respawnCooldown = 30; // Wait ~1.5s before dropping a replacement tree
            }
        }

        if (this._respawnCooldown > 0) {
            this._respawnCooldown--;
        } else {
            const target = Math.max(1, Math.min(6, this._settings.get_int('christmas-tree-count')));
            if (this._trees.length < target) {
                const tree = new ChristmasTree(
                    this._treeFrames,
                    this._treeW,
                    this._treeH,
                    this._giftIcons,
                    this._settings,
                    this._trees,
                    forceBackground
                );
                this._trees.push(tree);
            }
        }
    }

    _destroyTrees() {
        for (const tree of this._trees) {
            tree.destroy();
        }
        this._trees = [];
    }

    destroy() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        this._destroyTrees();
        this._treeFrames = [];
        this._giftIcons = [];
        this._assetsLoaded = false;
        this._loading = false;
        this._settings = null;
    }
}
