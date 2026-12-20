import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { State, WALK_SPEED, CLIMB_SPEED, getMonitorFloorY } from './utils.js';

const CLIMB_COOLDOWN_TICKS = 40; // ~2s cooldown between climbs so characters don't loop on one edge
const CLIMB_MOUNT_TICKS = 6;     // ~0.3s easing over top corner before descending
const CLIMB_MANTLE_TICKS = 7;    // ~0.35s hoisting up and over top corner
const CLIMB_UP_CADENCE = [0.35, 0.85, 1.45, 0.85];
const CLIMB_DOWN_CADENCE = [0.55, 1.15, 1.40, 0.80];
const CLIMB_SWAY_UP = [-1, 0, 1, 0];
const CLIMB_SWAY_DOWN = [-1, 0, 0, 1];

/**
 * Exploratory Climbing Controller
 * Enables optional window-edge climbing (up, down, mantling, and mid-air edge grabs)
 * for ANY gnomelet character that provides `climb/` (or `climb_up/`) animation frames,
 * without interfering with Santa's goal-directed SantaAI when Santa Christmas behavior is active.
 */
export class ClimbController {
    constructor(gnomelet) {
        this._g = gnomelet;
        this._climb = null;
        this._climbCooldown = 0;
    }

    get isClimbing() {
        return this._g !== null && this._g._state === State.CLIMBING && this._climb !== null;
    }

    get climbInfo() {
        return this._climb;
    }

    clearTransientState() {
        this._climb = null;
        this._climbCooldown = 0;
    }

    destroy() {
        this.clearTransientState();
        this._g = null;
    }

    _canUseExploratoryClimb(santaActive) {
        return !santaActive && this._g !== null && !!this._g._canClimb;
    }

    _getMonitorForPoint(x, y) {
        const monitors = Main.layoutManager.monitors || [];
        const candidates = monitors.filter(m => x >= m.x && x < m.x + m.width);
        if (candidates.length === 0) return Main.layoutManager.primaryMonitor;
        if (candidates.length === 1) return candidates[0];
        candidates.sort((a, b) => a.y - b.y);
        return candidates.find(m => y < m.y + m.height) || candidates[candidates.length - 1];
    }

    _computeClimbStep(climb, nearLandingDist = Infinity) {
        const sub = climb.cycleTick % 4;
        climb.stepIndex = Math.floor(climb.cycleTick / 4);
        climb.cycleTick++;

        const isUp = climb.direction < 0;
        const cadence = isUp ? CLIMB_UP_CADENCE : CLIMB_DOWN_CADENCE;
        const swayTable = isUp ? CLIMB_SWAY_UP : CLIMB_SWAY_DOWN;

        let speed = CLIMB_SPEED * cadence[sub];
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
    }

    _detach(vx, vy, nextState) {
        const g = this._g;
        this._climb = null;
        this._climbCooldown = CLIMB_COOLDOWN_TICKS;
        g._vx = vx;
        g._vy = vy;
        g._state = nextState;
    }

    /**
     * Decrements cooldown on normal non-climbing ticks.
     */
    tickCooldown() {
        if (this._climbCooldown > 0) this._climbCooldown--;
    }

    /**
     * Updates an active exploratory climb (window-left or window-right, up or down).
     * Returns true if still climbing (skips standard physics loop).
     */
    updateClimbing(windows, _forceBackground, _dockContainer, floorYByMonitor = null) {
        const g = this._g;
        if (!g || g._state !== State.CLIMBING || !this._climb) return false;

        if (this._climbCooldown > 0) this._climbCooldown--;

        const climb = this._climb;
        const monitor = this._getMonitorForPoint(g._x + g._displayW / 2, g._y + g._displayH);
        const floorY = getMonitorFloorY(monitor, floorYByMonitor);
        const ceilingY = monitor ? monitor.y : 0;

        const winEntry = windows.find(w => !w.isDock && w.metaWindow === climb.metaWindow);
        if (!winEntry) {
            this._detach(0, 0, State.FALLING);
            return false;
        }

        const r = winEntry.rect;
        const isLeftEdge = (climb.kind === 'window-left');
        const gripInset = Math.max(3, Math.round(g._displayW * 0.08));
        const expectedX = isLeftEdge ? (r.x - g._displayW + gripInset) : (r.x + r.width - gripInset);

        // Shake off cleanly if user rapidly drags the climbed window
        if (climb.lastWinX !== undefined && climb.lastWinY !== undefined) {
            const winDx = r.x - climb.lastWinX;
            const winDy = r.y - climb.lastWinY;
            if (Math.abs(winDx) > 55 || Math.abs(winDy) > 55) {
                this._detach(0, 0, State.FALLING);
                return false;
            }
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
            this._detach(0, 0, State.FALLING);
            return false;
        }

        // Layer directly above the climbed window
        g._lastLandedWindow = winEntry;
        if (winEntry.actor && winEntry.actor.get_parent() === global.window_group) {
            g._setLayerAboveWindow(winEntry.actor);
        }

        g._savedFacing = isLeftEdge;
        g._vx = 0;

        // --- PHASE: MOUNTING OVER TOP CORNER TO CLIMB DOWN ---
        if (climb.phase === 'mounting') {
            climb.phaseTick++;
            const t = Math.min(1, climb.phaseTick / CLIMB_MOUNT_TICKS);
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

            const yEase = Math.sin(t * Math.PI * 0.5);
            const xEase = t * t;

            g._x = climb.startX + (endX - climb.startX) * xEase;
            g._y = climb.startY + (endY - climb.startY) * yEase;
            g._vy = 0;

            if (climb.phaseTick >= CLIMB_MANTLE_TICKS) {
                g._x = endX;
                g._y = endY;
                const walkDir = isLeftEdge ? 1 : -1;
                this._detach(walkDir * WALK_SPEED, 0, State.WALKING);
                g._updateAnimation();
                g.actor.set_position(Math.floor(g._x), Math.floor(g._y));
                return true;
            }

            g._updateAnimation();
            g.actor.set_position(Math.floor(g._x), Math.floor(g._y));
            return true;
        }

        // --- PHASE: ACTIVE WALL CLIMBING ---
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

        const dxWall = targetX - g._x;
        g._x = (Math.abs(dxWall) <= 2) ? targetX : (g._x + dxWall * 0.55);
        g._vy = step.dy;
        g._y += g._vy;

        const feetY = g._y + g._displayH;

        if (climb.direction < 0) {
            // Climbing UP: mantle onto window top once hands reach top corner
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
                    const awayDir = isLeftEdge ? -1 : 1;
                    this._detach(awayDir * WALK_SPEED * 2, g._jumpVelocity * 0.5, State.JUMPING);
                    return false;
                }
            }

            if (g._y <= ceilingY) {
                g._y = ceilingY;
                const awayDir = isLeftEdge ? -1 : 1;
                this._detach(awayDir * WALK_SPEED * 2, 0, State.FALLING);
                return false;
            }
        } else {
            // Climbing DOWN: land gently on floor, another window, or release at bottom of window
            if (feetY >= floorY) {
                g._y = floorY - g._displayH;
                const dir = isLeftEdge ? -1 : 1;
                this._detach(dir * WALK_SPEED, 0, State.WALKING);
                return false;
            }

            const feetX = g._x + g._displayW / 2;
            for (let i = windows.length - 1; i >= 0; i--) {
                const other = windows[i];
                if (other.metaWindow === climb.metaWindow) continue;
                const or = other.rect;
                if (feetX >= or.x && feetX <= or.x + or.width &&
                    feetY >= or.y && feetY <= or.y + 18) {
                    g._y = or.y - g._displayH;
                    const dir = isLeftEdge ? -1 : 1;
                    this._detach(dir * WALK_SPEED, 0, State.WALKING);
                    return false;
                }
            }

            if (feetY >= r.y + r.height) {
                const dir = isLeftEdge ? -1 : 1;
                this._detach(dir * WALK_SPEED * 0.85, 1, State.FALLING);
                return false;
            }
        }

        g._updateAnimation();
        g.actor.set_position(Math.floor(g._x), Math.floor(g._y));
        return true;
    }

    /**
     * While walking on the floor or a lower window, occasionally starts climbing UP
     * when approaching a nearby window's vertical side edge.
     */
    tryStartGroundedClimb(windows, landedOnWindow, currentMonitor, santaActive) {
        if (!this._canUseExploratoryClimb(santaActive)) return false;
        if (this._climbCooldown > 0) return false;

        const g = this._g;
        if (g._state !== State.WALKING || g._vx === 0) return false;

        const feetY = g._y + g._displayH;
        const movingRight = g._vx > 0;
        const ceilingY = currentMonitor ? currentMonitor.y : 0;

        for (let i = windows.length - 1; i >= 0; i--) {
            const win = windows[i];
            if (win.isDock || !win.metaWindow) continue;
            if (landedOnWindow && win.metaWindow === landedOnWindow.metaWindow) continue;

            const r = win.rect;
            // Must stand alongside the vertical side of a window taller than current feet
            if (r.y >= feetY - 24) continue;
            if (r.y - g._displayH < ceilingY) continue;
            if (feetY > r.y + r.height + 8 || g._y > r.y + r.height) continue;

            if (movingRight) {
                const distLeft = r.x - (g._x + g._displayW);
                if (distLeft >= -10 && distLeft <= 8) {
                    if (Math.random() < 0.45) {
                        this._startClimb({
                            kind: 'window-left',
                            metaWindow: win.metaWindow,
                            windowActor: win.actor,
                            direction: -1,
                            wallOnRight: true,
                        });
                        return true;
                    }
                    // Cooldown briefly so we don't roll every tick against the same edge
                    this._climbCooldown = 20;
                    return false;
                }
            } else {
                const distRight = g._x - (r.x + r.width);
                if (distRight >= -10 && distRight <= 8) {
                    if (Math.random() < 0.45) {
                        this._startClimb({
                            kind: 'window-right',
                            metaWindow: win.metaWindow,
                            windowActor: win.actor,
                            direction: -1,
                            wallOnRight: false,
                        });
                        return true;
                    }
                    this._climbCooldown = 20;
                    return false;
                }
            }
        }
        return false;
    }

    /**
     * When walking off the side edge of an elevated window, occasionally mounts
     * over the corner and climbs DOWN instead of dropping.
     */
    tryClimbDownEdge(windows, lastLandedWindow, currentMonitor, santaActive) {
        if (!this._canUseExploratoryClimb(santaActive)) return false;
        if (this._climbCooldown > 0) return false;
        if (!lastLandedWindow || lastLandedWindow.isDock || !lastLandedWindow.metaWindow) return false;

        const g = this._g;
        const win = windows.find(w => !w.isDock && w.metaWindow === lastLandedWindow.metaWindow);
        if (!win) return false;

        const r = win.rect;
        if (r.height < g._displayH * 0.9) return false;
        const feetY = g._y + g._displayH;
        if (Math.abs(feetY - r.y) > 28) return false;

        if (Math.random() >= 0.30) return false;

        const feetX = g._x + g._displayW / 2;
        const isLeftEdge = feetX < r.x + r.width / 2;
        this._startClimb({
            phase: 'mounting',
            kind: isLeftEdge ? 'window-left' : 'window-right',
            metaWindow: win.metaWindow,
            windowActor: win.actor,
            direction: 1,
            wallOnRight: isLeftEdge,
        });
        return true;
    }

    /**
     * While airborne past a window's side edge, occasionally catches on and climbs UP.
     */
    tryMidAirEdgeGrab(windows, currentMonitor, santaActive) {
        if (!this._canUseExploratoryClimb(santaActive)) return false;
        if (this._climbCooldown > 0) return false;

        const g = this._g;
        const feetY = g._y + g._displayH;
        const ceilingY = currentMonitor ? currentMonitor.y : 0;

        for (let i = windows.length - 1; i >= 0; i--) {
            const win = windows[i];
            if (win.isDock || !win.metaWindow) continue;
            const r = win.rect;

            if (feetY < r.y + 18 || g._y > r.y + r.height) continue;
            if (r.y >= feetY - 16 || r.y - g._displayH < ceilingY) continue;

            const distLeft = Math.abs((g._x + g._displayW) - r.x);
            if (distLeft <= 10 && g._vx > 0) {
                if (Math.random() < 0.35) {
                    this._startClimb({
                        kind: 'window-left',
                        metaWindow: win.metaWindow,
                        windowActor: win.actor,
                        direction: -1,
                        wallOnRight: true,
                    });
                    return true;
                }
                this._climbCooldown = 16;
                return false;
            }

            const distRight = Math.abs(g._x - (r.x + r.width));
            if (distRight <= 10 && g._vx < 0) {
                if (Math.random() < 0.35) {
                    this._startClimb({
                        kind: 'window-right',
                        metaWindow: win.metaWindow,
                        windowActor: win.actor,
                        direction: -1,
                        wallOnRight: false,
                    });
                    return true;
                }
                this._climbCooldown = 16;
                return false;
            }
        }
        return false;
    }
}
