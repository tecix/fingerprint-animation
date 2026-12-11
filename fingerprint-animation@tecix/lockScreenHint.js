// SPDX-License-Identifier: GPL-2.0-or-later

import GLib from 'gi://GLib';

export function supportsLockScreenHint(version) {
    // The unlock dialog and its fingerprint indicator are private Shell UI.
    return /^51\.\d+$/.test(version);
}

const FINGERPRINT = {role: 'fingerprint', serviceName: 'gdm-fingerprint', background: true};
const FINGERPRINT_ICON = 'fingerprint-auth-symbolic';
// Shell can advertise fingerprint before fprintd reports a wait. Cover that
// short handoff, but leave stock guidance if neither reader signal arrives.
// GNOME's legacy verifier may take 500 ms to publish the background item.
const STARTUP_GRACE_MS = 600;

export class LockScreenHint {
    constructor({sessionMode, screenShield, settings, show, hide, mask, shellGettext, status}) {
        Object.assign(this, {sessionMode, screenShield, settings, show, hide, mask, status});
        this._nativeTexts = new Set([
            shellGettext('(or place finger on reader)'),
            shellGettext('(or swipe finger across reader)'),
        ]);
        this._signals = [];
        this._dialogSignals = [];
        this._promptSignals = [];
        this._masked = new Map();
        this._resetAttempt();
        this._presented = false;
        this._connect(this._signals, sessionMode, 'updated', () => this._syncDialog());
        this._connect(this._signals, screenShield, 'lock-screen-shown', () => this._syncDialog());
        this._connect(this._signals, settings, 'changed::lock-screen-hint', () => this.refresh());
        this._syncDialog();
    }

    _connect(signals, object, name, callback) {
        signals.push([object, object.connect(name, callback)]);
    }

    _disconnect(signals) {
        for (const [object, id] of signals.splice(0))
            object.disconnect(id);
    }

    _isUnlockMode() {
        const mode = this.sessionMode;
        return mode.currentMode === 'unlock-dialog' && mode.isLocked && !mode.isGreeter;
    }

    _isVerifying() {
        const status = this._prompt?.verificationStatus;
        return status === this.status.VERIFYING || status === this.status.VERIFICATION_IN_PROGRESS;
    }

    _syncDialog() {
        const active = this._isUnlockMode();
        const shieldDialog = this.screenShield._dialog;
        // ScreenShield pops the mode before its animated group leaves the stage.
        const leaving = !this.sessionMode.isGreeter && shieldDialog === this._dialog &&
            this._prompt?.verificationStatus === this.status.VERIFICATION_SUCCEEDED &&
            shieldDialog?.mapped;
        const candidate = active || leaving ? shieldDialog : null;
        const dialog = candidate?._adjustment?.connect && candidate._promptBox?.connect &&
            typeof candidate._authIndicatorButton?.getItems === 'function' ? candidate : null;
        if (dialog !== this._dialog) {
            this._clearDialog();
            this._dialog = dialog;
            if (dialog) {
                const sync = () => this._syncPrompt();
                this._connect(this._dialogSignals, dialog, 'destroy', () => this._clearDialog());
                this._connect(this._dialogSignals, dialog, 'notify::mapped', () => this._syncDialog());
                this._connect(this._dialogSignals, dialog._adjustment, 'notify::value', sync);
                this._connect(this._dialogSignals, dialog._promptBox, 'child-added', sync);
            }
        }
        return this._syncPrompt();
    }

    _clearDialog() {
        this._dialog = null;
        this._clearPrompt();
        this._disconnect(this._dialogSignals);
    }

    _syncPrompt() {
        const candidate = this._dialog?._authPrompt;
        const prompt = candidate?._inputWell?.connect && candidate._message?.has_style_class_name
            ? candidate : null;
        if (prompt !== this._prompt) {
            this._clearPrompt();
            this._prompt = prompt;
            if (prompt) {
                const sync = () => this.refresh();
                this._connect(this._promptSignals, prompt, 'destroy', () => this._clearPrompt());
                this._connect(this._promptSignals, prompt, 'reset', () => {
                    this._resetAttempt();
                    this._messageService = null;
                    sync();
                });
                this._connect(this._promptSignals, prompt, 'notify::verification-status', () => {
                    if (!this._isVerifying() &&
                        prompt.verificationStatus !== this.status.VERIFICATION_SUCCEEDED)
                        this._resetAttempt();
                    this.refresh();
                });
                this._connect(this._promptSignals, prompt, 'mechanisms-changed', sync);
                this._connect(this._promptSignals, prompt, 'prompted', () => {
                    this._identifyMessage();
                    sync();
                });
                this._connect(this._promptSignals, prompt._message, 'notify::mapped',
                    () => this._syncDialog());
                this._identifyMessage();
            }
        }
        return this.refresh();
    }

    _clearPrompt() {
        this._prompt = null;
        this._messageService = null;
        this._resetAttempt();
        this.refresh();
        this._disconnect(this._promptSignals);
    }

    _resetAttempt() {
        this._endStartupGrace();
        this._startupGrace = true;
        this._waitingDevice = null;
        this._fallbackDevice = null;
        this._readerDevice = null;
    }

    _endStartupGrace() {
        if (this._startupId) {
            GLib.source_remove(this._startupId);
            this._startupId = 0;
        }
        this._startupGrace = false;
    }

    _isNativeHint(message) {
        return message.has_style_class_name('login-dialog-message-hint') &&
            this._nativeTexts.has(message.text);
    }

    _identifyMessage() {
        const message = this._prompt._message;
        const current = this._prompt._userVerifier?.currentMessage;
        if (!this._isNativeHint(message))
            this._messageService = null;
        else if (current?.text === message.text)
            this._messageService = current.serviceName;
        // Keep the source once Shell drains the queue: the label can outlive it.
    }

    verifyStarted(device) {
        if (!this._isUnlockMode() || !this._isVerifying() || this._waitingDevice !== null)
            return;
        // This fprintd broadcast is not tied to any Shell prompt. Treat it as
        // tentative until this prompt exposes the background fingerprint item.
        this._fallbackDevice = device;
        this._fallbackStarted = GLib.get_monotonic_time();
        this.refresh();
    }

    fingerNeeded(device, needed) {
        if (needed && this._isUnlockMode() && this._isVerifying()) {
            this._fallbackDevice = null;
            this._waitingDevice = device;
            this._readerDevice = device;
            this.refresh();
        } else {
            this.stop(device);
        }
    }

    fingerNeededInvalidated(device) {
        if (device === this._readerDevice && device === this._waitingDevice) {
            this._readerDevice = null;
            this._endStartupGrace();
        }
        this.stop(device);
    }

    verifyStatus(device, result, done) {
        // Non-match and generic errors (including a detection timeout) can
        // restart verification without closing this prompt. Let Shell own the
        // error message, but don't flash its waiting hint between attempts.
        const stopped = result !== 'verify-match' && result !== 'verify-no-match' &&
            result !== 'verify-unknown-error';
        if (done && stopped && device === this._readerDevice) {
            this.readerLost();
        } else {
            this.stop(device);
        }
    }

    readerLost() {
        this._endStartupGrace();
        this._waitingDevice = null;
        this._fallbackDevice = null;
        this._readerDevice = null;
        this.refresh();
    }

    stop(device) {
        if (device === this._fallbackDevice)
            this._fallbackDevice = null;
        if (device === this._waitingDevice) {
            this._waitingDevice = null;
            this.refresh();
        }
    }

    refresh() {
        const dialog = this._dialog;
        const prompt = this._prompt;
        const masks = [];
        let present = false;
        if (prompt) {
            const enabled = this.settings.get_boolean('lock-screen-hint');
            const indicator = dialog._authIndicatorButton;
            const items = indicator.getItems();
            const [fingerprint] = indicator.getItems(FINGERPRINT);
            const knownIndicator = fingerprint?.iconName === FINGERPRINT_ICON &&
                items.filter(item => item.iconName === FINGERPRINT_ICON).length === 1;
            const icon = knownIndicator ? indicator._iconsBox?.get_children()
                .find(child => child.icon_name === FINGERPRINT_ICON) : null;
            const inUnlock = this._isUnlockMode();
            const verifying = inUnlock && this._isVerifying();
            if (verifying && this._fallbackDevice !== null) {
                const attached = this._readerDevice === this._fallbackDevice &&
                    this._waitingDevice === this._fallbackDevice;
                const fresh = GLib.get_monotonic_time() - this._fallbackStarted <= STARTUP_GRACE_MS * 1000;
                if ((attached || fresh) && icon &&
                    prompt._userVerifier?.selectedMechanism?.serviceName !== FINGERPRINT.serviceName) {
                    this._readerDevice = this._fallbackDevice;
                    this._waitingDevice = this._fallbackDevice;
                } else if (attached) {
                    // Do not reuse the broadcast after Shell removes the background item.
                    this._readerDevice = this._fallbackDevice = this._waitingDevice = null;
                } else if (!fresh) {
                    this._fallbackDevice = null;
                }
            }
            const succeeded = prompt.verificationStatus === this.status.VERIFICATION_SUCCEEDED;
            const message = prompt._message;
            const knownFingerprint = this._messageService === FINGERPRINT.serviceName;
            if (this._readerDevice !== null) {
                this._endStartupGrace();
            } else if (enabled && verifying && this._startupGrace && !this._startupId &&
                (icon || knownFingerprint)) {
                this._startupId = GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, STARTUP_GRACE_MS, () => {
                    this._startupId = 0;
                    this._startupGrace = false;
                    this.refresh();
                });
            }
            if (enabled && (this._readerDevice !== null || this._startupId) && (verifying || succeeded)) {
                // Shell can paint the indicator independently of the prompt and
                // rebuild it on mechanisms-changed. Neither its first paint nor
                // its success fade is tied to fprintd's finger-needed signal.
                if (icon)
                    masks.push(icon);
                const label = indicator._descriptionLabel;
                if (knownIndicator && items.length === 1 && fingerprint.description &&
                    label?.text === fingerprint.description)
                    masks.push(label);

                // The localized background hint can precede the indicator.
                if (prompt._inputWell.mapped && message.mapped && knownFingerprint && this._isNativeHint(message))
                    masks.push(message);
            }

            const inPrompt = inUnlock && dialog._activePage === dialog._promptBox &&
                dialog._adjustment.value > 0;
            if (enabled && icon && prompt._inputWell.mapped && inPrompt && this._waitingDevice !== null &&
                prompt.verificationStatus === this.status.VERIFYING)
                present = this.show();
        }
        if (!present && this._presented)
            this.hide();
        this._presented = present;
        this._syncMasks(masks);
        return present;
    }

    _syncMasks(actors) {
        for (const [actor, {restore, id}] of this._masked) {
            if (!actors.includes(actor)) {
                actor.disconnect(id);
                restore();
                this._masked.delete(actor);
            }
        }
        for (const actor of actors) {
            if (!this._masked.has(actor)) {
                const restore = this.mask(actor);
                const id = actor.connect('destroy', () => this._masked.delete(actor));
                this._masked.set(actor, {restore, id});
            }
        }
    }

    destroy() {
        this._disconnect(this._signals);
        this._clearDialog();
    }
}
