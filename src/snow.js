import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Cairo from 'gi://cairo';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {
    isWindowMaximized,
    isWindowActorDestroyed,
    shouldUseBackgroundLayer,
    getMonitorFloorY,
    keepBelowTopPanel,
    setChildAboveSiblingSafe,
} from './utils.js';

const COL_WIDTH = 4;            // Width of each heightmap bucket in px
const CORNER_INSET = 13;        // Inset from rounded window corners (GTK4/libadwaita ~12px radius)
const DOCK_CORNER_INSET = 16;   // Slightly larger inset for rounded Dash to Dock pill corners
const CORNER_TAPER = 20;        // Smooth taper width near corners
const CAP_OVERLAP_Y = 2;        // Slight overlap onto top border to avoid subpixel gap
const CAP_REPAINT_INTERVAL = 4; // Batch Cairo repaints on window caps (~200ms)
const MAX_SHED_POOL = 24;       // Pre-allocated pool for shake-off flakes

/**
 * Represents the accumulating snow layer along the top edge of a single window or dock.
 * Only becomes visible and repaints when snow actually lands on it, and tracks
 * window drags/resizes at native compositor FPS via Meta.Window signals.
 */
class WindowSnowCap {
    constructor(winEntry, maxHeight, dockContainer = null, forceBackground = false) {
        this.metaWindow = winEntry.metaWindow || null;
        this.isDock = !!winEntry.isDock;
        this.isFloor = !!winEntry.isFloor;
        this.monitorIndex = winEntry.monitorIndex ?? -1;
        this.windowActor = winEntry.actor || null;
        this.maxHeight = maxHeight;
        this.drawHeight = maxHeight + 8;

        const rect = winEntry.rect;
        this.width = Math.max(1, rect.width);
        this.lastX = rect.x;
        this.lastY = rect.y;
        this._actorX = Number.NaN;
        this._actorY = Number.NaN;

        this.numCols = Math.max(2, Math.ceil(this.width / COL_WIDTH) + 1);
        this.heights = new Float32Array(this.numCols);
        this.hasSnow = false;
        this.dirty = false;
        this._dirtyTicks = 0;
        this._closing = false;

        this.actor = new St.DrawingArea({
            reactive: false,
            visible: false, // Stay hidden until the first flake actually lands!
            width: this.width,
            height: this.drawHeight,
        });
        this.actor._gnomeletsOwned = true;

        this._repaintId = this.actor.connect('repaint', (area) => this._onRepaint(area));
        this._posChangedId = 0;
        this._sizeChangedId = 0;
        this._unmanagingId = 0;
        this._minimizedId = 0;

        if (!this.isDock && !this.isFloor && this.metaWindow) {
            this._posChangedId = this.metaWindow.connect('position-changed', () => this._syncImmediate());
            this._sizeChangedId = this.metaWindow.connect('size-changed', () => this._syncImmediate());
            // Hide synchronously before Mutter begins the window close / minimize animation
            this._unmanagingId = this.metaWindow.connect('unmanaging', () => this._hideImmediately(true));
            this._minimizedId = this.metaWindow.connect('notify::minimized', () => {
                if (this.metaWindow && this.metaWindow.minimized) {
                    this._hideImmediately(false);
                }
            });
        }

        this._updateGeometry(winEntry, dockContainer, forceBackground);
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

    _hideImmediately(isClosing = false) {
        if (isClosing) {
            this._closing = true;
        }
        this.hasSnow = false;
        this.dirty = false;
        if (this.actor) {
            this.actor.visible = false;
        }
    }

    /**
     * Native-FPS sync driven directly by Meta.Window signals so the snow cap
     * tracks window drags and resizes with zero frame lag.
     */
    _syncImmediate() {
        if (this._closing || !this.actor || !this.metaWindow) return;
        if (this.metaWindow.minimized || isWindowMaximized(this.metaWindow) ||
            isWindowActorDestroyed(this.windowActor)) {
            this._hideImmediately(false);
            return;
        }
        const rect = this.metaWindow.get_frame_rect();
        if (rect.width <= 0 || rect.height <= 0) return;

        if (rect.width !== this.width) {
            this._resizeWidth(rect.width);
            if (this.hasSnow) {
                this.dirty = false;
                this._dirtyTicks = 0;
                this.actor.queue_repaint();
            }
        }
        this._setActorPosIfChanged(rect.x, rect.y - this.drawHeight + CAP_OVERLAP_Y);
    }

    _resizeWidth(newWidth) {
        const oldHeights = this.heights;
        const oldNumCols = this.numCols;
        this.width = newWidth;
        this.numCols = Math.max(2, Math.ceil(this.width / COL_WIDTH) + 1);
        const newHeights = new Float32Array(this.numCols);

        for (let i = 0; i < this.numCols; i++) {
            const srcIdx = Math.min(oldNumCols - 1, Math.floor((i / this.numCols) * oldNumCols));
            const cap = this.maxHeight * this._edgeFactor(i);
            newHeights[i] = Math.min(cap, oldHeights[srcIdx]);
        }
        this.heights = newHeights;
        this.actor.set_width(this.width);
        if (this.hasSnow) this.dirty = true;
    }

    _getCornerInset() {
        if (this.isFloor) return 0;
        if (this.isDock) return DOCK_CORNER_INSET;
        return CORNER_INSET;
    }

    _edgeFactor(colIndex) {
        if (this.isFloor) return 1; // Floor snow extends smoothly edge-to-edge across the monitor
        const inset = this._getCornerInset();
        const x = colIndex * COL_WIDTH;
        const distLeft = x - inset;
        const distRight = (this.width - inset) - x;
        const dist = Math.min(distLeft, distRight);
        if (dist <= 0) return 0;
        if (dist >= CORNER_TAPER) return 1;
        const t = dist / CORNER_TAPER;
        return Math.pow(Math.sin(t * Math.PI * 0.5), 0.85);
    }

    setMaxHeight(newMax) {
        if (this.maxHeight === newMax) return;
        this.maxHeight = newMax;
        this.drawHeight = newMax + 8;
        this.actor.set_height(this.drawHeight);
        for (let i = 0; i < this.heights.length; i++) {
            const cap = this.maxHeight * this._edgeFactor(i);
            if (this.heights[i] > cap) this.heights[i] = cap;
        }
        if (this.hasSnow) {
            this.dirty = true;
            this._dirtyTicks = CAP_REPAINT_INTERVAL;
        }
    }

    /**
     * Synchronizes position, size, and z-order with the tracked window or dock.
     * Returns an array of shed snow points if the window moved quickly.
     */
    syncWithWindow(winEntry, dockContainer = null, forceBackground = false) {
        const rect = winEntry.rect;
        const dx = rect.x - this.lastX;
        const dy = rect.y - this.lastY;
        const speed = Math.hypot(dx, dy);

        let shedPoints = null;

        // Shake off some snow if the user drags the window quickly
        if (this.hasSnow && speed > 16) {
            shedPoints = [];
            const shedRatio = Math.min(0.42, speed / 95);
            for (let i = 0; i < this.heights.length; i++) {
                if (this.heights[i] > 1.2) {
                    const lost = this.heights[i] * shedRatio;
                    this.heights[i] = Math.max(0, this.heights[i] - lost);
                    if (shedPoints.length < 12 && Math.random() < 0.22) {
                        shedPoints.push({
                            x: rect.x + i * COL_WIDTH,
                            y: rect.y - this.heights[i],
                            vx: -dx * 0.14 + (Math.random() - 0.5) * 2,
                            vy: Math.max(0.8, Math.random() * 2),
                        });
                    }
                }
            }
            this._recheckHasSnow();
            this.dirty = true;
            this._dirtyTicks = CAP_REPAINT_INTERVAL; // Repaint promptly after shake-off
        }

        // Resize heightmap gracefully if width changed (e.g. dock resized)
        if (rect.width !== this.width && rect.width > 0) {
            this._resizeWidth(rect.width);
        }

        this.lastX = rect.x;
        this.lastY = rect.y;
        this.windowActor = winEntry.actor;

        this._updateGeometry(winEntry, dockContainer, forceBackground);
        return shedPoints;
    }

    _updateGeometry(winEntry, dockContainer = null, forceBackground = false) {
        const rect = winEntry.rect;
        const targetY = this.isFloor
            ? (rect.y - this.drawHeight)
            : (rect.y - this.drawHeight + CAP_OVERLAP_Y);
        this._setActorPosIfChanged(rect.x, targetY);

        if (this.isFloor) {
            const parent = this.actor.get_parent();
            if (forceBackground) {
                const bgGroup = Main.layoutManager._backgroundGroup;
                if (bgGroup && parent !== bgGroup) {
                    if (parent === Main.layoutManager.uiGroup) {
                        Main.layoutManager.removeChrome(this.actor);
                    } else if (parent) {
                        parent.remove_child(this.actor);
                    }
                    bgGroup.add_child(this.actor);
                }
            } else {
                if (parent !== Main.layoutManager.uiGroup) {
                    if (parent) parent.remove_child(this.actor);
                    Main.layoutManager.addChrome(this.actor);
                }
                keepBelowTopPanel(this.actor);
                // Keep floor snow behind any dock so dock snow sits cleanly on top of the dock
                if (dockContainer &&
                    this.actor.get_parent() === Main.layoutManager.uiGroup &&
                    dockContainer.get_parent() === Main.layoutManager.uiGroup) {
                    const uiGroup = Main.layoutManager.uiGroup;
                    let prev = this.actor.get_previous_sibling();
                    while (prev) {
                        if (prev === dockContainer) {
                            uiGroup.set_child_below_sibling(this.actor, dockContainer);
                            break;
                        }
                        prev = prev.get_previous_sibling();
                    }
                }
            }
            return;
        }

        if (this.isDock) {
            const parent = this.actor.get_parent();
            if (forceBackground) {
                const bgGroup = Main.layoutManager._backgroundGroup;
                if (bgGroup && parent !== bgGroup) {
                    if (parent === Main.layoutManager.uiGroup) {
                        Main.layoutManager.removeChrome(this.actor);
                    } else if (parent) {
                        parent.remove_child(this.actor);
                    }
                    bgGroup.add_child(this.actor);
                }
            } else {
                if (parent !== Main.layoutManager.uiGroup) {
                    if (parent) parent.remove_child(this.actor);
                    Main.layoutManager.addChrome(this.actor);
                }
                const targetDock = winEntry.dockContainer || dockContainer;
                if (targetDock) {
                    setChildAboveSiblingSafe(Main.layoutManager.uiGroup, this.actor, targetDock);
                }
            }
            return;
        }

        // Keep window snow cap immediately above its window actor in window_group (zero-thrash).
        // Exact per-window sibling order is maintained centrally by GnomeletManager._restackWindowGroupActors().
        if (this.windowActor && this.windowActor.get_parent() === global.window_group) {
            if (this.actor.get_parent() !== global.window_group) {
                const p = this.actor.get_parent();
                if (p === Main.layoutManager.uiGroup) {
                    Main.layoutManager.removeChrome(this.actor);
                } else if (p) {
                    p.remove_child(this.actor);
                }
                global.window_group.add_child(this.actor);
                setChildAboveSiblingSafe(global.window_group, this.actor, this.windowActor);
            }
        }
    }

    /**
     * Adds snow around localX (relative to window left edge) with soft smoothing.
     * Returns true if snow was actually deposited (false if already full at this spot).
     */
    deposit(localX, amount) {
        if (this._closing) return false;
        const centerCol = Math.floor(localX / COL_WIDTH);
        if (centerCol < 0 || centerCol >= this.numCols) return false;

        const centerMax = this.maxHeight * this._edgeFactor(centerCol);
        if (centerMax <= 0.1 || this.heights[centerCol] >= centerMax - 0.25) {
            return false;
        }

        const weights = [0.22, 0.55, 1.0, 0.55, 0.22];
        const half = 2;
        let changed = false;

        for (let k = -half; k <= half; k++) {
            const idx = centerCol + k;
            if (idx < 0 || idx >= this.numCols) continue;
            const factor = this._edgeFactor(idx);
            if (factor <= 0.01) continue;

            const maxAllowed = this.maxHeight * factor;
            const prev = this.heights[idx];
            const next = Math.min(maxAllowed, prev + amount * weights[k + half] * factor);
            if (next - prev > 0.01) {
                this.heights[idx] = next;
                changed = true;
            }
        }

        for (let k = -half; k <= half; k++) {
            const idx = centerCol + k;
            if (idx <= 0 || idx >= this.numCols - 1) continue;
            const avg = (this.heights[idx - 1] + this.heights[idx] * 2 + this.heights[idx + 1]) * 0.25;
            const cap = this.maxHeight * this._edgeFactor(idx);
            this.heights[idx] = Math.min(cap, this.heights[idx] * 0.7 + avg * 0.3);
        }

        if (changed) {
            if (!this.hasSnow) {
                this.hasSnow = true;
                this.actor.visible = true;
                this._dirtyTicks = CAP_REPAINT_INTERVAL; // Show immediately on first impact
            }
            this.dirty = true;
        }
        return changed;
    }

    _recheckHasSnow() {
        for (let i = 0; i < this.heights.length; i++) {
            if (this.heights[i] > 0.15) {
                this.hasSnow = true;
                return;
            }
        }
        this.hasSnow = false;
        if (this.actor) this.actor.visible = false;
    }

    flushRepaint() {
        if (this._closing || !this.dirty) return;
        this._dirtyTicks++;
        if (this._dirtyTicks >= CAP_REPAINT_INTERVAL) {
            this.dirty = false;
            this._dirtyTicks = 0;
            this.actor.queue_repaint();
        }
    }

    _onRepaint(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();

        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        const inset = this._getCornerInset();
        if (!this.hasSnow || w <= inset * 2) {
            cr.$dispose();
            return;
        }

        const baseY = h;
        const startX = inset;
        const endX = w - inset;

        const points = [];
        for (let i = 0; i < this.numCols; i++) {
            const x = Math.min(w, i * COL_WIDTH);
            if (x < startX - COL_WIDTH || x > endX + COL_WIDTH) continue;
            const clampedX = Math.max(startX, Math.min(endX, x));
            const snowH = this.heights[i];
            const y = Math.max(1, baseY - snowH);
            points.push({ x: clampedX, y });
        }

        if (points.length < 2) {
            cr.$dispose();
            return;
        }

        // Pin outermost tips cleanly to baseY on rounded windows/docks so ends never look floating
        if (!this.isFloor) {
            points[0].y = baseY;
            points[points.length - 1].y = baseY;
        }

        cr.moveTo(points[0].x, baseY);
        cr.lineTo(points[0].x, points[0].y);

        for (let i = 0; i < points.length - 1; i++) {
            const p0 = points[i];
            const p1 = points[i + 1];
            const mx = (p0.x + p1.x) * 0.5;
            const my = (p0.y + p1.y) * 0.5;
            cr.curveTo(p0.x, p0.y, p0.x, p0.y, mx, my);
        }

        const last = points[points.length - 1];
        cr.lineTo(last.x, last.y);
        cr.lineTo(last.x, baseY);
        cr.closePath();

        const grad = new Cairo.LinearGradient(0, Math.max(0, baseY - this.maxHeight), 0, baseY);
        grad.addColorStopRGBA(0.0, 0.97, 0.99, 1.0, 0.96);
        grad.addColorStopRGBA(0.65, 0.88, 0.94, 1.0, 0.93);
        grad.addColorStopRGBA(1.0, 0.78, 0.87, 0.98, 0.88);

        cr.setSource(grad);
        cr.fillPreserve();

        cr.setSourceRGBA(1.0, 1.0, 1.0, 0.65);
        cr.setLineWidth(0.8);
        cr.stroke();

        cr.$dispose();
    }

    destroy() {
        if (this.metaWindow) {
            if (this._posChangedId) {
                this.metaWindow.disconnect(this._posChangedId);
                this._posChangedId = 0;
            }
            if (this._sizeChangedId) {
                this.metaWindow.disconnect(this._sizeChangedId);
                this._sizeChangedId = 0;
            }
            if (this._unmanagingId) {
                this.metaWindow.disconnect(this._unmanagingId);
                this._unmanagingId = 0;
            }
            if (this._minimizedId) {
                this.metaWindow.disconnect(this._minimizedId);
                this._minimizedId = 0;
            }
        }
        if (this.actor) {
            if (this._repaintId) {
                this.actor.disconnect(this._repaintId);
                this._repaintId = 0;
            }
            const p = this.actor.get_parent();
            if (p === Main.layoutManager.uiGroup) {
                Main.layoutManager.removeChrome(this.actor);
            } else if (p) {
                p.remove_child(this.actor);
            }
            this.actor.destroy();
            this.actor = null;
        }
        this.metaWindow = null;
        this.windowActor = null;
    }
}

/**
 * High-performance SnowManager:
 * - Uses GPU-composited pooled Clutter actors sharing one tiny 16x16 texture,
 *   positioned via `set_translation()` (ZERO full-screen Cairo repaints,
 *   ZERO CPU->GPU texture uploads, ZERO relayouts, tiny per-flake damage rects).
 * - Automatically pauses & hides during GNOME Overview / Lock Screen.
 * - Caches GSettings values instead of reading them every tick.
 */
export class SnowManager {
    constructor(settings) {
        this._settings = settings;
        this._flakes = [];
        this._shedPool = [];
        this._caps = new Map(); // Meta.Window | DockActor -> WindowSnowCap
        this._container = null;
        this._flakeIcon = null;
        this._inBackground = false;
        this._enabled = false;
        this._tickCount = 0;
        this._pausedForOverview = false;

        // Cached settings (updated only on change)
        this._intensity = 60;
        this._accumulate = true;
        this._maxHeight = 10;

        this.syncSettings();
    }

    get enabled() {
        return this._enabled;
    }

    getWindowCaps() {
        return this._caps.values();
    }

    _getFlakeIcon() {
        if (!this._flakeIcon) {
            const file = Gio.File.new_for_uri(import.meta.url);
            const imgFile = file.get_parent().get_child('assets').get_child('christmas').get_child('snowflake.png');
            this._flakeIcon = new Gio.FileIcon({ file: imgFile });
        }
        return this._flakeIcon;
    }

    _getInterfaceScale() {
        const themeContext = St.ThemeContext.get_for_stage(global.stage);
        return themeContext ? themeContext.scale_factor : 1;
    }

    syncSettings() {
        const shouldEnable = this._settings.get_boolean('snow-enabled');
        this._intensity = this._settings.get_int('snow-intensity');
        this._accumulate = this._settings.get_boolean('snow-accumulate');
        this._maxHeight = this._settings.get_int('snow-max-height');

        if (!shouldEnable) {
            if (this._enabled) {
                this._teardown();
            }
            this._enabled = false;
            return;
        }

        this._enabled = true;
        this._ensureContainer();
        this._adjustFlakeCount(this._intensity);

        if (!this._accumulate) {
            this._destroyAllCaps();
        } else {
            for (const cap of this._caps.values()) {
                cap.setMaxHeight(this._maxHeight);
            }
        }
    }

    clearAccumulation() {
        this._destroyAllCaps();
    }

    _ensureContainer(forceBackground = null) {
        if (this._container) return;

        // Plain Clutter.Actor container: zero layout manager, zero fullscreen surface!
        this._container = new Clutter.Actor({
            reactive: false,
            visible: true,
            x: 0,
            y: 0,
        });
        this._container._gnomeletsOwned = true;

        const useBg = (forceBackground !== null)
            ? forceBackground
            : shouldUseBackgroundLayer(this._settings);

        if (useBg && Main.layoutManager._backgroundGroup) {
            Main.layoutManager._backgroundGroup.add_child(this._container);
            this._inBackground = true;
        } else {
            Main.layoutManager.addChrome(this._container);
            keepBelowTopPanel(this._container);
            this._inBackground = false;
        }

        this._initShedPool();
    }

    _setContainerLayer(forceBackground) {
        if (!this._container) return;
        if (!forceBackground && !this._inBackground) {
            keepBelowTopPanel(this._container);
            return;
        }
        if (this._inBackground === forceBackground) return;

        const parent = this._container.get_parent();
        if (forceBackground) {
            const bgGroup = Main.layoutManager._backgroundGroup;
            if (bgGroup) {
                if (parent === Main.layoutManager.uiGroup) {
                    Main.layoutManager.removeChrome(this._container);
                } else if (parent) {
                    parent.remove_child(this._container);
                }
                bgGroup.add_child(this._container);
                this._inBackground = true;
            }
        } else {
            if (parent !== Main.layoutManager.uiGroup) {
                if (parent) parent.remove_child(this._container);
                Main.layoutManager.addChrome(this._container);
            }
            keepBelowTopPanel(this._container);
            this._inBackground = false;
        }
    }

    _createFlakeActor(radius, alpha, visible = true) {
        const scale = this._getInterfaceScale();
        const logicalSize = Math.max(3, Math.round(radius * 2.2));
        const iconSize = Math.max(2, Math.round(logicalSize / scale));

        const actor = new St.Icon({
            gicon: this._getFlakeIcon(),
            icon_size: iconSize,
            reactive: false,
            visible,
            opacity: Math.max(60, Math.min(255, Math.round(alpha * 255))),
            x: 0,
            y: 0,
        });
        this._container.add_child(actor);
        return actor;
    }

    _initShedPool() {
        if (this._shedPool.length > 0 || !this._container) return;
        for (let i = 0; i < MAX_SHED_POOL; i++) {
            const r = 1.3 + Math.random() * 1.1;
            const actor = this._createFlakeActor(r, 0.85, false);
            this._shedPool.push({
                actor,
                active: false,
                x: 0,
                y: 0,
                vx: 0,
                vy: 0,
                r,
                driftPhase: Math.random() * Math.PI * 2,
            });
        }
    }

    _resetFlakePosition(flake, randomY) {
        const monitors = Main.layoutManager.monitors;
        if (monitors && monitors.length > 0) {
            const m = monitors[Math.floor(Math.random() * monitors.length)];
            flake.x = m.x + Math.random() * m.width;
            flake.y = randomY ? (m.y + Math.random() * m.height) : (m.y - 6 - Math.random() * 18);
        } else {
            flake.x = Math.random() * global.stage.width;
            flake.y = randomY ? Math.random() * global.stage.height : (-6 - Math.random() * 18);
        }
        flake.actor.set_translation(Math.round(flake.x), Math.round(flake.y), 0);
    }

    _spawnFlake(randomY = false) {
        const r = 1.1 + Math.random() * 1.8;
        const alpha = 0.45 + (r / 2.9) * 0.48;
        const actor = this._createFlakeActor(r, alpha, true);

        const flake = {
            actor,
            x: 0,
            y: 0,
            r,
            vy: 0.95 + r * 0.75 + Math.random() * 0.45,
            driftPhase: Math.random() * Math.PI * 2,
            driftSpeed: 0.04 + Math.random() * 0.06,
            driftAmp: 0.35 + Math.random() * 0.65,
            foreground: Math.random() < 0.35,
        };
        this._resetFlakePosition(flake, randomY);
        return flake;
    }

    _adjustFlakeCount(targetCount) {
        if (!this._container) return;
        const target = Math.max(5, Math.min(200, targetCount));
        while (this._flakes.length < target) {
            this._flakes.push(this._spawnFlake(true));
        }
        while (this._flakes.length > target) {
            const f = this._flakes.pop();
            if (f.actor) {
                this._container.remove_child(f.actor);
                f.actor.destroy();
            }
        }
    }

    _activateShedFlake(pt) {
        for (let i = 0; i < this._shedPool.length; i++) {
            const sf = this._shedPool[i];
            if (!sf.active) {
                sf.active = true;
                sf.x = pt.x;
                sf.y = pt.y;
                sf.vx = pt.vx;
                sf.vy = pt.vy;
                sf.actor.set_translation(Math.round(sf.x), Math.round(sf.y), 0);
                sf.actor.visible = true;
                return;
            }
        }
    }

    /**
     * Called each tick from GnomeletManager._tick().
     */
    update(windows, forceBackground, dockContainer = null, maximizedMonitors = null, floorYByMonitor = null) {
        if (!this._enabled) return;

        // Pause & hide during GNOME Overview or Lock Screen so shell transitions stay 100% silky
        const inOverviewOrLock = Main.overview.visible || Main.sessionMode.isLocked;
        if (inOverviewOrLock) {
            if (!this._pausedForOverview) {
                this._pausedForOverview = true;
                if (this._container) this._container.visible = false;
            }
            return;
        } else if (this._pausedForOverview) {
            this._pausedForOverview = false;
            if (this._container) this._container.visible = true;
        }

        this._tickCount++;
        this._ensureContainer(forceBackground);
        this._setContainerLayer(forceBackground);

        const accumulate = this._accumulate;
        const maxHeight = this._maxHeight;
        const monitors = Main.layoutManager.monitors || [];

        // Filter eligible windows AND docks (when dock support is active)
        const eligibleWindows = [];
        const activeKeys = new Set();
        let minWinY = Infinity;
        let maxWinY = -Infinity;

        if (accumulate) {
            for (let i = 0; i < windows.length; i++) {
                const win = windows[i];
                if (win.isDock) {
                    if (!win.actor || win.rect.width <= CORNER_INSET * 2) continue;
                    const cx = win.rect.x + win.rect.width * 0.5;
                    const cy = win.rect.y + win.rect.height * 0.5;
                    const mon = monitors.find(
                        m => cx >= m.x && cx < m.x + m.width && cy >= m.y && cy < m.y + m.height
                    ) || Main.layoutManager.primaryMonitor;
                    if (mon && (win.rect.y < mon.y + 12 || win.rect.y >= mon.y + mon.height - 2)) {
                        continue;
                    }
                    const key = win.actor;
                    eligibleWindows.push({ win, key });
                    activeKeys.add(key);
                } else if (win.metaWindow) {
                    const key = win.metaWindow;
                    eligibleWindows.push({ win, key });
                    activeKeys.add(key);
                } else {
                    continue;
                }

                const r = win.rect;
                if (r.y < minWinY) minWinY = r.y;
                if (r.y + r.height > maxWinY) maxWinY = r.y + r.height;
            }

            // Register one bottom-of-screen floor cap per monitor
            for (let mIdx = 0; mIdx < monitors.length; mIdx++) {
                const m = monitors[mIdx];
                const floorKey = `floor-${mIdx}`;
                activeKeys.add(floorKey);
                const floorHiddenByMax = forceBackground ||
                    (maximizedMonitors ? maximizedMonitors.has(mIdx) : false);
                const floorY = getMonitorFloorY(m, floorYByMonitor, mIdx);
                const floorEntry = {
                    isFloor: true,
                    monitorIndex: mIdx,
                    rect: { x: m.x, y: floorY, width: m.width, height: 1 },
                };

                let floorCap = this._caps.get(floorKey);
                if (!floorCap) {
                    floorCap = new WindowSnowCap(floorEntry, maxHeight, dockContainer, floorHiddenByMax);
                    this._caps.set(floorKey, floorCap);
                } else {
                    floorCap.syncWithWindow(floorEntry, dockContainer, floorHiddenByMax);
                }
            }

            // Destroy caps for closed/minimized/hidden windows, docks, or disconnected monitors
            for (const [key, cap] of this._caps.entries()) {
                if (!activeKeys.has(key)) {
                    cap.destroy();
                    this._caps.delete(key);
                }
            }

            // Create or update caps for visible windows & docks
            for (let i = 0; i < eligibleWindows.length; i++) {
                const { win, key } = eligibleWindows[i];
                let cap = this._caps.get(key);
                if (!cap) {
                    cap = new WindowSnowCap(win, maxHeight, dockContainer, forceBackground);
                    this._caps.set(key, cap);
                } else {
                    const shed = cap.syncWithWindow(win, dockContainer, forceBackground);
                    if (shed && shed.length > 0) {
                        for (let s = 0; s < shed.length; s++) {
                            this._activateShedFlake(shed[s]);
                        }
                    }
                }
            }
        } else if (this._caps.size > 0) {
            this._destroyAllCaps();
        }

        const globalWind = Math.sin(this._tickCount * 0.015) * 0.35;
        const stageW = global.stage.width;
        const stageH = global.stage.height;
        const hasEligible = accumulate && eligibleWindows.length > 0;

        // Update main pooled snowflakes (GPU-translated, zero relayout, zero Cairo!)
        for (let i = 0; i < this._flakes.length; i++) {
            const f = this._flakes[i];
            const prevY = f.y;

            f.driftPhase += f.driftSpeed;
            f.x += Math.sin(f.driftPhase) * f.driftAmp + globalWind;
            f.y += f.vy;

            if (f.x < -5) f.x = stageW + 4;
            else if (f.x > stageW + 5) f.x = -4;

            let landed = false;
            if (hasEligible && !f.foreground && f.y >= minWinY - 4 && prevY <= maxWinY + 4) {
                for (let wIdx = eligibleWindows.length - 1; wIdx >= 0; wIdx--) {
                    const { win, key } = eligibleWindows[wIdx];
                    const r = win.rect;

                    if (f.x < r.x || f.x > r.x + r.width) continue;

                    const inset = win.isDock ? DOCK_CORNER_INSET : CORNER_INSET;
                    if (f.x >= r.x + inset && f.x <= r.x + r.width - inset &&
                        prevY <= r.y + 3 && f.y >= r.y - 2) {
                        const cap = this._caps.get(key);
                        if (cap && cap.deposit(f.x - r.x, 0.55 + f.r * 0.35)) {
                            landed = true;
                        }
                        break;
                    }

                    if (f.y > r.y + 3 && f.y < r.y + r.height) {
                        break;
                    }
                }
            }

            // Check landing on monitor bottom edge (floor), unless a maximized window is in foreground
            let hitFloor = false;
            if (!landed && accumulate && monitors.length > 0) {
                for (let mIdx = 0; mIdx < monitors.length; mIdx++) {
                    const m = monitors[mIdx];
                    if (f.x < m.x || f.x >= m.x + m.width) continue;
                    const floorY = getMonitorFloorY(m, floorYByMonitor, mIdx);
                    if (prevY <= floorY + 2 && f.y >= floorY - 2) {
                        hitFloor = true;
                        if (!forceBackground && !(maximizedMonitors && maximizedMonitors.has(mIdx))) {
                            const floorCap = this._caps.get(`floor-${mIdx}`);
                            if (floorCap) {
                                floorCap.deposit(f.x - m.x, 0.5 + f.r * 0.32);
                            }
                        }
                        break;
                    }
                }
            }

            if (landed || hitFloor || f.y > stageH + 6) {
                this._resetFlakePosition(f, false);
            } else {
                f.actor.set_translation(Math.round(f.x), Math.round(f.y), 0);
            }
        }

        // Update pooled shed flakes (from window shake-off)
        for (let i = 0; i < this._shedPool.length; i++) {
            const sf = this._shedPool[i];
            if (!sf.active) continue;

            sf.vx *= 0.92;
            sf.vy = Math.min(4.5, sf.vy + 0.14);
            sf.x += sf.vx + globalWind;
            sf.y += sf.vy;

            if (sf.y > stageH + 6 || sf.x < -10 || sf.x > stageW + 10) {
                sf.active = false;
                sf.actor.visible = false;
            } else {
                sf.actor.set_translation(Math.round(sf.x), Math.round(sf.y), 0);
            }
        }

        // Batch-repaint only snow caps that accumulated new snow
        if (accumulate) {
            for (const cap of this._caps.values()) {
                cap.flushRepaint();
            }
        }
    }

    _destroyAllCaps() {
        for (const cap of this._caps.values()) {
            cap.destroy();
        }
        this._caps.clear();
    }

    _teardown() {
        this._destroyAllCaps();

        for (const f of this._flakes) {
            if (f.actor) f.actor.destroy();
        }
        this._flakes = [];

        for (const sf of this._shedPool) {
            if (sf.actor) sf.actor.destroy();
        }
        this._shedPool = [];

        if (this._container) {
            const parent = this._container.get_parent();
            if (parent === Main.layoutManager.uiGroup) {
                Main.layoutManager.removeChrome(this._container);
            } else if (parent) {
                parent.remove_child(this._container);
            }
            this._container.destroy();
            this._container = null;
        }
        this._pausedForOverview = false;
    }

    destroy() {
        this._teardown();
        this._flakeIcon = null;
        this._settings = null;
        this._enabled = false;
    }
}
