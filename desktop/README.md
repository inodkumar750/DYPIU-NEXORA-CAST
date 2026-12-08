# Nexora Smart Cast — faculty laptop app

Two separate installers, built separately, for the two kinds of laptop the faculty have:

| | Windows (most faculty) | macOS |
|---|---|---|
| folder | [`win/`](win/) | [`mac/`](mac/) |
| built by | `win\build.ps1` | `mac/build-mac.sh` |
| result | `NexoraSmartCastSetup.exe` (installer) + `NexoraSmartCast.exe` | `Nexora Smart Cast.app` inside `NexoraSmartCast.dmg` |
| needs installed to build | nothing — uses the C# compiler already inside Windows 10/11 | Xcode command line tools **on a Mac** |
| built on this PC? | **yes, and tested** (see "Checked on this PC" below) | **no — impossible from Windows** |
| admin password needed | no (installs into that user's own profile) | no |

**Read this first: the `.app` cannot be produced on this Windows machine.** macOS will not let a Mac
`.app` be compiled, signed or notarized on any other operating system. What is delivered here for Mac
is the complete source (`mac/main.swift`), the `Info.plist`, the entitlements and a one-line build
script. Run `sh build-mac.sh` on any Mac — a lab iMac is enough — and you get the `.app` and the
`.dmg`. Anyone who tells you a Windows PC can build a signed Mac app is selling you something.

## Why the app exists at all

The browser refuses to show a reminder that arrives from a plain `http://` address — Web Push needs
HTTPS. So on a LAN address like `http://10.74.44.246:5000`, a class-start reminder would only appear
while a browser window is open. This app sits on the laptop, listens on `127.0.0.1:47811`, and the
Faculty Portal posts the reminder to it. The reminder then becomes a real Windows / macOS notification,
whether or not the browser is open.

Nothing changes if the app is not installed: the portal behaves exactly as before. The portal pings
`127.0.0.1:47811/health` once; if nothing answers it silently carries on with in-page reminders. You can
see which mode you are in on the **Faculty Portal** page (the sidebar item the faculty themselves see,
also reachable as `?portal=1`): the card **Class reminders** has a row **Nexora desktop app**. It is on
the faculty page on purpose — the app is installed per person, on their own laptop, not campus-wide.

## How faculty get it: a button, not a USB stick

Both build scripts copy their result into **`desktop/installs/`** (Windows: the setup `.exe`; Mac: the
`.dmg`, built on a Mac). The campus server offers whatever is in that folder as a download, and the
**Faculty Portal** page shows it: card **Class reminders** → **Nexora desktop app** → **Install on this
laptop (Windows)**. A faculty member clicks it, runs the file, done — no share path to remember, no
copying by hand. Nothing is invented: if the folder is empty the button is not shown and the page says
no installer has been published yet. The Mac button only appears once a Mac has produced the `.dmg`.

The file itself is not a secret (it holds nothing but the campus address), but it is served behind the
normal login, so nobody outside the campus accounts can pull it.

## What the app does, and does not do

It does three things: opens the Faculty Portal in its own window (no address bar, no tabs), keeps the
reminder listener open, and remembers the campus address. It puts an icon in the system tray (Windows)
or the menu bar (Mac) and can start with the laptop.

It does **not**: see or store a password or a login token (the browser keeps the login, the app only
holds a campus address); start a cast by itself (a person must choose the window to share — that is a
browser rule, not a Nexora rule); do any Google Chromecast / Miracast / AnyDesk type casting (Nexora
casts to Nexora displays only); or phone anything home — the only network it uses is the LAN address
you point it at.

## Windows — build it

```powershell
powershell -ExecutionPolicy Bypass -File desktop\win\build.ps1
```

Gives `desktop\win\dist\NexoraSmartCast.exe` (the app, ~22 KB) and
`NexoraSmartCastSetup.exe` (the installer, ~42 KB). Both run against the .NET Framework that is part of
Windows 10 and 11 — no runtime to install, no Electron, no bundled browser.

The build also prints **Campus address inside the installer: http://<ip>:5000**. It takes that address
from the machine that runs the build (its own LAN IPv4), so the installer carries the *real* server
address instead of the sample. Name another one with `-Server`, or your own file with
`-Settings <file.json>`:

```powershell
powershell -ExecutionPolicy Bypass -File desktop\win\build.ps1 -Server http://10.74.44.246:5000
```

## Windows — give it to faculty

**One file is enough.** `NexoraSmartCastSetup.exe` carries the app inside itself (an embedded resource,
`/resource:` at build time) and the campus address with it, so a faculty member downloads that single
file from the Faculty Portal, double-clicks it, and it installs. It no longer needs
`NexoraSmartCast.exe` beside it — that was the old handover-folder way, and it still works: a
`settings.json` or an `NexoraSmartCast.exe` next to the setup takes priority over the embedded ones.

That installs it **for the person who runs it**: the program goes in their own `%LocalAppData%` (along
with a copy of the setup, so **Settings → Apps → Uninstall** keeps working after they delete the
downloaded file), the campus address in `%APPDATA%\Nexora Smart Cast\settings.json`, a Start Menu entry,
an entry in **Settings → Apps**, and "start with Windows". No "Run as administrator", no UAC prompt,
nothing in `Program Files`, nothing machine-wide.

If the laptop was installed earlier with an address that no longer answers (a server whose IP changed),
re-running the setup fixes it: the setup tries the saved address, and only when that reaches nobody and
its own address does answer, it replaces it. An address someone typed on purpose is never overwritten.

Switches: `/server=http://<ip>:5000` and `/name="<campus>"` set them explicitly, `/desktop` also leaves a
desktop shortcut, `/quiet` no dialogs (for a login script), `/?` prints the list. To change the campus
address later, right-click the tray icon → **Set server address**.

Check any laptop in one line, with no browser and no login:

```
"%LocalAppData%\Programs\Nexora Smart Cast\NexoraSmartCast.exe" /selftest
```

Remove it: **Settings → Apps → Nexora Smart Cast → Uninstall**, or
`NexoraSmartCastSetup.exe /uninstall`. The campus address is kept on purpose, so a reinstall does not
have to be told again.

## macOS — build it (on a Mac)

```sh
cd desktop/mac
sh build-mac.sh
```

Gives `desktop/mac/dist/Nexora Smart Cast.app` and `desktop/mac/dist/NexoraSmartCast.dmg`.
Before building, put your campus address in the file the build copies into the app — either edit
`desktop/win/settings.sample.json`, or keep your own and pass it:

```sh
SETTINGS=~/dypiu-campus.json sh build-mac.sh
```

Then the first run on a faculty MacBook already knows the server; nobody types anything.

With an Apple Developer account, the same script also signs and notarizes, which is what removes the
"unidentified developer" warning entirely:

```sh
IDENTITY="Developer ID Application: Your Name (TEAMID)" APPLE_ID=it@campus.edu TEAM_ID=ABCDE12345 sh build-mac.sh
```

## macOS — give it to faculty

Copy `NexoraSmartCast.dmg` to the MacBook, open it, drag **Nexora Smart Cast** onto **Applications**.

Without notarization (the plain `sh build-mac.sh` route) macOS shows a warning the first time. One
right-click fixes it permanently: right-click the app → **Open** → **Open**. Tell faculty that; do not
ask them to change any Security setting.

The app lives in the menu bar as **N**. Its menu: Open Faculty Portal, the campus server it is using,
Set server address…, Start at login, Send me a test reminder, Quit.

To set it up from Terminal instead (a lab image, or someone who prefers one line):

```sh
"/Applications/Nexora Smart Cast.app/Contents/MacOS/NexoraSmartCast" --server=http://10.74.44.246:5000 --name="DYPIU Campus" --login
```

Check any MacBook in one line:

```sh
"/Applications/Nexora Smart Cast.app/Contents/MacOS/NexoraSmartCast" --selftest
```

Remove it: quit it from the menu, then move the app to the Trash. `--no-login` takes it out of Login
Items; the campus address stays in `~/Library/Application Support/Nexora Smart Cast/settings.json`.

## Checked on this PC (Windows half)

Run on this machine, not on paper — this is what the build above actually did:

* `NexoraSmartCast.exe /selftest` → `/health : nexora-smart-cast 1.0`, `/alert : queued`,
  `OK : reminders reach this laptop.`, exit code 0.
* **The one-file install, exactly as a faculty member does it**: `NexoraSmartCastSetup.exe` alone in an
  otherwise empty folder, run `/quiet` → exit 0, and the install folder came out with
  `NexoraSmartCast.exe` (22,528 bytes, extracted from inside the setup) plus a copy of the setup itself,
  the settings file, the Start Menu entry, the "start with Windows" value and the **Settings → Apps**
  entry whose `UninstallString` points at that copy.
* A laptop whose saved address was an old server IP that no longer answered, re-installed with a setup
  carrying the live one → it printed `Campus address was http://<old-ip>:5000, which does not answer;
  now http://10.74.44.246:5000.` and saved that. An address that does answer is left alone.
* `NexoraSmartCastSetup.exe /server=http://<ip>:5000 /name="DYPIU Campus" /quiet` → same result; running
  it a second time did the same thing again without duplication.
* The app started minimized; a test reminder posted to `127.0.0.1:47811` came back as
  `queued` and a Windows notification appeared.
* Starting a second copy left exactly one icon (the second copy notices the port is taken and exits).

**Not checked**: the macOS half. It has never been compiled or run, because that needs a Mac. Treat the
first run of `sh build-mac.sh` on a real Mac as the test; if `swiftc` reports anything, the message is
self-explanatory and it is a one-line fix.

## If a reminder does not appear

1. `…/NexoraSmartCast.exe /selftest` (or the `--selftest` line above on a Mac). OK there means the app
   side is fine and to look at the timetable instead.
2. **Faculty Portal** → **Class reminders**: the **Nexora desktop app** row says whether the portal can
   see the app on this laptop (green = seen, amber = never answered).
3. Is the reminder inside the casting window? A class reminder only fires in the minutes before a
   timetable entry that has a classroom assigned.
4. Windows Focus Assist / macOS Do Not Disturb will swallow notifications silently.
5. Port `47811` on `127.0.0.1` only — never opened to the network, so a firewall should not be
   involved. Two people logged into the same Mac at once: only the first gets the port.
