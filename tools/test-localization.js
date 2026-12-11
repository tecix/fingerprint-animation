// SPDX-License-Identifier: GPL-2.0-or-later
// Pass a source or unpacked extension directory, with schemas compiled.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {bindtextdomain} from 'gettext';

const [directory, language] = ARGV;
if (!directory || !['ru', 'en'].includes(language))
    throw new Error('Usage: gjs -m tools/test-localization.js EXTENSION_DIR ru|en');

const root = Gio.File.new_for_commandline_arg(directory);
const [ok, bytes] = root.get_child('metadata.json').load_contents(null);
if (!ok)
    throw new Error('Cannot read metadata.json');
const metadata = JSON.parse(new TextDecoder().decode(bytes));
const domain = metadata['gettext-domain'];
if (!domain)
    throw new Error('Missing extension gettext domain');
bindtextdomain(domain, root.get_child('locale').get_path());

function check(actual, english, russian) {
    const expected = language === 'ru' ? russian : english;
    if (actual !== expected)
        throw new Error(`Expected ${expected}, got ${actual}`);
}

for (const [english, russian] of [
    ['Touch the fingerprint sensor', 'Приложите палец к датчику'],
    ['Reading fingerprint…', 'Считывание отпечатка…'],
    ['Fingerprint recognized', 'Отпечаток распознан'],
    ['Not recognized', 'Отпечаток не распознан'],
    ['Background blur', 'Размытие фона'],
])
    check(GLib.dgettext(domain, english), english, russian);

const source = Gio.SettingsSchemaSource.new_from_directory(root.get_child('schemas').get_path(), null, false);
const schema = source.lookup(metadata['settings-schema'], false);
const blurMode = schema.get_key('blur-mode');
check(blurMode.get_summary(),
    'Blur the background behind the HUD', 'Размывать фон за индикатором');
check(blurMode.get_description(),
    '"auto" blurs it while the Blur my Shell extension is running, "on" always does, "off" never does. Never applies on the lock or login screen.',
    'В режиме «auto» фон размывается, когда включено расширение Blur my Shell, в режиме «on» — всегда, в режиме «off» — никогда. Размытие не применяется на экране блокировки или входа.');

print(`PASS: ${language} gettext catalog and GSettings strings`);
