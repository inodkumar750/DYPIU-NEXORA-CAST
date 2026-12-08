#!/usr/bin/env bash
# Builds NEXORA-CAST-RECEIVER.apk on this laptop.
# The Gradle wrapper's built-in downloader cannot reach services.gradle.org from the college network (it
# times out), but curl can, so Gradle itself is fetched with curl once and kept at C:/Users/DYPIU/gradle-8.7.
set -uo pipefail

HOME_DIR="C:/Users/DYPIU"
GRADLE_DIR="$HOME_DIR/gradle-8.7"
PROJECT="C:/Users/DYPIU/Documents/GitHub/DYPIU-Digital-Signage-System-/cast-receiver-app"
DL="$HOME_DIR/.nexora-dl"
LOG="$DL/build-apk.log"
APK_REL="app/build/outputs/apk/release/NEXORA-CAST-RECEIVER.apk"

mkdir -p "$DL"; : > "$LOG"
say() { echo "[$(date +%H:%M:%S)] $*" | tee -a "$LOG"; }

export JAVA_HOME="C:/Program Files/Microsoft/jdk-17.0.21.102-hotspot"
export ANDROID_HOME="C:/Users/DYPIU/android-sdk"
export ANDROID_SDK_ROOT="$ANDROID_HOME"

if [ ! -x "$GRADLE_DIR/bin/gradle" ]; then
  say "Downloading Gradle 8.7 with curl (~130 MB)…"
  rm -f "$DL/gradle-8.7-bin.zip"
  curl -L --fail -o "$DL/gradle-8.7-bin.zip" \
    https://services.gradle.org/distributions/gradle-8.7-bin.zip >>"$LOG" 2>&1 \
    || { say "GRADLE DOWNLOAD FAILED"; exit 1; }
  say "Unpacking…"
  rm -rf "$DL/gx"
  powershell.exe -NoProfile -Command "Expand-Archive -Force 'C:\Users\DYPIU\.nexora-dl\gradle-8.7-bin.zip' 'C:\Users\DYPIU\.nexora-dl\gx'" >>"$LOG" 2>&1 \
    || { say "GRADLE UNPACK FAILED"; exit 1; }
  rm -rf "$GRADLE_DIR"
  mv "$DL/gx/gradle-8.7" "$GRADLE_DIR" || { say "GRADLE MOVE FAILED"; exit 1; }
fi
say "Using $( "$GRADLE_DIR/bin/gradle" -v 2>&1 | grep -m1 -o 'Gradle [0-9.]*' )"

cd "$PROJECT" || { say "PROJECT FOLDER MISSING"; exit 1; }
# lintVital is a code-quality gate for release builds; it pulls an extra jar from Maven, which the college
# network drops. Skipping it changes nothing inside the APK.
say "Assembling release APK (lint gate skipped; first run downloads Android build dependencies)…"
"$GRADLE_DIR/bin/gradle" --no-daemon --console=plain assembleRelease \
  -x lintVitalRelease -x lintVitalAnalyzeRelease >>"$LOG" 2>&1
RC=$?

if [ $RC -eq 0 ] && [ -f "$APK_REL" ]; then
  say "APK READY: $PROJECT/$APK_REL  ($(stat -c%s "$APK_REL") bytes)"
else
  say "BUILD FAILED (exit $RC). Last lines:"
  tail -n 30 "$LOG"
fi
exit $RC
