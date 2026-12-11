#!/bin/sh
# Compile the translations for a source checkout (including the GDM installer).
set -eu
cd "$(dirname "$0")/.."
UUID=fingerprint-animation@tecix

for po in po/*.po; do
    language=${po##*/}
    messages="$UUID/locale/${language%.po}/LC_MESSAGES"
    mkdir -p "$messages"
    msgfmt --check -o "$messages/$UUID.mo" "$po"
done
