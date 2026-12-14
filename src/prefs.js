import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import GLib from 'gi://GLib';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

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

        const readCharCounts = () => {
            try {
                return { ...settings.get_value('gnomelet-character-counts').deep_unpack() };
            } catch (_e) {
                return {};
            }
        };

        const writeCharCounts = (counts) => {
            settings.set_value('gnomelet-character-counts', new GLib.Variant('a{si}', counts));
        };

        const updateModeUI = () => {
            const isPerChar = settings.get_string('gnomelet-spawn-mode') === 'per-character';
            countRow.visible = !isPerChar;

            for (const ctrl of charControls) {
                ctrl.check.visible = !isPerChar;
                ctrl.spin.visible = isPerChar;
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
                charExpander.subtitle = 'Select which gnomelets to display';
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
                    for (const ctrl of charControls) {
                        ctrl.spin.set_value(counts[ctrl.type] || 0);
                    }
                }
            }

            settings.set_string('gnomelet-spawn-mode', mode);
            updateModeUI();
        });

        // Dynamic listing of gnomelet types
        const file = Gio.File.new_for_uri(import.meta.url);
        const imagesDir = file.get_parent().get_child('images');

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

                    types.forEach(type => {
                        const row = new Adw.ActionRow({ title: type });

                        const check = new Gtk.CheckButton({
                            active: selectedSet.has(type),
                            valign: Gtk.Align.CENTER,
                        });

                        check.connect('toggled', () => {
                            let current = new Set(settings.get_strv('gnomelet-type'));
                            if (check.active) {
                                current.add(type);
                            } else {
                                current.delete(type);
                            }
                            settings.set_strv('gnomelet-type', [...current]);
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

                        row.add_suffix(check);
                        row.add_suffix(spin);
                        charExpander.add_row(row);
                        charControls.push({ type, check, spin });
                    });

                    updateModeUI();
                };

                let enumerator;
                try {
                    enumerator = obj.enumerate_children_finish(res);
                } catch (e) {
                    if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                    console.error('Failed to list gnomelet types:', e);
                    populateTypes([]);
                    return;
                }

                const types = [];
                const readNextBatch = () => {
                    enumerator.next_files_async(64, GLib.PRIORITY_DEFAULT, cancellable, (en, nextRes) => {
                        try {
                            const files = en.next_files_finish(nextRes);
                            if (files.length === 0) {
                                en.close_async(GLib.PRIORITY_DEFAULT, null, null);
                                populateTypes(types);
                                return;
                            }
                            for (const info of files) {
                                if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                                    types.push(info.get_name());
                                }
                            }
                            readNextBatch();
                        } catch (e) {
                            en.close_async(GLib.PRIORITY_DEFAULT, null, null);
                            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                            console.error('Failed to read gnomelet types:', e);
                            populateTypes(types);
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

        // In Front of Dock (mapped to dock-z-order)
        const dockZOrderRow = new Adw.ActionRow({
            title: 'In Front of Dock',
            subtitle: 'If enabled, gnomelets appear in front of "Dash to Dock (Ubuntu Dock)" or "Dash to Panel"',
        });
        const dockZOrderSwitch = new Gtk.Switch({
            valign: Gtk.Align.CENTER,
        });
        settings.bind('dock-z-order', dockZOrderSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        dockZOrderRow.add_suffix(dockZOrderSwitch);
        group.add(dockZOrderRow);

        // Dock Support
        const dockSupportRow = new Adw.ComboRow({
            title: 'Dock Support',
            subtitle: 'Select explicit support for a dock extension',
            model: new Gtk.StringList({
                strings: ['None', 'Dash to Dock', 'Dash to Panel'],
            }),
        });

        const dockSupportMap = ['none', 'dash-to-dock', 'dash-to-panel'];
        const dockSupportInverseMap = {
            'none': 0,
            'dash-to-dock': 1,
            'dash-to-panel': 2
        };

        let currentDockSupport = settings.get_string('dock-support');
        if (dockSupportInverseMap.hasOwnProperty(currentDockSupport)) {
            dockSupportRow.set_selected(dockSupportInverseMap[currentDockSupport]);
        } else {
            dockSupportRow.set_selected(0); // Default None
        }

        dockSupportRow.connect('notify::selected', () => {
            let idx = dockSupportRow.selected;
            if (idx >= 0 && idx < dockSupportMap.length) {
                settings.set_string('dock-support', dockSupportMap[idx]);
            }
        });

        group.add(dockSupportRow);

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