#!/bin/bash
# One-time Ollama setup for the LinkedIn AI Slop Filter extension (macOS).
# 1. Checks Ollama is installed
# 2. Allows Chrome and Safari extensions to call the Ollama API (OLLAMA_ORIGINS)
# 3. Pulls the default classification model

set -e

MODEL="${1:-qwen2.5:3b}"
ORIGINS="chrome-extension://*,safari-web-extension://*"

if ! command -v ollama >/dev/null 2>&1; then
  echo "Ollama is not installed."
  echo "Install it with:  brew install ollama"
  echo "or download from: https://ollama.com/download"
  exit 1
fi

echo "==> Allowing Chrome and Safari extensions to call Ollama (OLLAMA_ORIGINS)..."
launchctl setenv OLLAMA_ORIGINS "$ORIGINS"

# launchctl setenv does not persist across reboots; install a LaunchAgent to reapply it.
AGENT=~/Library/LaunchAgents/com.user.ollama-origins.plist
cat > "$AGENT" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.user.ollama-origins</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/launchctl</string>
    <string>setenv</string>
    <string>OLLAMA_ORIGINS</string>
    <string>chrome-extension://*,safari-web-extension://*</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
EOF
launchctl load -w "$AGENT" 2>/dev/null || true
echo "    Done (persisted via LaunchAgent)."

echo "==> Restarting Ollama so it picks up the new setting..."
# Ollama is launched with OLLAMA_ORIGINS passed explicitly: `open` hands the
# caller's environment to the app, so a terminal opened before this script ran
# would otherwise start Ollama with the old value.
if pgrep -x "Ollama" >/dev/null 2>&1; then
  osascript -e 'quit app "Ollama"' 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    pgrep -x "Ollama" >/dev/null 2>&1 || break
    sleep 1
  done
  if pgrep -x "Ollama" >/dev/null 2>&1; then
    echo "    ERROR: Ollama refused to quit, so it is still running with the old OLLAMA_ORIGINS."
    echo "    The new setting is saved. Quit Ollama yourself (menu-bar icon → Quit, or Activity Monitor),"
    echo "    then run:  OLLAMA_ORIGINS='$ORIGINS' open -a Ollama"
    echo "    and re-run this script to pull the model."
    exit 1
  fi
  OLLAMA_ORIGINS="$ORIGINS" open -a Ollama 2>/dev/null || true
elif pgrep -x "ollama" >/dev/null 2>&1; then
  echo "    Ollama appears to be running via 'ollama serve' in a terminal."
  echo "    Stop it and restart with:  OLLAMA_ORIGINS='$ORIGINS' ollama serve"
else
  OLLAMA_ORIGINS="$ORIGINS" open -a Ollama 2>/dev/null || echo "    Start Ollama manually (Ollama.app or 'ollama serve')."
fi
sleep 3

echo "==> Pulling model: $MODEL (a few GB on first run)..."
ollama pull "$MODEL"

echo ""
echo "Setup complete. Load the extension in Chrome (chrome://extensions → Load unpacked)"
echo "or Safari (./sync-safari.sh, then Settings → Developer → Add Temporary Extension → safari/)"
echo "and check the popup shows Ollama as 'running'."
