#!/bin/bash
# Copy the embeddable editor (node esbuild.js --embed) into an app bundle.
# Usage: copy_embed.sh <dist/embed> <App.app/Contents/Resources/embed>
# Host apps load these files from the installed Marker.app and
# check them against manifest.json, so the three files always travel together.
set -e

SRC="${1:?usage: copy_embed.sh <dist/embed> <destination>}"
DEST="${2:?usage: copy_embed.sh <dist/embed> <destination>}"

for name in marker-embed.js marker-embed.css manifest.json; do
    if [ ! -f "$SRC/$name" ]; then
        echo "Missing $SRC/$name; run node esbuild.js --embed first" >&2
        exit 1
    fi
done

# Start clean so a stale licence file cannot outlive its bundle.
if [ -e "$DEST" ]; then
    # Move to the Trash when the trash command exists (recoverable), else delete.
    if command -v trash >/dev/null 2>&1; then trash "$DEST"; else rm -rf "$DEST"; fi
fi
mkdir -p "$DEST"
cp "$SRC/marker-embed.js" "$SRC/marker-embed.css" "$SRC/manifest.json" "$DEST/"
if [ -f "$SRC/marker-embed.js.LEGAL.txt" ]; then
    cp "$SRC/marker-embed.js.LEGAL.txt" "$DEST/"
fi
