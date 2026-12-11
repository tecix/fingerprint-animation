// SPDX-License-Identifier: GPL-2.0-or-later
// Run with tools/test-hud.sh, in a private GNOME Shell with a fake fprintd bus name.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

const NAME = 'net.reactivated.Fprint';
const DEVICE = `${NAME}.Device`;
const PATH = '/net/reactivated/Fprint/Device/0';
const measureOnly = GLib.getenv('FP_HUD_MEASURE_ONLY') === '1';

function assert(condition, message) {
    if (!condition)
        throw new Error(message);
}

async function until(condition, message) {
    for (let i = 0; i < 80; i++) {
        if (condition())
            return;
        await Scripting.sleep(10);
    }
    assert(false, message);
}

function mockFprintd() {
    const address = GLib.getenv('DBUS_SYSTEM_BUS_ADDRESS');
    assert(address && address === GLib.getenv('DBUS_SESSION_BUS_ADDRESS'),
        'Use the private test bus for both the system and session buses');
    const bus = Gio.DBusConnection.new_for_address_sync(address,
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        null, null);
    const [owner] = bus.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
        'RequestName', new GLib.Variant('(su)', [NAME, 4]), null,
        Gio.DBusCallFlags.NONE, 2000, null).deep_unpack();
    assert(owner === 1, 'Mock fprintd could not own its name on the private bus');

    const emit = (iface, member, type, args) =>
        bus.emit_signal(null, PATH, iface, member, new GLib.Variant(type, args));
    return {
        start: () => emit(DEVICE, 'VerifyFingerSelected', '(s)', ['any']),
        flags(properties) {
            const values = Object.fromEntries(Object.entries(properties).map(([key, value]) =>
                [key, new GLib.Variant('b', value)]));
            emit('org.freedesktop.DBus.Properties', 'PropertiesChanged', '(sa{sv}as)', [DEVICE, values, []]);
        },
        result: (status, done = true) => emit(DEVICE, 'VerifyStatus', '(sb)', [status, done]),
        close: () => bus.close_sync(null),
    };
}

export async function run() {
    const extension = Main.extensionManager.lookup('fingerprint-animation@tecix');
    await until(() => extension?.stateObj?._hud, 'Fingerprint HUD did not load');
    const {_hud: hud, _settings: settings} = extension.stateObj;
    const fprintd = mockFprintd();
    const state = name => () => hud._state === name;
    let paints = 0;
    hud._area.connect('repaint', () => paints++);
    let ticks = 0;
    hud._timeline.connect('new-frame', () => ticks++);

    try {
        settings.set_string('blur-mode', 'on');
        const backdrop = hud._backdrop;
        assert(backdrop, 'Blur did not activate');
        const {track} = backdrop;
        let tracks = 0;
        backdrop.track = function () {
            tracks++;
            return track.call(this);
        };

        fprintd.start();
        fprintd.flags({'finger-needed': true});
        await until(state('waiting'), 'No waiting HUD after fprintd starts');
        assert(hud.visible, 'Waiting HUD is hidden');
        await Scripting.sleep(250); // wait for the entrance scale to settle
        const waitingStart = {paints, tracks};
        await Scripting.sleep(250);
        const waitingPaints = paints - waitingStart.paints;
        const waitingTracks = tracks - waitingStart.tracks;
        assert(waitingPaints > 0, 'The waiting ripple stopped animating');

        fprintd.flags({'finger-present': true});
        await until(state('scanning'), 'Finger on the reader did not start the scan');
        await Scripting.sleep(70);
        const reached = hud._fill;
        assert(reached > 0 && reached < 1, 'Reading animation did not start tracing');
        fprintd.result('verify-match');
        await until(state('success'), 'Match did not immediately supersede the unfinished scan');
        assert(hud._fill >= reached && hud._fill < 1, 'Fast match did not carry over the partial trace');
        fprintd.flags({'finger-present': false, 'finger-needed': false});
        await Scripting.sleep(800);
        assert(hud.visible && state('success')() && hud._params().check >= 1,
            'Check mark not fully drawn during the success hold');
        const settledStart = {paints, ticks};
        await Scripting.sleep(180);
        const settledPaints = paints - settledStart.paints;
        const settledTicks = ticks - settledStart.ticks;
        assert(hud.visible && state('success')(), 'Success hold ended too early');
        await until(() => !hud.visible, 'HUD did not close after match');

        // A new failure restarts the timeline and moves the backdrop with the shake.
        fprintd.start();
        fprintd.flags({'finger-needed': true, 'finger-present': true});
        await until(state('scanning'), 'HUD did not reopen for the next scan');
        fprintd.result('verify-no-match', false);
        await until(state('failure'), 'Failed result not shown');
        await until(() => Math.abs(hud._frame.translation_x) > 2, 'Failure shake not animated');
        if (!measureOnly) {
            const offset = backdrop._layer._offset;
            const position = backdrop.get_transformed_position();
            assert(offset.every((value, i) => value === Math.round(position[i])),
                'Backdrop lost alignment during shake');
            const [ox, oy] = offset;
            const [sx, sy] = Main.uiGroup.get_position();
            const [cx, cy] = backdrop._layer._clone.get_position();
            const [tx, ty] = backdrop._layer._clone.get_translation();
            assert(cx + tx === sx - ox && cy + ty === sy - oy, 'Clone is not sampling behind the moving HUD');
        }
        await Scripting.sleep(760);
        assert(hud.visible && hud._params().cross >= 1 && hud._frame.translation_x === 0,
            'Failure did not settle on a complete cross in its original position');
        fprintd.flags({'finger-present': false});
        await until(state('waiting'), 'Failure did not return to waiting for another finger');

        // Changing blur while visible must immediately drop/recreate the optional layer.
        settings.set_string('blur-mode', 'off');
        assert(!hud._backdrop, 'Backdrop remained after turning blur off');
        settings.set_string('blur-mode', 'on');
        assert(hud._backdrop && hud._backdrop !== backdrop, 'Backdrop not recreated while HUD is visible');
        fprintd.flags({'finger-present': true});
        await until(state('scanning'), 'Retry scan did not start');
        fprintd.result('verify-retry-scan', false);
        await until(state('retry'), 'Retry result not shown');
        await Scripting.sleep(690);
        assert(hud.visible && state('retry')() && hud._params().fill === 0,
            'Retry did not settle before its hold ended');
        if (!measureOnly)
            assert(!hud._timeline.is_playing(), 'Retry left its timeline running');
        fprintd.flags({'finger-present': false, 'finger-needed': false});
        await until(() => !hud.visible, 'HUD did not close after retry ended');

        // Aborting a pending scan cancels the Cairo loop even while the frame fades.
        fprintd.start();
        await until(state('waiting'), 'HUD did not reopen for a new request');
        fprintd.result('verify-disconnected');
        await until(state('hidden'), 'Disconnect did not begin hiding the HUD');
        if (!measureOnly)
            assert(!hud._timeline.is_playing(), 'Glyph timeline still running during cancellation fade');
        await until(() => !hud.visible, 'Cancelled HUD did not finish hiding');

        print(`HUD_SAMPLE ${JSON.stringify({waitingPaints, waitingTracks, settledPaints, settledTicks})}`);
        if (!measureOnly) {
            assert(waitingTracks === 0, 'Stationary waiting HUD still tracks the backdrop each frame');
            assert(settledPaints === 0 && settledTicks === 0, 'Settled success still renders');
        }
        print('PASS: HUD lifecycle, animation, and optional blur');
    } finally {
        fprintd.close();
    }
}
