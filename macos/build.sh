#!/bin/bash
# Build and install Marker.app
set -e

DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$DIR/.." && pwd)"
APP_DIR="$DIR/Marker.app"
INSTALLED_APP="/Applications/Marker.app"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

# Move to the Trash when the trash command exists (recoverable), else delete.
remove() { if command -v trash >/dev/null 2>&1; then trash "$@"; else rm -rf "$@"; fi; }

echo "=== Marker App Builder ==="
echo ""

# 1. Build the macos webview bundle and the embeddable editor other apps load
#    from Marker.app (Contents/Resources/embed/)
echo "Building editor bundle..."
cd "$PROJECT_DIR"
node esbuild.js --macos
node esbuild.js --embed
echo ""

# 2. Create .app bundle structure
echo "Creating app bundle..."
if [ -d "$APP_DIR/Contents/_CodeSignature" ]; then
    remove "$APP_DIR/Contents/_CodeSignature"
fi
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

# 3. Copy Info.plist
cp "$DIR/Info.plist" "$APP_DIR/Contents/"

# 4. Copy web resources into Resources
cp "$PROJECT_DIR/dist/macos/editor.js" "$APP_DIR/Contents/Resources/"
cp "$PROJECT_DIR/dist/macos/editor.js.map" "$APP_DIR/Contents/Resources/" 2>/dev/null || true
cp "$PROJECT_DIR/src/webview/styles.css" "$APP_DIR/Contents/Resources/"
cp "$DIR/index.html" "$APP_DIR/Contents/Resources/"
cp "$DIR/Marker.icns" "$APP_DIR/Contents/Resources/"
# The optional bundled font (not redistributable, so absent from public checkouts).
if ls "$DIR"/fonts/*.ttf >/dev/null 2>&1; then
    mkdir -p "$APP_DIR/Contents/Resources/fonts"
    cp "$DIR"/fonts/*.ttf "$APP_DIR/Contents/Resources/fonts/"
fi
bash "$DIR/copy_embed.sh" "$PROJECT_DIR/dist/embed" "$APP_DIR/Contents/Resources/embed"

# 5. Compile Swift
echo "Compiling Marker..."
swiftc -framework WebKit -framework Cocoa \
    "$DIR/MarkerApp.swift" \
    -o "$APP_DIR/Contents/MacOS/Marker"
chmod +x "$APP_DIR/Contents/MacOS/Marker"
echo ""

# 6. Install to /Applications as a real app bundle.
# LaunchServices/Spotlight can lose symlinked apps, especially when the target
# lives in Dropbox. Keep the source bundle here, but install a physical copy.
echo "Installing to /Applications..."
if [ -e "$INSTALLED_APP" ] || [ -L "$INSTALLED_APP" ]; then
    remove "$INSTALLED_APP"
fi
ditto "$APP_DIR" "$INSTALLED_APP"
codesign --force --deep --sign - "$INSTALLED_APP"
codesign --verify --deep --strict "$INSTALLED_APP"
"$LSREGISTER" -u "$APP_DIR" || true
"$LSREGISTER" -f "$INSTALLED_APP"
if command -v duti >/dev/null 2>&1; then
    duti -s com.marker.app net.daringfireball.markdown all || true
    duti -s com.marker.app .md all || true
    duti -s com.marker.app .markdown all || true
fi

echo ""
echo "=== Done! ==="
echo "Open Marker from /Applications or: open -a Marker path/to/file.md"
