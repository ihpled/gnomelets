import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { State, WALK_SPEED, CLIMB_SPEED, GRAVITY, getMonitorFloorY } from './utils.js';

const SANTA_WALK_SPEED = WALK_SPEED * 1.15;
const GIFT_PLACE_DURATION_TICKS = 26;   // ~1.3s placing gift animation
const GIFT_DROP_AT_TICK = 14;           // Spawn gift midway through animation
const DELIVERY_COOLDOWN_TICKS = 45;     // ~2.2s brief stroll before next delivery
const CLIMB_COOLDOWN_TICKS = 14;        // Prevent immediate re-grab after detaching
const JUMP_COOLDOWN_TICKS = 22;         // Prevent rapid jump-land-jump loops
const SURFACE_AVOID_TICKS = 100;        // ~5s cooldown before re-using a surface Santa just walked off
const STUCK_TIMEOUT_TICKS = 140;        // ~7s before trying alternate route
const CLIMB_MOUNT_TICKS = 6;            // ~0.3s easing over top corner before descending
const CLIMB_MANTLE_TICKS = 7;           // ~0.35s hoisting up and over top corner
const CLIMB_UP_CADENCE = [0.35, 0.85, 1.45, 0.85];   // Reach -> grip -> heave -> settle
const CLIMB_DOWN_CADENCE = [0.55, 1.15, 1.40, 0.80]; // Feel foothold -> lower -> slide -> brace
const CLIMB_SWAY_UP = [-1, 0, 1, 0];
const CLIMB_SWAY_DOWN = [-1, 0, 0, 1];

/**
 * Goal-directed Christmas behavior controller for Santa gnomelets.
 * Handles tree targeting, directed jumps, window/monitor edge climbing (up & down),
 * and gift placement under mini Christmas trees.
 */
export class SantaAI {
    constructor(gnomelet) {
        this._g = gnomelet;
        this._targetTree = null;
        this._giftTimer = 0;
        this._giftPlaced = false;
        this._deliveryCooldown = 0;
        this._climbCooldown = 0;
        this._jumpCooldown = 0;
        this._climb = null; // Active climbing state
        this._stuckTicks = 0;
        this._lastProgressDist = Infinity;
        this._preferMonitorSide = Math.random() > 0.5 ? 'left' : 'right';
        this._lastJumpSurface = null;
        this._failedJumpsOnSurface = 0;
        this._escapeWindowDir = 0; // Non-zero when intentionally leaving a window to descend/climb
        this._escapeWindowTicks = 0;
        this._lastLandingVersion = -1;
        this._forceRetarget = false;
        this._retargetCheckTicks = 0;
        this._aiTick = 0;
        this._avoidedSurfaces = new Map();
    }

    get isClimbing() {
        return this._g._state === State.CLIMBING && this._climb !== null;
    }

    get climbInfo() {
        return this._climb;
    }

    get targetTree() {
        return this._targetTree;
    }

    get giftPlaced() {
        return this._giftPlaced;
    }

    clearTransientState() {
        this._climb = null;
        this._giftTimer = 0;
        this._giftPlaced = false;
        this._escapeWindowDir = 0;
        this._escapeWindowTicks = 0;
        this._failedJumpsOnSurface = 0;
        this._lastJumpSurface = null;
        this._avoidedSurfaces.clear();
    }

    destroy() {
        this.clearTransientState();
        this._targetTree = null;
        this._g = null;
    }

    /**
     * Called when Santa is picked up or dropped by the user: forget old target so
     * he immediately picks the nearest tree where he lands.
     */
    onDragged() {
        this.clearTransientState();
        this._targetTree = null;
        this._deliveryCooldown = 0;
        this._forceRetarget = true;
    }

    /**
     * Called whenever Santa lands on a window/dock/floor after falling or jumping.
     */
    onLanded(_landedOnWindow) {
        this._forceRetarget = true;
    }

    /**
     * Exact discrete max jump height for Euler integration (vy += GRAVITY before y += vy).
     */
    _getActualMaxJumpHeight() {
        const v0 = Math.abs(this._g._jumpVelocity);
        const steps = Math.max(1, Math.floor(v0 / GRAVITY) - 1);
        return GRAVITY * steps * (steps + 1) * 0.5;
    }

    /**
     * Checks whether Christmas AI should control this gnomelet right now.
     */
    isActive(christmasContext) {
        if (!christmasContext || !christmasContext.enabled) return false;
        if (this._g._typeName !== 'Santa') return false;
        return true;
    }

    _getSurfaceKey(win) {
        if (!win) return 'floor';
        return win.isDock ? (win.actor || 'dock') : (win.metaWindow || win.actor || 'window');
    }

    _markSurfaceAvoided(win, durationTicks = SURFACE_AVOID_TICKS) {
        if (!win) return;
        this._avoidedSurfaces.set(this._getSurfaceKey(win), this._aiTick + durationTicks);
    }

    _isSurfaceAvoided(win) {
        if (!win || this._avoidedSurfaces.size === 0) return false;
        const key = this._getSurfaceKey(win);
        const expiry = this._avoidedSurfaces.get(key);
        if (expiry === undefined) return false;
        if (this._aiTick >= expiry) {
            this._avoidedSurfaces.delete(key);
            return false;
        }
        return true;
    }

    _isTreeSurface(win, tree) {
        if (!win || !tree) return false;
        if (win.isDock) return !!tree.landedOnDock;
        return !!(tree.surfaceWindow && win.metaWindow === tree.surfaceWindow);
    }

    _isTreeOnSameSurface(tree, landedOnWindow, feetY) {
        if (!tree || !tree.isLanded) return false;
        if (landedOnWindow) {
            if (landedOnWindow.isDock) {
                return tree.landedOnDock && Math.abs(tree.feetY - feetY) <= 24;
            }
            return !!(tree.surfaceWindow && tree.surfaceWindow === landedOnWindow.metaWindow);
        }
        // Floor
        return !tree.surfaceWindow && !tree.landedOnDock && Math.abs(tree.feetY - feetY) <= 24;
    }

    _scoreTree(tree, feetX, feetY, landedOnWindow, claims, isCurrentTarget) {
        const dx = Math.abs(tree.centerX - feetX);
        const dy = Math.abs(tree.feetY - feetY);
        const rawClaims = claims ? (claims.get(tree) || 0) : 0;
        const effectiveClaims = isCurrentTarget ? Math.max(0, rawClaims - 1) : rawClaims;

        // Strong priority for an unfilled tree right on the same window/surface
        if (landedOnWindow !== undefined && this._isTreeOnSameSurface(tree, landedOnWindow, feetY)) {
            return dx * 0.45 + effectiveClaims * 80 + tree.giftCount * 20;
        }

        return dx + dy * 1.4 + effectiveClaims * 360 + tree.giftCount * 80 + 180;
    }

    /**
     * Selects or refreshes Santa's target Christmas tree, re-evaluating on landings,
     * tree drops, or when passing an unfilled tree on the same surface (with hysteresis
     * to avoid oscillating between equidistant trees).
     */
    _selectTargetTree(christmasContext, landedOnWindow = undefined) {
        const trees = christmasContext.trees || [];
        if (trees.length === 0) {
            this._targetTree = null;
            return null;
        }

        const claims = christmasContext.targetClaims || new Map();
        const feetX = this._g._x + this._g._displayW / 2;
        const feetY = this._g._y + this._g._displayH;

        const landingVer = christmasContext.landingVersion || 0;
        const treeJustLanded = (landingVer !== this._lastLandingVersion);
        if (treeJustLanded) {
            this._lastLandingVersion = landingVer;
        }

        const currentValid = !!(this._targetTree &&
            !this._targetTree.expired &&
            !this._targetTree.isFull &&
            !this._targetTree.isFading &&
            this._targetTree.isLanded &&
            trees.includes(this._targetTree));

        this._retargetCheckTicks++;
        const shouldReevaluate = !currentValid ||
            this._forceRetarget ||
            treeJustLanded ||
            (landedOnWindow !== undefined && this._retargetCheckTicks >= 10);

        if (!shouldReevaluate) {
            return this._targetTree;
        }

        this._retargetCheckTicks = 0;

        let best = null;
        let bestScore = Infinity;

        for (const tree of trees) {
            const score = this._scoreTree(
                tree, feetX, feetY, landedOnWindow, claims, tree === this._targetTree
            );
            if (score < bestScore) {
                bestScore = score;
                best = tree;
            }
        }

        // Apply hysteresis if current target is still valid and this wasn't a forced retarget
        if (currentValid && !this._forceRetarget && best && best !== this._targetTree) {
            const currentOnSame = (landedOnWindow !== undefined) &&
                this._isTreeOnSameSurface(this._targetTree, landedOnWindow, feetY);
            const bestOnSame = (landedOnWindow !== undefined) &&
                this._isTreeOnSameSurface(best, landedOnWindow, feetY);
            const currentScore = this._scoreTree(
                this._targetTree, feetX, feetY, landedOnWindow, claims, true
            );

            // Switch immediately if best is on our current surface (and current target isn't),
            // otherwise require best to be at least 35% better to prevent flip-flopping.
            const clearlyBetter = (bestOnSame && !currentOnSame) || (bestScore < currentScore * 0.65);
            if (!clearlyBetter) {
                return this._targetTree;
            }
        }

        this._forceRetarget = false;

        if (best !== this._targetTree) {
            if (this._targetTree && claims && claims.has(this._targetTree)) {
                claims.set(this._targetTree, Math.max(0, claims.get(this._targetTree) - 1));
            }
            this._targetTree = best;
            this._stuckTicks = 0;
            this._lastProgressDist = Infinity;
            this._avoidedSurfaces.clear();
            if (best && claims) {
                claims.set(best, (claims.get(best) || 0) + 1);
            }
        }

        return this._targetTree;
    }

    /**
     * Finds the monitor containing a given (x, y) point.
     */
    _getMonitorForPoint(x, y) {
        let monitors = Main.layoutManager.monitors.filter(m => x >= m.x && x < m.x + m.width);
        if (monitors.length === 0) return Main.layoutManager.primaryMonitor;
        if (monitors.length === 1) return monitors[0];
        monitors.sort((a, b) => a.y - b.y);
        return monitors.find(m => y < m.y + m.height) || monitors[monitors.length - 1];
    }

    /**
     * Checks if there is another monitor adjacent to the given side of `monitor`.
     */
    _hasAdjacentMonitor(monitor, side) {
        if (!monitor) return false;
        const monitors = Main.layoutManager.monitors;
        for (const m of monitors) {
            if (m === monitor) continue;
            const verticalOverlap = m.y < monitor.y + monitor.height && m.y + m.height > monitor.y;
            if (!verticalOverlap) continue;
            if (side === 'left' && Math.abs((m.x + m.width) - monitor.x) <= 4) return true;
            if (side === 'right' && Math.abs(m.x - (monitor.x + monitor.width)) <= 4) return true;
        }
        return false;
    }

    /**
     * Handles the PLACING_GIFT state. Returns true if handled (skips normal update).
     */
    updatePlacingGift(windows, forceBackground, dockContainer) {
        const g = this._g;
        if (g._state !== State.PLACING_GIFT) return false;

        g._vx = 0;
        g._vy = 0;

        // If the window underneath moved away while placing a gift, abort and fall naturally
        const tree = this._targetTree;
        if (tree && !tree.expired && tree.isLanded) {
            const feetX = g._x + g._displayW / 2;
            const feetY = g._y + g._displayH;
            if (Math.abs(tree.centerX - feetX) > Math.max(60, tree.displayW * 1.2) ||
                Math.abs(tree.feetY - feetY) > 28) {
                this.clearTransientState();
                g._state = State.FALLING;
                return false;
            }
            g._savedFacing = tree.centerX >= feetX;
            g._y = tree.feetY - g._displayH;
        } else {
            this.clearTransientState();
            g._state = State.FALLING;
            return false;
        }

        this._giftTimer++;
        if (!this._giftPlaced && this._giftTimer >= GIFT_DROP_AT_TICK) {
            this._giftPlaced = true;
            if (tree && !tree.expired && !tree.isFull && !tree.isFading) {
                tree.addGift();
            }
        }

        if (this._giftTimer >= GIFT_PLACE_DURATION_TICKS) {
            this._giftTimer = 0;
            this._giftPlaced = false;
            this._deliveryCooldown = DELIVERY_COOLDOWN_TICKS;

            // Step away cheerfully after placing a gift
            g._state = State.WALKING;
            const awayDir = (Math.random() > 0.5) ? 1 : -1;
            g._vx = awayDir * WALK_SPEED;
            // Clear target so Santa can pick another tree (or re-approach this one after cooldown)
            this._targetTree = null;
        }

        g._updateAnimation();
        g.actor.set_position(Math.floor(g._x), Math.floor(g._y));
        return true;
    }

    /**
     * Handles the CLIMBING state (up or down a window edge or monitor edge).
     * Returns true if still climbing (skips standard gravity/ground loop).
     */
    updateClimbing(windows, forceBackground, dockContainer, christmasContext, floorYByMonitor = null) {
        const g = this._g;
        if (g._state !== State.CLIMBING || !this._climb) return false;

        this._aiTick++;
        if (this._climbCooldown > 0) this._climbCooldown--;
        if (this._deliveryCooldown > 0) this._deliveryCooldown--;

        const tree = this._selectTargetTree(christmasContext);
        const climb = this._climb;
        const monitor = this._getMonitorForPoint(g._x + g._displayW / 2, g._y + g._displayH);
        const floorY = getMonitorFloorY(monitor, floorYByMonitor);
        const ceilingY = monitor ? monitor.y : 0;

        // If no tree anymore, hop off gently
        if (!tree) {
            this._detachFromClimb(climb.wallOnRight ? -WALK_SPEED : WALK_SPEED, 0, State.FALLING);
            return false;
        }

        if (climb.kind === 'window-left' || climb.kind === 'window-right') {
            const winEntry = windows.find(w => !w.isDock && w.metaWindow === climb.metaWindow);
            if (!winEntry) {
                // Window closed/minimized/maximized -> detach and fall
                this._detachFromClimb(0, 0, State.FALLING);
                return false;
            }

            const r = winEntry.rect;
            const isLeftEdge = (climb.kind === 'window-left');
            const gripInset = Math.max(3, Math.round(g._displayW * 0.08));
            const expectedX = isLeftEdge ? (r.x - g._displayW + gripInset) : (r.x + r.width - gripInset);

            // Detect rapid window dragging (shake Santa off cleanly instead of teleporting)
            if (climb.lastWinX !== undefined && climb.lastWinY !== undefined) {
                const winDx = r.x - climb.lastWinX;
                const winDy = r.y - climb.lastWinY;
                if (Math.abs(winDx) > 55 || Math.abs(winDy) > 55) {
                    this._detachFromClimb(0, 0, State.FALLING);
                    return false;
                }
                // Follow gentle window drags during corner transitions
                if (climb.phase === 'mounting' || climb.phase === 'mantling') {
                    climb.startX += winDx;
                    climb.startY += winDy;
                }
            }
            climb.lastWinX = r.x;
            climb.lastWinY = r.y;

            const maxAllowedDx = Math.max(85, g._displayW + 36);
            if (Math.abs(expectedX - g._x) > maxAllowedDx ||
                g._y > r.y + r.height + 40 ||
                (g._y + g._displayH) < r.y - 40) {
                this._detachFromClimb(0, 0, State.FALLING);
                return false;
            }

            // Layer Santa right above the window he is climbing and remember it as his Z-origin
            g._lastLandedWindow = winEntry;
            if (winEntry.actor && winEntry.actor.get_parent() === global.window_group) {
                g._setLayerAboveWindow(winEntry.actor);
            }

            g._savedFacing = isLeftEdge; // Face into the wall (right for left-edge, left for right-edge)
            g._vx = 0;

            // --- PHASE: MOUNTING OVER TOP CORNER TO CLIMB DOWN ---
            if (climb.phase === 'mounting') {
                climb.phaseTick++;
                const t = Math.min(1, climb.phaseTick / CLIMB_MOUNT_TICKS);
                // Ease horizontally over corner first, then lower legs down onto the vertical border
                const xEase = Math.sin(t * Math.PI * 0.5);
                const yEase = t * t;
                const endY = r.y - g._displayH * 0.18;

                g._x = climb.startX + (expectedX - climb.startX) * xEase;
                g._y = climb.startY + (endY - climb.startY) * yEase;
                g._vy = 0;

                if (climb.phaseTick >= CLIMB_MOUNT_TICKS) {
                    g._x = expectedX;
                    g._y = endY;
                    climb.phase = 'climbing';
                    climb.phaseTick = 0;
                    climb.cycleTick = 0;
                    climb.stepIndex = 0;
                }

                g._updateAnimation();
                g.actor.set_position(Math.floor(g._x), Math.floor(g._y));
                return true;
            }

            // --- PHASE: MANTLING UP AND OVER TOP CORNER ONTO WINDOW TOP ---
            if (climb.phase === 'mantling') {
                climb.phaseTick++;
                const t = Math.min(1, climb.phaseTick / CLIMB_MANTLE_TICKS);
                const landingInset = Math.max(6, Math.round(g._displayW * 0.12));
                const endX = isLeftEdge ? (r.x + landingInset) : (r.x + r.width - g._displayW - landingInset);
                const endY = Math.max(ceilingY, r.y - g._displayH);

                // Hoist vertically first (pulling chest above ledge), then swing body inward onto the top
                const yEase = Math.sin(t * Math.PI * 0.5);
                const xEase = t * t;

                g._x = climb.startX + (endX - climb.startX) * xEase;
                g._y = climb.startY + (endY - climb.startY) * yEase;
                g._vy = 0;

                if (climb.phaseTick >= CLIMB_MANTLE_TICKS) {
                    g._x = endX;
                    g._y = endY;
                    const walkDir = isLeftEdge ? 1 : -1;
                    this._detachFromClimb(walkDir * SANTA_WALK_SPEED, 0, State.WALKING);
                    g._updateAnimation();
                    g.actor.set_position(Math.floor(g._x), Math.floor(g._y));
                    return true;
                }

                g._updateAnimation();
                g.actor.set_position(Math.floor(g._x), Math.floor(g._y));
                return true;
            }

            // --- PHASE: ACTIVE WALL CLIMBING (RHYTHMIC UP / CONTROLLED DOWN) ---
            let nearLandingDist = Infinity;
            if (climb.direction > 0) {
                const currFeetY = g._y + g._displayH;
                const currFeetX = g._x + g._displayW / 2;
                nearLandingDist = Math.max(0, floorY - currFeetY);
                for (let i = windows.length - 1; i >= 0; i--) {
                    const other = windows[i];
                    if (other.metaWindow === climb.metaWindow) continue;
                    const or = other.rect;
                    if (currFeetX >= or.x && currFeetX <= or.x + or.width && or.y >= currFeetY - 2) {
                        nearLandingDist = Math.min(nearLandingDist, or.y - currFeetY);
                    }
                }
            }

            const step = this._computeClimbStep(climb, nearLandingDist);
            const wallSign = isLeftEdge ? 1 : -1;
            const targetX = expectedX + wallSign * step.swayX;

            // Smooth horizontal pull onto the wall on initial grab (avoids 1-frame visual snap)
            const dxWall = targetX - g._x;
            g._x = (Math.abs(dxWall) <= 2) ? targetX : (g._x + dxWall * 0.55);
            g._vy = step.dy;
            g._y += g._vy;

            const feetY = g._y + g._displayH;

            if (climb.direction < 0) {
                // --- CLIMBING UP ---
                // Once hands/shoulders reach the top corner of the window, begin realistic mantling!
                const handLevelY = g._y + g._displayH * 0.28;
                if (handLevelY <= r.y) {
                    if (r.y - g._displayH >= ceilingY - 4) {
                        climb.phase = 'mantling';
                        climb.phaseTick = 0;
                        climb.startX = g._x;
                        climb.startY = g._y;
                        g._vy = 0;
                        g._updateAnimation();
                        g.actor.set_position(Math.floor(g._x), Math.floor(g._y));
                        return true;
                    } else {
                        // Window top is at ceiling -> jump away from the wall
                        const awayDir = isLeftEdge ? -1 : 1;
                        this._detachFromClimb(awayDir * WALK_SPEED * 2, g._jumpVelocity * 0.5, State.JUMPING);
                        return false;
                    }
                }

                // Mid-climb opportunity: if target tree is on the OPPOSITE side of this wall and
                // we have climbed high enough to leap over to it, leap!
                const treeOnAwaySide = isLeftEdge ? (tree.centerX < r.x - 10) : (tree.centerX > r.x + r.width + 10);
                if (treeOnAwaySide && feetY <= tree.feetY - 12 &&
                    Math.abs(tree.centerX - (g._x + g._displayW / 2)) <= g._jumpReachX * 1.45) {
                    const awayDir = isLeftEdge ? -1 : 1;
                    this._performDirectedLeap(tree.centerX, tree.feetY, awayDir);
                    return false;
                }

                // Safety ceiling guard
                if (g._y <= ceilingY) {
                    g._y = ceilingY;
                    const awayDir = isLeftEdge ? -1 : 1;
                    this._detachFromClimb(awayDir * WALK_SPEED * 2, 0, State.FALLING);
                    return false;
                }
            } else {
                // --- CLIMBING DOWN ---
                // Land gently on floor
                if (feetY >= floorY) {
                    g._y = floorY - g._displayH;
                    const dir = tree.centerX >= (g._x + g._displayW / 2) ? 1 : -1;
                    this._detachFromClimb(dir * SANTA_WALK_SPEED, 0, State.WALKING);
                    return false;
                }

                // Land on another window directly beneath feet while climbing down
                const feetX = g._x + g._displayW / 2;
                for (let i = windows.length - 1; i >= 0; i--) {
                    const other = windows[i];
                    if (other.metaWindow === climb.metaWindow) continue;
                    const or = other.rect;
                    if (feetX >= or.x && feetX <= or.x + or.width &&
                        feetY >= or.y && feetY <= or.y + 18) {
                        g._y = or.y - g._displayH;
                        const dir = tree.centerX >= feetX ? 1 : -1;
                        this._detachFromClimb(dir * SANTA_WALK_SPEED, 0, State.WALKING);
                        return false;
                    }
                }

                // Reached bottom of floating window -> release cleanly and drop!
                if (feetY >= r.y + r.height) {
                    const dir = tree.centerX >= (g._x + g._displayW / 2) ? 1 : -1;
                    this._detachFromClimb(dir * WALK_SPEED * 0.85, 1, State.FALLING);
                    return false;
                }
            }
        } else {
            // --- MONITOR EDGE CLIMBING (monitor-left / monitor-right) ---
            const m = climb.monitor || monitor;
            const isLeftWall = (climb.kind === 'monitor-left');
            const bezelInset = Math.round(g._displayW * 0.03);
            const expectedX = isLeftWall ? (m.x - bezelInset) : (m.x + m.width - g._displayW + bezelInset);

            const nearFloorDist = (climb.direction > 0) ? Math.max(0, floorY - (g._y + g._displayH)) : Infinity;
            const step = this._computeClimbStep(climb, nearFloorDist);
            const wallSign = isLeftWall ? -1 : 1;
            const targetX = expectedX + wallSign * step.swayX;

            const dxWall = targetX - g._x;
            g._x = (Math.abs(dxWall) <= 2) ? targetX : (g._x + dxWall * 0.55);
            g._savedFacing = !isLeftWall; // Left wall is on Santa's left (facing left); right wall on right (facing right)
            g._vx = 0;
            g._vy = step.dy;
            g._y += g._vy;

            g._lastLandedWindow = null;
            g._setFloorLayer(forceBackground, dockContainer);

            const feetY = g._y + g._displayH;
            const inwardDir = isLeftWall ? 1 : -1;

            // Dynamically keep goalY slightly above the target tree (or a nearby stepping window)
            const desiredGoalY = Math.max(m.y + g._displayH + 4, tree.feetY - 36);

            if (climb.direction < 0) {
                // Check if a helpful window is right next to the monitor edge at our height
                const adjacentWin = this._findLaunchWindowFromWall(windows, m, isLeftWall, feetY, tree);
                if (adjacentWin) {
                    const targetX = isLeftWall
                        ? Math.min(adjacentWin.rect.x + Math.min(60, adjacentWin.rect.width * 0.4), tree.centerX)
                        : Math.max(adjacentWin.rect.x + adjacentWin.rect.width - Math.min(60, adjacentWin.rect.width * 0.4), tree.centerX);
                    this._performDirectedLeap(targetX, adjacentWin.rect.y, inwardDir);
                    return false;
                }

                // Reached desired height or ceiling -> leap inward toward target tree!
                if (feetY <= desiredGoalY || g._y <= m.y + 4) {
                    if (g._y < m.y) g._y = m.y;
                    this._performDirectedLeap(tree.centerX, tree.feetY, inwardDir);
                    return false;
                }
            } else {
                // Climbing DOWN monitor edge
                if (feetY >= floorY) {
                    g._y = floorY - g._displayH;
                    this._detachFromClimb(inwardDir * SANTA_WALK_SPEED, 0, State.WALKING);
                    return false;
                }
                if (feetY >= tree.feetY - 8) {
                    this._performDirectedLeap(tree.centerX, tree.feetY, inwardDir);
                    return false;
                }
            }
        }

        g._updateAnimation();
        g.actor.set_position(Math.floor(g._x), Math.floor(g._y));
        return true;
    }

    _findLaunchWindowFromWall(windows, monitor, isLeftWall, feetY, tree) {
        const g = this._g;
        const wallX = isLeftWall ? monitor.x : (monitor.x + monitor.width);
        const maxHorizontalLeap = Math.max(g._jumpReachX * 1.5, 220);

        let best = null;
        let bestDist = Infinity;

        for (const win of windows) {
            const r = win.rect;
            // Must be slightly below our feet (so we can jump/arc onto its top) and above or near tree
            const dy = r.y - feetY;
            if (dy < -g._maxJumpHeight * 0.65 || dy > 55) continue;
            if (r.y - g._displayH < monitor.y) continue;

            // Only pick windows that help reach the tree (either tree's window or closer to tree.feetY)
            const isTreeWin = (tree.surfaceWindow && win.metaWindow === tree.surfaceWindow);
            const horizDist = isLeftWall ? (r.x - wallX) : (wallX - (r.x + r.width));
            if (horizDist < -20 || horizDist > maxHorizontalLeap) continue;

            if (isTreeWin && feetY <= r.y + 10) {
                return win;
            }
            if (horizDist < bestDist && Math.abs(r.y - tree.feetY) < Math.abs(feetY - tree.feetY) + 120) {
                bestDist = horizDist;
                best = win;
            }
        }
        return best;
    }

    /**
     * Computes one tick of rhythmic climbing movement (hand-over-hand heave when going up,
     * controlled step-and-brace descent with gentle landing deceleration when going down).
     */
    _computeClimbStep(climb, nearLandingDist = Infinity) {
        const sub = climb.cycleTick % 4;
        climb.stepIndex = Math.floor(climb.cycleTick / 4) % 2;
        climb.cycleTick++;

        const isUp = climb.direction < 0;
        const cadence = isUp ? CLIMB_UP_CADENCE : CLIMB_DOWN_CADENCE;
        const swayTable = isUp ? CLIMB_SWAY_UP : CLIMB_SWAY_DOWN;

        let speed = CLIMB_SPEED * cadence[sub];
        // Brake gently when feet approach the floor or an underlying window surface
        if (!isUp && nearLandingDist < 28) {
            speed = Math.min(speed, Math.max(1.5, nearLandingDist * 0.35));
        }

        return {
            dy: climb.direction * speed,
            swayX: swayTable[sub],
        };
    }

    _startClimb(climbSpec) {
        const g = this._g;
        this._climb = {
            phase: 'climbing',
            phaseTick: 0,
            cycleTick: 0,
            stepIndex: 0,
            startX: g._x,
            startY: g._y,
            ...climbSpec,
        };
        g._state = State.CLIMBING;
        g._vx = 0;
        g._vy = climbSpec.direction * CLIMB_SPEED;
        g._savedFacing = climbSpec.wallOnRight;
        this._stuckTicks = 0;
    }

    _detachFromClimb(vx, vy, nextState) {
        const g = this._g;
        this._climb = null;
        this._climbCooldown = CLIMB_COOLDOWN_TICKS;
        g._vx = vx;
        g._vy = vy;
        g._state = nextState;
    }

    /**
     * Performs a purposeful jump/leap toward a target (targetX, targetY).
     */
    _performDirectedLeap(targetX, targetY, fallbackDir = 1) {
        const g = this._g;
        const feetX = g._x + g._displayW / 2;
        const feetY = g._y + g._displayH;

        const dx = targetX - feetX;
        const dir = Math.abs(dx) > 4 ? Math.sign(dx) : fallbackDir;

        // Calculate flight duration for a full jump
        const v0 = g._jumpVelocity; // negative
        const dy = targetY - feetY; // negative if above, positive if below

        // Solve 0.5 * GRAVITY * t^2 + v0 * t - dy = 0 for descending root
        const disc = (v0 * v0) + 2 * GRAVITY * Math.max(-g._maxJumpHeight + 4, dy);
        let flightTicks = Math.abs(v0 / GRAVITY) * 1.6;
        if (disc > 0) {
            flightTicks = Math.max(8, (-v0 + Math.sqrt(disc)) / GRAVITY);
        }

        const neededVx = dx / Math.max(8, flightTicks);
        const minVx = WALK_SPEED * 1.4;
        const maxVx = WALK_SPEED * 3.4;
        const absVx = Math.max(minVx, Math.min(maxVx, Math.abs(neededVx)));

        this._climb = null;
        this._climbCooldown = CLIMB_COOLDOWN_TICKS;
        g._state = State.JUMPING;
        g._vy = v0;
        g._vx = dir * absVx;
        g._savedFacing = dir > 0;
    }

    /**
     * While airborne (JUMPING or FALLING), allows Santa to catch onto a helpful
     * window side edge or monitor edge to keep climbing toward his tree!
     */
    tryMidAirEdgeGrab(windows, currentMonitor, christmasContext) {
        if (!this.isActive(christmasContext)) return false;
        if (this._climbCooldown > 0 || this._deliveryCooldown > 0) return false;

        const g = this._g;
        const tree = this._selectTargetTree(christmasContext);
        if (!tree) return false;

        const feetX = g._x + g._displayW / 2;
        const feetY = g._y + g._displayH;

        // Only grab a window edge mid-air if tree is above us (or we're falling past the target window)
        if (tree.feetY < feetY - 12) {
            for (let i = windows.length - 1; i >= 0; i--) {
                const win = windows[i];
                if (win.isDock || !win.metaWindow) continue;
                const r = win.rect;

                // Must be vertically alongside this window's edge
                if (feetY < r.y + 18 || g._y > r.y + r.height) continue;
                // Window top must actually help us get higher (and fit below ceiling)
                if (r.y >= feetY - 12 || r.y - g._displayH < currentMonitor.y) continue;

                const isTreeWindow = (tree.surfaceWindow === win.metaWindow);
                const helpsUpward = isTreeWindow || (r.y >= tree.feetY - 30);
                if (!helpsUpward) continue;

                // Near left vertical edge?
                const distLeft = Math.abs((g._x + g._displayW) - r.x);
                if (distLeft <= 12 && (g._vx >= 0 || isTreeWindow)) {
                    this._startClimb({
                        kind: 'window-left',
                        metaWindow: win.metaWindow,
                        windowActor: win.actor,
                        direction: -1,
                        wallOnRight: true,
                    });
                    return true;
                }

                // Near right vertical edge?
                const distRight = Math.abs(g._x - (r.x + r.width));
                if (distRight <= 12 && (g._vx <= 0 || isTreeWindow)) {
                    this._startClimb({
                        kind: 'window-right',
                        metaWindow: win.metaWindow,
                        windowActor: win.actor,
                        direction: -1,
                        wallOnRight: false,
                    });
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Handles walking off an edge when Santa has a tree goal.
     * Returns true if Santa took a deliberate action (jump across gap, climb down, or drop off).
     */
    handleEdgeReached(windows, landedOnWindow, currentMonitor, christmasContext) {
        if (!this.isActive(christmasContext)) return false;

        const g = this._g;
        const tree = this._selectTargetTree(christmasContext, landedOnWindow);
        if (!tree) return false;

        const feetX = g._x + g._displayW / 2;
        const feetY = g._y + g._displayH;
        // Verify Santa actually walked off the edge of `landedOnWindow` rather than having
        // the window yanked/moved rapidly out from under him!
        let currentEdgeWin = null;
        if (landedOnWindow) {
            if (landedOnWindow.isDock) {
                currentEdgeWin = windows.find(w => w.isDock && w.actor === landedOnWindow.actor) || null;
            } else if (landedOnWindow.metaWindow) {
                currentEdgeWin = windows.find(w => !w.isDock && w.metaWindow === landedOnWindow.metaWindow) || null;
            }
        }

        if (currentEdgeWin) {
            const cr = currentEdgeWin.rect;
            const distToLeft = Math.abs(feetX - cr.x);
            const distToRight = Math.abs(feetX - (cr.x + cr.width));
            const minEdgeDist = Math.min(distToLeft, distToRight);
            const verticalDist = Math.abs(feetY - cr.y);

            // Window moved away quickly (Santa is no longer near its top edge) -> just fall naturally
            if (minEdgeDist > 36 || verticalDist > 24) {
                return false;
            }
        } else if (landedOnWindow) {
            // Previous window disappeared/minimized -> just fall naturally
            return false;
        }

        const walkDir = g.facingRight ? 1 : -1;
        const dxToTree = tree.centerX - feetX;
        const treeIsAhead = (Math.sign(dxToTree) === walkDir);

        // 1. Only leap directly across a gap if the tree is actually AHEAD in our walking direction
        //    and horizontally within plausible jump distance (never jump backward onto the same window!)
        const maxGapReach = Math.max(g._jumpReachX * 2.0, 180);
        if (this._escapeWindowTicks <= 0 &&
            this._jumpCooldown <= 0 &&
            treeIsAhead &&
            tree.feetY <= feetY + 35 &&
            Math.abs(dxToTree) <= maxGapReach &&
            (feetY - tree.feetY) <= this._getActualMaxJumpHeight() - 4) {
            this._performDirectedLeap(tree.centerX, tree.feetY, walkDir);
            // Guarantee we never reverse direction at an edge
            if (Math.sign(g._vx) !== walkDir) {
                g._vx = walkDir * Math.abs(g._vx);
                g._savedFacing = walkDir > 0;
            }
            return true;
        }

        // 2. If we're leaving a tall window (to go down toward the tree, OR to reach a monitor/window edge
        //    below), either climb down its side edge smoothly or drop cleanly forward in walkDir!
        if (this._climbCooldown <= 0 && currentEdgeWin && !currentEdgeWin.isDock && currentEdgeWin.metaWindow) {
            const r = currentEdgeWin.rect;
            const bigDrop = tree.feetY > feetY + g._displayH * 1.3;
            const climbDownChance = bigDrop ? 0.80 : (tree.feetY > feetY + 18 ? 0.65 : 0.45);
            const shouldClimbDown = (r.height >= g._displayH * 1.4) && (Math.random() < climbDownChance);
            if (shouldClimbDown) {
                const nearLeft = Math.abs(feetX - r.x) < Math.abs(feetX - (r.x + r.width));
                this._escapeWindowDir = 0;
                this._escapeWindowTicks = 0;
                this._startClimb({
                    kind: nearLeft ? 'window-left' : 'window-right',
                    metaWindow: currentEdgeWin.metaWindow,
                    windowActor: currentEdgeWin.actor,
                    direction: 1, // Climbing DOWN
                    wallOnRight: nearLeft,
                    phase: 'mounting',
                    startX: g._x,
                    startY: g._y,
                    lastWinX: r.x,
                    lastWinY: r.y,
                });
                return true;
            }
        }

        // 3. Otherwise step/hop FORWARD off the edge in walkDir (never bounce backward onto the same window!)
        if (currentEdgeWin && !this._isTreeSurface(currentEdgeWin, tree)) {
            this._markSurfaceAvoided(currentEdgeWin, SURFACE_AVOID_TICKS);
        }
        g._vx = walkDir * WALK_SPEED * 1.45;
        g._vy = 0;
        g._savedFacing = walkDir > 0;
        g._state = State.FALLING;
        this._escapeWindowDir = 0;
        this._escapeWindowTicks = 0;
        return true;
    }

    /**
     * Checks if Santa wants to grab the monitor edge instead of bouncing or respawning.
     * Returns true if Santa started climbing the monitor edge.
     */
    tryMonitorEdgeClimb(currentMonitor, christmasContext) {
        if (!this.isActive(christmasContext)) return false;
        if (this._climbCooldown > 0 || this._deliveryCooldown > 0) return false;

        const g = this._g;
        const tree = this._selectTargetTree(christmasContext);
        if (!tree) return false;

        const treeMonitor = this._getMonitorForPoint(tree.centerX, tree.feetY);
        if (treeMonitor !== currentMonitor) return false;

        const feetY = g._y + g._displayH;
        const wantsUp = tree.feetY < feetY - 24;
        const wantsDown = tree.feetY > feetY + 48;
        if (!wantsUp && !wantsDown) return false;

        const atLeftEdge = g._x <= currentMonitor.x + 8 && !this._hasAdjacentMonitor(currentMonitor, 'left');
        const atRightEdge = (g._x + g._displayW) >= (currentMonitor.x + currentMonitor.width - 8) &&
            !this._hasAdjacentMonitor(currentMonitor, 'right');

        if (atLeftEdge) {
            this._startClimb({
                kind: 'monitor-left',
                monitor: currentMonitor,
                direction: wantsUp ? -1 : 1,
                wallOnRight: false,
            });
            return true;
        }
        if (atRightEdge) {
            this._startClimb({
                kind: 'monitor-right',
                monitor: currentMonitor,
                direction: wantsUp ? -1 : 1,
                wallOnRight: true,
            });
            return true;
        }

        return false;
    }

    /**
     * Grounded AI decision loop for Santa (replaces random wandering when a tree is active).
     * Returns true if SantaAI controlled this tick; false to fall back to default gnomelet AI.
     */
    updateGroundedAI(windows, landedOnWindow, currentMonitor, christmasContext) {
        if (!this.isActive(christmasContext)) return false;

        this._aiTick++;
        if (this._climbCooldown > 0) this._climbCooldown--;
        if (this._jumpCooldown > 0) this._jumpCooldown--;
        if (this._escapeWindowTicks > 0) this._escapeWindowTicks--;
        if (this._deliveryCooldown > 0) {
            this._deliveryCooldown--;
            return false; // Brief happy stroll after placing a gift
        }

        const g = this._g;
        const tree = this._selectTargetTree(christmasContext, landedOnWindow);
        if (!tree) return false;

        const currentSurface = this._getSurfaceKey(landedOnWindow);
        if (this._lastJumpSurface !== null && currentSurface !== this._lastJumpSurface) {
            // Successfully reached a different surface!
            this._failedJumpsOnSurface = 0;
            this._lastJumpSurface = null;
        }

        const feetX = g._x + g._displayW / 2;
        const feetY = g._y + g._displayH;
        const dx = tree.centerX - feetX;
        const dy = tree.feetY - feetY; // negative = tree is ABOVE Santa
        const dist = Math.abs(dx) + Math.abs(dy);

        // Progress / anti-stuck monitor
        if (dist < this._lastProgressDist - 12) {
            this._lastProgressDist = dist;
            this._stuckTicks = 0;
        } else {
            this._stuckTicks++;
            if (this._stuckTicks > STUCK_TIMEOUT_TICKS) {
                this._stuckTicks = 0;
                this._preferMonitorSide = (this._preferMonitorSide === 'left') ? 'right' : 'left';
                this._failedJumpsOnSurface = 0;
                if (landedOnWindow) {
                    // Deliberately walk off this window to try an alternate path (floor / monitor edge)
                    const r = landedOnWindow.rect;
                    const distLeft = Math.abs(feetX - r.x);
                    const distRight = Math.abs((r.x + r.width) - feetX);
                    this._escapeWindowDir = (distLeft <= distRight) ? -1 : 1;
                    this._escapeWindowTicks = 60;
                } else {
                    // On floor: switch target tree if another exists, or head to opposite monitor edge
                    this._targetTree = null;
                }
            }
        }

        // Wake up immediately from IDLE when there's a tree to deliver gifts to!
        if (g._state === State.IDLE) {
            g._state = State.WALKING;
            g._idleTimer = 0;
        }

        // If deliberately escaping a stuck window, walk straight off its edge
        if (this._escapeWindowTicks > 0 && this._escapeWindowDir !== 0 && landedOnWindow) {
            g._state = State.WALKING;
            g._vx = this._escapeWindowDir * SANTA_WALK_SPEED;
            return true;
        }

        // --- CASE 1: Reached the tree! Place a gift! ---
        const sameSurface = this._isTreeOnSameSurface(tree, landedOnWindow, feetY);
        const bothOnFloorOrSameY = Math.abs(dy) <= 22;

        if ((sameSurface || bothOnFloorOrSameY) && Math.abs(dx) <= Math.max(24, tree.displayW * 0.45)) {
            g._state = State.PLACING_GIFT;
            g._vx = 0;
            g._vy = 0;
            g._savedFacing = dx >= 0;
            this._giftTimer = 0;
            this._giftPlaced = false;
            return true;
        }

        // --- CASE 2: Same surface (window, dock, or floor) -> walk straight to tree ---
        if (sameSurface) {
            const dir = dx >= 0 ? 1 : -1;

            // If both Santa and the tree are on the floor on opposite sides of a bottom dock,
            // hop up onto the dock and walk over it instead of passing behind it.
            if (!landedOnWindow && this._jumpCooldown <= 0 && this._failedJumpsOnSurface < 2) {
                const blockingDock = this._findBlockingFloorDock(windows, currentMonitor, tree, dir);
                if (blockingDock) {
                    const r = blockingDock.rect;
                    const inset = Math.min(36, Math.max(12, r.width * 0.2));
                    const aimX = dir > 0
                        ? Math.min(r.x + r.width - 12, Math.max(r.x + inset, feetX + 48))
                        : Math.max(r.x + 12, Math.min(r.x + r.width - inset, feetX - 48));
                    this._jumpCooldown = JUMP_COOLDOWN_TICKS;
                    if (this._lastJumpSurface === currentSurface) {
                        this._failedJumpsOnSurface++;
                    } else {
                        this._lastJumpSurface = currentSurface;
                        this._failedJumpsOnSurface = 1;
                    }
                    this._performDirectedLeap(aimX, r.y, dir);
                    return true;
                }
            }

            g._state = State.WALKING;
            g._vx = dir * SANTA_WALK_SPEED;
            return true;
        }

        // --- CASE 3: Tree is ABOVE Santa (dy < -18) -> Jump or Climb! ---
        if (dy < -18) {
            // 3A. Check if we can immediately climb a nearby window side edge going UP!
            if (this._climbCooldown <= 0) {
                const climbCandidate = this._findAdjacentClimbableWindow(windows, landedOnWindow, currentMonitor, tree);
                if (climbCandidate) {
                    this._startClimb(climbCandidate);
                    return true;
                }
            }

            // 3B. Check if we can jump directly onto the target tree's window or a stepping-stone window!
            //     Skip jumping if we already failed twice on this surface (switch to climbing instead).
            if (this._jumpCooldown <= 0 && this._failedJumpsOnSurface < 2) {
                const jumpTarget = this._findJumpableWindowUpward(windows, landedOnWindow, currentMonitor, tree);
                if (jumpTarget) {
                    const r = jumpTarget.rect;
                    const aimX = Math.max(r.x + 20, Math.min(r.x + r.width - 20, tree.centerX));
                    this._jumpCooldown = JUMP_COOLDOWN_TICKS;
                    if (this._lastJumpSurface === currentSurface) {
                        this._failedJumpsOnSurface++;
                    } else {
                        this._lastJumpSurface = currentSurface;
                        this._failedJumpsOnSurface = 1;
                    }
                    this._performDirectedLeap(aimX, r.y, aimX >= feetX ? 1 : -1);
                    return true;
                }
            }

            // 3C. Walk toward the best climbable side edge of the target window (or a stepping-stone window)
            const edgeGoalX = this._findBestClimbApproachX(windows, landedOnWindow, currentMonitor, tree);
            if (edgeGoalX !== null) {
                const dir = edgeGoalX >= feetX ? 1 : -1;
                g._state = State.WALKING;
                g._vx = dir * SANTA_WALK_SPEED;
                return true;
            }

            // 3D. Fallback: head to the nearest outer monitor edge to climb up!
            const monitorClimbX = this._pickMonitorEdgeX(currentMonitor, tree);
            const dir = monitorClimbX >= feetX ? 1 : -1;
            g._state = State.WALKING;
            g._vx = dir * SANTA_WALK_SPEED;
            return true;
        }

        // --- CASE 4: Tree is BELOW Santa (dy > 18) -> Walk toward edge closest to tree ---
        if (dy > 18) {
            if (landedOnWindow) {
                const r = landedOnWindow.rect;
                // Pick the window edge that puts Santa closer to the tree (or straight toward tree)
                let targetEdgeX;
                if (tree.centerX > r.x + r.width) {
                    targetEdgeX = r.x + r.width + 10;
                } else if (tree.centerX < r.x) {
                    targetEdgeX = r.x - 10;
                } else {
                    const distViaLeft = Math.abs(feetX - r.x) + Math.abs(r.x - tree.centerX);
                    const distViaRight = Math.abs((r.x + r.width) - feetX) + Math.abs((r.x + r.width) - tree.centerX);
                    targetEdgeX = (distViaLeft <= distViaRight) ? (r.x - 10) : (r.x + r.width + 10);
                }
                const dir = targetEdgeX >= feetX ? 1 : -1;
                g._state = State.WALKING;
                g._vx = dir * SANTA_WALK_SPEED;
            } else {
                const dir = dx >= 0 ? 1 : -1;
                g._state = State.WALKING;
                g._vx = dir * SANTA_WALK_SPEED;
            }
            return true;
        }

        // --- CASE 5: Tree is at a similar height on a DIFFERENT window -> walk toward gap & jump ---
        const dir = dx >= 0 ? 1 : -1;
        g._state = State.WALKING;
        g._vx = dir * SANTA_WALK_SPEED;
        return true;
    }

    /**
     * When Santa and his target tree are both on the monitor floor on opposite sides
     * of a bottom dock, returns that dock once Santa is within jump range so he hops
     * up and walks over the dock instead of passing behind it.
     */
    _findBlockingFloorDock(windows, currentMonitor, tree, dir) {
        const g = this._g;
        const feetX = g._x + g._displayW / 2;
        const feetY = g._y + g._displayH;
        const actualMaxH = this._getActualMaxJumpHeight();
        const approachReach = Math.min(g._jumpReachX * 0.9, 64);

        let best = null;
        let bestDist = Infinity;

        for (const win of windows) {
            if (!win.isDock) continue;
            if (this._isSurfaceAvoided(win)) continue;

            const r = win.rect;
            const isBottomDock = (win.dockSide !== undefined && win.dockSide !== null)
                ? (win.dockSide === St.Side.BOTTOM)
                : (r.width >= r.height && r.y + r.height >= feetY - 48);
            if (!isBottomDock) continue;

            const heightAbove = feetY - r.y;
            if (heightAbove <= 12 || heightAbove > actualMaxH - 6) continue;
            if (r.y - g._displayH < currentMonitor.y) continue;

            if (dir > 0) {
                if (tree.centerX <= r.x + r.width) continue;
                if (feetX < r.x - approachReach || feetX >= r.x + r.width - 16) continue;
                const dist = Math.max(0, r.x - feetX);
                if (dist < bestDist) {
                    bestDist = dist;
                    best = win;
                }
            } else {
                if (tree.centerX >= r.x) continue;
                if (feetX > r.x + r.width + approachReach || feetX <= r.x + 16) continue;
                const dist = Math.max(0, feetX - (r.x + r.width));
                if (dist < bestDist) {
                    bestDist = dist;
                    best = win;
                }
            }
        }

        return best;
    }

    /**
     * Checks if Santa is currently touching a climbable vertical side edge of a window
     * that leads upward toward the target tree.
     */
    _findAdjacentClimbableWindow(windows, landedOnWindow, currentMonitor, tree) {
        const g = this._g;
        const feetY = g._y + g._displayH;

        for (let i = windows.length - 1; i >= 0; i--) {
            const win = windows[i];
            if (win.isDock || !win.metaWindow) continue;
            if (landedOnWindow && win.metaWindow === landedOnWindow.metaWindow) continue;

            const r = win.rect;
            // Must rise higher than our current feet and fit below ceiling
            if (r.y >= feetY - 16) continue;
            if (r.y - g._displayH < currentMonitor.y) continue;

            // Vertical overlap: Santa must be able to reach the side of this window
            if (r.y + r.height < g._y - 16) continue;

            // Only climb non-tree windows if their roof actually leads toward the tree
            const isTreeWin = this._isTreeSurface(win, tree);
            if (!isTreeWin && (this._isSurfaceAvoided(win) ||
                !this._canSteppingStoneLeadToTree(win, windows, currentMonitor, tree))) {
                continue;
            }

            // Touching left edge of window?
            const distLeft = Math.abs((g._x + g._displayW) - r.x);
            if (distLeft <= 16) {
                return {
                    kind: 'window-left',
                    metaWindow: win.metaWindow,
                    windowActor: win.actor,
                    direction: -1,
                    wallOnRight: true,
                };
            }

            // Touching right edge of window?
            const distRight = Math.abs(g._x - (r.x + r.width));
            if (distRight <= 16) {
                return {
                    kind: 'window-right',
                    metaWindow: win.metaWindow,
                    windowActor: win.actor,
                    direction: -1,
                    wallOnRight: false,
                };
            }
        }
        return null;
    }

    /**
     * Checks whether jumping onto or climbing `startWin` can actually lead Santa
     * to `tree` (directly, via higher stepping-stone jumps, or via climbable window
     * side edges reachable while standing on a visited surface). Prevents infinite
     * loops onto dead-end surfaces like the bottom dock when the tree is high above.
     */
    _canSteppingStoneLeadToTree(startWin, windows, currentMonitor, tree) {
        if (!startWin || !tree) return false;
        if (this._isTreeSurface(startWin, tree)) return true;

        const g = this._g;
        const actualMaxH = this._getActualMaxJumpHeight();
        const reachX = g._jumpReachX * 1.1;
        const maxGapReach = Math.max(g._jumpReachX * 2.0, 180);
        const halfW = g._displayW / 2;

        const treeWin = (!tree.landedOnDock && tree.surfaceWindow)
            ? windows.find(w => !w.isDock && w.metaWindow === tree.surfaceWindow) || null
            : null;

        const visited = new Set([startWin]);
        const queue = [startWin];

        while (queue.length > 0) {
            const curr = queue.shift();
            if (this._isTreeSurface(curr, tree)) return true;

            const cr = curr.rect;

            // Can we jump across/up or drop down from `curr` onto the tree (or its host window)?
            if (cr.y - tree.feetY <= actualMaxH - 4) {
                const targetLeft = treeWin ? treeWin.rect.x : (tree.centerX - 16);
                const targetRight = treeWin ? (treeWin.rect.x + treeWin.rect.width) : (tree.centerX + 16);
                if (cr.x - maxGapReach <= targetRight && cr.x + cr.width + maxGapReach >= targetLeft) {
                    return true;
                }
            }

            // Explore higher surfaces directly reachable from `curr` without falling back down
            for (const other of windows) {
                if (visited.has(other)) continue;
                const or = other.rect;
                if (or.y - g._displayH < currentMonitor.y) continue;

                const heightAbove = cr.y - or.y;

                // Transition A: Jump upward from `curr` onto `other`
                const canJumpToOther = (heightAbove > 12 && heightAbove <= actualMaxH - 6) &&
                    (or.x - reachX <= cr.x + cr.width && or.x + or.width + reachX >= cr.x);

                // Transition B: Touch and climb `other`'s vertical side edge while standing on `curr`
                let canClimbOther = false;
                if (!other.isDock && other.metaWindow &&
                    or.y < cr.y - 16 &&
                    or.y + or.height >= (cr.y - g._displayH) - 16) {
                    const leftEdgeReachable =
                        or.x >= (cr.x + halfW - 16) && or.x <= (cr.x + cr.width + halfW + 16);
                    const rightEdge = or.x + or.width;
                    const rightEdgeReachable =
                        rightEdge >= (cr.x - halfW - 16) && rightEdge <= (cr.x + cr.width - halfW + 16);
                    canClimbOther = leftEdgeReachable || rightEdgeReachable;
                }

                if (canJumpToOther || canClimbOther) {
                    visited.add(other);
                    queue.push(other);
                }
            }
        }

        return false;
    }

    /**
     * Finds a window above Santa that is genuinely reachable via a discrete jump
     * and gets him closer to the tree.
     */
    _findJumpableWindowUpward(windows, landedOnWindow, currentMonitor, tree) {
        const g = this._g;
        const feetX = g._x + g._displayW / 2;
        const feetY = g._y + g._displayH;
        const actualMaxH = this._getActualMaxJumpHeight();
        const reachX = g._jumpReachX * 1.1;

        let best = null;
        let bestScore = Infinity;

        for (const win of windows) {
            if (landedOnWindow && win === landedOnWindow) continue;
            const r = win.rect;

            const heightAbove = feetY - r.y;
            // Strict margin below discrete apex so Santa actually clears the edge
            if (heightAbove <= 12 || heightAbove > actualMaxH - 6) continue;
            if (r.y - g._displayH < currentMonitor.y) continue;

            // Horizontally reachable?
            if (feetX < r.x - reachX || feetX > r.x + r.width + reachX) continue;

            const isTreeWin = this._isTreeSurface(win, tree);
            if (isTreeWin) return win; // Highest priority!

            if (this._isSurfaceAvoided(win)) continue;
            if (!this._canSteppingStoneLeadToTree(win, windows, currentMonitor, tree)) continue;

            // Otherwise prefer stepping-stone windows closer to the tree
            const closestX = Math.max(r.x, Math.min(r.x + r.width, tree.centerX));
            const distToTree = Math.abs(closestX - tree.centerX) + Math.abs(r.y - tree.feetY) * 1.5;
            if (distToTree < bestScore && r.y >= tree.feetY - 40) {
                bestScore = distToTree;
                best = win;
            }
        }
        return best;
    }

    /**
     * Picks an X coordinate to walk toward in order to either reach a climbable window side edge
     * or get within jump range of a stepping-stone window.
     */
    _findBestClimbApproachX(windows, landedOnWindow, currentMonitor, tree) {
        const g = this._g;
        const feetX = g._x + g._displayW / 2;
        const feetY = g._y + g._displayH;
        const actualMaxH = this._getActualMaxJumpHeight();

        let bestX = null;
        let bestCost = Infinity;

        for (const win of windows) {
            if (landedOnWindow && win === landedOnWindow) continue;
            if (!win.isDock && !win.metaWindow) continue;
            if (!win.isDock && landedOnWindow && !landedOnWindow.isDock &&
                win.metaWindow === landedOnWindow.metaWindow) continue;
            const r = win.rect;

            if (r.y >= feetY - 16) continue;
            if (r.y - g._displayH < currentMonitor.y) continue;

            const isTreeWin = this._isTreeSurface(win, tree);
            if (!isTreeWin && (this._isSurfaceAvoided(win) ||
                !this._canSteppingStoneLeadToTree(win, windows, currentMonitor, tree))) {
                continue;
            }

            // Option A: Non-dock window's vertical edge reaches down to our level -> walk to its side & climb it!
            const sideReachableFromHere = !win.isDock && (r.y + r.height >= g._y - 16);
            if (sideReachableFromHere) {
                const leftEdgeX = r.x - g._displayW / 2;
                const rightEdgeX = r.x + r.width + g._displayW / 2;

                const candidates = [];
                if (leftEdgeX >= currentMonitor.x + 4) candidates.push(leftEdgeX);
                if (rightEdgeX <= currentMonitor.x + currentMonitor.width - 4) candidates.push(rightEdgeX);

                for (const cx of candidates) {
                    const distFromTopToTree = Math.abs(r.y - tree.feetY);
                    const cost = Math.abs(cx - feetX) + (isTreeWin ? 0 : 180 + distFromTopToTree * 0.5);
                    if (cost < bestCost) {
                        bestCost = cost;
                        bestX = cx;
                    }
                }
            }

            // Option B: Window or Dock top is within discrete jump height -> walk near it to jump up!
            const heightAbove = feetY - r.y;
            if (this._failedJumpsOnSurface < 2 && heightAbove > 12 && heightAbove <= actualMaxH - 6) {
                const aimX = Math.max(r.x + 12, Math.min(r.x + r.width - 12, tree.centerX));
                const cost = Math.abs(aimX - feetX) + (isTreeWin ? 0 : 200) + Math.abs(r.y - tree.feetY);
                if (cost < bestCost) {
                    bestCost = cost;
                    bestX = aimX;
                }
            }
        }

        return bestX;
    }

    /**
     * Picks the best monitor edge X to walk to for climbing up the monitor border.
     */
    _pickMonitorEdgeX(monitor, tree) {
        const hasLeftAdj = this._hasAdjacentMonitor(monitor, 'left');
        const hasRightAdj = this._hasAdjacentMonitor(monitor, 'right');

        if (hasLeftAdj && !hasRightAdj) return monitor.x + monitor.width;
        if (hasRightAdj && !hasLeftAdj) return monitor.x;

        // If tree is closer to one side of the monitor, pick that edge (unless stuck-toggled)
        const distLeft = tree.centerX - monitor.x;
        const distRight = (monitor.x + monitor.width) - tree.centerX;
        if (Math.abs(distLeft - distRight) > 80) {
            return (distLeft <= distRight) ? monitor.x : (monitor.x + monitor.width);
        }
        return (this._preferMonitorSide === 'left') ? monitor.x : (monitor.x + monitor.width);
    }
}
