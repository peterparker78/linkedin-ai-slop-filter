#!/bin/bash
# Copies the files shared by the Chrome and Safari builds into safari/.
# Run after editing any of them, before (re)loading the Safari extension.
# safari/ keeps its own manifest.json, content.js, popup.html and popup.js.
set -e
cd "$(dirname "$0")"
for f in heuristics.js background.js styles.css; do
  cp "$f" "safari/$f"
done
echo "Synced heuristics.js, background.js, styles.css into safari/"
