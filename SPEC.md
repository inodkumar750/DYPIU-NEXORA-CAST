# SPEC — NEXORA SMART CAST (LAN classroom screen casting)

Integrate into the existing NEXORA app. No new app, no stack change, nothing existing removed.
Stream path: faculty laptop →(WebRTC, direct over LAN)→ classroom display. Server does auth,
timetable verification, receiver status, WebSocket signaling and session records only.

## 1. Users & roles
- Admin: users with menu `smartcast` → Smart Cast section (Dashboard, Classroom Devices, Faculty, Timetable, Sessions).
- Faculty: any existing user granted menu `faculty` → Faculty Portal (today's timetable, START CASTING).
- Receiver: the existing TV player (/tv) for a screen with casting enabled.

## 2. Database (migration 010, additive — existing data untouched)
- `screens` +`casting_enabled` (admin flag, default 0), +`casting_report` JSON (device reports
  {webrtc, receiver, at} — capability comes from the device, never assumed).
- `faculty_profiles`(user_id PK→users, faculty_id, department, subject, default_screen_id→screens, can_cast).
- `timetable_entries`(id, faculty_user_id, screen_id, department, subject, class_label,
  day_of_week 0-6, start_time, end_time, status Active|Cancelled, created_by) + history via lectures.
- `lectures`(id, timetable_entry_id NULL, faculty_user_id, screen_id, department, subject, class_label,
  lecture_date, start_at, end_at, status Scheduled|Ongoing|Completed|Cancelled|Missed, cancel_reason,
  reminded_at, created_by) UNIQUE(timetable_entry_id, lecture_date). Today's lectures are
  materialized lazily from active timetable entries on first access of a date (substitutes/cancels
  become lecture rows directly).
- `cast_sessions`(id, screen_id, faculty_user_id, lecture_id, status Waiting|Connecting|Live|Ended|Failed,
  end_reason, started_at, ended_at).
- `cast_logs`(auto id, session_id, screen_id, faculty_user_id, action, detail, actor, created_at).

Conflict rule (create/edit/substitute/reschedule): same faculty or same classroom overlapping in
time on the same day → 409 with the clash named; only Super/IT Administrator may override
(`force`), logged in cast_logs.

## 3. Server
- `npm i ws`; `server/services/castSignaling.js` — WebSocketServer on the existing http server at
  `/ws/cast`. Faculty connects with the session token, receiver with screenId + device_token
  (verified against `screens.device_token`). Relays JSON {t:'signal',sessionId,data} both ways;
  pushes `cast:start`/`cast:stop` to a screen; updates cast_sessions state from receiver reports.
  Serves as a fallback poll channel too (state read via REST if socket is down). ICE config:
  empty/STUN-less by default (LAN host candidates); `CAST_STUN_URL` env can add STUN. No TURN.
- `server/routes/casting.js` mounted at `/api/v1/casting` (authRequired+auditMutations):
  - Admin: GET /overview, GET/PATCH /devices(/:screenId castingEnabled, +POST /:screenId/test),
    GET /sessions, POST /sessions/:id/terminate, GET /logs, GET /faculty, POST /faculty,
    timetable CRUD (/timetable, /timetable/:id/substitute|cancel|reschedule), GET /timetable/views.
  - Faculty: GET /me/portal, GET /me/reminders (marks reminded), POST /sessions
    (checks: can_cast, current lecture assignment, casting_enabled, receiver online+WebRTC-ready,
    one active session per classroom; admin override flag), POST /sessions/:id/stop.
  - Device: report goes through existing device router — POST /device/:screenId/casting-report.
- `startBackgroundJobs` gains: lecture status ticking (Scheduled→Ongoing→Completed, Missed),
  10-min-before reminders, stale-session cleanup (socket closed >30s → Failed/Ended).

## 4. Frontend (same design system: deep purple / white / lavender / gold, rounded cards)
- New routes `smartcast` + `faculty` in PageRoute, Sidebar, rbac.ts, server ALL_MENUS,
  UserManagementPage menu checkboxes.
- SmartCastPage (tabs): Dashboard (devices online/offline, who's presenting, today's lectures,
  recent activity), Classroom Devices (casting toggle, test, heartbeat, live sessions),
  Faculty (profile + permissions), Timetable (daily/weekly/faculty views, create/edit/
  substitute/cancel/reschedule, conflict errors shown), Sessions & Logs (terminate).
- FacultyPortalPage: welcome, today's list, current/next, classroom status chip, big gold
  START CASTING → verify → getDisplayMedia → RTCPeerConnection to receiver over LAN; controls
  Stop / Reconnect / status / fullscreen / audio indicator; browser desktop notifications
  (permission asked once) + in-app reminder bell.
- Cast logic in `src/cast/facultyCast.ts` (peer connection, ICE, reconnect with resume) and
  `src/cast/tvReceiver.ts` (receiver socket, answer side, capability report, auto-return).
- TvPlayerPage gains a Receiver overlay (Ready to Cast / Waiting for Faculty / Connecting /
  Receiving / Connection Lost / Session Ended) with full-screen incoming video; reports
  {webrtc: typeof RTCPeerConnection !== 'undefined'} home; auto-returns to signage. Legacy
  tv-compat.html untouched; screens that never report are shown as "capability unknown".
- Monitoring page: Active Casting Sessions strip with terminate action.

## 5. Edge cases
- Receiver offline / casting disabled / outside lecture window / another presenter active →
  blocked with a specific message; admin override allowed and logged.
- Faculty network drop: receiver shows Connection Lost, waits ~20s for reconnect, then ends.
- Server restart mid-cast: sessions marked Ended(lost) at boot; signaling clients reconnect.
- No WebRTC on the TV browser → "not compatible" badge, start button explains why (honest,
  no invented hardware capability).

### Reminder channels (each one fires on its own; a broken channel cannot block another)
The lecture clock in `castCore.js` fires every channel for a lecture once, inside
`reminderLeadMinutes` (default 10) of its start, and each channel owns one stamp column
(`tv_cue_soon_at`, `tv_cue_now_at`, `notify_email_at`, `notify_push_at`) claimed with
`UPDATE ... WHERE id=? AND col IS NULL` before it sends, so a reminder is never repeated.
1. **Classroom display cue** — works with every laptop off; the player shows a gold card over
   normal signage ("Class starting soon/now") and the card disappears for a finished lecture.
   If the display is not connected the cue is stored and the cast log says so.
2. **E-mail** — needs SMTP_HOST / SMTP_USER / SMTP_PASS / SMTP_FROM on the server. Until then the
   lecture records `reminder-email-skipped` with that reason; nothing pretends a mail went out.
3. **Open Faculty Portal window** — a toast plus a desktop notification. Only works while a window
   of the portal is open, which is the limit this setup exists to get past.
4. **Installed app + real Web Push** (`server/services/castPush.js`, `public/nexora-sw.js`,
   `public/faculty.webmanifest`, portal "Class reminders" card) — the server holds one VAPID
   identity in `server/.vapid.json` (creating it on first use, never committed), the browser
   subscribes once per device into `push_subscriptions`, and Chrome delivers the reminder itself
   with no tab open. Honest limits: Chrome only allows install/push on `localhost` or `https`
   (so `http://192.168.137.235:5000` reports *unsupported*; use `http://localhost:5000/?portal=1`
   on that machine); the laptop must still be powered on and online; a subscription the browser
   drops (404/410) is deleted and logged, and 5 send failures retire it. Without `web-push`
   installed the reason is shown in the portal and logged as `reminder-push-skipped`. Once armed,
   the card offers **Send test reminder** (`POST /casting/me/push-test`) which uses the same
   delivery path and reports how many browsers Chrome actually reached.

## 5b. Bulk timetable import + classroom auto-open (manual path unchanged)

Manual "Add slot" stays exactly as it is. The import is a second way in, for a whole sheet at once.

**Sheet accepted:** `.xlsx`, `.xls`, `.csv`, `.tsv` (first sheet only). Columns are found by name,
not by position, and names are matched loosely (case, spaces, `_`/`-`, trailing notes ignored):
Day | Subject | Class/Section | Faculty name | Faculty e-mail | Faculty ID | Department |
Room/Classroom | Start | End. Any of those may be missing except Day, Subject, Faculty name or
e-mail, Room, Start, End. A header-only file is a template (`GET /casting/timetable/import/template`
serves one as CSV).

**Two steps, both checked on the server** (`POST /timetable/import/preview` then
`/timetable/import/commit`, multipart field `file`): the preview changes nothing and returns every
row with what it resolved to or why it cannot be used; commit re-reads the same uploaded file and
re-validates it, so nothing from the browser is trusted as an id.
- Day: name (`Mon`, `monday`, `2`) → 0–6; Sunday = 0.
- Times: `HH:MM`, `HH:MM:SS`, `h:mm AM/PM`, or an Excel time cell → 24-hour `HH:MM`; end must be
  after start.
- Faculty: matched by e-mail first, then by exact name after normalising (trim, collapse spaces,
  case); the e-mail column wins when both are given and disagree → row error, never a guess.
  `createFaculty` (opt-in, admin only) creates the missing account: role Monitoring User, menus
  `["dashboard","faculty"]`, random temporary password reported once in the result and never stored
  in plain text anywhere else — needed because e-mail reminders go to `users.email` of the owner.
- Classroom: matched by screen id → exact name → exact location → the bare room token in name or
  location (e.g. "Room 302" ↔ "CS Block 302"). Two or more matches → row error listing them.
- Row states: `ok` / `clash` (same faculty or room overlapping, existing `findTimeClash`, plus
  overlaps inside the same sheet) / `error`. Clashes are saved only with `force` by Super/IT
  Administrator, and each override is written to `cast_logs`. Duplicate of an identical Active slot
  already in the DB is reported as `duplicate` and skipped.
- Committed rows become `timetable_entries` (weekly, Active) through the same insert path as the
  manual form, then `ensureDayLectures(today)` so today's lectures and their reminders exist at
  once. Result: created / clashes-overridden / duplicates-skipped / errors, plus created accounts.

**Classroom auto-open** (`castAutoOpenTv`, a settings flag, admin toggle on the Classroom Devices
tab): the "class is starting now" cue already reaches the display from the lecture clock with the
faculty's name, subject, class and start time. With the flag on, that `at:'now'` cue takes the
screen over full-screen (deep purple card, faculty name + subject + room + start time, "Waiting for
<name> to start casting") instead of sitting in the corner; the normal signage is restored when a
cast begins, when the lecture ends (`clearCue`) or when the hold time runs out. Honest limit, stated
in the UI: the classroom screen can open itself, but the laptop cannot start sharing by itself —
`getDisplayMedia` needs a person to pick the screen, so the faculty still presses START CASTING.

## 5b. Faculty laptop installer (`desktop/`) — Windows .exe and macOS .app

Two separate installers, one per OS, installed per-user (no admin rights, no UAC prompt, nothing
outside that user's profile). Neither one replaces the web portal or the TV player: it is the same
portal, opened at the campus address by an installed program instead of typed into a browser, plus
the one thing a browser cannot do on a plain `http://10.x` LAN address — a **native desktop
reminder that shows when no browser window is open**.

| Part | What it is | Built/verified here? |
| --- | --- | --- |
| `desktop/win/` | C# tray app, compiled with `csc.exe` from .NET Framework 4.8 (already on every Windows 10/11). ~60 KB, no npm package, no bundled Chromium. | Yes — compiled and run on this PC |
| `desktop/win/NexoraSmartCastSetup.exe` | Installer: copies the app, makes Start Menu + Desktop shortcuts, sets start-with-Windows, adds an Add/Remove Programs entry | Yes |
| `desktop/mac/` | Same app in Swift (menu-bar) + `build-mac.sh` → `Nexora Smart Cast.app` and `.dmg` with `swiftc`/`hdiutil` | **No — needs a Mac.** Source + one script delivered |

**What the app does** (identical on both OSes):
1. Reads `settings.json` (`serverUrl`, `campusName`) written by the installer / `build-mac.sh`, or
   entered through the menu. No hardcoded IP in the binary — IT sets it once per campus.
2. Menu → *Open Faculty Portal* opens `<serverUrl>/?portal=1` in Edge/Chrome (or the default
   browser) as an **app window** (`--app=`), no address bar, own taskbar/Dock identity.
3. Listens on `http://127.0.0.1:47811/alert` (loopback only) for reminders handed over by the
   signed-in portal page, and shows them as a native notification: title + lecture text, click
   opens the portal. Origin must equal the configured campus origin, body capped at 600 chars.
4. *Start with Windows / Login Item* on by default, togglable from the menu.
5. No credentials, no tokens, nothing stored from the cast — the app never sees a password.

**The web half** (`src/cast/desktopBridge.ts`, ~30 lines): after an alert fires in
`facultyAlerts.ts` the portal also POSTs `{title, body}` to the loopback address, `mode:'no-cors'`,
inside `try/catch`. If the desktop app is not installed the request fails silently and nothing
about today's behaviour changes. A ping on load lets the portal say "Desktop app connected".

**Honest limits, stated in the UI and in `desktop/README.md`:** the app cannot start the cast by
itself (`getDisplayMedia` needs a person to pick the window); the macOS `.app` must be built on a
Mac and, to open without Gatekeeper's "unidentified developer" warning, signed with an Apple
Developer ID — otherwise faculty right-click → Open the first time.

## 6. Acceptance checklist
1. Build + `tsc --noEmit` clean; existing signage features unchanged.
2. Admin toggles casting on a screen; TV player shows Ready to Cast (reported, stored).
3. Timetable entry created; conflict for same faculty/classroom rejected with message.
4. Faculty sees today's lecture; START CASTING only inside window and when receiver ready.
5. Screen/window/tab picker appears; video appears full-screen on receiver; Stop returns to signage.
6. Terminate from admin works; session + activity rows exist for every step.
7. No mock data, no hardcoded faculty/rooms/timetables; DB drives everything.
8. Bulk sheet (xlsx or csv) previews with per-row reasons, commits only valid rows, re-checks
   conflicts on the server, and today's lectures appear with their reminder stamps.
9. An unknown faculty e-mail can be created by the import and that account can open the Faculty
   Portal (server `ALL_MENUS` includes `smartcast` and `faculty`).
10. With auto-open on, the display goes full-screen with that faculty's name and subject at class
    time with nobody touching it; with it off, the corner card is all that changes.
11. `NexoraSmartCastSetup.exe` installs for the current user without an admin prompt, leaves a Start
    Menu entry and an Add/Remove Programs entry, and the app appears in the system tray at logon.
12. `NexoraSmartCast.exe /selftest` starts the loopback listener, delivers one test reminder to
    itself and prints OK (proves the reminder path with no browser open).
13. With the app closed, the portal behaves exactly as before (no errors, no waiting, no new UI).
