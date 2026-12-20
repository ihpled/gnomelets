import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import GLib from 'gi://GLib';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const RESOURCE_PREFIX = '/org/gnome/Shell/Extensions/gnomelets';

export default class DesktopGnomeletsPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;

        const cancellable = new Gio.Cancellable();
        window.connect('close-request', () => {
            cancellable.cancel();
            return false;
        });

        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup();
        page.add(group);

        // Character Selection Mode
        const spawnModeRow = new Adw.ComboRow({
            title: 'Selection Mode',
            subtitle: 'Random mix or exact count per character',
            model: new Gtk.StringList({
                strings: ['Random', 'Per Character'],
            }),
        });

        const spawnModes = ['random', 'per-character'];
        const currentMode = settings.get_string('gnomelet-spawn-mode');
        spawnModeRow.set_selected(currentMode === 'per-character' ? 1 : 0);
        group.add(spawnModeRow);

        // Gnomelet Character Group
        const charExpander = new Adw.ExpanderRow({
            title: 'Gnomelet Characters',
            subtitle: 'Select which gnomelets to display',
        });
        group.add(charExpander);

        // Gnomelet Count Row (only shown in 'random' mode)
        const countRow = new Adw.ActionRow({ title: 'Number of Gnomelets' });
        const countSpin = new Gtk.SpinButton({
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 20,
                step_increment: 1,
            }),
            valign: Gtk.Align.CENTER,
        });
        settings.bind('gnomelet-count', countSpin, 'value', Gio.SettingsBindFlags.DEFAULT);
        countRow.add_suffix(countSpin);
        group.add(countRow);

        // Track per-character widgets so toggling mode updates UI cleanly
        const charControls = [];
        let isUpdatingSpins = false;

        const readCharCounts = () => {
            try {
                return { ...settings.get_value('gnomelet-character-counts').deep_unpack() };
            } catch (_e) {
                return {};
            }
        };

        const writeCharCounts = (counts) => {
            const available = new Set(charControls.map(c => c.type));
            const cleaned = {};
            for (const [k, v] of Object.entries(counts)) {
                if (v > 0 && (available.size === 0 || available.has(k))) {
                    cleaned[k] = v;
                }
            }
            settings.set_value('gnomelet-character-counts', new GLib.Variant('a{si}', cleaned));
        };

        const RATE_VALUES = ['low', 'medium', 'high', 'always'];
        const RATE_LABELS = ['Low', 'Medium', 'High', 'Always'];
        const PRIO_LABELS = ['1 (Highest)', '2 (High)', '3 (Normal)', '4 (Low)', '5 (Lowest)'];

        const readSpawnRules = () => {
            try {
                const raw = settings.get_string('gnomelet-spawn-rules');
                const parsed = raw ? JSON.parse(raw) : {};
                return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
            } catch (_e) {
                return {};
            }
        };

        const getNormalizedRule = (rulesMap, type) => {
            const entry = rulesMap[type];
            if (!entry || typeof entry !== 'object') {
                return { maxCount: 0, spawnRate: 'medium', priority: 3 };
            }
            const maxCount = Math.max(0, Math.min(20, Number.isFinite(entry.maxCount) ? Math.floor(entry.maxCount) : 0));
            const spawnRate = RATE_VALUES.includes(entry.spawnRate) ? entry.spawnRate : 'medium';
            const priority = Math.max(1, Math.min(5, Number.isFinite(entry.priority) ? Math.floor(entry.priority) : 3));
            return { maxCount, spawnRate, priority };
        };

        const isDefaultRule = (r) => r.maxCount === 0 && r.spawnRate === 'medium' && r.priority === 3;

        const writeSpawnRules = (rulesMap) => {
            const available = new Set(charControls.map(c => c.type));
            const cleaned = {};
            for (const [k, v] of Object.entries(rulesMap)) {
                if (available.size > 0 && !available.has(k)) continue;
                const norm = getNormalizedRule({ [k]: v }, k);
                if (!isDefaultRule(norm)) {
                    cleaned[k] = norm;
                }
            }
            settings.set_string('gnomelet-spawn-rules', JSON.stringify(cleaned));
        };

        const formatRuleSubtitle = (rule) => {
            if (isDefaultRule(rule)) return '';
            const parts = [];
            if (rule.maxCount > 0) parts.push(`Max: ${rule.maxCount}`);
            if (rule.spawnRate !== 'medium') {
                const label = RATE_LABELS[RATE_VALUES.indexOf(rule.spawnRate)] || rule.spawnRate;
                parts.push(`Rate: ${label}`);
            }
            if (rule.priority !== 3) parts.push(`Priority: ${rule.priority}`);
            return parts.join(' · ');
        };

        const updateModeUI = () => {
            const isPerChar = settings.get_string('gnomelet-spawn-mode') === 'per-character';
            countRow.visible = !isPerChar;
            const rulesMap = isPerChar ? {} : readSpawnRules();

            for (const ctrl of charControls) {
                ctrl.check.visible = !isPerChar;
                ctrl.rulesBtn.visible = !isPerChar;
                ctrl.rulesBtn.sensitive = ctrl.check.active;
                ctrl.spin.visible = isPerChar;
                ctrl.row.subtitle = isPerChar ? '' : formatRuleSubtitle(getNormalizedRule(rulesMap, ctrl.type));
            }

            if (isPerChar) {
                const counts = readCharCounts();
                const available = new Set(charControls.map(c => c.type));
                let total = 0;
                for (const [key, val] of Object.entries(counts)) {
                    if (val > 0 && (available.size === 0 || available.has(key))) {
                        total += val;
                    }
                }
                charExpander.subtitle = `Set how many of each character to display (total: ${total})`;
            } else {
                charExpander.subtitle = 'Select characters and optional per-type limits, rates &amp; priorities';
            }
        };

        spawnModeRow.connect('notify::selected', () => {
            const idx = spawnModeRow.selected;
            const mode = spawnModes[idx] || 'random';

            // When switching to per-character for the first time with empty counts,
            // pre-seed only currently existing selected characters with 1 each.
            if (mode === 'per-character') {
                const counts = readCharCounts();
                const available = new Set(charControls.map(c => c.type));
                const hasAny = Object.entries(counts).some(
                    ([k, v]) => v > 0 && (available.size === 0 || available.has(k))
                );
                if (!hasAny) {
                    let selected = settings.get_strv('gnomelet-type').filter(
                        t => available.size === 0 || available.has(t)
                    );
                    if (selected.length === 0) selected = ['Santa'];
                    for (const t of selected) {
                        counts[t] = 1;
                    }
                    writeCharCounts(counts);
                    isUpdatingSpins = true;
                    try {
                        for (const ctrl of charControls) {
                            ctrl.spin.set_value(counts[ctrl.type] || 0);
                        }
                    } finally {
                        isUpdatingSpins = false;
                    }
                }
            }

            settings.set_string('gnomelet-spawn-mode', mode);
            updateModeUI();
        });

        // Dynamic listing of gnomelet types: built-in characters from GResource + custom folders in images/
        const builtinTypes = new Set();
        try {
            const resourcePath = this.dir.get_child('gnomelets.gresource').get_path();
            const resource = Gio.Resource.load(resourcePath);
            const children = resource.enumerate_children(
                `${RESOURCE_PREFIX}/images`,
                Gio.ResourceLookupFlags.NONE
            );
            for (const child of children) {
                if (child.endsWith('/')) {
                    builtinTypes.add(child.slice(0, -1));
                }
            }
        } catch (e) {
            console.error('[Gnomelets] Failed to list built-in gnomelet types from GResource:', e);
        }

        const imagesDir = this.dir.get_child('images');

        imagesDir.enumerate_children_async(
            'standard::name,standard::type',
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (obj, res) => {
                const populateTypes = (types) => {
                    if (cancellable.is_cancelled()) return;

                    types.sort();
                    if (types.length === 0) types.push('Santa');

                    let currentTypes = settings.get_strv('gnomelet-type');
                    let selectedSet = new Set(currentTypes);
                    let charCounts = readCharCounts();
                    let spawnRules = readSpawnRules();

                    types.forEach(type => {
                        const row = new Adw.ActionRow({
                            title: GLib.markup_escape_text(type, -1),
                        });

                        const check = new Gtk.CheckButton({
                            active: selectedSet.has(type),
                            valign: Gtk.Align.CENTER,
                        });

                        // Per-type spawn rules popover (Random mode: max count, spawn rate, priority)
                        const initialRule = getNormalizedRule(spawnRules, type);
                        const popBox = new Gtk.Box({
                            orientation: Gtk.Orientation.VERTICAL,
                            spacing: 10,
                            margin_top: 12,
                            margin_bottom: 12,
                            margin_start: 12,
                            margin_end: 12,
                        });

                        const popTitle = new Gtk.Label({
                            label: `${type} Spawn Rules`,
                            xalign: 0,
                            css_classes: ['heading'],
                        });
                        popBox.append(popTitle);

                        const grid = new Gtk.Grid({
                            column_spacing: 12,
                            row_spacing: 8,
                        });

                        const maxLabel = new Gtk.Label({
                            label: 'Max Count (0 = ∞)',
                            xalign: 0,
                        });
                        const maxSpin = new Gtk.SpinButton({
                            adjustment: new Gtk.Adjustment({
                                lower: 0,
                                upper: 20,
                                step_increment: 1,
                            }),
                            value: initialRule.maxCount,
                            numeric: true,
                            halign: Gtk.Align.END,
                        });

                        const rateLabel = new Gtk.Label({
                            label: 'Spawn Rate',
                            xalign: 0,
                        });
                        const rateDrop = new Gtk.DropDown({
                            model: new Gtk.StringList({ strings: RATE_LABELS }),
                            selected: Math.max(0, RATE_VALUES.indexOf(initialRule.spawnRate)),
                            halign: Gtk.Align.END,
                        });

                        const prioLabel = new Gtk.Label({
                            label: 'Priority',
                            xalign: 0,
                        });
                        const prioDrop = new Gtk.DropDown({
                            model: new Gtk.StringList({ strings: PRIO_LABELS }),
                            selected: initialRule.priority - 1,
                            halign: Gtk.Align.END,
                        });

                        grid.attach(maxLabel, 0, 0, 1, 1);
                        grid.attach(maxSpin, 1, 0, 1, 1);
                        grid.attach(rateLabel, 0, 1, 1, 1);
                        grid.attach(rateDrop, 1, 1, 1, 1);
                        grid.attach(prioLabel, 0, 2, 1, 1);
                        grid.attach(prioDrop, 1, 2, 1, 1);
                        popBox.append(grid);

                        const resetRuleBtn = new Gtk.Button({
                            label: 'Reset to Defaults',
                            css_classes: ['flat'],
                            halign: Gtk.Align.END,
                        });
                        popBox.append(resetRuleBtn);

                        const popover = new Gtk.Popover({ child: popBox });
                        const rulesBtn = new Gtk.MenuButton({
                            icon_name: 'emblem-system-symbolic',
                            popover,
                            valign: Gtk.Align.CENTER,
                            css_classes: ['flat'],
                            tooltip_text: 'Configure max count, spawn rate, and priority',
                        });

                        let isSyncingPopover = false;
                        const saveCurrentRule = () => {
                            if (isSyncingPopover) return;
                            const rules = readSpawnRules();
                            const nextRule = {
                                maxCount: maxSpin.get_value_as_int(),
                                spawnRate: RATE_VALUES[rateDrop.selected] || 'medium',
                                priority: Math.max(1, Math.min(5, prioDrop.selected + 1)),
                            };
                            if (isDefaultRule(nextRule)) {
                                delete rules[type];
                            } else {
                                rules[type] = nextRule;
                            }
                            writeSpawnRules(rules);
                            row.subtitle = formatRuleSubtitle(nextRule);
                        };

                        maxSpin.connect('value-changed', saveCurrentRule);
                        rateDrop.connect('notify::selected', saveCurrentRule);
                        prioDrop.connect('notify::selected', saveCurrentRule);
                        resetRuleBtn.connect('clicked', () => {
                            isSyncingPopover = true;
                            try {
                                maxSpin.set_value(0);
                                rateDrop.set_selected(RATE_VALUES.indexOf('medium'));
                                prioDrop.set_selected(2);
                            } finally {
                                isSyncingPopover = false;
                            }
                            saveCurrentRule();
                        });

                        check.connect('toggled', () => {
                            let current = new Set(settings.get_strv('gnomelet-type'));
                            if (check.active) {
                                current.add(type);
                            } else {
                                current.delete(type);
                            }
                            settings.set_strv('gnomelet-type', [...current]);
                            rulesBtn.sensitive = check.active;
                        });

                        const spin = new Gtk.SpinButton({
                            adjustment: new Gtk.Adjustment({
                                lower: 0,
                                upper: 20,
                                step_increment: 1,
                            }),
                            value: charCounts[type] || 0,
                            numeric: true,
                            valign: Gtk.Align.CENTER,
                        });

                        spin.connect('value-changed', () => {
                            if (isUpdatingSpins) return;
                            const counts = readCharCounts();
                            const val = spin.get_value_as_int();
                            if (val > 0) {
                                counts[type] = val;
                            } else {
                                delete counts[type];
                            }
                            writeCharCounts(counts);
                            updateModeUI();
                        });

                        row.add_suffix(rulesBtn);
                        row.add_suffix(check);
                        row.add_suffix(spin);
                        charExpander.add_row(row);
                        charControls.push({ type, row, check, rulesBtn, spin });
                    });

                    // Prune stale/orphaned character keys (e.g. removed custom characters) from stored settings
                    const validSet = new Set(types);
                    const hasOrphanCount = Object.keys(charCounts).some(k => !validSet.has(k) || charCounts[k] <= 0);
                    if (hasOrphanCount) {
                        writeCharCounts(charCounts);
                    }
                    const hasOrphanRule = Object.keys(spawnRules).some(k => !validSet.has(k));
                    if (hasOrphanRule) {
                        writeSpawnRules(spawnRules);
                    }

                    updateModeUI();
                };

                let enumerator;
                try {
                    enumerator = obj.enumerate_children_finish(res);
                } catch (e) {
                    if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                        console.error('[Gnomelets] Failed to list custom gnomelet types:', e);
                    }
                    populateTypes([...builtinTypes]);
                    return;
                }

                const types = new Set(builtinTypes);
                const readNextBatch = () => {
                    enumerator.next_files_async(64, GLib.PRIORITY_DEFAULT, cancellable, (en, nextRes) => {
                        try {
                            const files = en.next_files_finish(nextRes);
                            if (files.length === 0) {
                                en.close_async(GLib.PRIORITY_DEFAULT, null, null);
                                populateTypes([...types]);
                                return;
                            }
                            for (const info of files) {
                                if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                                    types.add(info.get_name());
                                }
                            }
                            readNextBatch();
                        } catch (e) {
                            en.close_async(GLib.PRIORITY_DEFAULT, null, null);
                            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                            console.error('[Gnomelets] Failed to read custom gnomelet types:', e);
                            populateTypes([...types]);
                        }
                    });
                };
                readNextBatch();
            }
        );

        updateModeUI();

        // Gnomelet Scale Row
        const scaleRow = new Adw.ActionRow({ title: 'Gnomelet Size (px)' });
        const scaleSpin = new Gtk.SpinButton({
            adjustment: new Gtk.Adjustment({
                lower: 32,
                upper: 256,
                step_increment: 8,
            }),
            valign: Gtk.Align.CENTER,
        });
        settings.bind('gnomelet-scale', scaleSpin, 'value', Gio.SettingsBindFlags.DEFAULT);
        scaleRow.add_suffix(scaleSpin);
        group.add(scaleRow);

        // Scaling Filter Row
        const filterRow = new Adw.ComboRow({
            title: 'Scaling Filter',
            subtitle: 'Crisp preserves sharp pixel-art edges; Smooth applies linear filtering',
            model: new Gtk.StringList({
                strings: ['Crisp (Pixel Art)', 'Smooth (Linear)'],
            }),
        });
        const filterModes = ['crisp', 'smooth'];
        const currentFilter = settings.get_string('scaling-filter');
        filterRow.set_selected(currentFilter === 'smooth' ? 1 : 0);
        filterRow.connect('notify::selected', () => {
            const idx = filterRow.selected;
            if (idx >= 0 && idx < filterModes.length) {
                settings.set_string('scaling-filter', filterModes[idx]);
            }
        });
        group.add(filterRow);

        // Jump Power Row
        const jumpRow = new Adw.ActionRow({ title: 'Jump Power' });
        const jumpSpin = new Gtk.SpinButton({
            adjustment: new Gtk.Adjustment({
                lower: 10,
                upper: 50,
                step_increment: 1,
            }),
            valign: Gtk.Align.CENTER,
        });
        settings.bind('jump-power', jumpSpin, 'value', Gio.SettingsBindFlags.DEFAULT);
        jumpRow.add_suffix(jumpSpin);
        group.add(jumpRow);

        // Spawn offset from top
        const spawnOffsetRow = new Adw.ActionRow({ title: 'Spawn Offset from Top' });
        const spawnOffsetSpin = new Gtk.SpinButton({
            adjustment: new Gtk.Adjustment({ lower: 0, upper: 100, step_increment: 10 }),
            numeric: true,
            valign: Gtk.Align.CENTER
        });
        settings.bind('spawn-offset', spawnOffsetSpin, 'value', Gio.SettingsBindFlags.DEFAULT);
        spawnOffsetRow.add_suffix(spawnOffsetSpin);
        group.add(spawnOffsetRow);

        // In Front of Maximized (mapped to floor-z-order)
        const zOrderRow = new Adw.ComboRow({
            title: 'In Front of Maximized',
            subtitle: 'Choose behavior regarding maximized windows',
            model: new Gtk.StringList({
                strings: ['Allow (Overlay)', 'Partial (Behind Focused)', 'Disallow (Behind Any)'],
            }),
        });

        // Map config strings to index
        const orderMap = {
            'allow': 0,
            'partial': 1,
            'disallow': 2
        };
        const indexMap = ['allow', 'partial', 'disallow'];

        // Set initial selection
        let currentOrder = settings.get_string('floor-z-order');
        if (orderMap.hasOwnProperty(currentOrder)) {
            zOrderRow.set_selected(orderMap[currentOrder]);
        } else {
            zOrderRow.set_selected(0); // Default allow
        }

        zOrderRow.connect('notify::selected', () => {
            let idx = zOrderRow.selected;
            if (idx >= 0 && idx < indexMap.length) {
                settings.set_string('floor-z-order', indexMap[idx]);
            }
        });

        group.add(zOrderRow);

        // Dock & Panel Support (mapped to dock-panel-support)
        const dockSupportRow = new Adw.ActionRow({
            title: 'Dock &amp; Panel Support',
            subtitle: 'Automatically detect Dash to Dock (Ubuntu Dock), Dash to Panel, Window List, and bottom panels',
        });
        const dockSupportSwitch = new Gtk.Switch({
            valign: Gtk.Align.CENTER,
        });
        settings.bind('dock-panel-support', dockSupportSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        dockSupportRow.add_suffix(dockSupportSwitch);
        group.add(dockSupportRow);

        // In Front of Dock (mapped to dock-z-order)
        const dockZOrderRow = new Adw.ActionRow({
            title: 'In Front of Dock',
            subtitle: 'If enabled, gnomelets appear in front of "Dash to Dock (Ubuntu Dock)" or "Dash to Panel"',
        });
        const dockZOrderSwitch = new Gtk.Switch({
            valign: Gtk.Align.CENTER,
        });
        settings.bind('dock-z-order', dockZOrderSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('dock-panel-support', dockZOrderRow, 'sensitive', Gio.SettingsBindFlags.GET);
        dockZOrderRow.add_suffix(dockZOrderSwitch);
        group.add(dockZOrderRow);

        // Allow Interaction
        const interactionRow = new Adw.ActionRow({
            title: 'Allow Interaction',
            subtitle: 'Enable dragging gnomelets with the mouse',
        });
        const interactionSwitch = new Gtk.Switch({
            valign: Gtk.Align.CENTER,
        });
        settings.bind('allow-interaction', interactionSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        interactionRow.add_suffix(interactionSwitch);
        group.add(interactionRow);

        // Show Indicator
        const indicatorRow = new Adw.ActionRow({
            title: 'Show Menu Indicator',
            subtitle: 'Show the gnomelet menu in the top bar',
        });
        const indicatorSwitch = new Gtk.Switch({
            valign: Gtk.Align.CENTER,
        });
        settings.bind('show-indicator', indicatorSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        indicatorRow.add_suffix(indicatorSwitch);
        group.add(indicatorRow);

        // Christmas & Santa Group
        const christmasGroup = new Adw.PreferencesGroup({
            title: 'Christmas &amp; Santa',
            description: 'Special holiday behavior when Santa is enabled',
        });
        page.add(christmasGroup);

        const santaBehaviorRow = new Adw.ActionRow({
            title: 'Santa Gift Delivery',
            subtitle: 'Spawn mini Christmas trees for Santa to reach by jumping and climbing edges',
        });
        const santaBehaviorSwitch = new Gtk.Switch({
            valign: Gtk.Align.CENTER,
        });
        settings.bind('santa-christmas-behavior', santaBehaviorSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        santaBehaviorRow.add_suffix(santaBehaviorSwitch);
        christmasGroup.add(santaBehaviorRow);

        const treeCountRow = new Adw.ActionRow({
            title: 'Number of Christmas Trees',
            subtitle: 'How many mini trees appear at once when Santa is active',
        });
        const treeCountSpin = new Gtk.SpinButton({
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 6,
                step_increment: 1,
            }),
            valign: Gtk.Align.CENTER,
        });
        settings.bind('christmas-tree-count', treeCountSpin, 'value', Gio.SettingsBindFlags.DEFAULT);
        treeCountRow.add_suffix(treeCountSpin);
        christmasGroup.add(treeCountRow);

        // Snowfall Group
        const snowGroup = new Adw.PreferencesGroup({
            title: 'Snowfall',
            description: 'Optional falling snow and window-border snow accumulation',
        });
        page.add(snowGroup);

        const snowEnabledRow = new Adw.ActionRow({
            title: 'Enable Snowfall',
            subtitle: 'Let snowflakes fall gently across your desktop',
        });
        const snowEnabledSwitch = new Gtk.Switch({
            valign: Gtk.Align.CENTER,
        });
        settings.bind('snow-enabled', snowEnabledSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        snowEnabledRow.add_suffix(snowEnabledSwitch);
        snowGroup.add(snowEnabledRow);

        const snowIntensityRow = new Adw.ActionRow({
            title: 'Snowfall Intensity',
            subtitle: 'Number of snowflakes falling on screen',
        });
        const snowIntensitySpin = new Gtk.SpinButton({
            adjustment: new Gtk.Adjustment({
                lower: 10,
                upper: 200,
                step_increment: 10,
            }),
            valign: Gtk.Align.CENTER,
        });
        settings.bind('snow-intensity', snowIntensitySpin, 'value', Gio.SettingsBindFlags.DEFAULT);
        snowIntensityRow.add_suffix(snowIntensitySpin);
        snowGroup.add(snowIntensityRow);

        const snowAccumulateRow = new Adw.ActionRow({
            title: 'Accumulate Snow on Windows',
            subtitle: 'Build up a snow layer along the top edges of open windows',
        });
        const snowAccumulateSwitch = new Gtk.Switch({
            valign: Gtk.Align.CENTER,
        });
        settings.bind('snow-accumulate', snowAccumulateSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        snowAccumulateRow.add_suffix(snowAccumulateSwitch);
        snowGroup.add(snowAccumulateRow);

        const snowMaxHeightRow = new Adw.ActionRow({
            title: 'Max Snow Layer Height (px)',
            subtitle: 'Maximum thickness of the snow layer on window tops',
        });
        const snowMaxHeightSpin = new Gtk.SpinButton({
            adjustment: new Gtk.Adjustment({
                lower: 4,
                upper: 24,
                step_increment: 2,
            }),
            valign: Gtk.Align.CENTER,
        });
        settings.bind('snow-max-height', snowMaxHeightSpin, 'value', Gio.SettingsBindFlags.DEFAULT);
        snowMaxHeightRow.add_suffix(snowMaxHeightSpin);
        snowGroup.add(snowMaxHeightRow);

        // Actions Group
        const actionsGroup = new Adw.PreferencesGroup({ title: 'Actions' });
        page.add(actionsGroup);

        const respawnRow = new Adw.ActionRow({ title: 'Reset State' });
        const respawnButton = new Gtk.Button({
            label: 'Respawn Gnomelets',
            valign: Gtk.Align.CENTER,
        });

        respawnButton.connect('clicked', () => {
            // Toggle the boolean value to trigger a change signal
            let current = settings.get_boolean('reset-trigger');
            settings.set_boolean('reset-trigger', !current);
        });

        respawnRow.add_suffix(respawnButton);
        actionsGroup.add(respawnRow);

        window.add(page);
    }
}