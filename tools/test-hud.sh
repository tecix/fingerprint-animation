#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Requires dbus-run-session and a GNOME Shell with --automation-script.
# FP_HUD_MEASURE_ONLY=1 tools/test-hud.sh /path/to/baseline also prints the counters.
set -eu

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
tree=${1:-"$here/.."}
work=$(mktemp -d /tmp/fingerprint-hud-test.XXXXXX)
trap '[ "$(realpath -- "$work")" != "$work" ] || rm -rf -- "$work"' EXIT

uuid=fingerprint-animation@tecix
extension="$work/data/gnome-shell/extensions/$uuid"
mkdir -p "$extension" "$work/config/glib-2.0/settings" "$work/home"
mkdir -m 700 "$work/runtime"
cp -R -- "$tree/$uuid/." "$extension"
glib-compile-schemas --strict "$extension/schemas"
printf '[org/gnome/shell]\nenabled-extensions=["%s"]\ndisable-user-extensions=false\n' "$uuid" > \
    "$work/config/glib-2.0/settings/keyfile"

cat > "$work/bus.conf" <<'EOF'
<busconfig>
  <type>session</type><listen>unix:tmpdir=/tmp</listen><auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*"/><allow receive_sender="*"/><allow own="*"/>
  </policy>
</busconfig>
EOF

unset DISPLAY WAYLAND_DISPLAY WAYLAND_SOCKET SESSION_MANAGER GDMSESSION XDG_SESSION_ID
unset XDG_ACTIVATION_TOKEN DESKTOP_STARTUP_ID NOTIFY_SOCKET GNOME_SHELL_JS GNOME_SHELL_SESSION_MODE
export HOME="$work/home" XDG_DATA_HOME="$work/data" XDG_CONFIG_HOME="$work/config"
export XDG_CACHE_HOME="$work/cache" XDG_RUNTIME_DIR="$work/runtime" XDG_SESSION_TYPE=wayland
export GSETTINGS_BACKEND=keyfile

dbus-run-session --dbus-daemon="$(command -v dbus-daemon)" --config-file="$work/bus.conf" -- sh -c '
    export DBUS_SYSTEM_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS"
    exec timeout 40 gnome-shell --mode=user --wayland --headless --no-x11 \
        --virtual-monitor 1280x720@60 --force-animations --automation-script "$1"
' sh "$here/test-hud.js"
