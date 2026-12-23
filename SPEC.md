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
  a public STUN server by default (`CAMPUSCAST_CAST_STUN_URL` overrides, `none` disables); optional
  `CAMPUSCAST_CAST_TURN_URL/_USER/_CREDENTIAL` add a TURN relay. `config.castIceServers()` is the one
  list both ends are given.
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
3. **Nexora desktop app** (`desktop/win`, `src/cast/desktopBridge.ts`) — the carrier for a faculty who
   is not looking at a browser. The portal hands the app its own bearer session once per sign-in
   (`POST 127.0.0.1:47811/register`, loopback only, origin-checked, stored DPAPI-encrypted in that
   user's `%APPDATA%`, never in the exe / settings / logs / tray menu), after which `AlertPoller` asks
   the same `GET /casting/me/alerts` every 30 s in teaching hours and turns what is new into a
   notification — deduped on `lectureId-kind-nudge` and remembered across restarts. It stands down
   while a portal window is beating, so no class notifies twice; a 401 clears the session and asks for
   one sign-in. Installed per person from the portal's download; the installer always leaves a
   **Nexora Smart Cast** Desktop and Start-menu shortcut (real icon compiled in, `/win32icon`) and
   starts with Windows. The Mac menu bar app has the window but not this polling yet.
4. **Open Faculty Portal window** — a toast plus an in-page desktop notification while it is open.
   The old fifth route, *install this website as an app + Web Push* (`public/faculty.webmanifest`, the
   runtime service-worker registration, `portalApp.ts`'s `enablePortalApp` / `promptInstall`, and the
   "Reminders with the browser closed" card), is **retired**: browser install and push only work on
   `localhost` or `https`, so on the plain campus address it offered nothing to the machines that
   needed it, and where it did work it put a second Nexora icon on the desktop that did less than the
   app above. `public/nexora-sw.js` is now a one-shot goodbye (unsubscribe, close its notifications,
   unregister), `retirePortalApp()` runs on first page load to clear a leftover install, `index.html`
   carries no manifest link so the browser stops offering the install, and the installer deletes a
   leftover "Nexora Faculty Portal" shortcut. Server-side the `push_subscriptions` table,
   `castPush.js` and `/casting/me/push-test` stay in place unused, so nothing already logged is lost
   and the route could come back with a real certificate.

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
- **Re-uploading the same sheet never creates a second copy.** A row that matches a slot already in
  the timetable (same faculty, same day, same start time) is matched, not added: exact repeats
  (also same classroom, end time, subject) are `duplicate`; rows that differ — room, end time or
  subject — are `update` ("would update a saved slot"), never a new slot. One sheet row may rewrite
  one slot only (a second row for the same slot is reported, not applied), and an `update` row is
  clash-checked again against everything except the slot it is about to rewrite.
- Commit takes `mode`: `append` (default — add only what is new, `update` rows are skipped with the
  reason "choose Replace with this sheet") or `replace` (the sheet wins its own classes: each match
  rewrites the slot it matched in place with the same `UPDATE` + `syncSlotLectures` an admin edit
  performs, so no class is ever inserted twice). The dialog asks which one to use only when the
  check actually found rows already in the timetable, and every sheet starts on `append`.
- Replace also offers `removeStale`, **off by default and only offered when the department AND the
  semester are both known** (so the sheet is compared against its own pile only): the still-Active
  slots of that department+semester the sheet no longer mentions are `cancelSlot`-ed — marked
  Cancelled, never deleted, history and sent reminders kept — with the list shown before committing.
  The directory of slots to match against is Active-only, so a replace cannot re-activate anything.
- Committed rows become `timetable_entries` (weekly, Active) through the same insert path as the
  manual form, then `ensureDayLectures(today)` so today's lectures and their reminders exist at
  once. Result: mode / created / updated-in-place / refreshed-tags / cancelled /
  clashes-overridden / duplicates-left-as-is / errors, plus created accounts, all also in `cast_logs`.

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
4. **Reminds on its own** (Windows): the app asks `GET /casting/me/alerts` itself, with the session the
   portal hands it (`POST /register` → `Session.cs`, DPAPI-encrypted per Windows account), every 30 s
   between 06:00 and 21:00 and every 10 minutes outside them, trying last-answered → its own portal
   address → `settings.json` → the address that handed over the session. New alerts only, keyed
   `date|lectureId|kind|nudge` in `alerts-seen.txt` so a restart neither repeats the morning nor skips
   the next; silent while a portal window is beating (that page notifies itself); a 401 clears the
   session and asks for one sign-in. Tray menu shows *Class reminders: ready / waiting for a sign-in*.
   Retired in its place: the old "reopen the portal when its beats stop" keep-alive and its
   `"keepPortalOpen"` switch, since nothing needs the window open any more. `/beat` and
   `portal-seen.txt` remain (double-notification guard, `/selftest`, `/beat-probe` which answers
   without recording). Not implemented on macOS.
5. *Start with Windows / Login Item* on by default, togglable from the menu, and a Desktop plus
   Start-menu shortcut with the Nexora icon compiled in (`make-icon.ps1` → `/win32icon`).
6. No password, ever, and nothing stored from the cast. The one credential it holds is the teacher's
   own session token, handed by their own browser over loopback, readable only by their own Windows
   account, cleared when the server says it expired — and it can only return that teacher's classes.

**The web half** (`src/cast/desktopBridge.ts`): `registerWithDesktop()` POSTs `{token, serverUrl}` to
the loopback `/register` (JSON, so it is origin-checked like the reminders) once a minute whenever the
page holds a token it has not handed over yet; `notifyDesktop()` still POSTs `{title, body}` after an
alert fires in `facultyAlerts.ts`, `mode:'no-cors'`, so a reminder also arrives while both are open;
`startDesktopPresence()` does the matching 20 s `/beat` (both started from `main.tsx` only when
`/health` answers, so a laptop without the app posts nothing). If the desktop app is not installed
every request fails silently and nothing about the page's behaviour changes. A ping on load lets the
portal say "Desktop app connected".

**Honest limits, stated in the UI and in `desktop/README.md`:** the app cannot start the cast by
itself (`getDisplayMedia` needs a person to pick the window); the macOS `.app` must be built on a
Mac and, to open without Gatekeeper's "unidentified developer" warning, signed with an Apple
Developer ID — otherwise faculty right-click → Open the first time.

## 5c. Classroom assets with screen groups (classroom-number casting)

Problem: one classroom often has several displays (e.g. A612 = projector + 2 TVs). Today a classroom
(`cast_classrooms`) links exactly ONE screen and a cast session targets exactly ONE screen, so faculty
must pick a single TV and the other screens in the room stay dark. Faculty should choose the
**classroom number only** and every screen filed under it must receive the cast together.

### 1. Concept — no new asset type
The classroom list already exists (Smart Cast → Timetable → Classrooms: name, room key, typed or
imported). We upgrade it from "one linked display" to "any number of displays": the screens a
classroom contains are its group. Grouping is automatic by classroom — 3 screens added = a 3-screen
group, 1 screen = plain single-screen cast. Same code path either way.

### 2. Database — migration `016_classroom_screen_group` (additive)
- New table `cast_classroom_screens (classroom_id VARCHAR(64), screen_id VARCHAR(64), PRIMARY KEY (classroom_id, screen_id))`,
  FK-style checks in code like the existing group routes do.
- Backfill: every existing `cast_classrooms.screen_id` is copied in, so current single-screen setups keep working untouched.
- `cast_classrooms.screen_id` stays (kept in sync = first linked screen) because timetable joins
  (`EFFECTIVE_SCREEN`, `cc.screen_id`) already use it; no join queries are rewritten.

### 3. Server
- `GET/POST/PATCH /casting/classrooms`: accept `screenIds: string[]` instead of one `screenId`.
  A screen may sit in at most ONE classroom (clear message naming the other classroom). Only
  registered, active displays accepted.
- `POST /casting/faculty/sessions`: accepts `classroomId` (or the old `screenId`, unchanged). Resolves
  the classroom to all its linked active displays, then applies today's per-screen checks
  (casting on, WebRTC reported, not held by another faculty, screen online via signaling).
  - ≥1 ready → creates ONE `cast_sessions` ROW PER SCREEN (same faculty + lecture, same batch id in
    `cast_logs`), responds `{ sessions: [...], skipped: [{name, reason}] }`.
  - 0 ready → 400 naming every screen and why (mirrors existing refusal wording).
- Stop / status / cue routes work per screen unchanged (a batch stops by session ids; the client holds them all).
- Lecture-start auto-open cue (`tv_cue_now`) and "waiting for faculty" card go to EVERY screen in the classroom, not just the first.

### 4. Faculty laptop (src/cast/facultyCast.ts)
- `start({ classroomId | screenId, ... })`: ONE screen-share prompt, ONE MediaStream, then one
  RTCPeerConnection per target screen (WebRTC sendonly ×N). Phases aggregate: "live on 2 of 3 —
  A612 TV-3 offline". A screen dropping mid-lecture does not disturb the others; End stops all.

### 5. Faculty portal UI (FacultyPortalPage)
- The display picker becomes a classroom picker when the lecture's classroom has linked screens:
  option reads `A612 — 3 screens (2 ready)` with the screen names listed under it. Classrooms with
  one screen and unlinked displays keep today's look. START CASTING disabled for the same reasons
  as now, with the existing blocked-message style.

### 6. Admin UI
- Classrooms tab: each row gains "Screens in this classroom" (checkbox list of registered displays
  grouped by building, same picker style as screen groups) and shows "3 screens · A612 TV-1, TV-2, TV-3".
- Classroom device management (CastDevices): adds a Classroom column so an admin sees at a glance
  which room each display serves.

### 7. Edge cases
- Classroom with no screens linked → lecture shows "no display registered in this classroom" (current behaviour).
- Screen unlinked from a classroom while casting → that screen's session ends; siblings continue.
- Deleting a classroom never deletes or frees nothing unexpected; its screens stay registered.
- Timetable slots keep working (they point at the classroom, which now fans out); typed-text rooms unchanged.
- Mixed online/offline at start: cast begins on ready screens, skipped ones are listed; joining late (TV reopens mid-lecture) picks up the still-live session like today.

### 8. Acceptance checklist (this feature)
- [ ] Admin files A612 TV-1/TV-2/TV-3 under classroom A612; device table shows all three under it.
- [ ] A display cannot be filed under two classrooms; message names the clash.
- [ ] Faculty picks "A612" once; all ready screens go live within seconds; portal says "live on 3 of 3".
- [ ] With TV-3 offline: cast starts on 2, message names TV-3 as offline; no blocked start.
- [ ] End casting stops every screen in the classroom with one click.
- [ ] Single-screen classroom and unlinked display still cast exactly as before (regression).
- [ ] Auto-open cue at class start appears on all screens of the classroom.

Note: the "Cast to device" dialog in the reference screenshot does not exist anywhere in this
codebase (searched src, dist and the sibling install) — this feature is built on the existing
"Start casting" flow, not on that mock-up.

## 5d. Classroom number picked while registering a screen (group forms by itself)

Problem: after 5c existed, an admin could only file displays under a classroom from the Smart Cast
Classrooms tab. The admin's flow is the other way round: registering the screen IS the moment they
know which room it belongs to. So the classroom must be chosen in the Register / Edit Screen dialog,
from a dropdown of every classroom number that already exists, and picking the number must put the
display into that room's group by itself — whether the room holds 1 display or 3.

### 1. Where the link lives
No new column on `screens`: the classroom↔screen link stays the authority it already is, in
`cast_classroom_screens` (+ `cast_classrooms`). The name is *joined into* the screen list by the
serializer, so `ScreenDevice.classroom` is read-only on the client and no migration is needed.

### 2. Server
- `classroomOptions()` in `services/castClassrooms.js` → `{ id, name, screenCount }` per room, by name.
- `GET /screens/classrooms` behind the screens menu (the classroom CRUD lives behind `canManage`, so
  the Screens UI needs its own read route).
- `assignScreenClassroom(screenId, name, actor)`: 404 if the screen is unknown; removes the display
  from every room it was in (so re-filing MOVES it, roommates untouched), find-or-creates the room
  (`source:'manual'`), inserts, refreshes the legacy `screen_id` mirror, writes one `cast_logs`
  entry. Early-returns when the classroom is unchanged, so ordinary screen saves log nothing.
  Empty/blank name = take the display out of any room ("not grouped").
- `POST /screens` and `PUT /screens/:id` accept `classroom` in the body and call it after the row is
  written; `PUT` no longer rejects a body that carries only `classroom`.

### 3. Screen Management UI
- Register Screen and Edit Screen gain a **Classroom** field (directly under Screen Name, in a tinted
  box so it is the first thing in the dialog): a dropdown of
  every classroom number with its live count (`A612 · 3 screens`), a first option
  "— Not grouped (corridor / reception display) —", a last option "+ Type a new classroom number…"
  that reveals a mono text box, and (edit only) the screen's own number if it is somehow not in the
  list. Normalising matches `A-612` / `A.612` to `A612`, so a number typed here joins the timetable's
  room instead of duplicating it.
- Hint under the field tells the truth about the cast: "Only display in A612, so a cast to A612
  reaches this screen alone" vs "A612 holds 3 displays — this one joins them, and a cast to A612
  reaches all of them".
- The Classrooms dialog (Smart Cast → Classrooms) gives every room three tick-boxes —
  **Projector / L-TV / R-TV** — instead of a list of other rooms' screen names. Ticking a role registers
  that display for the room (id `A612-PROJ` / `A612-LTV` / `A612-RTV`, name "A612 Projector" etc.,
  device type Projector / Smart TV, filed under that classroom number) so a cast to `A612` reaches exactly
  the ticked ones; the hardware can come later, the record is already in place and appears in Screen
  Management. Unticking a display that has never reported in deletes it again; one that has been Online
  is real hardware, so it is only taken out of the room and stays under Screen Management. A second list,
  "Or file a display that is already registered", still ticks any existing display into the room (a display
  already in another room is greyed with "in <that room>").
- In the Add/Edit slot dialog the classroom dropdown is the **only** choice: the old second field
  "Classroom display (optional)" is gone. Under the dropdown a read-only line "Displays this slot casts
  to" names the room's ticked displays (or says none are ticked yet, so the slot only sends reminders),
  and the dropdown options carry their count ("306 — 3 displays"). A slot stores the classroom number and
  no display id, so ticking or unticking Projector / L-TV / R-TV later changes what an **existing** slot
  reaches without editing the slot. An older slot that still points at one display keeps working until its
  classroom is re-picked, which converts it to room-driven.
- Saving with a new number typed and left blank is refused with a one-line message, not a silent no-op.
- The device table gains a **Classroom** column (mono chip, or "not grouped"), and the existing search
  box also matches classroom numbers — typing A612 lists that room's displays.

### 4. Acceptance checklist (this feature)
- [ ] Register Screen's Classroom dropdown lists every classroom number with its screen count.
- [ ] Choosing an existing number files the display there automatically — no other screen, no other
      tab involved; the table row shows the chip straight after save.
- [ ] A room with 1 display and a room with 3 both group correctly; the hint says "reaches this
      screen alone" for the first and "reaches all of them" for the second.
- [ ] "+ Type a new classroom number…" creates the room on save and the number appears in the
      dropdown afterwards (and in the Classrooms tab).
- [ ] Re-filing a display from A612 to B701 moves it (A612 keeps its other displays); choosing
      "Not grouped" removes it from its room.
- [ ] Editing a screen for an unrelated reason (name, building) leaves its classroom untouched and
      writes no classroom log entry.

## 5e. A names-only timetable sheet fills the Faculty list by itself

The college timetable lists faculty by **name** and has no e-mail column. Until now an upload could
only match an existing account, so a names-only sheet imported nothing and the Faculty list stayed
empty (the "Add faculty" form is the one-off / emergency path, not the way the list gets built).

### 1. Rule
A row whose faculty cannot be found is matched, in this order, and only then created:
1. e-mail column (when the sheet has one) → exact account e-mail;
2. Faculty ID column → `faculty_profiles.faculty_id`;
3. name → one and only one account name after squashing (spaces/dots/case ignored);
4. **address built from the name** at the domain the admin typed in the import dialog → an existing
   account with that address and a name that agrees is used (so an import never duplicates a login);
5. otherwise the row is a `newfaculty` row and commit creates the account.
Nothing is invented by the server: the address is built from the sheet's own name text plus the
**domain the admin supplies** (`dypiu.ac.in`, or a full address — only its domain part is used), and
the dialog says in words that the address was built from the name and must be confirmed with that
faculty member. No domain typed, or a domain that is not a valid host name → the row is reported
with exactly that instruction, never a silent guess.

### 2. Address from a name
Titles are dropped (`Dr`, `Prof`, `Professor`, `Mr`, `Mrs`, `Ms`, `Smt`, `Shri`, `Er`), the rest is
lower-cased, any run of non-letters/digits becomes a single `.` and leading/trailing dots are
trimmed: `Dr. R.  Patell` → `r.patell@dypiu.ac.in`, `Vinodkumar Jain` →
`vinodkumar.jain@dypiu.ac.in`. Two *different* names on the same sheet that would collapse to one
address make both rows an error asking for the e-mail column; an address that already belongs to a
differently-named account is an error too. The address is not stored anywhere except as the new
account's login e-mail (which the admin can edit later under Users).

### 3. Data flow (unchanged after that point)
`createFacultyAccount()` → `users` row (role `Faculty`, menus `["faculty"]`, status `Active`,
`password_hash` of a one-time `Nx-…` password, `last_login 'Pending first login'`) + a
`faculty_profiles` row (`can_cast = 1`) → the slot is inserted with that `faculty_user_id` →
`ensureDayLectures(today)` materialises the lectures and stamps their reminders, so each faculty
member's classes reach their own desktop-app notification and e-mail, and the classroom display cue
for the rooms that have a display. Created accounts appear in the Faculty tab, in the Add-slot
Faculty dropdown and in the faculty filter as soon as the dialog reloads.

### 4. Import dialog
Under the "create accounts…" tick, one extra field: **Faculty e-mail domain** (optional, remembered
only for this upload, never written to settings). Result report already lists every new account with
its address and its one-time password; rows whose address was built from the name are marked
"built from name" in the preview so the admin sees which logins the sheet invented.

### 5. Edge cases
- Sheet has no usable header row (a Day × period *grid*, merged cells, a title block): the error
  names the missing columns and points at the blank template — the grid layout is not guessed.
- Names-only sheet, tick unticked → every unknown name is an `error` row saying to tick it or add
  the e-mail column (behaviour as before).
- Two accounts with the same name → still an error asking for the e-mail column (never pick one).
- A sheet name that already has an account → that account is used, no new login, no password reset.
- The temp password is generated per account, shown once in the result and stored only hashed.

### 6. Acceptance checklist (this feature)
- [ ] A sheet with Day/Subject/Class/Faculty name/Classroom/Start/End and **no** e-mail column
      previews every row as "New faculty" once a domain is typed, and imports.
- [ ] A sheet name that matches an existing account (or its built address) reuses that account — no
      duplicate login, no password shown.
- [ ] Without a domain, such rows are reported as "cannot use" with the instruction to type the
      domain or add the e-mail column; nothing else in the sheet changes.
- [ ] Two different names that would collapse to one address are both reported, not imported.
- [ ] The result lists each new account (name, address, one-time password) and the Faculty tab /
      Add-slot Faculty dropdown show them after the dialog closes.
- [ ] Each new faculty member's classes appear in their own Faculty Portal / desktop-app
      notifications with the subject, time and classroom number from the sheet.

### 7. A Classroom column that names a registered classroom (added with 5c/5d)

The Classroom column is matched in this order, exactly like the manual Add-slot dialog:

1. a room in the Smart Cast → Classrooms list (`cast_classrooms`, matched on `room_key`, i.e.
   lowercase with spaces/`-`/`_`/`.` stripped, so `406`, `Block-A 406` and `blocka406` agree);
2. a display name or a display location;
3. a loose token match against the displays (only when it is unambiguous).

- Case 1 is answered by the **classroom itself**: the saved slot keeps the room number with
  `screen_id` NULL and `room_label` = the classroom, so the lecture reaches every display ticked for
  that room (projector, L-TV, R-TV) and follows the room if its displays change later. The importer
  never picks one display out of a classroom, and it never rewrites a registered classroom.
- Preview shows the count "**in classrooms with displays**" plus a per-row note naming the room and
  how many displays are ticked ("…so the lecture reaches all of them"; with 0 ticked: "…the TV joins
  later and the faculty reminders go out from now"). The result repeats the count.
- Only a room that is *not* in the classroom list is saved as typed (and registered as a new
  classroom when it is clean), counted as `typedRooms`.
- Every rejection in this file (bad e-mail domain, missing columns, empty sheet) is raised with the
  shared `badRequest()` from `server/utils/http.js` so it carries `expose` — the dialog shows the
  real sentence, not "Request failed."

- [ ] A sheet whose Classroom column says `406` (a classroom with 3 ticked displays) previews
      `in classrooms with displays = 3` and no "displays look similar, none was attached" note.
- [ ] After commit, `timetable_entries` for those rows have `screen_id` NULL and the room number in
      `room_label`; Start Casting from the faculty laptop lights all 3 displays.
- [ ] Typing `not a domain` in "Faculty e-mail domain" shows the sentence naming the bad domain.

### 8. Excel workbooks (`.xlsx`, `.xls`, `.xlsm`, `.ods`)

- Read with SheetJS; `.csv`/`.tsv`/`.txt` use the built delimited parser. Cap 25 MB per upload,
  4000 rows per tab.
- **Tab chosen, not assumed:** the first tab whose rows contain a header row is used (a cover page,
  a legend or a staff list in tab 1 is skipped). If no tab looks like a timetable, tab 1 is reported
  so the message can name the missing columns. The preview line shows the tab actually used
  (`TIME TABLE · 4 rows`) — check it before committing.
- The header row may sit anywhere in the first 12 rows, so a title/department block above the table
  is fine; column names are matched loosely (`Faculty Name`, `Faculty`, `Subject / Paper`,
  `Class / Division`, `Room No.`, `Start`, `End Time` …).
- Real Excel time cells (a fraction of a day), a hand-typed `9.30`, `9 AM`, `09:00:00`, `1630` and a
  full date+time serial all parse to `HH:MM`. Days accept `Monday`, `Mon`, `M`, `1`, `7`→Sunday.
- The Classroom cell is matched on its room token, so `406`, `Room No. 406` and `CS Block - 406` are
  the same classroom; two different rooms in one cell are never guessed.
- A *grid* sheet — days down the rows, periods across the columns, merged cells — is converted to one
  row per lecture before it is read (§9). Nothing else is guessed.
- [ ] A workbook whose timetable is in a later tab previews with that tab named and no missing-column error.

### 9. Grid timetables (days down the side, periods across the top)

The college's own sheets are drawn this way (`CET-SEM-1-IT-TIMETABLE.xlsx`: a `CET` grid tab plus a
`Class Allotment` tab), so the importer converts them instead of rejecting them.

- **Which tab.** A tab is accepted as a timetable only when it has *every* column a slot needs
  (Day, Subject, Faculty, Start, End). A tab with some of them — `Class Allotment` has Subject,
  Faculty and Room but no Day — is kept only as a fallback so the error message can name what is
  missing; a detected grid tab wins over it. Same rule for CSV: try columns, then grid.
- **Finding the shape.** Somewhere in the first rows there must be a period-header row: 2+ short
  cells like `I`, `II`, `Period 3`, `P4`, and one of the cells holds a lunch/break word (ignored as a
  period). The row under it (or the same row) usually holds the period times; if not, the times come
  from wherever they appear under those headings.
- **Only a real grid counts as a header.** A candidate is accepted when day names begin within four
  rows below it *and* the cells under those columns hold lecture text — so a block of numbers higher
  up the sheet (attendance columns `1 2 3 4 5 6` of marks, a code table) is not mistaken for the
  period header, which is what hid the real grid below it. A day row starts only at a written day
  name, never at a bare number.
- **Which row gives the times.** The row of `I, II, III …` headings is preferred over a row that
  merely holds times, because merged headings push the times one column sideways: when the times do
  not line up under their own heading but the row holds exactly one time per period, the times are
  paired with the periods in the order they are written. Otherwise the columns are trusted, and if
  neither works the sheet is rejected with the reason instead of importing wrong times.
- **Day rows.** A row whose first cell is a day (`Monday`, `Mon`, `M`, `1`–`7`) starts a block;
  everything until the next day row (or a legend row, capped at 12 rows) belongs to that day. Merged
  day cells and a day name repeated on several rows both work.
- **Reading a box.** Each period cell is one lecture. Its lines are classified: a line with a time
  range is the time, a line with a room token is the classroom, a line with an honourific or initials
  (`Prof.`, `Dr.`, `Faculty:`, `A.B. Kulkarni`) is the faculty, the remaining longest line is the
  subject. A cell with no lecture in it (LIBRARY, LUNCH, HOLIDAY, empty) is skipped.
- **Times.** Period times come from the sheet (`9:00 - 9:50`, `0900-0950`, Excel fractions); a time
  written inside the box wins. Afternoon periods whose header only says `VI` are lifted to after the
  lunch break using the order of the columns, so period VI is 14:00 and not 06:00.
- **Rooms.** A classroom is used only when it is written in the box itself. A block name in front of
  the number belongs to it (`SBC 905` stays `SBC 905`, not `905`). The subject→room legend and the
  `Class Allotment` tab are deliberately *not* used: with no Day column they cannot say which slot a
  room belongs to, and a wrong room sends the cast to the wrong TV. No room in the box → the row
  shows "no classroom" and the admin can fix it in the preview.
- **The preview says how it read the sheet:** `Grid timetable: days down the side, periods across the
  top. 14 lecture cells read from the "CET" tab — check each row below before saving.`
  (`layout: 'grid'` in the API response, `'columns'` for a normal table.)
- [ ] `CET-SEM-1-IT-TIMETABLE.xlsx` previews 200 with `layout=grid`, rows named per day, and a room
      only where the box wrote one.
- [ ] A long-format sheet still reads as before (`layout=columns`, "Read from row N: …").

## 5f. Department × semester uploads, and filters by both

The college keeps one timetable sheet per **department per semester** (e.g. BBA Sem 1 … Sem 6, then
CET Sem 1 … Sem 6, each with its own faculty). One upload must land tagged with its own department and
semester, so many sheets can be uploaded over the term without mixing up, and every Smart Cast section
can be narrowed to one department and/or one semester.

### 1. Where the values come from (in this order, per sheet)

| value | source |
| --- | --- |
| Department | the upload dialog's **Department** choice (applies to every row of that file) → else the sheet's own `Department` column per row → else blank |
| Semester | the upload dialog's **Semester** choice → else detected per row from `Class/Section` text, then `Notes`, then `Subject`, then the sheet tab name, then title rows above the header → else blank |

Dialog defaults are **"From the sheet"** and **"Detect from the sheet"**, so a sheet that already
carries its department/semester needs nothing typed. An explicit pick in the dialog wins over the
sheet (that is how a sheet without those columns is tagged correctly). Both choices are echoed back in
the preview and in the result ("Tagged as: BBA · Semester 1") so the admin sees what was applied.

### 2. Normalising a semester
`SEM-1`, `Sem 1`, `Semester I`, `I`, `1st`, `1-IT` all normalise to **`Semester 1`** (Arabic digits,
`Semester` prefix, canonical form stored in the DB, values up to 8). Text that is not a semester
stays as the sheet wrote it (≤ 40 chars) rather than being dropped. When some rows of a sheet carry a
semester and others do not, the blanks take the sheet's majority value.

### 3. Duplicate check
A row is "already in the timetable" only when day, time, subject, faculty, room **and semester** all
match, so uploading the Sem-2 sheet of the same subject/room does not get silently skipped.

### 4. Server
- migration `017_timetable_semester`: `timetable_entries.semester VARCHAR(40) NOT NULL DEFAULT ''`.
- `GET /timetable` accepts `?department=` and `?semester=` (exact match, blank = all).
- new `GET /timetable/facets` → `{ departments: [{value, slots}], semesters: [{value, slots}] }`, for
  the filter dropdowns and the counts beside them.
- `POST /timetable/import/preview|commit` accept `department` and `semester` form fields; both are
  re-checked on commit (commit re-analyses with the same options, so preview and commit cannot differ).
- Manual Add/Edit slot and the sheet rows carry the same `semester` field; a manual slot with no
  semester is still visible under every semester filter only when the filter is blank.

### 5. Frontend
- **Import dialog**: two selectors — Department (existing departments + "+ Type a new department…",
  same pattern as the classroom field) and Semester (Detect / Semester 1 … Semester 8). Changing
  either clears the stale preview, exactly like the account-creation tick. Preview table gains a
  **Class/Sem** column so the tags on each row are visible before commit.
- **Timetable tab**: Department and Semester dropdowns beside the existing classroom and faculty
  filters, applied to Weekly / By Day / By Faculty and the Classrooms panel.
- **Faculty tab**: Department filter (a teacher can appear in several semesters, so semester is not a
  faculty filter).
- Both remember the last pick while the page is open; blank = everything.

### 6. Acceptance checklist (this feature)
- [ ] The BBA Sem-1 sheet (which writes `BBA` and `BBA SEM-1 - Div-A`) previews with department `BBA`
      and semester `Semester 1` detected, with nothing typed.
- [ ] Choosing Department `CET` / Semester 3 in the dialog re-tags every row of the next preview.
- [ ] Uploading the same subject/room/faculty in Semester 2 is **not** reported as a duplicate of
      Semester 1; the same row twice in Semester 1 still is.
- [ ] Uploading the same sheet a second time asks what to do ("N of M rows are already in the
      timetable"); with **Add only what is new** the timetable is byte-for-byte unchanged, with
      **Replace with this sheet** each matched slot is updated where it stands and no class appears
      twice in the Timetable tab — however many times the same file is uploaded.
- [ ] An edited sheet (changed room / end time / subject) uploaded in Replace mode updates that slot
      in place instead of adding a second copy, and today's lectures for it follow the new details.
- [ ] "Also cancel the slots this sheet does not mention" is unticked by default, greyed out unless
      both Department and Semester are known, lists exactly what it will cancel, and leaves the
      cancelled slots visible as Cancelled (history kept).
- [ ] The Timetable tab filters by department, by semester, and by both together; clearing them shows
      everything again; the Classrooms panel counts follow the filter.
- [ ] The Faculty tab filters by department.
- [ ] A manually added slot with a semester appears under that semester's filter; the existing
      Weekly / By Day / By Faculty views and the classroom filter are otherwise unchanged.

## 5g. Faculty set up their own account (IT never needs their e-mail address)

**The problem.** A timetable sheet usually has names only. The import can build a Faculty account from
a name, but then the login name is an e-mail nobody owns (`r.patell@<domain>`), and the temporary
password is shown once in the import panel with no mail server to send it through. So the accounts
exist and nobody can open them.

**The answer.** Keep the accounts the import made — do not let strangers create new ones — and let the
owner *claim* their own account on the Faculty Portal login screen, before signing in. The admin may
put a setup code in front of it (spoken once, or pasted into the staff group); with no code saved the
claim needs nothing but an address on the allowed domain. Either way no e-mail address is needed from
IT: the faculty member types their own address and their own password.

**Two roles, one screen.**

*Admin (User Management → card "Faculty account setup"):*
1. **Setup code (optional)** — typed or generated (8 characters, letters and digits, no look-alikes),
   and **Allowed e-mail domain** (what comes after `@`). Both live in `university_settings.settings_json`
   under `accountSetup` as `{ enabled, codeHash, domain, updatedAt }`. The code is stored as a SHA-256
   hash, never in plain text, and only ever shown in the box the admin typed it into. An empty box on
   save **keeps** the stored hash (so changing only the domain does not need the code again); removing
   it takes the explicit `clearCode` flag from the card's "Remove the code" action, and setup then
   needs no code — the domain is the only gate, which is what the college asked for its ten teachers.
2. **Off by default.** Nothing is reachable on the login screen until the admin switches it on, so a
   campus console sitting on an open LAN answers 403 "Account setup is not open right now." The login
   page asks `GET /auth/setup/status` (`{ enabled, requiresCode, domain }`, public, rate limited, no
   names or counts in it) and does not draw the "No password yet?" link at all while `enabled` is
   false — before this the link was always there and led to a form the server refused.
3. **Make ready accounts** — a button that takes every Faculty account that has never signed in
   (`last_login = 'Pending first login'`, not Suspended, currently Active) and puts it in
   `status = 'Invited'` with a password hash nothing can match. `Invited` is the state the server
   already understands (first successful login activates it), so the temporary password stops working
   and the code is the only way in. If a faculty member never claims it, the admin can still set a
   password by hand in the Edit User dialog — no dead end.
   *That hash has to look like a normal one* (`scrypt:` + random hex, of bytes that are never stored):
   the server checks every account's hash at start-up and hands out a fresh temporary password to any
   that look broken, so a plain marker word would be quietly repaired away at the next restart and put
   a working password back on every account just made claimable. Found in testing, not on paper.

**Faculty (login page, `?portal=1` or the Faculty Portal window).** A line under Sign In:
*Not signed up yet? Set up your account.* Three steps in the same white panel, same
`#EBF1FC / rounded-xl` fields, same rose error box — no new look:
1. **Setup code** (only when the admin saved one) → `POST /auth/setup/lookup` → the unclaimed
   accounts, as cards showing *name, department and the address the sheet built* (the hint, so a
   person with two Dr. Patells can tell them apart). The card is picked, not typed. **With no code
   saved there is no box and no Continue**: the same list is asked for as this screen opens, so the
   teacher sees their own name instead of a question they cannot answer.
2. **Their own e-mail + password twice**, plus the name corrected if the sheet had it wrong.
3. **Done** → `POST /auth/setup/claim` → the server answers with a session token, so the portal opens
   straight away; no second sign-in.

**Server rules (public routes live in `server/routes/auth.js`).**
- `POST /auth/setup/lookup` and `POST /auth/setup/claim` are public, and each is behind its own
  `createLimiter` (10 and 8 per IP per 15 minutes) separate from the login limiters, so trying codes
  cannot lock a real account out of logging in — and a wrong code cannot be spammed.
- Code compared hash-to-hash with `crypto.timingSafeEqual`; a wrong code gives one message
  ("That setup code is not known.") that does not say whether an account exists. `codeAccepted()` is
  the single place this is decided: with no hash stored it accepts an empty code, and every other
  guard (enabled, domain, `Faculty` + `Invited` + not Suspended, password length, duplicate address)
  stays exactly as strict — dropping the code does not weaken what a claim can reach.
- A claim can only ever change an account that is **role `Faculty`, status `Invited`, not Suspended**
  and not already claimed. It cannot create an account, cannot change role or menus, cannot touch an
  Active or Suspended account, and cannot move the `users` row of anybody who already logs in.
- The e-mail must be well-formed, below 150 characters, end in the allowed domain, and not belong to
  any other account (checked before the update; the update is one statement keyed on the id).
- Password goes through the same `hashPassword` / `MIN_PASSWORD_LENGTH` (8) as everywhere else.
- Both steps write an audit line (`Faculty account set up by its owner`), and the claim signs a normal
  session token with the *new* e-mail, so the browser ends up logged in as that account.
- Nothing about a cast, a screen or console data is readable on these routes.

**Colours / typography:** unchanged — `#131E3A` brand panel, amber `#F59E0B` accent, `#EBF1FC` fields,
`#0F172A` submit, 13–14px body. The admin card uses the existing `CastCard`/table look of that page.

**Edge cases.** Code reused by ten faculty: allowed (it is a batch code, the account itself is the
limit). Two people claim the same account: the second gets "That account has already been set up."
A claim with an address already in the console: refused, saying so. Admin changes the code later: the
old code stops working for accounts still unclaimed. Someone closes the laptop mid-claim: nothing was
changed until the last step, so they start again. The login page's own error path ("Cannot connect to
NEXORA backend server") is untouched.

**Acceptance.**
- [ ] With setup off, `/auth/setup/lookup` answers 403 and the login page shows no setup link.
- [ ] `Make ready accounts` moves the never-signed-in Faculty accounts to Invited and their old
      temporary password no longer logs in.
- [ ] A valid code lists only Faculty + Invited accounts by name/department/built address — never an
      administrator, never an already-claimed account.
- [ ] A claim with the right code sets the real e-mail and the faculty's own password, opens the
      portal immediately, and User Management shows that account Active with the new address.
- [ ] The same claim rejected for: wrong code, an address outside the allowed domain, an address
      already in use, a short password, and an account already claimed.
- [ ] Ten claims with one code all work; an eleventh attempt on a claimed account is refused.
- [ ] With the code removed, `/auth/setup/status` says `requiresCode: false`, the login link says
      "…with your college e-mail address", and the name list opens with no box to type in.
- [ ] With no code, a claim is still rejected for an address outside the allowed domain, an address
      already in use, a short password, and an account that is not Faculty + Invited.
- [ ] Nothing about a cast, a screen or console data is readable on these routes.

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
14. With the app running and the portal open, `/selftest` prints `portal : a portal window answered N
    seconds ago`; closing the portal window during teaching hours brings it back within about 5
    minutes with one explanatory notification, and *Keep reminders on* off stops that.
    *(Compiled; not yet exercised with a signed-in portal on a real laptop.)*

---

# Server-routed cast media (fallback path when the direct laptop→TV path is blocked)

## 1. Why this exists
On the campus network the classroom TVs and the faculty laptops sit on **different subnets**
(measured: TV `10.120.0.232`, laptop/server `10.40.42.254`, one router hop between them). The
signalling socket works both ways, so the cast starts, the TV answers, the laptop says "ON AIR" —
but the WebRTC *media* never connects: STUN gives each side only private addresses, Chrome hides its
own addresses behind mDNS names the other subnet cannot resolve, and the router drops unsolicited
inbound UDP to the laptop. The TV's own receiver writes `receiver opened a new path` into the
session log each time its peer connection reports `failed`.

The fix is a relay: both the laptop and the TV already hold an **outbound** WebSocket to the server,
and outbound traffic is never blocked. So when the direct picture fails, the laptop encodes it and
sends it to the server on that socket, and the server forwards it to the TV. Same effect as a TURN
server, no new software, no firewall change, and it keeps working when the server later moves to the
VPS. Cost: about 1–2 seconds of delay and more load on the server, which is why the direct path is
always tried first.

## 2. Behaviour
* Direct WebRTC stays the preferred path. The relay starts only when a display has not said "the
  picture is on the wall" within the normal confirmation window, or reports failure.
* As soon as a real WebRTC video frame arrives on a display that was relaying, the relay for that
  display stops. The TV shows whichever path delivered a frame first.
* The faculty card says which route is in use: *"Relaying through the server — the classroom is on a
  different network, so the picture goes via the server (about a second delay)."*
* No chunk is ever queued on the server. Video that is two seconds old is worse than a blank screen,
  so a chunk for a display that is not there is dropped, and the display is nudged to ask for a fresh
  start (`relay-sync`) when it reappears — the laptop then restarts its recorder, which begins with a
  new keyframe.
* Stop casting / a closed socket / a finished session tears the recorder down. Nothing keeps
  recording the laptop's screen after the lecture ends.
* If the TV's browser cannot play streamed video (`MediaSource` missing — an old webOS), it says so
  honestly instead of showing a spinner forever.

## 3. Wire format
Binary frames on the existing `/ws/cast` socket, no new endpoint, no new port:

```
byte 0        0xC5  (cast media)
bytes 1..2    uint16 big-endian — length of the JSON header
bytes 3..     header  {"s": sessionId, "k": "init" | "chunk", "m": mimeType }   (init only)
rest          the recorder's media bytes
```

Server rules for a media frame: the sender must be the faculty who owns that session (the same
membership check as `relaySignal`), the session must still be alive, and there must be a receiver
socket attached to it. Anything else is dropped without a reply. Frame size cap raised from 256 KB to
2 MB so a chunk is not refused.

## 4. Acceptance checklist
1. `tsc --noEmit` and `vite build` clean.
2. On the same Wi-Fi (laptop and TV on one subnet) the cast still goes by WebRTC and nothing changes.
3. Across the subnets (the 355 room as it is now) the picture reaches the TV within about 15 s of
   START CASTING, with the faculty card naming the server route.
4. Audio travels with the picture when the faculty allowed audio.
5. Stop casting ends the recorder within a second; the server's CPU for that session drops to nothing.
6. The TV restarting mid-cast (or its socket dropping) resumes the picture without the faculty
   touching anything.
7. A faculty socket sending a media frame for a session it does not own moves no bytes.

---

# Pair a display by the code on its screen

## 1. What this is for
A TV that has just been switched on (or freshly installed) shows a six-character code and nothing else.
Until now the only place that code could be typed was the CMS **Screens → Pair a TV** dialog, which a
faculty member has no access to — so a brand-new display sat on its code screen while the teacher was
told to "type the screen id manually". Now the same code can be entered in the **Faculty Portal** cast
card, which adopts the display on the spot: it registers the screen, switches casting on for it, files
it under the teacher's own classroom and selects it, so START CASTING works immediately afterwards.
IT keeps the CMS route; both routes use the same code, the same table and one shared adoption function.

Users: a faculty member standing in the room with the TV showing its code; an IT administrator using
the CMS as before.

## 2. The two screens and how they relate
**TV (existing `TvPairingPage`)** — keeps exactly what it has: logo, "Pair this display", the code at
88 px, the countdown. What changes is the copy under it: instead of "open the NEXORA CMS → Screens →
Pair a TV → Adopt TV" (which a teacher cannot open), it gives the three-step guide, the same order a
person actually follows:

1. **Install** — nothing to install on the TV; the Nexora player is already running.
2. **Check the network** — the laptop must be on the same Wi-Fi network as this display.
3. **Enter this code** — on the laptop, open the Faculty Portal → Class casting → "Pair a display",
   and type the six characters above.

The TV cannot know its own room number or Wi-Fi name before it is paired, so it shows none — what it
does show, in the same order the portal lists them, is the code, the countdown and the three steps.
Which of several TVs is which is settled by the code itself: the card on the laptop answers with the
name it gave the display, and that name is the pairing message the teacher sees.

**Faculty Portal cast card** — the Classroom block keeps its picker at the top, unchanged. Under the
picker, one compact row of about 2 / 3 + 1 / 3 on desktop (stacked below 600 px, never side by side at
narrow widths):

- left: the existing `<select>` "Choose a classroom…" with its two option groups;
- right: a small outlined box **"Pair a display"** holding a 6-character input (upper case forced,
  anything that is not a letter or a digit dropped, `maxlength="7"` so the space the TV shows between the
  two halves can be typed and is simply ignored, wide letter-spacing so it reads like the TV's code) and a
  **PAIR** button;
- under the row, the three-step guide in one short numbered line list, in `12px` muted text, shown only
  while nothing is paired.

The paired display then appears as the existing display card (name, live/offline pill, readiness line)
and is selected in the picker, so nothing else in the card had to change: START CASTING already accepts
a `screenId`.

## 3. Colours and type
No new colours. `#290044` heading/label text, `#500071` → `#8A2A78` button, `#F0E6F5` card fill,
`#EEE3B0` focus/gold accent, `#E6E0EC` input border, `#8A7A98` muted copy; TV screen stays `#0F051D`
with `#EEE3B0` code. Typography unchanged (existing heading + body fonts); the code input is
`16px/600` monospace with `letter-spacing: 0.3em` so a typed character reads cleanly at arm's length.
One `rounded-lg` radius for the input, one `rounded-xl` for the pairing box, matching the card it sits in.

## 4. Behaviour and data
- Code entered → normalised to A–Z0–9 upper case, spaces dropped → `POST /api/v1/casting/me/pair`
  (faculty-only, `requireFaculty`). Rate limited like the other pairing endpoints.
- Server looks the code up in `pairing_requests`:
  - **no row / expired** → 404 "No display is showing that code right now. Look at the TV: the code
    changes every 10 minutes — type the six characters it shows now."
  - **row already claimed** (IT adopted it a minute ago, or the teacher pairs the same TV again) →
    no new screen; the existing screen is returned and re-selected.
  - **row waiting** → adopt it: allocate a free `DYPIU-TV-####` id, `INSERT INTO screens` with
    `casting_enabled = 1`, then claim the code with that id, which is what makes the TV's own 3-second
    poll jump into the player.
- Adoption is one shared service function, used by both this route and the admin
  `POST /screens/pair-verify` (that INSERT used to leave `casting_enabled` at its default `0`, which is
  why an adopted TV kept answering "Casting is switched off").
- Filing: if the teacher teaches in a room today (the lecture happening now, else the next one) and that
  lecture names a room, the new display is filed under that classroom with the existing
  `assignScreenClassroom()`; with no room to go by it stays unfiled and appears under "Displays not
  filed under a classroom".
- The TV row's own IP is recorded when the code was created; if the display is unreachable from a
  different network than the laptop's, the card still pairs it and reports the real state (offline /
  not connected) rather than pretending.
- `claimPairingCode()` must be the only thing that consumes the code. `pairingStatus()` deletes the row
  on its first "paired" read, so the faculty route claims once, server-side, and never reads status.

## 5. States the box must show
`empty` (placeholder "Code from the TV"), typing (button enabled at exactly 6 characters), hover/active
on PAIR, visible focus ring, `busy` ("Pairing…" with the button disabled), success (green line: the
display's name + which classroom it joined), wrong code (404 wording above, red, input keeps the code so
it can be retyped after checking the TV), expired code on the TV (same wording, plus "the code changes
every 10 minutes"), a display that is offline (paired successfully, but the card says offline and names
what to check), a display that reports no WebRTC (paired, with the sentence naming it), and a second
attempt on a code that IT adopted between the two clicks (returns the existing screen, says so).

## 6. Edge cases
- Two teachers enter the same code at the same moment: only one `UPDATE` claims it, the second gets the
  already-paired answer, not a duplicate screen.
- The TV's countdown hits zero between looking at it and pressing PAIR → the 404 wording, no half state.
- The code is typed with the space the TV shows between the two halves → normalised, not rejected.
- A lowercase code / extra characters → normalised to the first 6 valid characters.
- Pairing an Android TV that is already registered under another name: the claim already happened, so
  the existing screen comes back; no second row is created for the same TV.
- A faculty account with no lectures today → pairs fine, the display is simply unfiled.
- An account with no `faculty` menu and not a cast administrator → 403, same as the rest of `/me/*`.
- The TV app is on an old build without pairing → nothing to enter for it; the CMS route still works.

## 7. Acceptance checklist
1. `tsc --noEmit` and `vite build` clean; the server files parse (`node --check`).
2. A freshly installed APK shows a code; typing that code in the Faculty Portal pairs it without
   touching the CMS, and the TV leaves its code screen within about 3 s.
3. The display's card shows it as ready (not "Casting is switched off") straight after pairing, and
   START CASTING puts the picture on that TV.
4. A classroom the teacher teaches in today gets the new display filed under it, and the classroom
   picker shows the room instead of the loose display.
5. A wrong or six-character-mismatched code is refused with wording that says what to look at.
6. Re-pairing an already-adopted TV returns the same display, and no duplicate `screens` row appears.
7. The CMS **Screens → Pair a TV** route still works and now also leaves casting switched on.
8. The three-step guide on the TV matches the guide on the portal, and neither mentions the CMS to a
   faculty user.

## 5h. A brand-new person creates their own account the first time they open the portal

**The problem.** A person who has never used NEXORA installs the desktop app and opens it. The app only
opens `https://studious-seagreen-leopard-55.hostingersite.com/?portal=1`, and with no saved session the
server-backed login screen appears — so "it must ask for login" is already true. What is missing is the
other half: there is nowhere to *create* an account. The only self-service path (§5g) can **claim** a
name the admin's timetable import already made; it cannot create one, and on this campus it is switched
off (`GET /auth/setup/status` answers `enabled:false`), so the login screen offers one button — Sign In —
and a new teacher is stuck until IT types a password for them.

**The answer (the college's choice: "any `@dypiu.ac.in` address, no code").** The login screen in the
portal window offers both paths from the start: **Sign in** and **Create account**. Creating one takes a
name, a college e-mail address and a password typed twice; the server checks the address really is on the
college's own e-mail domain, creates a **Faculty, portal-only, Active** account, and signs them straight
in — no second sign-in, no approval wait. §5g (claim a waiting name) stays exactly as it is; a name the
import made is still claimed, never duplicated.

**Where the switch lives.** One config blob as today: `university_settings.settings_json.accountSetup`
gains `openRegistration`. `enabled` still controls the §5g claim screen only. **`openRegistration`
defaults to true when the key is absent**, so this works the moment the code is deployed without anyone
remembering to switch it on, and the admin card in User Management ("Faculty account setup") gets a
second checkbox to turn it off. `GET /auth/setup/status` grows `{ …, registration, domain }` where
`domain` is the *effective* domain: what the admin typed, or else the built-in `COLLEGE_EMAIL_DOMAIN`
(`dypiu.ac.in`, overridable by the environment). The login page draws the Create-account path only when
`registration` is true, so it never offers a form the server will refuse.

**Server — `POST /api/v1/auth/register` (public, its own limiter 12 tries / 15 min / IP).**
Checks, in this order, each with its own wording: `registration` open → name 2–120 chars → address
matches `EMAIL_RE` and `inDomain()` the effective domain → password `MIN_PASSWORD_LENGTH`…200 → the two
passwords match → the address is not already taken. Then it reuses the account shape the admin form
already writes (`server/routes/users.js`): `newId('usr')`, `role='Faculty'`,
`allowed_menus = JSON.stringify(parseAllowedMenus(undefined, 'Faculty'))` = `["faculty"]` (nothing else
— `src/utils/rbac.ts` turns that single menu into the portal window, never the console),
`status='Active'`, `department` left to the account default, `last_login = formatLoginTimestamp()` (this
step signs the person in, and the value is also the marker that says "this account has an owner").
Reply is the same shape as `/auth/login`: `{ success, token, user }`, plus a `logActivity('auth', …)`
line and `invalidateUserCache`. The unique index on `email` is the real duplicate guard (`ER_DUP_ENTRY`
→ the 409 wording, not a stack trace). No role, menu or status is ever taken from the request body.

**Honest risk, written down.** There is no mail server in this system, so nothing proves the person
typing `someone@dypiu.ac.in` owns it. Anyone on the internet who can type an address on that domain can
give themselves a Faculty portal account and reach START CASTING. What keeps the damage small: the
account is portal-only (no media, no screens, no users, no settings), it is visible in User Management
where the admin can suspend it, the domain and password rules are checked on the server, the endpoint is
rate limited and audited, and one checkbox closes it. This is a deliberate trade the college asked for
its ten teachers, not an oversight.

**Login page states.** Tab row above the fields (`Sign in` | `Create account`), underline style, portal
window only and only when the server says registration is open; the console's plain login keeps its
single form. Both tabs keep the existing look: `#EBF1FC / rounded-xl` fields, `#0F172A` submit, rose
error box, eye toggle on the password. Error text comes from the server, one box, never a toast. Create
account shows its own button label (`Create account and sign in`), greyed with a spinner while the
request is in flight; a failed attempt leaves the typed address and name, clears the passwords.

**Signing in with an address that has no account yet.** The likeliest first move of a new teacher: type
the address from the ID card, press Sign In, and get "Invalid email or password." — which reads as a
wrong password, so they hunt for the password or phone the IT desk. While `openRegistration` is open the
server answers that one case with its own wording and a machine-readable `code:"no_account"`, and the
login card shows an amber box naming the address with one button, **"Create the account for this
address"**, that switches to the Create-account tab with the address already carried over (the caret
lands on Full name). Two guards keep it honest: the server adds the code only when self-registration is
actually open, and the card only draws the box where the tabs exist, so nobody is pointed at a form the
server would refuse. An address that *does* have an account still gets the plain "Invalid email or
password." with no code, and the attempt still counts against the rate limit, so this is not a free
address checker — `/auth/login` never reveals anything `/auth/register`'s duplicate reply does not.

**Edge cases**
- The address already exists → "That e-mail address already has an account. Sign in, or use Forgot
  password…" wording that pushes to the Sign in tab; nothing is overwritten.
- Sign in with an address nobody has created → the amber box above, not a dead end; with registration
  closed it is the plain invalid-credentials 401 again.
- The address matches a waiting §5g row (Faculty, `Invited`, `Pending first login`) → says the account
  is waiting for them under **Set up your account**, so the import's name is claimed instead of a second
  account standing next to it.
- An address on a look-alike domain (`dypiu.ac.in.evil.test`, `@dypiul.ac.in`) → refused; `inDomain`
  only accepts the domain itself or a sub-domain of it.
- Two people submit the same new address in the same second → the unique index decides, the loser gets
  the duplicate message.
- Password shorter than `MIN_PASSWORD_LENGTH` / the two fields differ → the message names which field.
- No network / server down → the same "Cannot connect to NEXORA backend server." line the sign-in form
  already uses; the person stays on the form and can retry.
- Rate limit hit → the server's "try again in N minute(s)" wording, and a real person who is locked out
  can still sign in on the other tab (separate limiter).
- The student's own laptop has a saved session, so they will not see this screen until they press Sign
  out (or open the address in a fresh browser profile).

## 5i. A classroom number sets its own floor, and every classroom list runs in floor order

Asked for after room 700 was added in the Classrooms box and appeared between two unrelated numbers:
*"while we adding classroom number and screen the classroom number should add numericaly with orders…
the top should start from 1st floor automaticly, while adding with number it should set according."*

**The rule.** In this building the floor is written into the room number: the hundreds part is the floor,
so 300–399 sit on the 3rd floor, 400–499 on the 4th, 612 (or `A612`) on the 6th, 700 on the 7th. So
the floor is **read from the number**, never typed and never stored — `cast_classrooms` has no floor
column and gets none: a stored copy would disagree with the number the moment a room is renamed. One
front-end helper owns the reading, `src/utils/classroomOrder.ts`:

- `roomNumber(name)` → the digit run in the name (`700` → 700, `A612` → 612, `Room 214` → 214).
- `floorOfRoom(name)` → `Math.floor(number / 100)`, but only when the number reaches 100. A room whose
  number does not reach 100 (`Lab B-2`, `Seminar Hall`, `Room 7`) has no floor to read and is not
  invented one; it is filed under the **Ground Floor** caption at the end of the list. That is a caption
  for the unnumbered rooms only — this campus has no ground floor among its *floors* (the floor words in
  `src/data/floors.ts` are unchanged), and a room that does carry a number is never pulled off it: a
  `1006` reads as the 10th floor, not as ground.
- `floorLabel(n)` → `3rd Floor`, matching the words the campus floor list already uses
  (`src/data/floors.ts`), so a room and the screen standing in it name the same floor.
- `sortClassrooms(list)` → **1st Floor held at the very top** (it is the floor people look for first in a
  long list — the student asked for it "in starting"), then every other floor from the top of the
  building **down**: 7th, 6th, 5th, 4th, 3rd, and 2nd last; room numbers ascending inside a floor (`302`
  before `355`, and `355` before `1006`), and names with no readable number last, under Ground Floor.
  It sorts a copy, by any object with a `name`, so all five lists share it.

**Where it shows.** Every place a classroom list is drawn: the Classrooms box (Smart Cast → Timetable →
Classrooms), the timetable slot's classroom dropdown, the All-classrooms filter on the Weekly board, the
Screen Management "Classroom" dropdown, and the Faculty Portal's cast picker. The server's
`ORDER BY c.name` stays as it is — a stable, floor-blind fallback — because "which floor does this number
sit on" is how the campus reads a room, and that reading lives in the one front-end helper.

**The Classrooms box makes the order visible.** The rooms are grouped under a small caption naming the
floor (`1st Floor`, `7th Floor`, `4th Floor`, …, and `Ground Floor` for the names with no readable
number — the student asked for that wording in place of "Other rooms"), so the list
reads top-down the way the building does, instead of a wall of numbers the admin has to sort by eye.
Each row's meta line gains the floor it was read from, and the add box says out loud, while the number is
still being typed, where it will land — `355 → 3rd Floor`. A mis-typed number is caught before the Add
press, which is the only place a wrong floor would otherwise be noticed.

**Edge cases**
- A number below 100 (`Room 7`, `Lab B-2`) → no floor invented for it, filed under `Ground Floor` at the
  end of the list.
- A block letter in front of the number (`A612`, `B-4`) → the digits are still read (`A612` → 6th floor);
  `B-4` has no 3-digit number and goes under `Ground Floor`.
- A renamed room (`355` renamed to `Lab 3`) → moves to the group its new name reads as, on the next
  refresh; nothing has to be re-filed, because nothing was stored.
- Rooms from a timetable import go through the same helper, so a sheet cannot push the order out.
- A four-digit number (`1006`) → read as the 10th floor, nothing truncates it; in the descending list it
  sits just below the pinned 1st Floor, above the 7th.
- The floor words for a screen's own location (`settings.campusFloors`) are not touched here — adding
  classroom 700 does not silently add a `7th Floor` to the campus location list. That list stays the
  admin's, under **Manage campus locations**.

**Acceptance checklist (this feature)** — all six checked on 2026-12-13; the student confirmed the order
in the browser ("Now it's working correctly", "Yes now the order is correct").
- [x] Rooms 302, 355, 400, 700 typed in that order appear as 302, 355, 400, 700, under captions
      `7th Floor`, `4th Floor`, `3rd Floor` — 1st Floor would be above all of them if a 1xx room existed.
- [x] The add box names the floor as the number is typed (`355 → 3rd Floor`) and says nothing for a name
      it cannot read.
- [x] Each row shows its floor; a room under 100 shows none and sits under `Ground Floor`.
- [x] The slot editor's classroom dropdown, the All-classrooms filter, the Screen Management dropdown and
      the portal's cast picker are in the same order (all four read the same sorted list).
- [x] `Ground Floor` appears only as the caption for rooms whose name carries no readable number.
- [x] `npm run lint` (tsc) exits 0, and the order itself was checked against the real helper
      (`.probe/floorOrder.check.mjs`): 1st, 10th, 7th, 6th, 5th, 4th, 3rd, 2nd, Ground Floor.

---

# 5j. A cast runs until the teacher stops it, and the sound goes where he chooses

Asked for on 2026-12-13: *"while casting after some time the cast is disconnected automatically it should
not happen, it should stay continuous properly until user stop cast by him"*, and *"the sound is not coming
while video playing, when I touch the screen then it comes… what for non-touch screen TVs… make a button
from the desktop app in the casting portal like audio on TV: on click then audio will play on TVs, it off
then it plays audio on their device"*.

## 1. A lecture ends when a person ends it

The server only ever ends a session on a human decision — the presenter's STOP, an admin terminate, casting
switched off, or an override by another cast. Those four reasons are the whole vocabulary, and the TV prints
`Ended` only when the server told it to. Everything else that reaches the laptop as `Ended` (a signaling
socket that closed on a Wi-Fi blip, a TV whose player restarted and left its old socket behind, a server
restarting under a live cast) is a machine, and a machine does not decide to end a class.

So the sender treats a machine-ended session as another disconnect: unless the reason reads as one of the
four human decisions, and while this laptop is still holding a live screen, the peer is opened again on the
same session id. The same rule covers the clock: a display that has already painted a frame of this lecture
is no longer given up on after the ten-minute recovery window — it moves to a slow 20-second retry and stays
`Reconnecting` with the reason in its own line, because a set-top box that rebooted is not a cancelled class.
A display that never showed a single frame is still reported as failed: that is the wrong television, and
silence about it would be worse.

Two things used to end a healthy cast from the laptop side, and neither is a decision: the machine going to
sleep, and the tab sitting hidden while the browser throttles its timers. While a cast runs the engine asks
the browser for a screen wake lock (released on STOP and on dispose, re-asked whenever the tab comes back —
Chrome drops it on hide and never hands it back), and on every return to the foreground every display that
is not `Live` is pushed to try again immediately instead of waiting for a throttled timer.

## 2. The Sound switch and the volume slider

A wall-mounted television is not going to be touched mid-lecture, so the choice belongs to the teacher and
is made on **Your cast right now**: `Sound on the TV(s)` / `Sound on my laptop`, a real
`role="switch"` button with the volume icon and a one-line explanation of each position. Asked for again on
2026-12-13 — *"i need here for tv sound controller to make increase and decrease sound from here only"* —
the same card got a slider under that switch, so loudness is also decided at the desk.

- **Where it lives:** in the cast engine (`state.soundOn`, `state.soundLevel`), not in the card's own React
  state — the engine has to carry the same choice to a display that joins late, to one whose player restarts
  mid-class, and to one that reconnects over a brand-new path. Both are remembered per session on the server
  (`sessionSounds` holds `{ on, level }`) and replayed to a receiver that rejoins after a reboot, so a
  television that comes back at half-time finds the sound where he left it, at the loudness he left it.
- **How it travels:** `{ t: 'sound', sessionId, on, level }` over `/ws/cast`, authorised exactly like the
  join it belongs to, relayed to that screen's receiver socket. The two halves ride in one message on
  purpose: a teacher who flips the switch and moves the slider in the same second must never leave a
  display with the new volume and the old switch. The receiver's own `wantedSound` and `wantedVolume` are
  what a new `startPlaying` starts from, so both survive a player restart on the television itself.
- **On:** the display unmutes. A TV that refuses without a press says so on its own screen and on the card,
  instead of pretending.
- **Off:** the display mutes and the sound stays on the laptop; the television stays quiet, remote untouched.
- **The slider:** 0–100 % in steps of 5, with the number printed next to it, and greyed out while the sound
  is on the laptop (there is nothing over there to turn down). `engine.setVolume()` clamps the value, the
  server clamps it again, and the receiver clamps a third time, so no tab can put 15 or −3 on a television.
  It writes `video.volume`, which is the loudest the *browser* may allow; the television's own speaker
  setting sits on top of it and no browser can reach that, so the card says so rather than over-promising.
  Slider at zero means silence, not a stopped picture — the lesson keeps running.
- The picture never depends on it: if a player refuses an unmuted start, it retries muted and keeps showing
  the lesson rather than losing the screen over the noise.

## 3. Acceptance checklist (this feature)

- [ ] Nothing in the code ends a cast on a timer: after ten minutes of no answer a display that went live
      stays `Reconnecting` and keeps retrying every 20 s; its line reads
      `waiting on the display (no answer for 10 minutes) — the lesson resumes the moment it answers`.
- [ ] A session that ends for any reason other than STOP / admin terminate / casting disabled / admin
      override is reopened on the same session id, without the teacher pressing anything.
- [ ] Pressing STOP still ends the cast and takes the wake lock back.
- [ ] `Sound on the TV(s)` is the default; switching to `Sound on my laptop` silences the display within a
      second, and switching back restores it.
- [ ] A TV that restarts mid-cast comes back with the sound on the side the switch was left at.
- [ ] Dragging the slider changes the loudness on the display within a second, both ways, and the percentage
      beside it matches what was set.
- [ ] The slider is greyed and does nothing while the sound is on the laptop; it wakes up when the switch
      goes back to the TV(s), still showing the last number.
- [ ] A display that joins after the slider was moved, or whose player restarts mid-lecture, comes up at
      that number — not at full volume.
- [ ] At 0 % the television is silent and the picture keeps moving.
- [ ] `npm run lint` (tsc) exits 0.

---

# 5k. The number on the door and the television in the room find each other by themselves

Asked for as: *"but now here still it showing offline for 700 classroom and for DYPIU-TV-9201 online, the TV
cast is happening in this not in 700, why — I set it for 700 na"*, with Screen Management showing
`700-PROJ · 700 Projector · Classroom 700 · Not connected yet`, `BOARDROOM-PROJ · Not connected yet` and
`DYPIU-TV-9201 · Online · Not grouped`. And standing from earlier in the same thread: *"you only fix na, again
and again I can't type manually, it should fetch automatically na"* and *"we don't want to use the remote of
the TVs, so once the TV and projector is on it should be ready for cast automatically"*.

## 1. Why the room number stayed Offline while the cast answered on a serial number

Two rows, one television. The admin registered a set for the room at his desk (`700-PROJ`, spot "Classroom
700"); that row is only paper, and a row is Online only when a device bound to *that exact screen id* checks
in. The television in the room, switched on later, was not bound to it — it paired itself and was given its
own row (`DYPIU-TV-9201`), which is why that one is Online and the admin's row says "Not connected yet"
forever. Three separate gaps then kept it that way:

1. The paper row was registered with the room only in its **spot**, and grouped under **nothing** (the
   screenshot's "Not grouped" wording is about grouping). Nothing in the classroom code could see it: room
   700 looked *empty*, not waiting.
2. `POST /api/faculty/casting/sessions` refused an empty classroom on the spot, before reaching the
   adoption code that exists for exactly this situation.
3. The periodic heal (`healRoomDisplays`, 90 s after boot and every 10 min) refuses when there is more than
   one room waiting — and there were two (700 and boardroom) with one loose display, so it correctly
   declined to guess.

## 2. What the server does now, with nobody touching a TV remote

- **A paper row is found by its number, not by its grouping** — `paperScreensNamingRoom(name)` in
  `server/services/castClassrooms.js` looks at every active row that has never connected and belongs to no
  classroom, and keeps the ones whose name, spot or building carries the room's number. `roomKeys()` tries
  the whole name and each meaningful word, so classroom "700" claims "700-PROJ", "700 Projector" and
  "Classroom 700"; classroom "Room 700" claims them too. Filler words (room, classroom, lab, floor,
  projector, tv, screen…) and single letters are ignored, and a purely numeric key never matches inside a
  longer number: **700 does not claim 1700, and 204 does not claim Room 1204** (both checked).
- **`waitingScreenInRoom()` falls back to those rows**, so a television pairing from the Faculty Portal with
  classroom 700 is bound to the admin's own row instead of being handed a fresh `DYPIU-TV-####` one
  (`claimPairingCode` + `assignScreenClassroom`). One row for one television, the admin's name survives.
- **A hand-off files the paper rows it can see**: `retireStaleSiblings()` calls
  `filePaperRowsNamingRoom()` before it looks for waiting siblings, so in one step the live television takes
  over the name, building, floor and spot the admin typed, and the never-connected row is renamed
  `"700 Projector (kept, never connected)"` and left out of the group. **Nothing is deleted, and the live
  display keeps its id and therefore its device key** — the television on the wall is never disturbed.
- **The teacher's classroom pick is the disambiguator.** A cast to a classroom with no display filed under
  it is no longer refused: the route now runs the same repair it had for a room whose rows never answered —
  take the displays that are Online and grouped nowhere, and only when there is exactly **one** ready
  candidate file it under this room (`display-filed` in the audit trail) and put it on air. Two loose
  televisions and no other evidence still means an honest 409 rather than a guessed room, and the wording
  now tells him which of the two cases he is in.
- A display whose own name carries no room number cannot be matched to a room by heartbeat alone, so no
  background job pretends otherwise; the moment he chooses 700 in the Faculty Portal, that is the evidence.

For his data this means: pick **700** in the Faculty Portal and press START once → DYPIU-TV-9201 is renamed
"700 Projector" (Online, in room 700), the old paper row is renamed "…(kept, never connected)", and
`cast_classrooms.screen_id` (what a timetable lecture resolves to) points at the working display. No remote,
no typing on the TV, nothing removed from Screen Management.

## 3. Acceptance checklist (this fix)

- [ ] A classroom whose displays have never connected, plus exactly one Online ungrouped display: pressing
      START on that classroom puts it on air, the audit trail shows `display-filed`, and the TV keeps playing
      without being touched again.
- [ ] A classroom with no display grouped at all takes the same path instead of answering "no display has
      been filed under it yet" before trying.
- [ ] After that cast, Screen Management shows one Online row carrying the admin's name for the room, and the
      old row still listed, renamed "(kept, never connected)" — no row disappeared.
- [ ] Pairing a TV from the portal while classroom 700 has a never-connected row named "700-PROJ" binds that
      row (no new `DYPIU-TV-####` row appears).
- [x] Room 700 does not claim a row named "1700 Corridor"; 204 does not claim "Room 1204"; nothing claims a
      row by a lone "b" or "the". (Checked by running `roomKeys`/`namesRoom` over 14 name pairs.)
- [ ] Two Online ungrouped displays and one empty classroom → a 409 that says plainly which display is
      ungrouped and what to do, and files nothing.
- [ ] A display already grouped under another room is never moved by this path.
- [ ] `node --check` clean on both touched server files; `npm run lint` (tsc) exits 0.

## 5l. A television finds its own group — nobody ticks a display by hand

Reported from the Classrooms editor, classroom 700: the paper row sat in **IN THIS CLASSROOM** at Offline
while `DYPIU-TV-9201` — the same physical set, Online, casting fine — sat under **NOT FILED UNDER A
CLASSROOM YET** until he ticked it himself. And he had done it before: *"why we select chose that again and
again for all, it should take group in automatically."*

**Why it keeps happening.** A display's identity is its `screens.id` (the device key is derived from it,
`deviceKeyFor` in `server/utils/auth.js`). Clearing the TV's app data, reinstalling the APK or factory
resetting the set makes it pair again **from scratch**, which mints a brand-new `DYPIU-TV-####` row. The
room's old row survives at "Never connected". So the same television appears twice and the new half is
filed nowhere — every single time the TV is reset, in every room, with nothing the admin did wrong.

**What the server does now.** Grouping happens on its own wherever the server can be *certain*, and the
editor settles the rest without a tick:

- `healRoomDisplays()` (on boot, then every 10 minutes) no longer needs "exactly one short room and
  exactly one loose display" for the whole campus. It now walks the short rooms and files a loose display
  whenever **its own name or spot carries that room's number** (`roomKeys`/`namesRoom` — "700 TV",
  "Classroom 700"), which is a label rather than a guess, so five rooms can be repaired in one pass.
  A plain name like `DYPIU-TV-9201` carries no number and is still filed only when exactly one room is
  short and exactly one display is loose. Rooms already having a display that answers are left alone, and
  a display is never claimed by two rooms in one pass.
- `POST /api/casting/classrooms/:id/adopt` (admin, `requireMenu('smartcast')`) is the editor's way of
  ending the guessing. The room whose card he has open **is** the room he is standing in — the one fact
  the background job cannot know. It moves a display only when that room has nobody who has ever answered
  the server *and* exactly one unfiled display is left once the room-number label is applied; a ready
  display (casting on, player connected, WebRTC reported) is preferred, and only if none is ready is a
  merely-online one considered. It answers `{ adopted, waiting }`, so "not yet" is never dressed up as a
  failure, and calling it twice changes nothing.
- The editor (`CastTimetable.tsx`) calls it the moment he opens a room's hidden **other displays** section
  — the click that used to end in a hand-tick — once per room, then reloads the list and toasts the name
  that moved. A room that already has a display which reported in is not asked at all.
- Saving the group (`PATCH /classrooms/:id` with `screenIds`) now runs the same hand-off
  (`retireStaleSiblings` + `refreshRoomMirror`) for the display that actually answers. Before this, a
  manual tick put the TV in the room and left the paper row beside it at Offline — the exact half-done
  state in the screenshot.
- A cast (`POST /sessions`) prefers, among several loose displays, one **this teacher has cast to before**,
  and then one **labelled for this room**. `displayState` now carries `location` for that last check.
- `retireStaleSiblings` will no longer rename a live television after a row that was mistyped into the
  wrong room: a stale row whose own name carries *another* room's number is filed under that room instead
  (`classroom-screens` in the audit trail). Only a row that names no room anywhere is renamed
  "(kept, never connected)". **Nothing is deleted on any of these paths.**

**Edge cases thought about:** a room whose number is a substring of another's (700 vs 1700) must not claim
the other's row, so `namesRoom` matches whole words and, for digit-only keys, refuses a match where the
extra character is a digit; filler words ("room", "the", "no") are never a key. A room written "Lab B204"
does **not** pull in a display named "204 TV" — that is deliberate: a campus can have both Lab B204 and
Room 204, and the digit alone cannot tell them apart, so that one pair is settled by the editor or by a
cast, not by a guess.

## 3. Acceptance checklist (this fix)

- [ ] Clear the TV's app data (or reinstall the APK) so it pairs again → a fresh `DYPIU-TV-####` row
      appears unfiled; within ten minutes, or the moment he opens that room's other-display list, it is
      back under the room with no tick, and the toast names it.
- [ ] Opening classroom 700's hidden section, with 700 having only never-connected rows and exactly one
      online unfiled display: that display moves into **IN THIS CLASSROOM** by itself.
- [ ] The same click with two unfiled displays and neither labelled for 700: nothing moves, and the note
      says how many are loose instead of filing a wrong one.
- [ ] A room that already has a working display is never given a second one by this path.
- [ ] After any of it, the old paper row is still listed, renamed "(kept, never connected)" — no row
      disappears from Screen Management.
- [ ] A stale row in the wrong room (e.g. "355 Projector" sitting inside 700) goes back under 355 instead
      of renaming 700's live television.
- [x] `node --check` clean on `castClassrooms.js`, `castingTimetable.js`, `castingFaculty.js`;
      `npm run lint` (tsc --noEmit) exits 0.
- [x] `roomKeys`/`namesRoom` checked over 11 name pairs, including 700/1700, 204/1204, "Lab B204".

## 5m. The room's television is switched on and off from the system, not from a remote

**Asked for, in his words:** *"waile tv is in sleep mood and in it power on but screen only of with red
light now using remote to make blue light to opane screen for that controll you made na?"* — and then:
*"we dont [use an] Android box, only using tvs and HDMI, but now we dont want to use HDMI becose we made
this casting solution na."* So: mains live, panel in its own standby (red LED), the remote is the only way
to wake it, HDMI is being dropped because casting carries the picture now.

**What already exists is not this.** The Standby/Resume pair in Screen Management only writes the row:
`server/routes/control.js:55-57` sets `is_active=0, connection_status='Offline',
last_seen='Turned Off (Standby)'`, and a player that is still running is told to hide content
(`server/routes/device.js:360`). It sends no electricity and no infrared. Worse, `resume` sets
`wake_requested=1` and then waits for a heartbeat — and a set in its own standby has no running app to
send one, which is why pressing it does nothing he can see. That command stays exactly as it is; the new
one is a different thing, a hardware command, and is named so it cannot be confused with it.

**The physics that decides the design.** Nothing on the internet can reach a sleeping television; the
app on it is asleep too. Only a machine *already inside the campus network* can wake it. He picked
**his laptop running the desktop tray app** as that machine (`desktop/win`, which is already on the LAN
and already polls the server every 30 s in `AlertPoller.cs`). The public Hostinger site must never try a
LAN call — it would fail for every room and look like broken code.

**Fleet, as he answered:** mixed — **LG webOS TVs and Android TVs**. That splits the answer:

| Set | Can the system switch it on from standby? | How |
| --- | --- | --- |
| LG webOS (DYPIU OS loader, Homebrew-rooted) | Yes, no extra hardware | The TV's own **Web App Manager** on `https://<tv-ip>:3000` answers while the set is in standby (the network chip stays powered). A client certificate we generate ourselves, `system://power/on` / `system://power/off`. Needs the TV's own **"Turn on via mobile device" / Mobile TV On** (wake-on-LAN) switched on — the label differs per webOS version — and the TV asks **"Allow remote control?" once** on its own screen. |
| Android TV | Not over the network, on any current model | No standard LAN power-on exists. Left with: an **IR/Wi-Fi blaster per room** (the same job queue, a later `driver:'ir'`), CEC (nothing is on HDMI any more, so no CEC source), or a never-sleep policy for those rooms. The UI must say this per display instead of offering a button that cannot work. |

Dropping HDMI costs nothing in the casting path — the picture already travels over Wi-Fi/ethernet into the
player. It does remove the fallback input, which is exactly why a wake that works matters more than
before, and why nothing here may leave a room with neither HDMI nor a woken screen.

**Built in the order that removes risk:**

1. **Now — `tools/tv-wake.mjs`, run from the laptop on the campus network.** It generates the client
   certificate once (with `openssl`, into `%USERPROFILE%\.dypiu\`, never into git), finds what the set
   actually is (model, webOS version, whether :3000 answers), then wakes or sleeps it — and can be run
   *with the set already in standby*, which is the only real proof that wake-on-LAN works on this
   firmware. Until the button exists this doubles as his manual control, with no installer rebuild.
2. **Only after the probe says yes** — a job queue on the server (`lan_power_jobs`, plus
   `screens.wake_via`/`wake_ip`), a **Wake / Sleep** pair on the display card that queues one and then
   shows what the office PC reported, and a `LanPowerPoller` + `WebOsPower` pair in the tray app that
   carries the job out. The button is not built before the thing behind it, so no screen ever offers an
   action that goes nowhere.
3. **Android rooms last**, once a purchase is allowed: same queue, `driver:'ir'`.

**States the card must be able to say.** `queued` (the laptop has not been told yet) → `sent` → `woken`
(the TV answered) → `refused` (the Allow prompt was not accepted, or wake-on-LAN is off: the message
names the setting) → `unreachable` (that address is not on this network) → `unsupported` (an Android
display: no network power-on) → `no-agent` (the office PC has not asked for work in two minutes, so the
card says which PC has to be running).

**Data and secrets.** `screens.wake_via` (`webos` | `ir` | ''), `screens.wake_ip`, and a small job table
(id, screen_id, action, requested_by, created_at, claimed_at, finished_at, result, detail). The
certificate and its passphrase live in `%USERPROFILE%\.dypiu\` on the laptop — same rule as device
tokens: never in the repo, never in chat.

**Edge cases thought about:** the DHCP address of a TV moves, so a job carries the *screen id* and the IP
is read at the moment of sending, never the IP the browser saw. A consent dialog can pop up on a television
nobody is standing in front of, so the tray app reports it as a toast naming the room. Switching a set off
while a lecture is being cast to it needs a confirmation, because it ends the class's picture on the wall.
A display whose row is a paper row that never connected gets the button greyed out with the reason, so the
new control cannot be mistaken for the old row-marking standby. And a wake sent for an LG set whose
wake-on-LAN is off must come back as `refused` with the setting named — not as a silent timeout.

## 2m. Acceptance checklist (this feature)

- [ ] `node tools/tv-wake.mjs <tv-ip> check` on an awake LG set prints its model and webOS version and
      says whether the manager on :3000 answers — this is the fact every later step depends on.
- [ ] `... sleep`, then the red LED, then `... on` **with nobody touching the remote**: the panel comes
      back. If this fails, the answer is that wake-on-LAN is off on that firmware and the CMS button is
      not built until that is settled.
- [ ] A wake for an Android display says plainly that it cannot be done over the network, in the same
      words in the CLI and (later) on the card — no silent failure.
- [ ] The certificate is nowhere in the repo (`git status` clean after running the tool) and nowhere in
      chat.
- [x] SPEC written before code, and no CMS button shipped before the thing behind it exists.

---

## 5n. A classroom is three boxes and nothing else (supersedes the picking list in 5l)

**Why.** 5l let a tick grab "any display filed under no classroom" and, failing that, write a row on
paper. Both made rows he never asked for: a TV from another room moved without being told, and a
"700 Projector" that had never reported in sat under the room reading *Offline · never reported in*.
Under the boxes the editor then laid a second list — "Or pick a display that is already paired" plus
"Show the 13 other registered displays" — so the same room appeared twice, once as slots and once as
machines, with an online/offline column the teacher can do nothing about. His words: tick Projector,
L-TV, R-TV and it casts there; nothing extra to add, no pairing code.

**What a tick means now.** Ticking a part books **the address of that part** — `<ROOM>-PROJ`,
`<ROOM>-LTV`, `<ROOM>-RTV`, the ids `roleScreenId()` already generates — and nothing else. Never a
display: the editor no longer reaches into the register and moves a machine that belongs to another
room, and it no longer refuses because "every display is already filed". A cast to the room reaches
exactly the addresses booked there.

**How a display takes an address, with no pairing code.** The address is typed once, on the display,
by whoever mounts it. `public/tv-compat.html` already reads `?screen=<id>` / `?tv=<id>` and keeps it in
`nexora_screen_id`, so a browser kiosk set to `?screen=700-LTV` *is* 700 L-TV for as long as the
bookmark lives; the heartbeat at `POST /device/:screenId/heartbeat` then marks that same row Online.
The address on the box is the string to type — the teacher never pairs, never types, and sees no code.

**What the box says.** A booked address that has never reported reads "Booked · set this TV to
`700-LTV` once" — a booking waiting for hardware, not a broken screen. Once the display phones home the
box shows the machine that answered it (`700 L-TV · online now`, or `seen 2 h ago`). Displays filed
under the room that are not one of the three parts get one quiet line — `Also in this room:
DYPIU-TV-9201` — with no checkbox list under it; that register stays in Screen Management.

**Files.** `src/components/smartcast/CastTimetable.tsx` (`toggleRole` on-branch, `adoptLooseDisplay`
removed, picker list removed from the classroom editor, box wording). No server change: the address has
always been the row the heartbeat needs (`server/services/castClassrooms.js` requires an active screen
row, which is why booking a row on paper is correct — labelling it was the bug).

## 3n. Acceptance checklist (this change)

- [ ] Ticking L-TV in a room with a spare TV registered elsewhere does **not** move that TV; it books
      `<ROOM>-LTV` and says so in the box.
- [ ] A classroom editor with 20 registered displays shows three boxes and one quiet "also in this
      room" line — no picker list, no "Show the N other registered displays".
- [ ] `?screen=<id>` on the compat player takes the address with no pairing code and the row goes
      Online within a heartbeat.
- [ ] Unticking releases only that address; the other two boxes keep what they stood for.
- [x] `npx tsc --noEmit` clean, `npm run build` exit 0.

## 5o. Pairing codes are gone — a TV connects directly (December 2026)

The student's call: "remove that pairing with code system, it should connect directly… show waiting
for connection with the logo in the center." A display is now known only by its **Screen ID**
(`<ROOM>-PROJ` / `<ROOM>-LTV` / `<ROOM>-RTV`, or anything the IT desk registers). Whoever mounts the
TV types that ID once into the Nexora app (or a `?screen=` URL); the TV reports in by itself on the
next poll. Nothing on any screen ever shows a six-character code again.

- A TV with no Screen ID set shows the **waiting slate**: logo centred on the dark wall, "Waiting for
  connection", the room's address spelled out, and where to file it. It is passive — no API calls —
  so it renders even when the server is unreachable, and it posts nothing to the DYPIU OS loader so
  BACK still goes home.
- `?pair=1` keeps its URL but means **forget the stored id** (the loader's repair path). It clears
  `nexora_screen_id` / `nexora_device_key` and shows the slate.
- Removed end-to-end: `/device/pair/start`, `/control/pending-pairings`, `/screens/pair-verify`,
  `/me/pair`, `server/services/pairing.js`, `PairingSlate` / `DisplayCodeChip` / `TvPairingPage`,
  the Faculty Portal pair-by-code card, Control Center's "New TVs found" section, and Screen
  Management's "Pair a TV" button + modal. The `pairing_requests` table stays (migration 004, kept
  as history); nothing reads it.
- The TV's visible screen is the server-served player, so **no APK rebuild is needed** for any of
  this. The APK's first-run hint strings still mention a pairing code; cleaning those needs a
  CI-signed release build and is deliberately deferred.

## 3o. Acceptance checklist (this change)

- [x] `npx tsc --noEmit` clean; `npm run build` exit 0; every touched server file passes `node --check`.
- [x] No caller of any deleted pairing route remains in `src/` or `server/` (grep-verified).
- [ ] A fresh TV app with no id shows the waiting slate with the logo centred — no code anywhere.
- [ ] Setting the TV's Screen ID to a filed address (e.g. `313-LTV`) makes it join within seconds and
      the classroom's box goes Online.
- [ ] `/tv?…&pair=1` forgets the id and returns to the waiting slate.
- [ ] A screen row registered but never connected reads "Not connected yet / Waiting to connect",
      never a pairing code.

## 5p. Reports learns to read lectures (December 2026)

The Reports page was pure signage and showed almost nothing real. It now opens with what the
campus actually does on these screens: **faculty teaching lectures through Smart Cast**.

- Data comes from the existing admin feed `GET /cast/sessions` (limit 200, `cast_sessions` joined
  to users/screens/lectures) — no new endpoint, no schema change. The existing 7d/14d/30d chips
  filter the sessions by start date.
- **Stat tiles** (in range): lectures cast, total teaching time on screen (a Live session counts
  up to now; a session that never carried picture counts 0), distinct faculty, busiest room.
- **Two bar charts**: most sessions by faculty, rooms that hosted lectures (top 5 each).
- **Lecture Cast History table**: when, faculty, lecture (subject + class, or "Ad-hoc cast"),
  room + screen id, duration, status (Live/Ended/Failed/Waiting mapped onto the existing badges)
  and the end reason ("lost connection", "terminated by admin"…). Newest 50 shown, scrollable.
- **Cast CSV** button exports the filtered sessions; the old signage Export CSV/PDF are untouched.
- Empty state when nothing was cast in the period; the page still opens if the cast API is down.
- All signage sections (campaign chart, availability, media usage, publishing history, device
  cache) stay exactly as they were, below the cast report.

## 3p. Acceptance checklist (this change)

- [x] `npx tsc --noEmit` clean, `npm run build` exit 0.
- [ ] With real cast sessions in the DB, the tiles/charts/table show them; durations match
      started_at→ended_at.
- [ ] A TV in the middle of a live lecture reads "Live" and its minutes grow on reload.
- [ ] Cast CSV downloads rows for exactly the selected range.
- [ ] Signage sections unchanged below the new report.
