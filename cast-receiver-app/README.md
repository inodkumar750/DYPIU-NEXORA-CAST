# Nexora Cast Receiver (local-test APK)

A **second, separate app** for one classroom TV. It installs beside the normal NEXORA TV app (different
application id, different name) and its only extra job is to receive a **Nexora Smart Cast** from a faculty
laptop while still showing the normal signage when nothing is being cast.

Nothing here is deployed. It is built on this laptop, from the uncommitted local code, for the Room 344 test.

## What is different from android-tv-app

| | NEXORA TV (campus) | Nexora Cast Receiver (this one) |
|---|---|---|
| Application id | `in.ac.dypiu.campuscast.tv` | `in.ac.dypiu.campuscast.cast` |
| Name on the TV | NEXORA | Nexora Cast Receiver |
| Server URL on first run | empty — typed on the setup screen | pre-set to this laptop, see below |
| Screen ID on first run | empty — typed on the setup screen | `DYPIU-CLASSROOM-344-TV` |
| Boots into | DYPIU-OS home + signage | the signage/cast page directly |
| Existing campus APK | unchanged, keeps working | untouched |

The pre-filled values are `BuildConfig` fields set in `app/build.gradle.kts`, overridable by environment
variables — no code edit needed when the laptop's college IP changes:

```bash
NEXORA_TEST_SERVER=http://10.40.5x.xx:5000 NEXORA_TEST_SCREEN=DYPIU-CLASSROOM-344-TV ./gradlew assembleRelease
```

## Build

Needs an Android SDK. This laptop had none, so `tools/install-sdk.sh` installs one under
`C:\Users\DYPIU\android-sdk` (command-line tools, `platforms;android-34`, `build-tools;34.0.0`). It changes
no Windows setting and touches no other folder.

```bash
export ANDROID_HOME="C:/Users/DYPIU/android-sdk"
cd cast-receiver-app
./gradlew --no-daemon assembleRelease
# output: app/build/outputs/apk/release/NEXORA-CAST-RECEIVER.apk
```

The release build is signed with the debug key unless `NEXORA_KEYSTORE_B64` (or the keystore env vars) is
set — fine for a test TV, not for the campus rollout.

## Install on the TV

Copy the APK to a pen drive (or use `adb install` when the TV has ADB over the network) and sideload it:
Settings → Devices → Apps → allow unknown sources → open the APK. Both apps can stay installed; the receiver
is the one you open for the class.

Without a pen drive, hand the TV (or a phone on the same Wi-Fi) a download link instead:

```bash
node tools/apk-download-server.cjs 8099     # Ctrl+C stops it
# then open  http://<laptop-ip>:8099/NEXORA-CAST-RECEIVER.apk
```

It serves only this one file, on its own port, and shares no code with the Nexora server on :5000. (The
project's `package.json` has `"type": "module"`, so this CommonJS script needs the `.cjs` extension.)

## What this APK cannot fix

It is still a browser inside an app. For a cast to land on the TV, the TV must be able to reach the laptop
server at `http://<laptop-ip>:5000` (and the cast's WebRTC media path). If the college Wi-Fi blocks the TV
from the laptop, no APK on that TV can receive anything — check with a phone on the same Wi-Fi: open
`http://<laptop-ip>:5000` and see if the Nexora login page appears.
