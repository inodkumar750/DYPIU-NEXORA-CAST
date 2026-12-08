#!/usr/bin/env bash
# Puts an Android SDK on this laptop so cast-receiver-app can be compiled here.
# Everything it touches lives under C:/Users/DYPIU/android-sdk (+ a scratch download dir); it changes no
# Windows setting and never removes anything outside those two folders.
set -uo pipefail

SDK_ROOT="C:/Users/DYPIU/android-sdk"
DL_DIR="C:/Users/DYPIU/.nexora-dl"
ZIP_URL="https://dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip"
LOG="$DL_DIR/install-sdk.log"

mkdir -p "$DL_DIR" "$SDK_ROOT/cmdline-tools"
: > "$LOG"
say() { echo "[$(date +%H:%M:%S)] $*" | tee -a "$LOG"; }

# sdkmanager refuses to run without JAVA_HOME, and PATH-only java is not enough.
if [ -z "${JAVA_HOME:-}" ]; then
  JBIN=$(powershell.exe -NoProfile -Command "(Get-Command java).Source" 2>/dev/null | tr -d '\r')
  JAVA_HOME=$(dirname "$(dirname "$JBIN")" 2>/dev/null)
fi
export JAVA_HOME
say "JAVA_HOME=$JAVA_HOME"

if [ ! -x "$SDK_ROOT/cmdline-tools/latest/bin/sdkmanager.bat" ]; then
  say "Downloading command-line tools (~150 MB)…"
  curl -L --fail -o "$DL_DIR/cmdline.zip" "$ZIP_URL" >>"$LOG" 2>&1 || { say "DOWNLOAD FAILED"; exit 1; }
  say "Unpacking…"
  rm -rf "$DL_DIR/x"
  powershell.exe -NoProfile -Command "Expand-Archive -Force 'C:\Users\DYPIU\.nexora-dl\cmdline.zip' 'C:\Users\DYPIU\.nexora-dl\x'" >>"$LOG" 2>&1 || { say "UNPACK FAILED"; exit 1; }
  # The zip holds a folder called cmdline-tools; SDK layout wants cmdline-tools/latest.
  rm -rf "$SDK_ROOT/cmdline-tools/latest"
  mv "$DL_DIR/x/cmdline-tools" "$SDK_ROOT/cmdline-tools/latest"
  say "Tools in place."
else
  say "Command-line tools already present."
fi

SM="$SDK_ROOT/cmdline-tools/latest/bin/sdkmanager.bat"
WIN_SDK=$(cygpath -w "$SDK_ROOT" 2>/dev/null || echo "$SDK_ROOT")
export ANDROID_HOME="$WIN_SDK"
export ANDROID_SDK_ROOT="$WIN_SDK"

say "Accepting licences…"
yes | "$SM" --sdk_root="$WIN_SDK" --licenses >>"$LOG" 2>&1

say "Installing platform-tools, platforms;android-34, build-tools;34.0.0 (this is the long part)…"
"$SM" --sdk_root="$WIN_SDK" "platform-tools" "platforms;android-34" "build-tools;34.0.0" >>"$LOG" 2>&1
RC=$?
if [ $RC -eq 0 ]; then
  echo "$WIN_SDK" > "$SDK_ROOT/SDK_PATH.txt"
  say "SDK READY at $WIN_SDK"
else
  say "SDKMANAGER FAILED (exit $RC) - see $LOG"
fi
exit $RC
