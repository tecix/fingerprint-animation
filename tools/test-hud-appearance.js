// SPDX-License-Identifier: GPL-2.0-or-later
// GNOME Shell --automation-script test. Use temporary XDG directories and one
// private D-Bus instance for both the session and system buses.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

const UUID = 'fingerprint-animation@tecix';
const FPRINT = 'net.reactivated.Fprint';
const DEVICE = `${FPRINT}.Device`;

function assert(condition, message) {
    if (!condition)
        throw new Error(message);
}

async function until(condition, message) {
    const deadline = GLib.get_monotonic_time() + 2500_000;
    while (!condition() && GLib.get_monotonic_time() < deadline)
        await Scripting.sleep(10);
    assert(condition(), message);
}

function mockFprintd() {
    const address = GLib.getenv('DBUS_SYSTEM_BUS_ADDRESS');
    assert(address && address === GLib.getenv('DBUS_SESSION_BUS_ADDRESS') &&
        GLib.getenv('GSETTINGS_BACKEND') === 'keyfile', 'Use the isolated Shell and test bus');
    const bus = Gio.DBusConnection.new_for_address_sync(address,
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        null, null);
    const [owner] = bus.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
        'RequestName', new GLib.Variant('(su)', [FPRINT, 4]), null,
        Gio.DBusCallFlags.NONE, 2000, null).deep_unpack();
    assert(owner === 1, 'Could not own the fake fprintd name');

    const emit = (iface, signal, type, args) => bus.emit_signal(null,
        '/net/reactivated/Fprint/Device/0', iface, signal, new GLib.Variant(type, args));
    return {
        start: () => emit(DEVICE, 'VerifyFingerSelected', '(s)', ['any']),
        flags(properties) {
            const values = Object.fromEntries(Object.entries(properties)
                .map(([key, value]) => [key, new GLib.Variant('b', value)]));
            emit('org.freedesktop.DBus.Properties', 'PropertiesChanged', '(sa{sv}as)', [DEVICE, values, []]);
        },
        result: (status, done = true) => emit(DEVICE, 'VerifyStatus', '(sb)', [status, done]),
        close: () => bus.close_sync(null),
    };
}

function rgba(color) {
    return [color.red, color.green, color.blue, color.alpha].join(',');
}

function palette(actor) {
    const node = actor.get_theme_node();
    return [node.get_background_color(), node.get_foreground_color(), node.get_border_color(St.Side.TOP)]
        .map(rgba).join('/');
}

export async function run() {
    await until(() => Main.extensionManager.lookup(UUID)?.stateObj?._hud, 'HUD did not load');
    const {_hud: hud, _settings: settings} = Main.extensionManager.lookup(UUID).stateObj;
    assert(settings.settings_schema.has_key('hud-appearance'), 'HUD appearance setting is absent');
    assert(settings.get_string('hud-appearance') === 'classic', 'Classic must be the default');
    const {_box: box, _area: area, _symbol: icon, _label: label, _frame: frame, _timeline: timeline} = hud;
    const desktop = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const a11y = new Gio.Settings({schema_id: 'org.gnome.desktop.a11y.interface'});
    const native = new St.BoxLayout({style_class: 'osd-window', visible: false});
    const fprintd = mockFprintd();
    Main.uiGroup.add_child(native);
    const gnome = enabled => settings.set_string('hud-appearance', enabled ? 'gnome' : 'classic');
    const pulse = () => icon.get_transition('fp-symbol-pulse');
    const staticIcon = () => !pulse() && icon.opacity === 255;
    const waitFor = state => until(() => hud._state === state, `HUD did not enter ${state}`);
    const shown = (state, name) => {
        assert(hud._state === state && hud.visible && icon.visible && !area.visible && !label.visible,
            `Wrong actor visibility for ${state}`);
        assert(icon.gicon.get_names()[0] === name && icon.accessible_name === label.text && label.text,
            `Wrong themed icon or accessible name for ${state}`);
        assert(frame.opacity === 255 && frame.scale_x === 1 && frame.scale_y === 1 &&
            frame.translation_x === 0 && !frame.get_transition('opacity') && !timeline.is_playing(),
        `${state} should change immediately without Classic motion`);
        if (state !== 'waiting')
            assert(staticIcon(), `${state} must remain static at full opacity`);
    };

    try {
        desktop.set_boolean('enable-animations', true);
        await until(() => St.Settings.get().enable_animations, 'Shell animations did not enable');
        settings.set_string('blur-mode', 'on');
        fprintd.start();
        await waitFor('waiting');
        assert(area.visible && label.visible && !icon.visible && timeline.is_playing() && hud._backdrop,
            'Classic waiting did not retain Cairo, caption, animation and blur');
        const started = hud._stateStart;
        gnome(true);
        shown('waiting', 'fingerprint-auth-symbolic');
        assert(hud._stateStart === started && !hud._backdrop && settings.get_string('blur-mode') === 'on',
            'Style change restarted waiting or did not preserve the blur preference');
        await until(() => icon.mapped && icon.has_allocation() && box.width > 0, 'GNOME HUD not allocated');
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const [width, height] = box.get_size();
        assert(Math.abs(width - height) <= scale && width / scale <= 110 && icon.width === 54 * scale,
            'GNOME HUD is not a compact square around its 54px icon');
        assert(box.get_theme_node().get_border_radius(St.Corner.TOPLEFT) >= width / 2 - scale &&
            palette(box) === palette(native), 'GNOME HUD did not adopt the native circular OSD style');
        assert(pulse()?.get_duration() === 800 && pulse().get_repeat_count() === -1 &&
            pulse().get_auto_reverse(), 'Waiting pulse does not repeat every 1600 ms');
        await until(() => icon.opacity >= 38 && icon.opacity <= 48, 'Waiting icon did not dim to about 15%');
        await until(() => icon.opacity >= 248, 'Waiting icon did not brighten again');
        assert(box.width === width && box.height === height && icon.scale_x === 1 && icon.scale_y === 1,
            'Pulsing the icon moved or resized the surface');

        desktop.set_boolean('enable-animations', false);
        await until(staticIcon, 'Disabling system animations did not stop the waiting pulse');
        desktop.set_boolean('enable-animations', true);
        await until(pulse, 'Re-enabling system animations did not restore the waiting pulse');

        fprintd.flags({'finger-needed': false, 'finger-present': true});
        await waitFor('scanning');
        shown('scanning', 'content-loading-symbolic');
        fprintd.result('verify-match');
        await waitFor('success');
        shown('success', 'object-select-symbolic');
        a11y.set_boolean('high-contrast', true);
        await until(() => St.Settings.get().high_contrast && !box.has_style_class_name('fp-hud-symbol-colors'),
            'High contrast did not remove the optional icon palette');
        await until(() => rgba(icon.get_theme_node().get_foreground_color()) ===
            rgba(native.get_theme_node().get_foreground_color()), 'Icon ignored the high-contrast OSD foreground');
        gnome(false);
        assert(timeline.is_playing() && area.visible && label.visible && !icon.visible && hud._backdrop,
            'Switching to Classic did not resume the upstream result animation and restore blur');
        gnome(true);
        shown('success', 'object-select-symbolic');
        fprintd.flags({'finger-present': false});
        await waitFor('hidden');
        assert(!hud.visible && staticIcon(), 'GNOME did not hide cleanly after a match');
        a11y.reset('high-contrast');

        fprintd.flags({'finger-needed': true, 'finger-present': true});
        await waitFor('scanning');
        fprintd.result('verify-no-match', false);
        await waitFor('failure');
        shown('failure', 'dialog-error-symbolic');
        fprintd.flags({'finger-present': false});
        await waitFor('waiting');
        assert(pulse(), 'Waiting after failure did not resume the pulse');
        fprintd.flags({'finger-present': true});
        await waitFor('scanning');
        fprintd.result('verify-swipe-too-short', false);
        await waitFor('retry');
        shown('retry', 'view-refresh-symbolic');
        fprintd.result('verify-disconnected');
        await waitFor('hidden');
        assert(!hud.visible && staticIcon(), 'Cancellation left the GNOME HUD visible or animating');

        gnome(false);
        fprintd.flags({'finger-present': false}); // remove the finger before starting the next prompt
        fprintd.flags({'finger-needed': true});
        await waitFor('waiting');
        await until(() => frame.opacity === 255, 'Classic entrance did not complete');
        fprintd.result('verify-disconnected');
        await waitFor('hidden');
        assert(hud.visible && frame.get_transition('opacity'), 'Classic did not begin its exit fade');
        gnome(true);
        assert(!hud.visible && !timeline.is_playing() && !frame.get_transition('opacity'),
            'Switching styles during a Classic exit did not finish hiding the HUD');
        fprintd.start();
        await waitFor('waiting');
        shown('waiting', 'fingerprint-auth-symbolic');
        assert(pulse(), 'The next prompt did not restart waiting motion');
        print('HUD_APPEARANCE_PASS');
    } finally {
        fprintd.close();
        native.destroy();
    }
}
