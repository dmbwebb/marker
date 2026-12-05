#!/bin/bash
# Build a disposable Marker variant app bundle (e.g. MarkerE2E) so tests and
# instrumented probes never have to quit the user's running /Applications
# Marker.app. Not installed or lsregistered; launch with `open -a <path>`.
#
# Usage: build_disposable.sh <AppName> [out-parent-dir] [swift-source]
#   build_disposable.sh MarkerE2E                 -> /tmp/MarkerE2E.app
#   build_disposable.sh MarkerProbe /tmp probe.swift  (instrumented source)
#
# Then: MARKER_APP=/tmp/MarkerE2E.app MARKER_PROCESS_NAME=MarkerE2E bash macos/test.sh
set -e

DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$DIR/.." && pwd)"
NAME="${1:?usage: build_disposable.sh <AppName> [out-parent-dir] [swift-source]}"
OUT_PARENT="${2:-/tmp}"
SRC="${3:-$DIR/MarkerApp.swift}"
APP_DIR="$OUT_PARENT/$NAME.app"

# Move to the Trash when the trash command exists (recoverable), else delete.
remove() { if command -v trash >/dev/null 2>&1; then trash "$@"; else rm -rf "$@"; fi; }

cd "$PROJECT_DIR"
node esbuild.js --macos
node esbuild.js --embed

if [ -e "$APP_DIR" ]; then
    remove "$APP_DIR"
fi
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

# Patch Info.plist so the executable, bundle id, and process name are the
# disposable variant's — System Events targets the process by this name.
sed -e "s|<string>Marker</string>|<string>$NAME</string>|g" \
    -e "s|<string>com.marker.app</string>|<string>com.marker.$(echo "$NAME" | tr '[:upper:]' '[:lower:]')</string>|g" \
    "$DIR/Info.plist" > "$APP_DIR/Contents/Info.plist"

cp "$PROJECT_DIR/dist/macos/editor.js" "$APP_DIR/Contents/Resources/"
cp "$PROJECT_DIR/src/webview/styles.css" "$APP_DIR/Contents/Resources/"
cp "$DIR/index.html" "$APP_DIR/Contents/Resources/"
cp "$DIR/Marker.icns" "$APP_DIR/Contents/Resources/" 2>/dev/null || true
# The optional bundled font (not redistributable, so absent from public checkouts).
if ls "$DIR"/fonts/*.ttf >/dev/null 2>&1; then
    mkdir -p "$APP_DIR/Contents/Resources/fonts"
    cp "$DIR"/fonts/*.ttf "$APP_DIR/Contents/Resources/fonts/"
fi
bash "$DIR/copy_embed.sh" "$PROJECT_DIR/dist/embed" "$APP_DIR/Contents/Resources/embed"

swiftc -framework WebKit -framework Cocoa "$SRC" -o "$APP_DIR/Contents/MacOS/$NAME"
chmod +x "$APP_DIR/Contents/MacOS/$NAME"
echo "Built $APP_DIR"
