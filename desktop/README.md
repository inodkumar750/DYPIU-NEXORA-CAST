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

This app is what reminds a faculty member about a class. Not a browser, not an installed website: the
about-ten-minutes-before-the-lecture notification and the "your lecture has started" one both come from
here, with every Nexora window closed and the laptop free to be restarted.

How it can do that alone: the server already knows whose class is due (`config.reminderLeadMinutes`,
10 minutes by default, repeated until the class is actually being cast). So once the Faculty Portal has
been opened and signed in on the laptop **once**, the page hands the app its own session on
`POST 127.0.0.1:47811/register` and the app asks `/api/v1/casting/me/alerts` by itself, every half
minute during teaching hours. Which class is due is never decided on the laptop — the app only turns
what the server says into a notification.

The reason it is a program and not a browser feature: the browser refuses to show a reminder that
arrives from a plain `http://` address (Web Push needs HTTPS), and the campus address is plain
`http://10.74.44.246:5000`. A normal program has no such rule.

Nothing changes on a laptop that never installed it: the portal behaves exactly as before. The portal
pings `127.0.0.1:47811/health` once; if nothing answers it silently carries on with in-page reminders.
You can see which mode you are in on the **Faculty Portal** page (the sidebar item the faculty
themselves see, also reachable as `?portal=1`): the card **Class reminders** has a row **Nexora desktop
app**. It is on the faculty page on purpose — the app is installed per person, on their own laptop, not
campus-wide.

> The old **install this website as an app** route is retired, and the code removes an install left
> behind by it on the next page load (worker unregistered, push subscription dropped, the leftover
> "Nexora Faculty Portal" shortcut deleted by the installer). It only worked on a secure address, and
> where it worked it was a second Nexora icon that did less than this app.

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

It does four things: asks the campus server for this teacher's reminders and shows them (see below),
keeps the local listener open for the portal to use while it is on screen, opens the Faculty Portal in
its own window (no address bar, no tabs) when asked, and remembers the campus address. It puts an icon
in the system tray (Windows) or the menu bar (Mac) and can start with the laptop.

## How reminders arrive (Windows)

The portal page hands over its bearer session once per sign-in — `POST 127.0.0.1:47811/register`,
loopback only, same origin check as the reminders — and `Session.cs` stores it in
`%APPDATA%\Nexora Smart Cast\session.dat`, encrypted by Windows for that Windows account alone
(DPAPI). It is never in the `.exe`, never in `settings.json` (IT copies those between laptops), never in
a log, never in `/selftest` and never in the tray menu, which only says *ready* or *waiting for a
sign-in*. It is a live login, which is why it gets that treatment; and it can only ever return that
teacher's own classes, because `/me/alerts` is scoped to the signed-in account.

`AlertPoller.cs` then asks the server on its own: every 30 seconds between 06:00 and 21:00, every ten
minutes outside those hours, and never while a portal window is answering a `/beat` (an open page posts
its own reminders, and two balloons for one class is a bug). It tries whichever address answered last,
then the one it opens its window on, then the campus address in `settings.json`, then the address the
page happened to be open on — so a hotspot at home and the college network both work without anyone
editing anything. A reminder is drawn once and remembered in `alerts-seen.txt`, so a restart in the
middle of the morning neither repeats today's nor misses the next. If the server says the session has
ended, the app forgets it and says once: *open the Faculty Portal and sign in again*.

Earlier versions could not do this — only the live page could work out what was due — so the app chased
the window instead: it watched the portal's beats (`POST 127.0.0.1:47811/beat` about every 20 seconds)
and reopened the portal if they stopped. That reopening, and the tray switch
**Keep reminders on (reopen the portal)** / `"keepPortalOpen"`, are gone. The beats stay, but only to
avoid double notifications and to tell `/selftest` whether a window is open. The newest beat is still
kept in `%APPDATA%\Nexora Smart Cast\portal-seen.txt`, so after a restart — or when Windows started the
app quietly at logon with `/min` — the app still knows this laptop uses the portal. `/selftest` reports
what it currently believes, and proves the route with `/beat-probe`, which answers without recording.

The Mac menu bar app does not do this yet: `desktop/mac/main.swift` opens the same kind of browser
window and would need the same session handoff and polling, built and tested on a Mac.

It does **not**: see or type a password (the browser logs in; the app is handed the session that login
produced, for that one account, and cannot ask for another); start a cast by itself (a person must
choose the window to share — that is a browser rule, not a Nexora rule); do any Google Chromecast /
Miracast / AnyDesk type casting (Nexora casts to Nexora displays only); or phone anything home — the
only network it uses is the LAN address you point it at.

The handoff needs the loopback port, so it is the one thing a strict firewall can block. Windows did
not need a rule added on this PC (`/selftest` proves the route); where a site policy does block
`127.0.0.1:47811`, reminders keep arriving inside the portal page and by e-mail, and nothing else
breaks. That firewall decision belongs to the college, not to this installer.

## Windows — build it

```powershell
powershell -ExecutionPolicy Bypass -File desktop\win\build.ps1
```

Gives `desktop\win\dist\NexoraSmartCast.exe` (the app, ~28 KB) and
`NexoraSmartCastSetup.exe` (the installer, ~47 KB). Both run against the .NET Framework that is part of
Windows 10 and 11 — no runtime to install, no Electron, no bundled browser. The size went up a few KB
when both started carrying a real Nexora icon (`assets\app.ico`, drawn by `make-icon.ps1` from the same
shapes and colours as the tray icon); without it Windows showed a program it does not know with the
generic coloured tile, on the Desktop, in the taskbar and in **Settings → Apps**.

The build also prints **Campus address inside the installer: http://<ip>:5000**. It takes that address
from the machine that runs the build (its own LAN IPv4), so the installer carries the *real* server
address instead of the sample. Name another one with `-Server`, or your own file with
`-Settings <file.json>`. Pass `-Server` on the college server machine, or the installer will bake in
whatever network the build laptop happens to be on:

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
downloaded file), the campus address in `%APPDATA%\Nexora Smart Cast\settings.json`, a **Nexora Smart
Cast** icon on their Desktop and in the Start Menu, an entry in **Settings → Apps**, and "start with
Windows". No "Run as administrator", no UAC prompt, nothing in `Program Files`, nothing machine-wide.

If the laptop was installed earlier with an address that no longer answers (a server whose IP changed),
re-running the setup fixes it: the setup tries the saved address, and only when that reaches nobody and
its own address does answer, it replaces it. An address someone typed on purpose is never overwritten.

Switches: `/server=http://<ip>:5000` and `/name="<campus>"` set them explicitly, `/quiet` no dialogs (for
a login script), `/?` prints the list. To change the campus address later, right-click the tray icon →
**Set server address**. (There used to be a `/desktop` switch to leave a desktop shortcut, which nobody
passed when faculty installed the app themselves — so the icon was missing on exactly those laptops.
The shortcut is always made now, and any leftover **Nexora Faculty Portal** icon from the retired
browser install is removed in the same step.)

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
