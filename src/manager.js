import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { Gnomelet } from './gnomelet.js';
import { SnowManager } from './snow.js';
import { ChristmasPropsManager } from './christmasProps.js';
import {
    RESOURCE_URI,
    isWindowMaximized,
    isWindowActorDestroyed,
    resolveEffectiveFocusWindow,
    setChildAboveSiblingSafe,
    createImageContentFromPixbuf,
    UPDATE_INTERVAL_MS,
} from './utils.js';

const VALID_SPAWN_RATES = new Set(['low', 'medium', 'high', 'always']);
const SPAWN_RATE_WEIGHTS = {
    low: 1,
    medium: 3,
    high: 6,
    always: 10,
};
// Priority 1 (Highest) -> 5 (Lowest)
const PRIORITY_WEIGHTS = {
    1: 16,
    2: 8,
    3: 4,
    4: 2,
    5: 1,
};

// Recognized per-state animation subdirectories (case-insensitive)
const SUBDIR_STATE_MAP = {
    walk: 'walk',
    idle: 'idle',
    jump: 'jump',
    fall: 'fall',
    drag: 'drag',
    climb: 'climb_up',
    climb_up: 'climb_up',
    climb_down: 'climb_down',
    mantle: 'mantle',
    place_gift: 'place_gift',
    celebrate: 'celebrate',
};
const MAX_FRAMES_PER_STATE = 32;

function naturalCompare(a, b) {
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * GnomeletManager Class
 * Orchestrates the lifecycle of all characters and global resources.
 */
export const GnomeletManager = GObject.registerClass(
    class GnomeletManager extends GObject.Object {
        _init(settings) {
            super._init();
            this._gnomelets = [];
            this._settings = settings;
            this._windows = [];
            this._timerId = 0;
            this._cancellable = null;

            // Resource cache: { [type: string]: { frames: St.ImageContent[], w: int, h: int } }
            this._resources = {};
            this._loadingTypes = new Map();
            this._failedTypes = new Set();
            this._cacheFile = GLib.build_filenamev([GLib.get_user_cache_dir(), 'gnomelets-state.json']);
            this._pendingState = null;
            this._isPaused = !this._settings.get_boolean('is-enabled');
            this._snowManager = null;
            this._christmasProps = null;

            // Cached hot-path settings to avoid per-tick GSettings reads
            this._floorMode = this._settings.get_string('floor-z-order');
            this._dockPanelSupport = this._settings.get_boolean('dock-panel-support');
            this._santaBehaviorEnabled = this._settings.get_boolean('santa-christmas-behavior');

            // Event-driven dock & bottom-panel floor cache (rebuilt only on shell layout events)
            this._dockCacheDirty = true;
            this._cachedDocks = [];
            this._floorYByMonitor = new Map();
        }

        /**
         * Helper to resolve the correct folder for a given type name asynchronously.
         * Checks custom/local character folders in <extensionDir>/images first, then
         * falls back to built-in characters bundled in the GResource.
         */
        _resolveImageFolderAsync(typeName, callback) {
            if (!typeName || !this._cancellable || this._cancellable.is_cancelled()) {
                callback(null);
                return;
            }

            const checkResourceFallback = () => {
                if (!this._cancellable || this._cancellable.is_cancelled()) {
                    callback(null);
                    return;
                }
                const resourceTypeDir = Gio.File.new_for_uri(`${RESOURCE_URI}/images`).get_child(typeName);
                resourceTypeDir.query_info_async(
                    Gio.FILE_ATTRIBUTE_STANDARD_TYPE,
                    Gio.FileQueryInfoFlags.NONE,
                    GLib.PRIORITY_DEFAULT,
                    this._cancellable,
                    (obj, res) => {
                        try {
                            const info = obj.query_info_finish(res);
                            if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                                callback(resourceTypeDir);
                            } else {
                                callback(null);
                            }
                        } catch (_e) {
                            callback(null);
                        }
                    }
                );
            };

            const file = Gio.File.new_for_uri(import.meta.url);
            const localTypeDir = file.get_parent().get_child('images').get_child(typeName);

            localTypeDir.query_info_async(
                Gio.FILE_ATTRIBUTE_STANDARD_TYPE,
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT,
                this._cancellable,
                (obj, res) => {
                    try {
                        const info = obj.query_info_finish(res);
                        if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                            callback(localTypeDir);
                            return;
                        }
                    } catch (_e) {
                        // Not found on disk; fall back to GResource below
                    }
                    checkResourceFallback();
                }
            );
        }

        _getPerCharacterCounts() {
            try {
                return this._settings.get_value('gnomelet-character-counts').deep_unpack();
            } catch (_e) {
                return {};
            }
        }

        _getSpawnRules() {
            try {
                const raw = this._settings.get_string('gnomelet-spawn-rules');
                const parsed = raw ? JSON.parse(raw) : {};
                return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
            } catch (_e) {
                return {};
            }
        }

        _getRuleForType(typeName, rulesMap = null) {
            const rules = rulesMap || this._getSpawnRules();
            const entry = rules[typeName];
            if (!entry || typeof entry !== 'object') {
                return { maxCount: 0, spawnRate: 'medium', priority: 3 };
            }
            const maxRaw = Number.isFinite(entry.maxCount) ? Math.floor(entry.maxCount) : 0;
            const maxCount = Math.max(0, Math.min(20, maxRaw));
            const spawnRate = VALID_SPAWN_RATES.has(entry.spawnRate) ? entry.spawnRate : 'medium';
            const prioRaw = Number.isFinite(entry.priority) ? Math.floor(entry.priority) : 3;
            const priority = Math.max(1, Math.min(5, prioRaw));
            return { maxCount, spawnRate, priority };
        }

        _getActiveTypeCounts(excludeGnomelet = null) {
            const counts = new Map();
            for (const p of this._gnomelets) {
                if (p === excludeGnomelet) continue;
                counts.set(p._typeName, (counts.get(p._typeName) || 0) + 1);
            }
            return counts;
        }

        _getDesiredTypesList() {
            const mode = this._settings.get_string('gnomelet-spawn-mode');
            if (mode === 'per-character') {
                const counts = this._getPerCharacterCounts();
                return Object.entries(counts)
                    .filter(([, count]) => count > 0)
                    .map(([type]) => type);
            }
            let types = this._settings.get_strv('gnomelet-type');
            if (!types || types.length === 0) types = ['Santa'];
            return types;
        }

        /**
         * Loads a single PNG Gio.File into an St.ImageContent asynchronously.
         */
        _loadPngFileAsync(imgFile) {
            return new Promise((resolve) => {
                if (!this._cancellable || this._cancellable.is_cancelled()) {
                    resolve({ valid: false });
                    return;
                }
                imgFile.read_async(GLib.PRIORITY_DEFAULT, this._cancellable, (file, res) => {
                    try {
                        let stream = file.read_finish(res);
                        GdkPixbuf.Pixbuf.new_from_stream_async(stream, this._cancellable, (_source, res2) => {
                            try {
                                let pixbuf = GdkPixbuf.Pixbuf.new_from_stream_finish(res2);
                                stream.close_async(GLib.PRIORITY_DEFAULT, null, null);
                                if (!this._cancellable || this._cancellable.is_cancelled()) {
                                    resolve({ valid: false });
                                    return;
                                }
                                const imageContent = createImageContentFromPixbuf(pixbuf);
                                if (!imageContent) {
                                    resolve({ valid: false });
                                    return;
                                }
                                resolve({
                                    valid: true,
                                    w: pixbuf.get_width(),
                                    h: pixbuf.get_height(),
                                    content: imageContent,
                                });
                            } catch (_e) {
                                try { stream.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_err) { }
                                resolve({ valid: false });
                            }
                        });
                    } catch (_e) {
                        resolve({ valid: false });
                    }
                });
            });
        }

        /**
         * Lists direct children (name + isDir) of a Gio.File directory asynchronously.
         */
        _listDirectoryChildrenAsync(dir) {
            return new Promise((resolve) => {
                if (!this._cancellable || this._cancellable.is_cancelled()) {
                    resolve([]);
                    return;
                }
                dir.enumerate_children_async(
                    'standard::name,standard::type',
                    Gio.FileQueryInfoFlags.NONE,
                    GLib.PRIORITY_DEFAULT,
                    this._cancellable,
                    (obj, res) => {
                        let enumerator;
                        try {
                            enumerator = obj.enumerate_children_finish(res);
                        } catch (_e) {
                            resolve([]);
                            return;
                        }

                        const entries = [];
                        const readNext = () => {
                            if (!this._cancellable || this._cancellable.is_cancelled()) {
                                try { enumerator.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_err) { }
                                resolve([]);
                                return;
                            }
                            enumerator.next_files_async(64, GLib.PRIORITY_DEFAULT, this._cancellable, (en, nextRes) => {
                                try {
                                    const files = en.next_files_finish(nextRes);
                                    if (files.length === 0) {
                                        en.close_async(GLib.PRIORITY_DEFAULT, null, null);
                                        resolve(entries);
                                        return;
                                    }
                                    for (const info of files) {
                                        entries.push({
                                            name: info.get_name(),
                                            isDir: info.get_file_type() === Gio.FileType.DIRECTORY,
                                        });
                                    }
                                    readNext();
                                } catch (_e) {
                                    try { en.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_err) { }
                                    resolve(entries);
                                }
                            });
                        };
                        readNext();
                    }
                );
            });
        }

        /**
         * Loads optional `animation.json` from a character directory for per-state
         * ticksPerFrame / loop overrides.
         */
        _loadAnimConfigAsync(typeDir) {
            return new Promise((resolve) => {
                if (!this._cancellable || this._cancellable.is_cancelled()) {
                    resolve({});
                    return;
                }
                const cfgFile = typeDir.get_child('animation.json');
                cfgFile.load_contents_async(this._cancellable, (obj, res) => {
                    try {
                        const [ok, bytes] = obj.load_contents_finish(res);
                        if (!ok) {
                            resolve({});
                            return;
                        }
                        const parsed = JSON.parse(new TextDecoder('utf-8').decode(bytes));
                        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                            resolve({});
                            return;
                        }
                        const cleaned = {};
                        for (const [rawKey, val] of Object.entries(parsed)) {
                            const stateKey = SUBDIR_STATE_MAP[rawKey.toLowerCase()];
                            if (!stateKey || !val || typeof val !== 'object') continue;
                            const entry = {};
                            if (Number.isFinite(val.ticksPerFrame)) {
                                entry.ticksPerFrame = Math.max(1, Math.min(30, Math.round(val.ticksPerFrame)));
                            }
                            if (typeof val.loop === 'boolean') {
                                entry.loop = val.loop;
                            }
                            if (Object.keys(entry).length > 0) {
                                cleaned[stateKey] = entry;
                            }
                        }
                        resolve(cleaned);
                    } catch (_e) {
                        resolve({});
                    }
                });
            });
        }

        /**
         * Maps flat legacy frames (0..15.png) into the normalized per-state animations map.
         */
        _buildLegacyAnimations(frames) {
            const pick = (...indices) => indices.map(i => frames[i]).filter(Boolean);
            return {
                walk: pick(0, 1, 2, 3),
                idle: pick(4),
                jump: pick(5),
                fall: pick(11),
                drag: pick(6, 7),
                climb_up: pick(8, 9),
                climb_down: pick(12, 13),
                mantle: pick(14),
                place_gift: pick(10),
                celebrate: pick(15),
            };
        }

        /**
         * Applies graceful fallbacks across missing optional animation states and
         * detects optional climbing capability (`canClimb`).
         */
        _finalizeAnimations(rawAnims, firstValidFrame) {
            const animations = {
                walk: rawAnims.walk?.length ? rawAnims.walk : (firstValidFrame ? [firstValidFrame] : []),
                idle: rawAnims.idle?.length ? rawAnims.idle : [],
                jump: rawAnims.jump?.length ? rawAnims.jump : [],
                fall: rawAnims.fall?.length ? rawAnims.fall : [],
                drag: rawAnims.drag?.length ? rawAnims.drag : [],
                climb_up: rawAnims.climb_up?.length ? rawAnims.climb_up : [],
                climb_down: rawAnims.climb_down?.length ? rawAnims.climb_down : [],
                mantle: rawAnims.mantle?.length ? rawAnims.mantle : [],
                place_gift: rawAnims.place_gift?.length ? rawAnims.place_gift : [],
                celebrate: rawAnims.celebrate?.length ? rawAnims.celebrate : [],
            };

            const fallbackFrame = animations.walk[0] || firstValidFrame || null;
            if (!fallbackFrame) return { animations, canClimb: false };

            if (animations.idle.length === 0) animations.idle = [fallbackFrame];
            if (animations.jump.length === 0) animations.jump = [fallbackFrame];
            if (animations.fall.length === 0) animations.fall = animations.jump;
            if (animations.drag.length === 0) {
                const w = animations.walk;
                animations.drag = (w.length >= 4) ? [w[1], w[3]] : w;
            }

            const canClimb = animations.climb_up.length > 0;
            if (canClimb) {
                if (animations.climb_down.length === 0) animations.climb_down = animations.climb_up;
                if (animations.mantle.length === 0) animations.mantle = animations.climb_up;
            }
            if (animations.place_gift.length === 0) animations.place_gift = animations.idle;
            if (animations.celebrate.length === 0) animations.celebrate = animations.idle;

            return { animations, canClimb };
        }

        /**
         * Loads resources and spawns gnomelets.
         * Supports both flat numbered PNGs (0..15.png) and per-state subdirectories
         * (walk/, idle/, jump/, fall/, drag/, climb/ or climb_up/, climb_down/, mantle/,
         * place_gift/, celebrate/) plus optional animation.json.
         */
        async _loadResourcesAndSpawn(hardReset = false, syncDiffOnly = false) {
            let types = this._getDesiredTypesList();

            const loadType = async (typeName) => {
                if (this._resources[typeName] || this._failedTypes.has(typeName)) return; // Already loaded or missing
                if (this._loadingTypes.has(typeName)) {
                    return this._loadingTypes.get(typeName);
                }

                const promise = new Promise((resolve) => {
                    this._resolveImageFolderAsync(typeName, async (typeDir) => {
                        if (!this._cancellable || this._cancellable.is_cancelled()) {
                            resolve();
                            return;
                        }
                        if (!typeDir) {
                            this._failedTypes.add(typeName);
                            resolve();
                            return;
                        }

                        const entries = await this._listDirectoryChildrenAsync(typeDir);
                        if (!this._cancellable || this._cancellable.is_cancelled()) {
                            resolve();
                            return;
                        }

                        const stateSubdirs = new Map(); // canonical state -> dirName
                        const flatPngSet = new Set();
                        let hasAnimConfig = false;

                        for (const entry of entries) {
                            const lower = entry.name.toLowerCase();
                            if (entry.isDir) {
                                const canonical = SUBDIR_STATE_MAP[lower];
                                if (canonical) {
                                    // Prefer explicit `climb_up` over `climb` alias if both exist
                                    if (!stateSubdirs.has(canonical) || lower === canonical) {
                                        stateSubdirs.set(canonical, entry.name);
                                    }
                                }
                            } else if (lower === 'animation.json') {
                                hasAnimConfig = true;
                            } else if (lower.endsWith('.png')) {
                                flatPngSet.add(entry.name);
                            }
                        }

                        let frameW = 0;
                        let frameH = 0;
                        let firstValidFrame = null;

                        const recordDims = (res) => {
                            if (res && res.valid) {
                                if (frameW === 0) {
                                    frameW = res.w;
                                    frameH = res.h;
                                }
                                if (!firstValidFrame) firstValidFrame = res.content;
                            }
                        };

                        // 1. Load flat legacy frames 0..15.png if present
                        const frames = new Array(16).fill(null);
                        const flatPromises = [];
                        for (let i = 0; i < 16; i++) {
                            const fname = `${i}.png`;
                            if (flatPngSet.has(fname)) {
                                flatPromises.push(
                                    this._loadPngFileAsync(typeDir.get_child(fname)).then((res) => {
                                        if (res && res.valid) {
                                            frames[i] = res.content;
                                            recordDims(res);
                                        }
                                    })
                                );
                            }
                        }

                        // 2. Load any per-state subdirectories (overrides/augments flat frames)
                        const subdirFrames = {};
                        const subdirPromises = [];
                        for (const [stateKey, dirName] of stateSubdirs.entries()) {
                            subdirPromises.push((async () => {
                                const subDir = typeDir.get_child(dirName);
                                const subEntries = await this._listDirectoryChildrenAsync(subDir);
                                if (!this._cancellable || this._cancellable.is_cancelled()) return;

                                const pngNames = subEntries
                                    .filter(e => !e.isDir && e.name.toLowerCase().endsWith('.png'))
                                    .map(e => e.name)
                                    .sort(naturalCompare)
                                    .slice(0, MAX_FRAMES_PER_STATE);

                                const loaded = await Promise.all(
                                    pngNames.map(n => this._loadPngFileAsync(subDir.get_child(n)))
                                );
                                if (!this._cancellable || this._cancellable.is_cancelled()) return;

                                const validContents = [];
                                for (const r of loaded) {
                                    if (r && r.valid) {
                                        validContents.push(r.content);
                                        recordDims(r);
                                    }
                                }
                                if (validContents.length > 0) {
                                    subdirFrames[stateKey] = validContents;
                                }
                            })());
                        }

                        const animConfigPromise = hasAnimConfig
                            ? this._loadAnimConfigAsync(typeDir)
                            : Promise.resolve({});

                        const [, , animConfig] = await Promise.all([
                            Promise.all(flatPromises),
                            Promise.all(subdirPromises),
                            animConfigPromise,
                        ]);

                        if (!this._cancellable || this._cancellable.is_cancelled()) {
                            resolve();
                            return;
                        }

                        const legacyAnims = this._buildLegacyAnimations(frames);
                        const mergedRaw = { ...legacyAnims, ...subdirFrames };
                        const { animations, canClimb } = this._finalizeAnimations(mergedRaw, firstValidFrame);

                        if (firstValidFrame && frameW > 0 && frameH > 0) {
                            this._resources[typeName] = {
                                frames,
                                animations,
                                animConfig,
                                canClimb,
                                w: frameW,
                                h: frameH,
                            };
                        } else {
                            this._failedTypes.add(typeName);
                        }
                        resolve();
                    });
                }).finally(() => {
                    this._loadingTypes.delete(typeName);
                });

                this._loadingTypes.set(typeName, promise);
                return promise;
            };

            // Load all selected types
            await Promise.all(types.map(t => loadType(t)));

            if (!this._cancellable || this._cancellable.is_cancelled()) return;

            if (syncDiffOnly) this._syncPerCharacterGnomelets();
            else if (hardReset) this._hardReset(false);
            else this._spawnGnomelets(null, false);
        }

        get isVisualizationEnabled() {
            return !this._isPaused;
        }

        get isSnowEnabled() {
            return this._settings.get_boolean('snow-enabled');
        }

        /**
         * Toggles the visualization state.
         */
        toggleVisualization() {
            let current = this._settings.get_boolean('is-enabled');
            this._settings.set_boolean('is-enabled', !current);
        }

        /**
         * Toggles snowfall independently from gnomelets.
         */
        toggleSnow() {
            let current = this._settings.get_boolean('snow-enabled');
            this._settings.set_boolean('snow-enabled', !current);
        }

        /**
         * Keeps the main timer running whenever either gnomelets or snow are active.
         */
        _syncTimerState() {
            const needTimer = !this._isPaused || (this._snowManager && this._snowManager.enabled);
            if (needTimer) {
                this._startTimer();
            } else {
                this._stopTimer();
            }
        }

        /**
         * Starts the update timer if not already running.
         * Prevents duplicate timers and ensures single source of truth.
         */
        _startTimer() {
            if (this._timerId) return;

            this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, UPDATE_INTERVAL_MS, () => {
                this._tick();
                return GLib.SOURCE_CONTINUE;
            });
        }

        /**
         * Stops the update timer if running.
         */
        _stopTimer() {
            if (this._timerId) {
                GLib.source_remove(this._timerId);
                this._timerId = 0;
            }
        }

        /**
         * Enables manager, listeners, and the main timer.
         */
        enable() {
            this._cancellable = new Gio.Cancellable();
            this._settings.connectObject('changed', this._onSettingsChanged.bind(this), this);

            // Monitor system scale changes
            let themeContext = St.ThemeContext.get_for_stage(global.stage);
            if (themeContext) {
                themeContext.connectObject('notify::scale-factor',
                    () => this._updateScale(), this);
            }

            // Re-stack window-attached actors synchronously whenever Mutter restacks
            // window_group (e.g. when a context menu / popup opens or closes), and
            // invalidate dock/panel cache whenever workareas or fullscreen state change.
            global.display.connectObject(
                'restacked', () => this._restackWindowGroupActors(),
                'workareas-changed', () => { this._dockCacheDirty = true; },
                'in-fullscreen-changed', () => { this._dockCacheDirty = true; },
                this
            );

            // Invalidate dock/panel cache when external chrome actors are added/removed
            // (e.g. Dash to Dock, Dash to Panel, Window List enabled/disabled at runtime).
            Main.layoutManager.uiGroup.connectObject(
                'child-added', (_container, child) => {
                    if (!child?._gnomeletsOwned) this._dockCacheDirty = true;
                },
                'child-removed', (_container, child) => {
                    if (!child?._gnomeletsOwned) this._dockCacheDirty = true;
                },
                this
            );
            Main.layoutManager.connectObject(
                'monitors-changed', () => { this._dockCacheDirty = true; },
                this
            );
            Main.overview.connectObject(
                'hidden', () => { this._dockCacheDirty = true; },
                this
            );

            this._snowManager = new SnowManager(this._settings);
            this._christmasProps = new ChristmasPropsManager(this._settings);
            this._christmasProps.enable();

            // Async load: Start loading state asynchronously.
            // The gnomelets will spawn in the callback.
            this._loadStateAsync();

            this._syncTimerState();
        }

        _onSettingsChanged(settings, key) {
            if (key === 'gnomelet-count') this._updateCount();
            else if (key === 'gnomelet-scale') this._updateScale();
            else if (key === 'scaling-filter') this._updateScalingFilter();
            else if (key === 'gnomelet-type') {
                if (this._settings.get_string('gnomelet-spawn-mode') === 'random') {
                    // Trigger async load and reset
                    this._loadResourcesAndSpawn(true);
                }
                if (this._christmasProps) this._christmasProps.syncState();
            } else if (key === 'gnomelet-spawn-mode') {
                this._loadResourcesAndSpawn(true);
                if (this._christmasProps) this._christmasProps.syncState();
            } else if (key === 'gnomelet-character-counts') {
                if (this._settings.get_string('gnomelet-spawn-mode') === 'per-character') {
                    this._loadResourcesAndSpawn(false, true);
                }
                if (this._christmasProps) this._christmasProps.syncState();
            } else if (key === 'gnomelet-spawn-rules') {
                if (this._settings.get_string('gnomelet-spawn-mode') === 'random') {
                    this._syncRandomModeRules();
                }
            } else if (key === 'reset-trigger') {
                this._hardReset();
            } else if (key === 'is-enabled') {
                this._updateEnabledState();
            } else if (key === 'allow-interaction') {
                this._updateInteractions();
            } else if (key === 'jump-power') {
                this._updateJumpPower();
            } else if (key === 'snow-enabled' || key === 'snow-intensity' ||
                       key === 'snow-accumulate' || key === 'snow-max-height') {
                if (this._snowManager) {
                    this._snowManager.syncSettings();
                    this._syncTimerState();
                }
            } else if (key === 'santa-christmas-behavior' || key === 'christmas-tree-count') {
                this._santaBehaviorEnabled = this._settings.get_boolean('santa-christmas-behavior');
                if (this._christmasProps) this._christmasProps.syncState();
            } else if (key === 'floor-z-order') {
                this._floorMode = this._settings.get_string('floor-z-order');
            } else if (key === 'dock-panel-support') {
                this._dockPanelSupport = this._settings.get_boolean('dock-panel-support');
                this._dockCacheDirty = true;
            }
        }

        /**
         * Disables everything and saves current state.
         */
        disable() {
            // Cancel any pending async load
            if (this._cancellable) {
                this._cancellable.cancel();
                this._cancellable = null;
            }

            let themeContext = St.ThemeContext.get_for_stage(global.stage);
            if (themeContext) {
                themeContext.disconnectObject(this);
            }

            global.display.disconnectObject(this);
            Main.layoutManager.uiGroup.disconnectObject(this);
            Main.layoutManager.disconnectObject(this);
            Main.overview.disconnectObject(this);

            this._saveState();
            this._stopTimer();

            this._settings.disconnectObject(this);
            this._destroyGnomelets();
            if (this._christmasProps) {
                this._christmasProps.destroy();
                this._christmasProps = null;
            }
            if (this._snowManager) {
                this._snowManager.destroy();
                this._snowManager = null;
            }
            this._resources = {};
            this._loadingTypes.clear();
            this._failedTypes.clear();
            this._windows = [];
            this._cachedDocks = [];
            this._floorYByMonitor.clear();
            this._pendingState = null;
            this._settings = null;
        }

        /**
         * Loads saved state from JSON cache file asynchronously.
         * When done, it triggers resource loading, then spawning.
         */
        _loadStateAsync() {
            let file = Gio.File.new_for_path(this._cacheFile);

            file.load_contents_async(this._cancellable, (obj, res) => {
                let savedState = null;
                try {
                    let [success, contents, etag] = obj.load_contents_finish(res);
                    if (success) {
                        let decoder = new TextDecoder('utf-8');
                        savedState = JSON.parse(decoder.decode(contents));
                    }
                } catch (e) {
                    // Ignore cancellation errors or missing files
                    if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                }

                this._pendingState = savedState;
                this._loadResourcesAndSpawn(false);
            });
        }

        /**
         * Saves the state of all characters to file.
         */
        _saveState() {
            try {
                let data = this._gnomelets.map(p => p.serialize());
                // NOTE: Using synchronous write on disable is generally accepted 
                // because we need to ensure state is saved before the extension object dies.
                GLib.file_set_contents(this._cacheFile, JSON.stringify(data));
            } catch (e) { }
        }

        _updateScale() {
            for (let p of this._gnomelets) {
                p.updateScale();
            }
            if (this._christmasProps) {
                this._christmasProps.updateScale();
            }
        }

        _updateScalingFilter() {
            for (let p of this._gnomelets) {
                p.updateScalingFilter();
            }
            if (this._christmasProps) {
                this._christmasProps.updateScalingFilter();
            }
        }

        _updateJumpPower() {
            for (let p of this._gnomelets) {
                p.updateJumpPower();
            }
        }

        _hardReset(allowReload = true) {
            this._destroyGnomelets();
            try {
                let f = Gio.File.new_for_path(this._cacheFile);
                f.delete_async(GLib.PRIORITY_DEFAULT, this._cancellable, (file, res) => {
                    try {
                        file.delete_finish(res);
                    } catch (_e) {
                        // Ignore missing file or cancellation
                    }
                });
            } catch (_e) { }
            this._spawnGnomelets(null, allowReload);
            if (this._christmasProps) this._christmasProps.reset();
            if (this._snowManager) this._snowManager.clearAccumulation();
        }

        _packResource(typeName, res) {
            return {
                type: typeName,
                frames: res.frames,
                animations: res.animations,
                animConfig: res.animConfig,
                canClimb: res.canClimb,
                w: res.w,
                h: res.h,
            };
        }

        /**
         * Picks a resource either by exact `typeName`, or in Random mode honoring
         * per-type maxCount limits, spawnRate weights ('low'/'medium'/'high'/'always'),
         * and priority levels (1 = highest .. 5 = lowest).
         */
        _pickResource(typeName = null, excludeGnomelet = null, countOverrides = null) {
            if (typeName) {
                const res = this._resources[typeName];
                if (!res) return null;
                return this._packResource(typeName, res);
            }

            // Random from selected
            let selectedTypes = this._settings.get_strv('gnomelet-type');
            if (!selectedTypes || selectedTypes.length === 0) selectedTypes = ['Santa'];
            // Filter those that are actually loaded
            let valid = selectedTypes.filter(t => this._resources[t]);

            // If none of selected are loaded just return null.
            if (valid.length === 0) return null;

            const counts = countOverrides || this._getActiveTypeCounts(excludeGnomelet);
            const rulesMap = this._getSpawnRules();

            // Enforce per-type maxCount (0 = unlimited)
            const eligible = [];
            for (const t of valid) {
                const rule = this._getRuleForType(t, rulesMap);
                const cur = counts.get(t) || 0;
                if (rule.maxCount === 0 || cur < rule.maxCount) {
                    eligible.push({ type: t, rule, cur });
                }
            }
            if (eligible.length === 0) return null;

            // Phase 1: Guaranteed 'always' types below their target (maxCount, or 1 if unlimited),
            // claimed in strict priority order (1 -> 5).
            const alwaysPending = eligible.filter(e => {
                if (e.rule.spawnRate !== 'always') return false;
                const target = e.rule.maxCount > 0 ? e.rule.maxCount : 1;
                return e.cur < target;
            });
            if (alwaysPending.length > 0) {
                let bestPrio = 5;
                for (const e of alwaysPending) {
                    if (e.rule.priority < bestPrio) bestPrio = e.rule.priority;
                }
                const topTier = alwaysPending.filter(e => e.rule.priority === bestPrio);
                const chosen = topTier[Math.floor(Math.random() * topTier.length)];
                const res = this._resources[chosen.type];
                return this._packResource(chosen.type, res);
            }

            // Phase 2: Weighted draw combining spawnRate and priority multiplier
            let totalWeight = 0;
            const weighted = eligible.map(e => {
                const rateW = SPAWN_RATE_WEIGHTS[e.rule.spawnRate] ?? 3;
                const prioW = PRIORITY_WEIGHTS[e.rule.priority] ?? 4;
                const w = rateW * prioW;
                totalWeight += w;
                return { type: e.type, w };
            });

            let roll = Math.random() * totalWeight;
            let chosenType = weighted[weighted.length - 1].type;
            for (const item of weighted) {
                roll -= item.w;
                if (roll <= 0) {
                    chosenType = item.type;
                    break;
                }
            }

            const res = this._resources[chosenType];
            return this._packResource(chosenType, res);
        }

        /**
         * Live-applies updated per-type spawn rules in Random mode:
         * trims any type exceeding its new maxCount, allows higher-priority 'always'
         * types to displace lower-priority gnomelets when at capacity, and fills open slots.
         */
        _syncRandomModeRules() {
            if (this._isPaused) return;
            if (!this._cancellable || this._cancellable.is_cancelled()) return;
            if (this._settings.get_string('gnomelet-spawn-mode') !== 'random') return;

            const rulesMap = this._getSpawnRules();
            const currentByType = new Map();
            for (const p of this._gnomelets) {
                if (!currentByType.has(p._typeName)) currentByType.set(p._typeName, []);
                currentByType.get(p._typeName).push(p);
            }

            // 1. Trim any type currently exceeding its maxCount
            const toRemove = new Set();
            for (const [type, list] of currentByType.entries()) {
                const rule = this._getRuleForType(type, rulesMap);
                if (rule.maxCount > 0 && list.length > rule.maxCount) {
                    const excess = list.length - rule.maxCount;
                    for (let i = 0; i < excess; i++) {
                        const victim = list.pop();
                        victim.destroy();
                        toRemove.add(victim);
                    }
                }
            }
            if (toRemove.size > 0) {
                this._gnomelets = this._gnomelets.filter(p => !toRemove.has(p));
            }

            // 2. If overall cap is full, let higher-priority pending 'always' types displace strictly lower-priority ones
            const cap = this._settings.get_int('gnomelet-count');
            let selectedTypes = this._settings.get_strv('gnomelet-type');
            if (!selectedTypes || selectedTypes.length === 0) selectedTypes = ['Santa'];
            const validSelected = selectedTypes.filter(t => this._resources[t]);
            const counts = this._getActiveTypeCounts();

            const pendingAlways = [];
            for (const t of validSelected) {
                const r = this._getRuleForType(t, rulesMap);
                if (r.spawnRate !== 'always') continue;
                const target = r.maxCount > 0 ? r.maxCount : 1;
                const missing = target - (counts.get(t) || 0);
                for (let k = 0; k < missing; k++) {
                    pendingAlways.push({ type: t, priority: r.priority });
                }
            }
            pendingAlways.sort((a, b) => a.priority - b.priority);

            for (const needed of pendingAlways) {
                if (this._gnomelets.length < cap) break;
                // Find a strictly lower-priority (larger priority number) gnomelet to displace
                let victimIdx = -1;
                let worstPrio = needed.priority;
                for (let i = this._gnomelets.length - 1; i >= 0; i--) {
                    const g = this._gnomelets[i];
                    const r = this._getRuleForType(g._typeName, rulesMap);
                    if (r.priority > worstPrio) {
                        worstPrio = r.priority;
                        victimIdx = i;
                    }
                }
                if (victimIdx !== -1) {
                    const [victim] = this._gnomelets.splice(victimIdx, 1);
                    victim.destroy();
                } else {
                    break;
                }
            }

            // 3. Fill any open slots up to overall cap respecting all rules
            this._updateCount();
        }

        /**
         * Adds or removes characters based on settings count (random mode).
         */
        _updateCount() {
            if (this._isPaused) return;
            if (this._settings.get_string('gnomelet-spawn-mode') === 'per-character') {
                this._syncPerCharacterGnomelets();
                return;
            }
            let count = this._settings.get_int('gnomelet-count');
            let current = this._gnomelets.length;

            if (count > current) {
                const provider = (t, exclude = null) => this._pickResource(t, exclude);
                for (let i = 0; i < (count - current); i++) {
                    let res = this._pickResource();
                    if (!res) break;
                    this._gnomelets.push(new Gnomelet(res.type, res.frames, res.w, res.h, this._settings, provider, res));
                }
            } else if (count < current) {
                // Remove lowest-priority / non-'always' gnomelets first so high-priority types stay on screen
                const rulesMap = this._getSpawnRules();
                const toDrop = current - count;
                for (let i = 0; i < toDrop; i++) {
                    if (this._gnomelets.length === 0) break;
                    let victimIdx = this._gnomelets.length - 1;
                    let bestScore = -1;
                    for (let j = this._gnomelets.length - 1; j >= 0; j--) {
                        const r = this._getRuleForType(this._gnomelets[j]._typeName, rulesMap);
                        // Higher score = remove first (lower priority number = higher priority -> smaller score)
                        const score = r.priority * 10 + (r.spawnRate === 'always' ? 0 : 5);
                        if (score > bestScore) {
                            bestScore = score;
                            victimIdx = j;
                        }
                    }
                    const [victim] = this._gnomelets.splice(victimIdx, 1);
                    victim.destroy();
                }
            }
        }

        /**
         * Live-diffs active gnomelets to match exact per-character counts without
         * disturbing untouched characters.
         */
        _syncPerCharacterGnomelets() {
            if (this._isPaused) return;
            if (!this._cancellable || this._cancellable.is_cancelled()) return;

            const desiredCounts = this._getPerCharacterCounts();
            const currentByType = new Map();
            for (const p of this._gnomelets) {
                if (!currentByType.has(p._typeName)) currentByType.set(p._typeName, []);
                currentByType.get(p._typeName).push(p);
            }

            // 1. Remove excess gnomelets (including types no longer desired)
            const toRemove = new Set();
            for (const [type, list] of currentByType.entries()) {
                const desired = Math.max(0, desiredCounts[type] || 0);
                if (list.length > desired) {
                    const excess = list.length - desired;
                    for (let i = 0; i < excess; i++) {
                        const victim = list.pop();
                        victim.destroy();
                        toRemove.add(victim);
                    }
                }
            }
            if (toRemove.size > 0) {
                this._gnomelets = this._gnomelets.filter(p => !toRemove.has(p));
            }

            // 2. Spawn missing gnomelets for each desired type
            const provider = (t, exclude = null) => this._pickResource(t, exclude);
            for (const [type, desiredRaw] of Object.entries(desiredCounts)) {
                const desired = Math.max(0, Math.min(20, desiredRaw || 0));
                const existingCount = (currentByType.get(type) || []).length;
                if (desired > existingCount) {
                    const res = this._pickResource(type);
                    if (!res) continue;
                    for (let i = 0; i < (desired - existingCount); i++) {
                        this._gnomelets.push(
                            new Gnomelet(res.type, res.frames, res.w, res.h, this._settings, provider, res)
                        );
                    }
                }
            }
        }

        _spawnGnomelets(savedState, allowReload = true) {
            if (this._isPaused) return;
            if (!this._cancellable || this._cancellable.is_cancelled()) return;

            const mode = this._settings.get_string('gnomelet-spawn-mode');
            const stateToUse = savedState || this._pendingState;
            this._pendingState = null;

            const provider = (t, exclude = null) => this._pickResource(t, exclude);

            if (mode === 'per-character') {
                const desiredCounts = this._getPerCharacterCounts();
                const desiredTypes = [];
                for (const [type, rawCount] of Object.entries(desiredCounts)) {
                    const c = Math.max(0, Math.min(20, rawCount || 0));
                    for (let i = 0; i < c; i++) desiredTypes.push(type);
                }

                if (this._gnomelets.length > 0) this._destroyGnomelets();
                if (desiredTypes.length === 0) return;

                // Only trigger async load for types not yet loaded AND not known-missing
                const needsLoad = allowReload &&
                    desiredTypes.some(t => !this._resources[t] && !this._failedTypes.has(t));
                if (needsLoad) {
                    this._pendingState = stateToUse;
                    this._loadResourcesAndSpawn(false);
                    return;
                }

                // Match saved states by character type so positions persist cleanly
                const savedPool = new Map();
                if (Array.isArray(stateToUse)) {
                    for (const entry of stateToUse) {
                        if (!entry || !entry.type) continue;
                        if (!savedPool.has(entry.type)) savedPool.set(entry.type, []);
                        savedPool.get(entry.type).push(entry);
                    }
                }

                for (const type of desiredTypes) {
                    const instanceRes = this._pickResource(type);
                    if (!instanceRes) continue;
                    const p = new Gnomelet(instanceRes.type, instanceRes.frames, instanceRes.w, instanceRes.h, this._settings, provider, instanceRes);
                    const savedList = savedPool.get(type);
                    if (savedList && savedList.length > 0) {
                        p.deserialize(savedList.shift());
                    }
                    this._gnomelets.push(p);
                }
                return;
            }

            let count = this._settings.get_int('gnomelet-count');

            // Ensure we have at least one resource loaded
            let selectedTypes = this._settings.get_strv('gnomelet-type');
            if (!selectedTypes || selectedTypes.length === 0) selectedTypes = ['Santa'];
            const validSelected = selectedTypes.filter(t => this._resources[t]);
            if (validSelected.length === 0) {
                if (allowReload) {
                    this._pendingState = stateToUse;
                    this._loadResourcesAndSpawn(false);
                }
                return;
            }

            if (this._gnomelets.length > 0) this._destroyGnomelets();

            const rulesMap = this._getSpawnRules();
            const validSet = new Set(validSelected);
            const spawnedCounts = new Map();

            // Reserve saved entries by type so restored positions still honor maxCount and 'always' priority
            const savedPool = new Map();
            if (Array.isArray(stateToUse)) {
                for (const entry of stateToUse) {
                    if (!entry || !entry.type || !validSet.has(entry.type)) continue;
                    if (!savedPool.has(entry.type)) savedPool.set(entry.type, []);
                    savedPool.get(entry.type).push(entry);
                }
            }

            for (let i = 0; i < count; i++) {
                // First, let _pickResource guarantee any pending 'always' types by priority
                let instanceRes = null;
                let matchedSaved = null;

                // Check if any 'always' type is still pending before reusing a non-'always' saved slot
                const hasPendingAlways = validSelected.some(t => {
                    const r = this._getRuleForType(t, rulesMap);
                    if (r.spawnRate !== 'always') return false;
                    const target = r.maxCount > 0 ? r.maxCount : 1;
                    return (spawnedCounts.get(t) || 0) < target;
                });

                if (!hasPendingAlways && stateToUse && stateToUse[i] && stateToUse[i].type && validSet.has(stateToUse[i].type)) {
                    const st = stateToUse[i].type;
                    const r = this._getRuleForType(st, rulesMap);
                    const cur = spawnedCounts.get(st) || 0;
                    if (r.maxCount === 0 || cur < r.maxCount) {
                        instanceRes = this._pickResource(st);
                        matchedSaved = stateToUse[i];
                    }
                }

                if (!instanceRes) {
                    instanceRes = this._pickResource(null, null, spawnedCounts);
                    if (instanceRes) {
                        const list = savedPool.get(instanceRes.type);
                        if (list && list.length > 0) {
                            matchedSaved = list.shift();
                        }
                    }
                }

                if (!instanceRes) break;

                spawnedCounts.set(instanceRes.type, (spawnedCounts.get(instanceRes.type) || 0) + 1);
                let p = new Gnomelet(instanceRes.type, instanceRes.frames, instanceRes.w, instanceRes.h, this._settings, provider, instanceRes);
                if (matchedSaved) p.deserialize(matchedSaved);
                this._gnomelets.push(p);
            }
        }

        _destroyGnomelets() {
            for (let p of this._gnomelets) p.destroy();
            this._gnomelets = [];
        }

        /**
         * Rebuilds the cached list of dock/panel actors and per-monitor effective floor Y.
         * Triggered only on shell layout events (uiGroup child-added/removed, workareas-changed,
         * monitors-changed, in-fullscreen-changed, overview hidden, or setting change).
         */
        _refreshDockAndFloorCache() {
            this._dockCacheDirty = false;
            this._cachedDocks = [];
            this._floorYByMonitor.clear();

            const monitors = Main.layoutManager.monitors || [];
            for (let i = 0; i < monitors.length; i++) {
                this._floorYByMonitor.set(i, monitors[i].y + monitors[i].height);
            }

            if (!this._dockPanelSupport) return;

            const uiGroup = Main.layoutManager.uiGroup;
            if (!uiGroup) return;

            const uiChildren = uiGroup.get_children();
            const bottomPanelCandidates = [];

            for (const child of uiChildren) {
                if (!child || child._gnomeletsOwned) continue;
                if (child === Main.layoutManager.panelBox) continue;

                // --- 1. Dash to Dock (Ubuntu Dock) ---
                if (child.constructor?.name === 'DashToDock') {
                    this._cachedDocks.push({ kind: 'dash-to-dock', container: child });
                    continue;
                }

                // --- 2. Dash to Panel ---
                const panelBox = child.first_child;
                const panelActor = panelBox?.first_child;
                if (panelActor?.style_class?.startsWith('dashtopanelPanel')) {
                    this._cachedDocks.push({ kind: 'dash-to-panel', container: child });
                    continue;
                }

                // --- 3. Candidate full-width bottom panels (e.g. built-in Window List) ---
                if (child.visible) {
                    bottomPanelCandidates.push(child);
                }
            }

            if (bottomPanelCandidates.length === 0) return;

            const workspace = global.workspace_manager?.get_active_workspace?.();
            if (!workspace) return;

            for (let i = 0; i < monitors.length; i++) {
                const m = monitors[i];
                if (m.inFullscreen) continue;

                const monitorBottom = m.y + m.height;
                const workArea = workspace.get_work_area_for_monitor(i);
                if (!workArea) continue;

                const workAreaBottom = workArea.y + workArea.height;
                if (workAreaBottom >= monitorBottom - 1 || workAreaBottom <= m.y) {
                    continue;
                }

                // Only raise the monitor's floorY when an actual visible full-width bottom panel
                // (not Dash to Dock / Dash to Panel) occupies the reserved bottom strut.
                for (const panel of bottomPanelCandidates) {
                    const [px, py] = panel.get_transformed_position();
                    const [pw, ph] = panel.get_transformed_size();
                    if (pw <= 0 || ph <= 0) continue;

                    const spansMonitorX = px <= m.x + 4 && (px + pw) >= (m.x + m.width - 4);
                    const sitsAtBottom = (py + ph) >= (monitorBottom - 4) &&
                        py <= (workAreaBottom + 4) &&
                        py > m.y;

                    if (spansMonitorX && sitsAtBottom) {
                        const isWindowList = panel.constructor?.name === 'WindowList';
                        const effectiveFloorY = isWindowList
                            ? Math.floor(py)
                            : Math.min(Math.floor(py), workAreaBottom);
                        if (effectiveFloorY > m.y && effectiveFloorY < this._floorYByMonitor.get(i)) {
                            this._floorYByMonitor.set(i, effectiveFloorY);
                        }
                        break;
                    }
                }
            }
        }

        /**
         * Reads live geometry only from the cached dock actors (supporting intellihide animations
         * without scanning uiGroup every tick) and returns the cached per-monitor floor map.
         */
        _collectDocksAndFloors(allowDock) {
            if (this._dockCacheDirty) {
                this._refreshDockAndFloorCache();
            }

            if (!this._dockPanelSupport || this._cachedDocks.length === 0) {
                return {
                    dockContainer: null,
                    dockWindows: [],
                    floorYByMonitor: this._floorYByMonitor,
                };
            }

            const uiGroup = Main.layoutManager.uiGroup;
            let dockContainer = null;
            const dockWindows = [];

            for (const entry of this._cachedDocks) {
                const child = entry.container;
                if (!child || child.get_parent() !== uiGroup) {
                    this._dockCacheDirty = true;
                    continue;
                }
                if (!child.visible && !child.mapped) continue;

                // --- 1. Dash to Dock Support ---
                if (entry.kind === 'dash-to-dock') {
                    if (!dockContainer) dockContainer = child;
                    if (allowDock) {
                        // DashSlideContainer is the main non-transparent container for the dock
                        const slider = child.last_child;
                        if (slider?.constructor?.name === 'DashSlideContainer' && slider.visible) {
                            const [x, y] = slider.get_transformed_position();
                            const [w, h] = slider.get_transformed_size();
                            const fw = Math.floor(w);
                            const fh = Math.floor(h);
                            if (fw > 0 && fh > 0) {
                                const rect = {
                                    x: Math.floor(x),
                                    y: Math.floor(y),
                                    width: fw,
                                    height: fh,
                                };
                                const dockSide = slider.side ?? null;
                                dockWindows.push({ rect, actor: slider, dockContainer: child, isDock: true, dockSide });
                            }
                        }
                    }
                    continue;
                }

                // --- 2. Dash to Panel Support ---
                if (entry.kind === 'dash-to-panel') {
                    const panelBox = child.first_child;
                    const panelActor = panelBox?.first_child;
                    if (!panelActor?.style_class?.startsWith('dashtopanelPanel')) {
                        this._dockCacheDirty = true;
                        continue;
                    }

                    if (!dockContainer) dockContainer = child; // The container in uiGroup is the reference for Z-Order
                    if (allowDock && panelBox.visible && panelActor.visible) {
                        const [x, y] = panelActor.get_transformed_position();
                        const [w, h] = panelActor.get_transformed_size();

                        // Intersect with clipContainer bounds so intellihide translations on
                        // top/bottom/left/right panels never bleed across adjacent monitors.
                        const [cx, cy] = child.get_transformed_position();
                        const [cw, ch] = panelBox.get_transformed_size();
                        let x1 = x;
                        let y1 = y;
                        let x2 = x + w;
                        let y2 = y + h;
                        if (cw > 0 && ch > 0) {
                            x1 = Math.max(x1, cx);
                            y1 = Math.max(y1, cy);
                            x2 = Math.min(x2, cx + cw);
                            y2 = Math.min(y2, cy + ch);
                        }

                        const fw = Math.floor(x2 - x1);
                        const fh = Math.floor(y2 - y1);
                        if (fw > 0 && fh > 0) {
                            const rect = {
                                x: Math.floor(x1),
                                y: Math.floor(y1),
                                width: fw,
                                height: fh,
                            };
                            let dockSide = panelActor.geom?.position ?? null;
                            if (dockSide === null && panelActor.panel?.has_style_class_name) {
                                if (panelActor.panel.has_style_class_name('dashtopanelBottom')) dockSide = St.Side.BOTTOM;
                                else if (panelActor.panel.has_style_class_name('dashtopanelTop')) dockSide = St.Side.TOP;
                                else if (panelActor.panel.has_style_class_name('dashtopanelLeft')) dockSide = St.Side.LEFT;
                                else if (panelActor.panel.has_style_class_name('dashtopanelRight')) dockSide = St.Side.RIGHT;
                            }
                            dockWindows.push({ rect, actor: panelActor, dockContainer: child, isDock: true, dockSide });
                        }
                    }
                }
            }

            return { dockContainer, dockWindows, floorYByMonitor: this._floorYByMonitor };
        }

        /**
         * Tick function executed every loop to gather windows and update character states.
         */
        _tick() {
            try {
                // Skip heavy desktop updates while Overview or Lock Screen is active
                if (Main.overview.visible || Main.sessionMode.isLocked) {
                    if (this._snowManager && this._snowManager.enabled) {
                        this._snowManager.update(this._windows, false, null);
                    }
                    return;
                }

                this._windows = [];
                let actors = global.window_group.get_children();
                let focusWindow = resolveEffectiveFocusWindow(global.display.focus_window, actors);
                let floorMode = this._floorMode;

                // Helper to identify non-surface / invisible desktop overlay windows (e.g. DING / gtk4-ding)
                const isExcludedOverlayWindow = (w) => {
                    if (!w) return true;
                    if (typeof w.is_override_redirect === 'function' && w.is_override_redirect()) {
                        return true;
                    }

                    // Exclude legacy rastersoft DING
                    const objPath = w.gtk_application_object_path || '';
                    if (objPath === '/com/rastersoft/ding') {
                        return true;
                    }

                    const winType = w.get_window_type();
                    // Allow normal windows, dialogs, utilities, and small desktop widgets,
                    // but exclude docks, menus, tooltips, notifications, splashscreens, etc.
                    const allowedTypes = [
                        Meta.WindowType.NORMAL,
                        Meta.WindowType.DIALOG,
                        Meta.WindowType.MODAL_DIALOG,
                        Meta.WindowType.UTILITY,
                        Meta.WindowType.DESKTOP,
                    ];
                    if (!allowedTypes.includes(winType)) {
                        return true;
                    }

                    // Exclude full-monitor desktop icon canvas (e.g. gtk4-ding 'com.desktop.ding'
                    // or any Meta.WindowType.DESKTOP spanning the monitor workarea), while still
                    // allowing compact desktop widgets!
                    const appId = (typeof w.get_gtk_application_id === 'function')
                        ? (w.get_gtk_application_id() || '')
                        : '';
                    const isDesktopCanvasCandidate = (winType === Meta.WindowType.DESKTOP) ||
                        (appId === 'com.desktop.ding') ||
                        (objPath === '/com/desktop/ding');

                    if (isDesktopCanvasCandidate) {
                        const r = w.get_frame_rect();
                        const monIdx = w.get_monitor();
                        const mon = (monIdx >= 0 && Main.layoutManager.monitors[monIdx])
                            ? Main.layoutManager.monitors[monIdx]
                            : Main.layoutManager.primaryMonitor;
                        if (mon && r.width >= mon.width * 0.80 && r.height >= mon.height * 0.75) {
                            return true;
                        }
                    }

                    return false;
                };

                // Helper to check maximization
                const isMax = (w) => {
                    if (!w || w.minimized || w.get_window_type() !== Meta.WindowType.NORMAL) {
                        return false;
                    }

                    if (isExcludedOverlayWindow(w)) {
                        return false;
                    }

                    return isWindowMaximized(w);
                };

                // 1. Gather Key Indices
                let focusedIndex = -1;
                let maximizedIndices = [];

                for (let i = 0; i < actors.length; i++) {
                    let actor = actors[i];
                    if (!actor.visible || !actor.meta_window || isWindowActorDestroyed(actor)) continue;

                    if (actor.meta_window === focusWindow) {
                        focusedIndex = i;
                    }
                    if (isMax(actor.meta_window)) {
                        maximizedIndices.push(i);
                    }
                }

                // 2. Determine Filter Bounds & Background Mode
                // We want to accept windows with index I where: minIndex < I < maxIndex
                let minIndex = -1;
                let maxIndex = actors.length;
                let forceBackground = false;

                let focusedIsMaximized = (focusedIndex !== -1) && isMax(actors[focusedIndex].meta_window);

                if (floorMode === 'partial') {
                    if (focusedIsMaximized) {
                        // PARTIAL (Maximized Focus):
                        // Range: (Previous Max) < I < (Focused Max)
                        // If no previous max, minIndex = -1.
                        forceBackground = true;
                        maxIndex = focusedIndex;

                        // Find closest max index smaller than focusedIndex
                        let prevMax = -1;
                        for (let idx of maximizedIndices) {
                            if (idx < focusedIndex) prevMax = idx;
                            else break; // maximizingIndices is sorted ascending because we pushed in loop I=0..N
                        }
                        minIndex = prevMax;

                    } else {
                        // PARTIAL (Unmaximized Focus) -> Acts like ALLOW
                        forceBackground = false;
                        if (maximizedIndices.length > 0) {
                            // Occlusion: Ignore windows below the TOPMOST maximized window
                            minIndex = maximizedIndices[maximizedIndices.length - 1];
                        }
                    }
                } else if (floorMode === 'disallow') {
                    // DISALLOW:
                    // Range: I < (Bottommost Max)
                    if (maximizedIndices.length > 0) {
                        forceBackground = true;
                        maxIndex = maximizedIndices[0]; // First one found is bottommost
                    } else {
                        forceBackground = false; // No maximized windows, behave normally
                    }

                } else {
                    // ALLOW:
                    // Range: I > (Topmost Max) (Occlusion logic)
                    forceBackground = false;
                    if (maximizedIndices.length > 0) {
                        minIndex = maximizedIndices[maximizedIndices.length - 1];
                    }
                }

                // 3. Collect Valid Windows
                for (let i = 0; i < actors.length; i++) {
                    // Strict bounds check
                    if (i <= minIndex || i >= maxIndex) continue;

                    let actor = actors[i];
                    if (!actor.visible || !actor.meta_window || isWindowActorDestroyed(actor)) continue;

                    // Exclude invisible desktop overlays (DING / gtk4-ding canvas) and non-surface windows
                    if (isExcludedOverlayWindow(actor.meta_window)) continue;

                    if (actor.meta_window.minimized || isMax(actor.meta_window)) continue;

                    let rect = actor.meta_window.get_frame_rect();
                    this._windows.push({ rect, actor, metaWindow: actor.meta_window });
                }

                // 4. Collect Cached Docks & Effective Bottom-Panel Floors
                let allowDock = true;
                let hasMaximized = maximizedIndices.length > 0;

                if (hasMaximized) {
                    if (floorMode === 'disallow') {
                        allowDock = false;
                    } else if (floorMode === 'partial') {
                        // Only allow if focused window exists and is NOT maximized
                        let focusedUnique = (focusedIndex !== -1);
                        if (!focusedUnique || focusedIsMaximized) {
                            allowDock = false;
                        }
                    }
                }

                let { dockContainer, dockWindows, floorYByMonitor } = this._collectDocksAndFloors(allowDock);
                if (dockWindows.length > 0) {
                    this._windows.push(...dockWindows);
                }

                if (!this._isPaused) {
                    if (this._christmasProps) {
                        this._christmasProps.update(this._windows, forceBackground, dockContainer, floorYByMonitor);
                    }

                    const activeTrees = this._christmasProps ? this._christmasProps.getActiveTargetTrees() : [];
                    const targetClaims = new Map();
                    for (let p of this._gnomelets) {
                        const target = p._santaAI?.targetTree;
                        if (target) {
                            targetClaims.set(target, (targetClaims.get(target) || 0) + 1);
                        }
                    }

                    const christmasContext = {
                        enabled: this._santaBehaviorEnabled,
                        trees: activeTrees,
                        targetClaims,
                        landingVersion: this._christmasProps ? this._christmasProps.landingVersion : 0,
                    };

                    for (let p of this._gnomelets) {
                        p.update(this._windows, forceBackground, dockContainer, christmasContext, floorYByMonitor);
                    }
                }

                if (this._snowManager && this._snowManager.enabled) {
                    // Track monitors whose topmost visible normal window is maximized
                    const maximizedMonitors = new Set();
                    const seenMonitors = new Set();
                    for (let i = actors.length - 1; i >= 0; i--) {
                        const a = actors[i];
                        const w = a.meta_window;
                        if (!a.visible || isWindowActorDestroyed(a) || !w || w.minimized || isExcludedOverlayWindow(w)) continue;
                        if (w.get_window_type() !== Meta.WindowType.NORMAL) continue;
                        const mIdx = w.get_monitor();
                        if (mIdx < 0 || seenMonitors.has(mIdx)) continue;
                        seenMonitors.add(mIdx);
                        if (isMax(w)) {
                            maximizedMonitors.add(mIdx);
                        }
                    }
                    if (focusedIsMaximized && focusWindow) {
                        const fm = focusWindow.get_monitor();
                        if (fm >= 0) maximizedMonitors.add(fm);
                    }
                    this._snowManager.update(this._windows, forceBackground, dockContainer, maximizedMonitors, floorYByMonitor);
                }

                // Enforce exact per-window stacking order: window -> snowCap -> trees -> gifts -> gnomelets
                this._restackWindowGroupActors();
            } catch (e) {
                console.error(e);
            }
        }

        /**
         * Synchronizes the Z-order of all extension actors inside global.window_group
         * directly above their respective MetaWindowActor in the exact order:
         *   windowActor -> snowCap -> trees -> gifts -> gnomelets
         *
         * Mutter's sync_actor_stacking() lowers every MetaWindowActor to the bottom of
         * window_group whenever any window or popup (e.g. a context menu) is restacked,
         * stranding non-window actors at the very top of window_group. Running this on
         * global.display::restacked restores proper occlusion before the next frame paints.
         */
        _restackWindowGroupActors() {
            const wg = global.window_group;
            if (!wg) return;

            const topSiblingByWindow = new Map();

            const stackAbove = (actor, windowActor) => {
                if (!actor || !windowActor) return;
                if (actor.get_parent() !== wg || windowActor.get_parent() !== wg) return;

                const anchor = topSiblingByWindow.get(windowActor) || windowActor;
                setChildAboveSiblingSafe(wg, actor, anchor);
                topSiblingByWindow.set(windowActor, actor);
            };

            // 1. Window snow caps (lowest above window)
            if (this._snowManager && this._snowManager.enabled) {
                for (const cap of this._snowManager.getWindowCaps()) {
                    if (cap.isDock || cap.isFloor || !cap.actor) continue;
                    if (cap.windowActor && !isWindowActorDestroyed(cap.windowActor) &&
                        cap.windowActor.get_parent() === wg) {
                        stackAbove(cap.actor, cap.windowActor);
                    } else if (cap.actor.get_parent() === wg && cap.actor.visible) {
                        // Hide orphaned or closing snow cap immediately
                        cap.actor.visible = false;
                    }
                }
            }

            // 2. Christmas trees and their gifts
            if (this._christmasProps) {
                for (const tree of this._christmasProps.getTrees()) {
                    const winActor = tree.anchorWindowActor;
                    if (!winActor || !tree.actor) continue;
                    stackAbove(tree.actor, winActor);
                    for (const gift of tree.gifts) {
                        if (gift.actor) {
                            stackAbove(gift.actor, winActor);
                        }
                    }
                }
            }

            // 3. Gnomelets (highest above window, in front of snow & trees)
            for (const p of this._gnomelets) {
                if (p.actor && p.layeredWindowActor) {
                    stackAbove(p.actor, p.layeredWindowActor);
                }
            }
        }

        _updateInteractions() {
            for (let p of this._gnomelets) {
                p._updateInteraction();
            }
            if (this._christmasProps) {
                this._christmasProps.updateInteractions();
            }
        }

        /**
         * Updates the enabled state of the extension.
         */
        _updateEnabledState() {
            let enabled = this._settings.get_boolean('is-enabled');
            this._isPaused = !enabled;

            if (this._isPaused) {
                this._destroyGnomelets();
                if (this._christmasProps) this._christmasProps.syncState();
            } else {
                // If we have pending state (e.g. from initial load), it will be used.
                // Otherwise, normal spawn.
                this._spawnGnomelets(null);
                if (this._christmasProps) this._christmasProps.syncState();
            }
            this._syncTimerState();
        }
    });
