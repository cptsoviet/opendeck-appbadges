#!/bin/sh
# Runs plugin.js with the host's Node (NODE_BIN = the node-host wrapper set by the
# OpenDeck Flatpak override), so it can hear D-Bus badge signals, read app icons
# and launch apps outside the sandbox.
DIR=$(cd "$(dirname "$0")" && pwd)
exec "${NODE_BIN:-node}" "$DIR/plugin.js" "$@"
