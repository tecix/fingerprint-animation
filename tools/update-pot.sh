#!/bin/sh
# Refresh the translation template from the user-facing source strings.
set -eu
cd "$(dirname "$0")/.."
UUID=fingerprint-animation@tecix
POT=po/fingerprint-animation.pot

xgettext --package-name='Fingerprint Animation' --from-code=UTF-8 --add-location=file \
    --language=JavaScript --keyword=_ -o "$POT" "$UUID/extension.js" "$UUID/prefs.js"
xgettext --package-name='Fingerprint Animation' --from-code=UTF-8 --add-location=file \
    --join-existing --language=GSettings -o "$POT" "$UUID"/schemas/*.gschema.xml
