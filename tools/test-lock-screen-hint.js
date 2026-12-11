#!/usr/bin/gjs -m
// SPDX-License-Identifier: GPL-2.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {LockScreenHint, supportsLockScreenHint} from '../fingerprint-animation@tecix/lockScreenHint.js';

const status = {
    NOT_VERIFYING: 0,
    VERIFYING: 1,
    VERIFICATION_SUCCEEDED: 3,
    VERIFICATION_IN_PROGRESS: 5,
};
const VERIFYING = status.VERIFYING;
const DEVICE = '/net/reactivated/Fprint/Device/0';
const FINGERPRINT = {
    role: 'fingerprint', serviceName: 'gdm-fingerprint', background: true,
    iconName: 'fingerprint-auth-symbolic', description: 'Unlock with fingerprint',
};
const place = 'localized (or place finger on reader)';
const swipe = 'localized (or swipe finger across reader)';
const schemaDir = ARGV[0] ?? 'fingerprint-animation@tecix/schemas';
GLib.setenv('GSETTINGS_BACKEND', 'memory', true);
const schema = Gio.SettingsSchemaSource.new_from_directory(schemaDir, null, false)
    .lookup('org.gnome.shell.extensions.fingerprint-animation', false);

function assert(condition, message) {
    if (!condition)
        throw new Error(message);
}

class Signals {
    constructor(props) {
        Object.assign(this, props);
        this._handlers = new Map();
        this._id = 0;
    }

    connect(name, callback) {
        this._handlers.set(++this._id, [name, callback]);
        return this._id;
    }

    disconnect(id) {
        assert(this._handlers.delete(id), 'Disconnected a missing signal');
    }

    emit(name) {
        for (const [id, [signal, callback]] of this._handlers) {
            if (signal === name && this._handlers.has(id))
                callback(this);
        }
    }
}

const settings = new Gio.Settings({settings_schema: schema});
const sessionMode = new Signals({currentMode: 'user', isLocked: false, isGreeter: false});
const secureIcon = new Signals({icon_name: 'security-key-symbolic'});
let icon = new Signals({icon_name: FINGERPRINT.iconName});
let items = [FINGERPRINT];
const label = new Signals({text: FINGERPRINT.description});
const indicator = {
    _descriptionLabel: label,
    _iconsBox: {get_children: () => [icon, secureIcon]},
    getItems: (criteria = {}) => items.filter(item =>
        Object.entries(criteria).every(([key, value]) => item[key] === value)),
};
const promptBox = new Signals();
const clock = {};
const inputWell = new Signals({mapped: true});
let hintStyle = true;
const message = new Signals({
    text: place,
    mapped: true,
    has_style_class_name: name => hintStyle && name === 'login-dialog-message-hint',
});
const verifier = {get currentMessage() {
    return {text: message.text, serviceName: FINGERPRINT.serviceName};
}};
const prompt = new Signals({verificationStatus: VERIFYING, _inputWell: inputWell, _message: message,
    _userVerifier: verifier});
const dialogue = new Signals({
    mapped: true,
    _authPrompt: prompt,
    _promptBox: promptBox,
    _activePage: promptBox,
    _adjustment: new Signals({value: 1}),
    _authIndicatorButton: indicator,
});
const screenShield = new Signals({_dialog: dialogue});
let shown = false;
let canShow = true;
const masked = new Set();
const controller = new LockScreenHint({
    sessionMode, screenShield, settings, status,
    shellGettext: text => `localized ${text}`,
    show: () => (shown = canShow),
    hide: () => (shown = false),
    mask(actor) {
        masked.add(actor);
        const restore = () => {
            actor.disconnect(id);
            masked.delete(actor);
        };
        const id = actor.connect('destroy', restore);
        return restore;
    },
});

function lock() {
    Object.assign(sessionMode, {currentMode: 'unlock-dialog', isLocked: true, isGreeter: false});
    sessionMode.emit('updated');
}

function expectMasks(reason, waiting, ...actors) {
    assert(shown === waiting, `${reason}: wrong HUD state`);
    assert(masked.size === actors.length && actors.every(actor => masked.has(actor)),
        `${reason}: wrong native actors masked`);
}

assert(supportsLockScreenHint('51.0') && supportsLockScreenHint('51.1') &&
    !supportsLockScreenHint('51.beta') && !supportsLockScreenHint('50.2') &&
    !supportsLockScreenHint('52.0'), 'Only stable GNOME 51.x is supported');
assert(!settings.get_boolean('lock-screen-hint'), 'Lock screen hint must default off');
lock();
settings.set_boolean('lock-screen-hint', true);
expectMasks('newly opened prompt masks before any reader report', false, icon, label, message);
const settleStartup = () => new Promise(resolve =>
    GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, 700, resolve));
await settleStartup();
expectMasks('no reader reports: the stock hint returns', false);
controller.refresh();
expectMasks('refresh does not restart startup grace', false);
controller.verifyStarted(DEVICE);
expectMasks('selection can replace a genuine background fingerprint wait', true, icon, label, message);
controller.fingerNeededInvalidated(DEVICE);
expectMasks('property invalidation releases a waiting fallback', false);
items = [{...FINGERPRINT, background: false}];
controller.verifyStarted(DEVICE);
expectMasks('an icon without the background mechanism does not authorize fallback', false);
await settleStartup();
items = [FINGERPRINT];
prompt.emit('mechanisms-changed');
expectMasks('do not attach a stale selection to a later mechanism', false);
controller.verifyStarted(DEVICE);
expectMasks('fresh selection rearms a genuine mechanism', true, icon, label, message);
settings.set_boolean('lock-screen-hint', false);
expectMasks('opt-out restores stock during a selection-only wait', false);
items = [];
prompt.emit('mechanisms-changed');
items = [FINGERPRINT];
prompt.emit('mechanisms-changed');
settings.set_boolean('lock-screen-hint', true);
expectMasks('mechanism reappearance cannot reuse the removed fallback', false);
settings.set_boolean('lock-screen-hint', false);
controller.fingerNeeded(DEVICE, true);
expectMasks('default off during an actual wait', false);
settings.set_boolean('lock-screen-hint', true);
expectMasks('opt in mid-wait', true, icon, label, message);
assert(message.text === place, 'The native label text must not be rewritten');

message.text = 'Password was incorrect';
hintStyle = false;
prompt.emit('prompted');
expectMasks('password error remains visible', true, icon, label);
message.text = place;
prompt.emit('prompted');
expectMasks('even identical text with non-hint type remains visible', true, icon, label);
message.text = 'Insert smartcard';
hintStyle = true;
prompt.emit('prompted');
expectMasks('unrelated hint remains visible', true, icon, label);
message.text = swipe;
prompt.emit('prompted');
expectMasks('swipe hint is also replaced', true, icon, label, message);

settings.set_boolean('lock-screen-hint', false);
expectMasks('opt-out restores the original actors', false);
settings.set_boolean('lock-screen-hint', true);
canShow = false;
controller.refresh();
expectMasks('mask both fingerprint surfaces even if the HUD cannot present', false, icon, label, message);
canShow = true;
controller.refresh();
expectMasks('resume when HUD is available', true, icon, label, message);

items = [FINGERPRINT, {role: 'foreign', iconName: FINGERPRINT.iconName}];
prompt.emit('mechanisms-changed');
expectMasks('ambiguous shared icon stays stock', false, message);

items = [FINGERPRINT, {role: 'passkey'}];
prompt.emit('mechanisms-changed');
expectMasks('preserve the other auth mechanism', true, icon, message);
icon.emit('destroy');
icon = new Signals({icon_name: FINGERPRINT.iconName});
prompt.emit('mechanisms-changed');
expectMasks('track recreated indicator actors', true, icon, message);
items = [];
message.text = '';
prompt.emit('prompted');
prompt.emit('mechanisms-changed');
expectMasks('no fingerprint mechanism means no hint', false);
items = [FINGERPRINT];
message.text = swipe;
prompt.emit('prompted');
prompt.emit('mechanisms-changed');
expectMasks('mechanism becomes available after reader starts', true, icon, label, message);

controller.fingerNeeded('/unrelated', false);
expectMasks('other devices do not stop this wait', true, icon, label, message);
controller.fingerNeeded(DEVICE, false);
expectMasks('ambiguous reader stop does not restore native paint', false, icon, label, message);
controller.verifyStatus(DEVICE, 'verify-no-match', true);
expectMasks('non-match keeps the existing verification masked', false, icon, label, message);
controller.verifyStatus(DEVICE, 'verify-disconnected', true);
expectMasks('terminal reader error restores native UI', false);
controller.fingerNeeded(DEVICE, true);
inputWell.mapped = false;
message.mapped = inputWell.mapped;
message.emit('notify::mapped');
expectMasks('do not draw the HUD over a blocked or unmapped prompt', false, icon, label);
inputWell.mapped = true;
message.mapped = inputWell.mapped;
message.emit('notify::mapped');
expectMasks('active prompt is shown again', true, icon, label, message);

dialogue._activePage = clock;
dialogue._adjustment.emit('notify::value');
expectMasks('no HUD during clock transition, but native fingerprint paint is still masked', false, icon, label, message);
dialogue._activePage = promptBox;
dialogue._adjustment.emit('notify::value');
expectMasks('the same wait can still be active', true, icon, label, message);
prompt.verificationStatus = status.NOT_VERIFYING;
prompt.emit('notify::verification-status');
prompt.emit('reset');
expectMasks('reset invalidates the old wait', false);
prompt.verificationStatus = VERIFYING;
controller.fingerNeeded(DEVICE, true);
prompt.emit('destroy');
expectMasks('prompt destruction restores still-live actors', false);
const newPrompt = new Signals({verificationStatus: VERIFYING, _inputWell: inputWell, _message: message,
    _userVerifier: verifier});
dialogue._authPrompt = newPrompt;
promptBox.emit('child-added');
expectMasks('replacement prompt masks before it receives the new wait', false, icon, label, message);

controller.fingerNeeded(DEVICE, true);
Object.assign(sessionMode, {currentMode: 'gdm', isGreeter: true});
sessionMode.emit('updated');
controller.fingerNeeded(DEVICE, true);
expectMasks('never replace hints in the greeter', false);
lock();
controller.fingerNeeded(DEVICE, true);
expectMasks('hook the new locked session', true, icon, label, message);
newPrompt.verificationStatus = status.VERIFICATION_SUCCEEDED;
newPrompt.emit('notify::verification-status');
expectMasks('verification completion keeps both native fingerprint surfaces masked', false, icon, label, message);
Object.assign(sessionMode, {currentMode: 'user', isLocked: false});
sessionMode.emit('updated');
expectMasks('mode pop does not unmask the still mapped successful dialog', false, icon, label, message);
message.mapped = false;
message.emit('notify::mapped');
expectMasks('unmapped message still leaves the indicator masked', false, icon, label);
dialogue.mapped = false;
dialogue.emit('notify::mapped');
expectMasks('unmapped successful dialog releases the masks', false);
dialogue.mapped = true;
message.mapped = true;
newPrompt.verificationStatus = VERIFYING;
lock();
controller.fingerNeeded(DEVICE, true);
controller.destroy();
expectMasks('extension disable restores native UI', false);
assert([sessionMode, screenShield, dialogue, promptBox, dialogue._adjustment, newPrompt, message]
    .every(actor => actor._handlers.size === 0), 'All lifecycle observers must disconnect');
print('Lock screen hint tests passed');
