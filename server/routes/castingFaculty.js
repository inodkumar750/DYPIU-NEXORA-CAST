/**
 * Faculty Portal + cast session API (mounted inside /api/v1/casting).
 * Starting a cast is a chain of real checks: faculty permission -> display enabled ->
 * display online -> receiver connected for casting -> a lecture assigned to this faculty today
 * (or admin override) -> no other presenter on that display.
 */
import { Router } from 'express';
import path from 'path';
import { pool } from '../db.js';
import { config } from '../config.js';
import { asyncHandler, HttpError } from '../utils/http.js';
import { requireMenu } from '../middleware/auth.js';
import { zonedNow } from '../utils/schedule.js';
import { SESSION_COLS, castId, castLog, ensureDayLectures, parseCastingReport, roomKeySql, subjectLabel, zonedNowSql, zonedToday } from '../services/castCore.js';
import { smtpReady } from '../services/castNotify.js';
import { rateLimitMiddleware } from '../utils/rateLimit.js';
import { classroomScreensFor, assignScreenClassroom, namesRoom, roomKeys, unfiledLiveScreens, waitingScreenInRoom } from '../services/castClassrooms.js';
// The TV is never handed a device key here: it keeps polling the pairing code, and pairingStatus
// answers that poll with the screenId + device key of the row the code ended up bound to.
import { adoptPairingCode, claimPairingCode, lookUpPairingCode } from '../services/pairing.js';
import { normaliseRole, roleDeviceType, roleFromText, roleScreenName } from '../services/screenRoles.js';
import { receiverPresence, startCastToReceiver, stopCastOnReceiver } from '../services/castSignaling.js';
import { castAppStatus, findCastApp } from '../services/castAppFiles.js';
import { forgetPushSubscription, pushIdentity, savePushSubscription, sendTestPush } from '../services/castPush.js';

const router = Router();
const isOverrideRole = (req) => ['Super Administrator', 'IT Administrator'].includes(req.user?.role);
const isCastAdmin = (req) => req.user?.menus?.includes('smartcast') || isOverrideRole(req);

/* A lecture that ran over by a few minutes must still be able to open its cast; after this it is a
   finished class and the display has long gone back to normal content. Kept in step with
   CAST_GRACE_MINUTES in src/cast/lectureTiming.ts. */
const CAST_GRACE_MINUTES = 10;

/** "17:00" → "5:00 PM", so a server message reads like the times the portal shows. */
function hhmm(t) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ''));
  if (!m) return String(t || '').slice(0, 5) || 'its end time';
  const h = Number(m[1]);
  return `${h % 12 === 0 ? 12 : h % 12}:${m[2]} ${h >= 12 ? 'PM' : 'AM'}`;
}

/** 'YYYY-MM-DD' as 0=Monday…6=Sunday — the same numbering MySQL's WEEKDAY() uses. */
function weekdayIndex(date) {
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? 0 : (d.getUTCDay() + 6) % 7;
}

/** 'YYYY-MM-DD' moved by whole days, in plain calendar arithmetic (no time zone involved). */
function addDays(date, n) {
  const d = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return date;
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

async function profileOf(userId) {
  const [rows] = await pool.query(
    `SELECT f.user_id AS userId, f.faculty_id AS facultyId, f.department, f.subject,
       f.default_screen_id AS defaultScreenId, s.name AS defaultScreenName, f.can_cast AS canCast
       FROM faculty_profiles f LEFT JOIN screens s ON s.id = f.default_screen_id
      WHERE f.user_id = ? LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
}

/**
 * A lecture may name its classroom in text only ("344"). When the admin later links a display to that
 * room in the Smart Cast classroom list, the lecture should become castable without re-saving the
 * timetable, so the classroom list is consulted wherever a lecture's display is worked out.
 */
const CLASSROOM_JOIN = `LEFT JOIN cast_classrooms cc ON cc.room_key = ${roomKeySql('l.room_label')}`;
const EFFECTIVE_SCREEN = `COALESCE(NULLIF(l.screen_id, ''), cc.screen_id)`;

async function requireFaculty(req) {
  if (!req.user?.menus?.includes('faculty') && !isCastAdmin(req)) {
    throw new HttpError(403, 'Faculty Portal access is not enabled for your account.');
  }
  return profileOf(req.user.id);
}

/** Display + receiver state for a screen, computed the same way everywhere. */
async function displayState(screenId) {
  const [rows] = await pool.query(
    `SELECT s.id, s.name, s.building, s.floor, s.location, s.role, s.connection_status, s.last_seen, s.casting_enabled, s.casting_report,
            (SELECT c.name FROM cast_classroom_screens cs2 JOIN cast_classrooms c ON c.id = cs2.classroom_id WHERE cs2.screen_id = s.id ORDER BY c.name LIMIT 1) AS classroom
       FROM screens s WHERE s.id = ? AND s.is_active = 1 LIMIT 1`,
    [screenId]
  );
  if (!rows.length) return null;
  const r = rows[0];
  const report = parseCastingReport(r.casting_report);
  const online = r.connection_status === 'Online';
  const ws = receiverPresence(r.id);
  return {
    screenId: r.id,
    name: r.name,
    // What the room is called on the door, when the admin has filed this display under a classroom.
    classroom: r.classroom || '',
    building: r.building || '',
    floor: r.floor || '',
    // Where the set stands ("Classroom 700") — the room number written on the row itself, which is how a
    // display paired without a room chosen can still be recognised as belonging to one later.
    location: r.location || '',
    /* Which screen in that room this one is: 'Projector', 'L-TV', 'R-TV' or '' for "nobody has said".
       The room editor's three cards light from this, and the television prints it, so the same word
       appears on the door-side list, in the editor and on the screen in the room. */
    role: r.role || '',
    online,
    wsConnected: ws,
    castingEnabled: Boolean(r.casting_enabled),
    webrtcCapable: report ? report.webrtc : null,
    lastSeen: r.last_seen || '',
    ready: Boolean(r.casting_enabled && online && ws && (!report || report.webrtc)),
    /* Each of these is shown on its own, in the room list and on the display card, so each one says
       what to do about it — "Display is offline" told a teacher nothing while the television in front
       of them was glowing and showing a pairing code. */
    blocker: !r.casting_enabled ? 'Casting is switched off for this display — an admin turns it on in Smart Cast → Devices'
      : !online ? 'Display is offline — open the player on the TV; if it shows a pairing code, enter that code here'
      : !ws ? 'Display player is not connected for casting — reload the player page on the TV'
      : report && !report.webrtc ? 'This display does not support WebRTC casting'
      : '',
  };
}

/**
 * "Paired" and "ready to receive your screen" are two different facts, and both pair answers used to
 * state only the first one ("Selected it for you."). A teacher who paired with a display whose casting
 * switch was off chose it, saw a green message, pressed START CASTING and got a refusal from a button
 * that had looked ready - twice in one sitting, with nothing on the television. The reason belongs in
 * the green message they are already reading. (Who can change it comes along inside the blocker text,
 * so it is not repeated here.)
 */
function notReadyNote(display) {
  if (!display || display.ready || !display.blocker) return '';
  return ` It cannot take a cast yet: ${display.blocker.replace(/^./, (c) => c.toLowerCase())}.`;
}

/**
 * The name a display wears purely because nobody said what it is.
 *
 * Pairing makes two kinds of name itself: the serial number it allocates (DYPIU-TV-9201) and "<room> TV"
 * for a display adopted for a room that had no role chosen. Neither tells a teacher anything from across
 * the room, so both may be replaced by "700 Left TV". A name the IT desk typed in Screen Management is
 * theirs, and is never overwritten here.
 */
function isGenericScreenName(name, room) {
  const raw = String(name || '').trim();
  if (!raw) return true;
  if (/^DYPIU-TV-\d+$/i.test(raw)) return true;
  if (!room) return false;
  const lowered = raw.toLowerCase();
  const wanted = room.trim().toLowerCase();
  return lowered === `${wanted} tv` || lowered === `classroom ${wanted}` || lowered === `room ${wanted}`;
}

/**
 * Record which screen in the room this display is, and call it that.
 *
 * The role used to exist only inside the browser: the room editor's Projector / L-TV / R-TV cards drew a
 * paper row named "700 L-TV", and the television pairing for real could never light one. It is a column
 * on the screen now, written at pairing time, so the card in the editor, the card in Screen Management
 * and the corner of the television itself all say the same thing.
 *
 * A role that is already on the row is corrected rather than left alone: the teacher holding the pairing
 * code is standing in front of this particular set, and "this is the left television" from him is better
 * information than whatever was guessed when the row was made. Nothing is created or deleted — the id
 * and the device key stay exactly as they are, so the TV in the room keeps working untouched.
 */
async function applyRoleToScreen(screenId, role, room, actor = {}) {
  const wanted = normaliseRole(role);
  if (!wanted) return false;
  const [rows] = await pool.query('SELECT id, name, role, device_type FROM screens WHERE id = ? LIMIT 1', [screenId]);
  if (!rows.length) return false;
  const row = rows[0];
  const current = normaliseRole(row.role);
  const label = roleScreenName(room, wanted);
  const rename = Boolean(label) && isGenericScreenName(row.name, room) && row.name !== label;
  /* A paired display's device type is whatever the pairing wrote ('Android TV 4K'), which says nothing
     about the set either. An admin's own wording — "Smart TV 55 inch" — is left as typed. */
  const deviceType = ['android tv 4k', ''].includes(String(row.device_type || '').trim().toLowerCase())
    ? roleDeviceType(wanted) : '';
  if (!rename && current === wanted && !deviceType) return false;
  await pool.query('UPDATE screens SET role = ?, name = COALESCE(?, name), device_type = COALESCE(?, device_type) WHERE id = ?',
    [wanted, rename ? label : null, deviceType || null, screenId]);
  await castLog({ actor: actor.id, action: 'display-role',
    detail: `display ${screenId} is the ${wanted} in classroom ${room || 'its room'}${rename ? ` and is now called "${label}"` : ''}` });
  return true;
}

router.get('/me/portal', asyncHandler(async (req, res) => {
  const profile = await requireFaculty(req);
  const today = zonedToday();
  await ensureDayLectures(today);
  const now = zonedNow(config.timezone);
  const nowSql = `${now.date} ${now.time}:00`;
  // A lecture may name its classroom in text with no registered display yet: it still belongs on the
  // faculty's own list (it comes from their timetable), it just cannot offer a display to cast to.
  const [lectures] = await pool.query(
    `SELECT l.id, cc.id AS classroomId, ${EFFECTIVE_SCREEN} AS screenId, s.name AS screenName, l.room_label AS roomLabel,
       COALESCE(NULLIF(cc.name,''), NULLIF(l.room_label,''), s.name) AS roomName,
       l.subject, l.class_label AS classLabel,
       l.department, l.status, DATE_FORMAT(l.start_at,'%H:%i') AS startTime, DATE_FORMAT(l.end_at,'%H:%i') AS endTime,
       DATE_FORMAT(l.start_at,'%Y-%m-%d %H:%i') AS startAt, DATE_FORMAT(l.end_at,'%Y-%m-%d %H:%i') AS endAt
       FROM lectures l ${CLASSROOM_JOIN}
       LEFT JOIN screens s ON s.id = ${EFFECTIVE_SCREEN}
      WHERE l.faculty_user_id = ? AND l.lecture_date = ? AND l.status <> 'Cancelled'
      ORDER BY l.start_at`,
    [req.user.id, today]
  );
  const seen = new Set();
  const displays = [];
  /* A display filed under a classroom never shows up on its own: the faculty pick the classroom
     number, never the individual TV, and the cast fans out to every screen in the room. A display
     with no classroom keeps its plain entry, exactly as before. */
  const classrooms = [];
  for (const l of lectures) {
    if (!l.screenId || seen.has(l.screenId)) continue;
    seen.add(l.screenId);
    const [group] = await pool.query(
      `SELECT c.id, c.name FROM cast_classroom_screens cs JOIN cast_classrooms c ON c.id = cs.classroom_id
        WHERE cs.screen_id = ? ORDER BY c.name LIMIT 1`,
      [l.screenId]
    );
    if (group.length) {
      const members = await classroomScreensFor(group[0].id);
      const states = [];
      for (const m of members) {
        const d = await displayState(m.id);
        if (d) states.push(d);
      }
      if (states.length) {
        classrooms.push({
          classroomId: group[0].id,
          name: group[0].name,
          screens: states,
          readyCount: states.filter((d) => d.ready).length,
        });
        for (const d of states) seen.add(d.screenId);
        continue;
      }
    }
    const d = await displayState(l.screenId);
    if (d) displays.push(d);
  }
  /* A classroom that is on the timetable and exists in the classroom list, but has no display filed
     under it yet, still gets its own entry — marked so nothing pretends it is ready. Without it the
     picker showed "Choose a classroom…" with nothing in it, which reads as a broken portal to a
     teacher whose lecture card right above names that very room. Casting to it is refused by name
     further down, with the exact step that fixes it. */
  for (const l of lectures) {
    if (l.screenId || !l.classroomId) continue;
    if (classrooms.some((c) => c.classroomId === l.classroomId)) continue;
    classrooms.push({
      classroomId: l.classroomId,
      name: l.roomName || l.roomLabel || 'Classroom',
      screens: [],
      readyCount: 0,
      noDisplay: true,
      scheduledToday: true,
    });
  }
  /* Everything above comes from THIS teacher's timetable for TODAY, which is correct for the lecture
     cards but too narrow for the picker: a room with a working display that the teacher is not
     scheduled in right now did not appear at all, so a teacher standing in front of a paired TV saw
     "Choose a classroom…" with no numbers in it. Any classroom that has a display filed under it is a
     room the cast can physically reach, and POST /sessions already accepts any classroom on the
     classroom list (it re-checks the displays itself), so listing them here is safe. They go in after
     the teacher's own rooms, tagged scheduledToday: false, and the portal shows them under their own
     heading so nobody mistakes them for a class they are taking. */
  const listed = new Set(classrooms.map((c) => c.classroomId));
  for (const c of classrooms) if (!('scheduledToday' in c)) c.scheduledToday = true;
  const [equipped] = await pool.query(
    `SELECT c.id, c.name FROM cast_classrooms c
      WHERE EXISTS (SELECT 1 FROM cast_classroom_screens cs JOIN screens s ON s.id = cs.screen_id AND s.is_active = 1
                     WHERE cs.classroom_id = c.id)
         OR EXISTS (SELECT 1 FROM screens s WHERE s.id = c.screen_id AND s.is_active = 1)
      ORDER BY c.name LIMIT 200`,
  );
  for (const room of equipped) {
    if (listed.has(room.id)) continue;
    const members = await classroomScreensFor(room.id);
    const states = [];
    for (const m of members) {
      const d = await displayState(m.id);
      if (d) states.push(d);
    }
    if (!states.length) continue;
    classrooms.push({
      classroomId: room.id,
      name: room.name,
      screens: states,
      readyCount: states.filter((d) => d.ready).length,
      scheduledToday: false,
    });
  }
  /* Neither list above can reach a display that is not filed under a classroom. It has no row in
     cast_classrooms, and with no lecture today (a Saturday, an exam day, a swapped room) there was no
     timetable row pointing at it either. That is the case right after a teacher pairs with the code on
     the screen: the pairing answers "was already paired. Selected it for you." — and on a day with no
     lecture there is no class to file it under, so nothing was filed — yet the picker went on showing
     "Choose a classroom…" with no way to reach that very television. Any active display the classrooms
     above do not already cover is therefore offered on its own. POST /sessions takes a bare screenId
     and re-checks the display itself, so this only widens what can be chosen, not what is allowed. */
  const covered = new Set(displays.map((d) => d.screenId));
  for (const c of classrooms) for (const d of c.screens) covered.add(d.screenId);
  const [unfiled] = await pool.query(
    `SELECT s.id FROM screens s
      WHERE s.is_active = 1
        AND NOT EXISTS (SELECT 1 FROM cast_classroom_screens cs WHERE cs.screen_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM cast_classrooms c WHERE c.screen_id = s.id)
      ORDER BY s.name LIMIT 60`,
  );
  for (const row of unfiled) {
    if (covered.has(row.id)) continue;
    const d = await displayState(row.id);
    if (!d) continue;
    covered.add(row.id);
    displays.push(d);
  }
  const current = lectures.find((l) => l.status === 'Ongoing') || null;
  const next = lectures.find((l) => l.startAt > nowSql) || null;
  /* The whole week of this teacher's own timetable, so an empty list today can be explained instead of
     looking like the schedule was thrown away: "Monday has 3 classes" is the answer to "I scheduled
     lectures, why is there nothing to pick?". Today's own rich list above is what can actually be
     cast; the other days are for reference, and the portal says so — a class on Thursday cannot be
     cast on Tuesday. WEEKDAY() is Monday=0…Sunday=6, so the bounds are Monday to Sunday of this week.

  Lecture rows are made one day at a time (ensureDayLectures runs for the day being looked at), so on
  Monday the week's later classes simply had no rows yet and the strip looked empty for them - the same
  "I scheduled lectures, where are they?" all over again. Materialise the rest of this week first. Past
  days are deliberately left alone: creating yesterday's rows here would invent history nobody checked.
  ensureDayLectures is INSERT IGNORE on the (slot, date) key, so a day already materialised is untouched
  and the ordinary daily sweep still runs the same statement later. */
  for (let d = 1; d <= 6 - weekdayIndex(today); d += 1) await ensureDayLectures(addDays(today, d));
  const [weekRows] = await pool.query(
    `SELECT DATE_FORMAT(l.lecture_date,'%Y-%m-%d') AS date,
            DATE_FORMAT(l.start_at,'%H:%i') AS startTime, DATE_FORMAT(l.end_at,'%H:%i') AS endTime,
            l.subject, l.class_label AS classLabel, l.status,
            COALESCE(NULLIF(cc.name,''), NULLIF(l.room_label,''), s.name) AS roomName
       FROM lectures l ${CLASSROOM_JOIN}
       LEFT JOIN screens s ON s.id = ${EFFECTIVE_SCREEN}
      WHERE l.faculty_user_id = ? AND l.status <> 'Cancelled'
        AND l.lecture_date BETWEEN DATE_SUB(?, INTERVAL WEEKDAY(?) DAY)
                               AND DATE_ADD(?, INTERVAL 6 - WEEKDAY(?) DAY)
      ORDER BY l.lecture_date, l.start_at`,
    [req.user.id, today, today, today, today]
  );
  const week = [];
  for (let d = 0; d < 7; d += 1) {
    const date = addDays(today, d - weekdayIndex(today));
    week.push({ date, lectures: weekRows.filter((r) => r.date === date) });
  }
  const [active] = await pool.query(
    `SELECT ${SESSION_COLS}, s.name AS screenName FROM cast_sessions cs JOIN screens s ON s.id = cs.screen_id
      WHERE cs.faculty_user_id = ? AND cs.status IN ('Waiting','Connecting','Live') ORDER BY cs.started_at DESC LIMIT 1`,
    [req.user.id]
  );
  res.json({
    success: true,
    now,
    user: { id: req.user.id, name: req.user.name, email: req.user.email },
    profile,
    todayLectures: lectures,
    week,
    current,
    next,
    displays,
    classrooms,
    activeSession: active[0] || null,
    canCast: profile ? Boolean(profile.canCast) : isCastAdmin(req),
  });
}));

/**
 * Reminders (from 10 minutes before, repeated until the class is actually being cast) for the portal
 * card, the desktop notification and the installed Nexora app.
 *
 * Two rules worth knowing:
 *  - A lecture with an open cast session is not listed. START CASTING sets the lecture to Ongoing, so
 *    without this the teacher got a "your lecture has started" toast while standing in front of a class
 *    he was already casting — and again after every page reload, since the portal only remembers what it
 *    has notified about since it was opened.
 *  - `nudge` changes each time the server fires a reminder (it is that reminder's stamp), so the portal
 *    can notify again for the same class instead of treating every poll as the same alert it has seen.
 */
router.get('/me/alerts', asyncHandler(async (req, res) => {
  await requireFaculty(req);
  const today = zonedToday();
  const alerts = [];
  const [rows] = await pool.query(
    `SELECT l.id, l.status, l.subject, l.class_label AS classLabel, s.name AS screenName,
       l.room_label AS roomLabel, COALESCE(NULLIF(cc.name,''), NULLIF(l.room_label,''), s.name) AS roomName,
       ${EFFECTIVE_SCREEN} AS screenId, s.connection_status AS connectionStatus, s.casting_enabled AS castingEnabled,
       s.casting_report AS castingReport,
       DATE_FORMAT(l.start_at,'%H:%i') AS startTime,
       DATE_FORMAT(COALESCE(l.reminded_at, l.start_at), '%Y-%m-%d %H:%i') AS nudge
       FROM lectures l ${CLASSROOM_JOIN}
       LEFT JOIN screens s ON s.id = ${EFFECTIVE_SCREEN}
      WHERE l.faculty_user_id = ? AND l.lecture_date = ? AND l.status IN ('Scheduled','Ongoing')
        AND (l.reminded_at IS NOT NULL OR l.status = 'Ongoing')
        AND NOT EXISTS (SELECT 1 FROM cast_sessions cs WHERE cs.lecture_id = l.id AND cs.status IN ('Waiting','Connecting','Live'))
      ORDER BY l.start_at LIMIT 20`,
    [req.user.id, today]
  );
  for (const r of rows) {
    const report = parseCastingReport(r.castingReport);
    const kind = r.status === 'Ongoing' ? 'lecture-start' : 'lecture-soon';
    // The reminder is about the class, so a lecture whose classroom is only typed text still reminds;
    // it just has no display to check, and the card says the classroom as the sheet named it.
    const room = r.roomName || 'your classroom';
    alerts.push({
      id: `${r.id}:${kind}`,
      lectureId: r.id,
      kind,
      subject: r.subject,
      classLabel: r.classLabel,
      screenName: r.screenName || '',
      roomLabel: r.roomLabel || '',
      roomName: room,
      screenId: r.screenId,
      startTime: r.startTime,
      nudge: r.nudge || '',
      receiverReady: Boolean(r.screenId && r.castingEnabled && r.connectionStatus === 'Online' && receiverPresence(r.screenId) && (!report || report.webrtc)),
      // A lecture whose sheet carried no batch label must not read "Python () has started".
      text: `${subjectLabel(r.subject, r.classLabel)} ${r.status === 'Ongoing'
        ? `has started in ${room}`
        : `starts at ${r.startTime} in ${room}`}`,
    });
  }
  res.json({ success: true, alerts });
}));

router.get('/me/display/:screenId', asyncHandler(async (req, res) => {
  await requireFaculty(req);
  const d = await displayState(req.params.screenId);
  if (!d) throw new HttpError(404, 'Display not found.');
  res.json({ success: true, display: d });
}));

/**
 * Pair a display by the six-character code on its screen, from the cast card.
 *
 * This is the CMS "Pair a TV" dialog moved to where the teacher actually is: a freshly installed APK
 * sits on its code screen with nowhere to type the code, because the CMS page that took it is an
 * admin page. Nothing here decides anything the admin route does not also do — the same service
 * function registers the screen and hands the TV its id.
 *
 * Two details:
 *  - the code is looked up, never read through the TV's own status endpoint, because that one deletes
 *    the row as soon as it reports 'paired' (that is the TV reading its own answer). Checking first
 *    and claiming after is still one atomic UPDATE, so two teachers typing the same code at the same
 *    second produce one screen, not two.
 *  - a code that has already been claimed answers with the display it belongs to. IT adopting the TV
 *    a minute before the teacher pressed PAIR is the common case, not an error.
 */
const pairLimiter = rateLimitMiddleware({ windowMs: 60_000, max: 10 });

router.post('/me/pair', pairLimiter, asyncHandler(async (req, res) => {
  await requireFaculty(req);
  const code = String(req.body?.code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
  if (code.length !== 6) {
    throw new HttpError(400, 'The code on the TV is six characters long — type those six, letters and numbers only.');
  }

  const found = await lookUpPairingCode(code);
  if (found.state === 'none' || found.state === 'expired') {
    throw new HttpError(404, 'No display is showing that code right now. Look at the TV and type the six characters it shows now — the code changes every 10 minutes.');
  }

  /* Which of the room's screens this one is, when the teacher said: Projector, the left television, the
     right television. He said it because a bare classroom number identifies nothing once the campus has
     many televisions, and the room editor's three cards must light for the set he is holding the code
     for. An unreadable answer is treated as "not said" rather than as an error — the pairing itself is
     the important part, and the role can be chosen later in the room editor. */
  const role = normaliseRole(req.body?.role ?? '');

  /* The room this display stands in. The portal's own classroom picker is the best answer there is — he
     chose it, and a TV paired for classroom 700 must be filed under 700 whatever else is on his
     timetable today. Only a classroom that is actually registered counts (the picker offers those), so a
     stray value cannot invent a room number for the campus. Failing that it is the class he is teaching
     in today: the one happening now, else the next one. With neither, the display stays unfiled. */
  const asked = String(req.body?.classroom ?? '').trim().slice(0, 64);
  let room = '';
  if (asked) {
    const [picked] = await pool.query('SELECT name FROM cast_classrooms WHERE name = ? LIMIT 1', [asked]);
    if (picked?.length) room = picked[0].name;
  }
  if (!room) {
    const now = zonedNow(config.timezone);
    const [roomRows] = await pool.query(
      `SELECT COALESCE(NULLIF(cc.name,''), NULLIF(l.room_label,'')) AS room
         FROM lectures l ${CLASSROOM_JOIN}
        WHERE l.faculty_user_id = ? AND l.lecture_date = ? AND l.status IN ('Scheduled','Ongoing')
          AND l.end_at >= ?
        ORDER BY l.start_at LIMIT 1`,
      [req.user.id, zonedToday(), `${now.date} ${now.time}:00`]
    );
    room = roomRows[0]?.room || '';
  }

  if (found.state === 'claimed') {
    let display = await displayState(found.screenId);
    if (!display) throw new HttpError(404, 'That code belongs to a display that is no longer registered. Ask the admin to check the screen list.');
    /* A display that has never been filed anywhere (registered in Screen Management, or adopted before
       anyone said which room it stands in) is placed in the room this teacher is teaching in today.
       One that already belongs to a classroom is left where the admin put it — a teacher pairing with
       their own room must not move another room's television. */
    let classroomName = display.classroom || '';
    if (!classroomName && room) {
      const filed = await assignScreenClassroom(display.screenId, room, req.user);
      classroomName = filed?.classroom?.name || '';
    }
    /* The display was already registered, but nobody had said which screen in the room it is. Saying it
       now is what lights the card in the room editor and prints the words on the television, so an
       already-paired TV is not left wearing a serial number for the rest of its life. */
    await applyRoleToScreen(display.screenId, role, classroomName || room, req.user);
    display = (await displayState(display.screenId)) || display;
    res.json({
      success: true, screenId: display.screenId, display, classroom: classroomName, created: false,
      message: `${display.name} was already paired${classroomName ? ` and is filed under classroom ${classroomName}` : ' and is not filed under any classroom yet'}. Selected it for you.${notReadyNote(display)}`,
    });
    return;
  }

  /* The room may already have a display registered on paper that has never connected — the IT desk
     typed "700 Projector" into Screen Management before anyone switched the TV on, so it sits at
     Offline / Last Seen: Never. That row IS the television standing in the room, so hand this TV's
     code to it instead of registering a second row for the same set. Without this step the pairing
     makes a fresh "DYPIU-TV-9201" and the screen list ends up showing the real TV as Online under one
     name and the classroom's own display as Offline for ever under another, which is the contradiction
     reported from Screen Management. Nothing is created and nothing is deleted: the TV simply starts
     reporting in as the row the room was filed with, keeping that row's id and device key. */
  if (room) {
    /* With three waiting rows in the room — the projector and the two televisions IT typed in — the role
       is what decides which one this television takes over. Without it an unlabelled row is preferred,
       so a left-hand television is never bound to the row called "700 Projector". */
    const waiting = await waitingScreenInRoom(room, role);
    if (waiting && (await claimPairingCode(code, waiting.id))) {
      /* The registered row may have been added to Screen Management with the room written in its spot
         and nothing in its classroom field, in which case it is paired to this television now but
         belongs to no group yet. Filing it is idempotent — one that is already in the room simply
         keeps its place — and it is what makes a cast to the room number reach this TV. */
      await assignScreenClassroom(waiting.id, room, req.user);
      /* The row the room was filed with may have been typed as a bare "700 TV"; the role the teacher
         just chose is written on it (and into its name, if the name was ours to change), which is what
         lights the matching card in the room editor. */
      await applyRoleToScreen(waiting.id, role, room, req.user);
      await castLog({ screenId: waiting.id, actor: req.user.id, action: 'display-adopted',
        detail: `classroom "${room}": the display pairing from the Faculty Portal was bound to the registered row "${waiting.name}" instead of registering a second screen for the same TV` });
      let display = await displayState(waiting.id);
      res.json({
        success: true, screenId: waiting.id, display, classroom: room, created: false, justPaired: true,
        message: `${display?.name || waiting.name} is paired and filed under classroom ${room}.`
          + ' The TV picks up this name by itself in a few seconds — nothing to type on it.' + notReadyNote(display),
      });
      return;
    }
  }

  /* Named for the room and the screen in it, so the row reads "700 L-TV" instead of "700 TV" and the
     television itself can be pointed at from across the room. With no role chosen it stays the plainer
     "<room> TV", which the room editor can improve later. */
  const { screenId, boundToTv } = await adoptPairingCode({
    pairingCode: code,
    screenName: roleScreenName(room, role) || (room ? `${room} TV` : ''),
    role,
    deviceType: roleDeviceType(role),
    building: room ? 'Classroom displays' : 'Unassigned building',
    /* Nothing here knows what floor the TV stands on, so record nothing. This used to write
       'Ground Floor' for every paired display, and a campus that has no ground floor ended up with
       rows claiming one. Every screen list already drops a blank floor from its display text. */
    floor: '',
    location: room ? `Classroom ${room}` : 'Paired from the Faculty Portal',
  });
  if (!boundToTv) {
    // The TV's code was taken between the look-up and the claim (IT adopted it in that second). The
    // screen just registered is nobody's; say so rather than leave the teacher pointing at nothing.
    await pool.query('UPDATE screens SET is_active = 0 WHERE id = ?', [screenId]);
    throw new HttpError(409, 'That display was paired by someone else a moment ago. Type the code again, or pick the display from the list.');
  }
  let classroomName = '';
  if (room) {
    const filed = await assignScreenClassroom(screenId, room, req.user);
    classroomName = filed?.classroom?.name || '';
  }
  const display = await displayState(screenId);
  res.json({
    success: true, screenId, display, classroom: classroomName, created: true, justPaired: true,
    message: `${display?.name || 'The display'} is paired${classroomName ? ` and filed under classroom ${classroomName}` : ''}.`
      + ' It appears on the TV within a few seconds.' + notReadyNote(display),
  });
}));

/** Lectures this faculty may cast from (today + near future, not cancelled). */
router.get('/me/lectures', asyncHandler(async (req, res) => {
  await requireFaculty(req);
  await ensureDayLectures(zonedToday());
  const [rows] = await pool.query(
    `SELECT l.id, cc.id AS classroomId, ${EFFECTIVE_SCREEN} AS screenId, s.name AS screenName, l.room_label AS roomLabel,
       COALESCE(NULLIF(cc.name,''), NULLIF(l.room_label,''), s.name) AS roomName,
       l.subject, l.class_label AS classLabel,
       l.department, l.lecture_date AS lectureDate, l.status,
       DATE_FORMAT(l.start_at,'%H:%i') AS startTime, DATE_FORMAT(l.end_at,'%H:%i') AS endTime
       FROM lectures l ${CLASSROOM_JOIN}
       LEFT JOIN screens s ON s.id = ${EFFECTIVE_SCREEN}
      WHERE l.faculty_user_id = ? AND l.lecture_date >= ? AND l.status IN ('Scheduled','Ongoing')
      ORDER BY l.start_at LIMIT 40`,
    [req.user.id, zonedToday()]
  );
  res.json({ success: true, lectures: rows });
}));

router.post('/sessions', asyncHandler(async (req, res) => {
  const profile = await requireFaculty(req);
  if (profile && !profile.canCast && !isCastAdmin(req)) {
    throw new HttpError(403, 'Casting is not permitted for your account. Ask the admin to enable it.');
  }
  /* The faculty picks a classroom number, not a TV: everything filed under that classroom is a
     target ("A612" means its projector and both TVs). Picking one display directly keeps working
     exactly as before — same checks, same order, same error wording. */
  const classroomId = String(req.body?.classroomId || '').trim();
  const screenId = String(req.body?.screenId || profile?.defaultScreenId || '').trim();
  /* A handful of displays named one by one. This is for the teacher who paired the projector and the two
     televisions a minute ago and whose room number does not cover them yet — no timetable entry for
     today, a room the classroom list has never heard of. Without it the only cast the portal could start
     there was to one display, so two of the three screens stayed dark and he was told, correctly, that
     this is how a single display works. The rules are the classroom's rules: each display is checked on
     its own, the ones that cannot take it are named with a reason and left out, the rest go on the air. */
  const screenIds = Array.isArray(req.body?.screenIds)
    ? [...new Set(req.body.screenIds.map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 8)
    : [];
  let classroom = null;
  let targets = []; // [{ display }] — the displays this cast will actually reach
  const skipped = []; // [{ screenId, name, reason }] — classroom members that cannot take the cast
  if (classroomId) {
    const [room] = await pool.query('SELECT id, name, room_key AS roomKey FROM cast_classrooms WHERE id = ? LIMIT 1', [classroomId]);
    if (!room.length) throw new HttpError(404, 'That classroom is not in the classroom list.');
    classroom = room[0];
    const members = await classroomScreensFor(classroomId);
    /* An empty room is not refused on the spot. A room number typed on the door, a display registered
       in Screen Management and never grouped, and a television that paired itself under its own name
       all leave this list empty while the room has a working set standing in it — the same state as a
       room filed with rows that never answered. Both are repaired below, and the message below is the
       one an honest failure gets. */
    if (!members.length) {
      skipped.push({ screenId: '', name: `${classroom.name} has no display filed under it`, reason: 'an admin groups them under Smart Cast → Classrooms' });
    }
    for (const m of members) {
      const d = await displayState(m.id);
      if (!d) { skipped.push({ screenId: m.id, name: m.name, reason: 'display is not registered or is inactive' }); continue; }
      if (!d.ready) { skipped.push({ screenId: d.screenId, name: d.name, reason: d.blocker || 'cannot receive casting right now' }); continue; }
      targets.push({ display: d });
    }
    if (!targets.length) {
      /* A classroom whose listed displays have never once reported in is a room where the paper row and
         the television in front of the class are two different screens: the TV paired itself earlier and
         got a row of its own (DYPIU-TV-9201, Online), while the classroom still points at a name typed
         at a desk (700 Projector, Offline, Last Seen: Never). Refusing the cast there is useless — the
         TV is on and waiting. So take the display that is actually connected and not filed anywhere,
         file it under this room (that also retires the never-connected rows, see retireStaleSiblings)
         and cast to it. It is adopted only when there is exactly one ready candidate, so a guess can
         never put the wrong room's television on the air, and the audit entry says what was done. */
      const [ever] = await pool.query(
        `SELECT COUNT(*) AS n FROM cast_classroom_screens cs
           JOIN screens s ON s.id = cs.screen_id
          WHERE cs.classroom_id = ? AND s.last_heartbeat IS NOT NULL`,
        [classroomId]
      );
      const candidates = Number(ever[0]?.n) === 0 ? await unfiledLiveScreens() : [];
      const ready = [];
      for (const c of candidates) {
        const d = await displayState(c.id);
        if (d?.ready) ready.push({ id: c.id, display: d });
      }
      let pick = ready;
      if (ready.length > 1) {
        // Two unfiled displays online at once: prefer one this teacher has cast to before.
        const [mine] = await pool.query(
          `SELECT DISTINCT screen_id AS sid FROM cast_sessions
            WHERE faculty_user_id = ? AND screen_id IN (${ready.map(() => '?').join(',')})`,
          [req.user.id, ...ready.map((r) => r.id)]
        );
        if (mine.length === 1) pick = ready.filter((r) => r.id === mine[0].sid);
      }
      if (pick.length > 1) {
        /* A loose row carrying this room's own number ("700 TV", "Classroom 700") is a label, not a guess:
           the portal writes that name when the teacher pairs with the room already chosen, and an admin
           types the same number on a row registered for the room. Two loose televisions, one of them
           labelled for this room, is therefore a decision rather than a coin toss. */
        const keys = roomKeys(classroom.name);
        const named = pick.filter((r) => keys.some((key) => [r.display.name, r.display.location, r.display.building]
          .some((field) => namesRoom(field, key))));
        if (named.length === 1) pick = named;
      }
      if (pick.length === 1) {
        await assignScreenClassroom(pick[0].id, classroom.name, req.user);
        await castLog({
          screenId: pick[0].id, actor: req.user.id, action: 'display-filed',
          detail: `classroom "${classroom.name}": cast to "${pick[0].display.name}", the display that is actually connected to the server;`
          + (members.length
            ? ' the displays this room was registered with had never reported in'
            : ' no display had been grouped under this room number, so this one is filed under it now'),
        });
        targets.push({ display: pick[0].display });
      }
      if (!targets.length) {
        throw new HttpError(409, `Nothing in ${classroom.name} can take the cast: ${skipped.map((s) => `${s.name} (${s.reason})`).join('; ')}.`
          + (candidates.length
            ? ` ${classroom.name} has no display that has ever reported to the server, and ${candidates.length > 1 ? `${candidates.length} displays are online but ungrouped` : 'the one online ungrouped display'} — it cannot be matched to this room without guessing which room it stands in. Group it under ${classroom.name} in Screen Management, or switch the TV on in the room and pair it from the Faculty Portal there.`
            : ''));
      }
    }
  } else if (screenIds.length) {
    for (const id of screenIds) {
      const d = await displayState(id);
      if (!d) { skipped.push({ screenId: id, name: id, reason: 'display is not registered or is inactive' }); continue; }
      if (!d.ready) { skipped.push({ screenId: d.screenId, name: d.name, reason: d.blocker || 'cannot receive casting right now' }); continue; }
      targets.push({ display: d });
    }
    if (!targets.length) {
      throw new HttpError(409, `None of those displays can take the cast: ${skipped.map((s) => `${s.name} (${s.reason})`).join('; ')}.`);
    }
  } else {
    if (!screenId) throw new HttpError(400, 'Choose which classroom display to cast to.');
    const display = await displayState(screenId);
    if (!display) throw new HttpError(404, 'That classroom display is not registered or is inactive.');
    if (!display.castingEnabled) throw new HttpError(409, `Casting is switched off for ${display.name}.`);
    if (!display.online) throw new HttpError(409, `${display.name} is offline. Check the TV and its network.`);
    if (!display.wsConnected) throw new HttpError(409, `${display.name} is not connected for casting. Open the Nexora player page on that TV.`);
    if (display.webrtcCapable === false) throw new HttpError(409, `${display.name} cannot receive a WebRTC stream (reported by the TV itself).`);
    targets = [{ display }];
  }

  // Which lecture justifies this cast? Admins may cast without one (override, logged).
  const today = zonedToday();
  const now = zonedNow(config.timezone);
  const nowSql = `${now.date} ${now.time}:00`;
  let lectureId = String(req.body?.lectureId || '').trim() || null;
  if (lectureId) {
    const [mine] = await pool.query(
      `SELECT id, subject, class_label AS classLabel, status, DATE_FORMAT(end_at,'%H:%i') AS endTime,
         (end_at <= DATE_SUB(?, INTERVAL ${CAST_GRACE_MINUTES} MINUTE)) AS pastEnd
         FROM lectures WHERE id = ? AND faculty_user_id = ? AND lecture_date = ? LIMIT 1`,
      [nowSql, lectureId, req.user.id, today]
    );
    /* A lecture from earlier today is not a licence to cast now. Until here the check was only
       "yours, today, still open", so an ended class simply dropped out of the request and the cast
       went ahead with no lecture at all - which an admin is allowed to do, so an admin-cum-teacher
       pressing START CASTING on a 4:30 lecture at 6:38 PM got a live cast on the room TV, with the
       class long gone. Say plainly that the class is over instead of quietly agreeing. */
    const l = mine[0];
    if (!l) lectureId = null;
    else if (l.status === 'Cancelled') {
      throw new HttpError(409, `${subjectLabel(l.subject, l.classLabel)} was cancelled, so there is nothing left to cast for it.`);
    } else if (l.status === 'Completed' || l.status === 'Missed' || l.pastEnd) {
      throw new HttpError(409, `${subjectLabel(l.subject, l.classLabel)} ended at ${hhmm(l.endTime)}, so that class is over and the display is back to normal content. Pick a lecture that is running now, or (admin) cast without a lecture.`);
    } else if (l.status !== 'Scheduled' && l.status !== 'Ongoing') lectureId = null;
  }
  if (!lectureId) {
    /* Auto-match the class this cast belongs to. For a classroom the lecture may point at any one of
       its screens (the timetable usually names only the first) or name the room in text only, so the
       room_key of the classroom counts as a match too. */
    const ids = targets.map((t) => t.display.screenId);
    const [auto] = await pool.query(
      `SELECT l.id, l.subject, l.class_label, l.status FROM lectures l ${CLASSROOM_JOIN}
        WHERE l.faculty_user_id = ?
          AND ( ${EFFECTIVE_SCREEN} IN (${ids.map(() => '?').join(',')})
                ${classroom ? `OR ${roomKeySql('l.room_label')} = ?` : ''} )
          AND l.lecture_date = ?
          AND l.status IN ('Scheduled','Ongoing') AND l.start_at <= DATE_ADD(?, INTERVAL 15 MINUTE) AND l.end_at > ?
        ORDER BY l.start_at LIMIT 1`,
      classroom
        ? [req.user.id, ...ids, classroom.roomKey, today, nowSql, nowSql]
        : [req.user.id, ...ids, today, nowSql, nowSql]
    );
    if (auto[0]) lectureId = auto[0].id;
  }
  /* A class that is not on today's list - a substitution, a room swapped at the last minute, a lab
     session the timetable sheet never had - used to need an admin: the teacher standing in front of a
     working projector got "ask the admin". Now they can open the room themselves, but only on purpose:
     the portal sends this flag for that one deliberate case, the cast is written in the history as
     untethered to any lecture, and a request with neither a lecture nor the flag is still refused - so
     nothing reaches a classroom screen by accident, and the honest "pick your class" message stays. */
  const unscheduled = Boolean(req.body?.unscheduled) && !lectureId;
  if (!lectureId && !unscheduled && !isCastAdmin(req)) {
    throw new HttpError(403, 'You are not scheduled to cast in this classroom right now. Pick a lecture from your timetable, or switch on "This class is not on today’s list" if it really is not there.');
  }
  const force = Boolean(req.body?.force) && isCastAdmin(req);
  /* Who is already on each display. A single picked display keeps the old hard stop; inside a classroom
     group one busy TV must not cancel the whole lesson — that screen is skipped, named and reasoned,
     and the cast still reaches the rest. (force ends the old session, logged.) */
  const openTargets = [];
  for (const t of targets) {
    const [other] = await pool.query(
      `SELECT cs.id, u.name FROM cast_sessions cs JOIN users u ON u.id = cs.faculty_user_id
        WHERE cs.screen_id = ? AND cs.status IN ('Waiting','Connecting','Live') AND cs.faculty_user_id <> ? LIMIT 1`,
      [t.display.screenId, req.user.id]
    );
    if (other.length && !force) {
      /* One display asked for on its own keeps the old hard stop. A group — a room, or the few screens a
         teacher named by code — skips the busy one and names it, so one television borrowed by a
         colleague never cancels the other two. */
      if (!classroom && targets.length === 1) throw new HttpError(409, `${t.display.name} is already being used by ${other[0].name}. Ask them to stop, or an admin can override.`);
      skipped.push({ screenId: t.display.screenId, name: t.display.name, reason: `already being used by ${other[0].name}` });
      continue;
    }
    if (other.length && force) {
      await pool.query("UPDATE cast_sessions SET status='Ended', end_reason='admin override', ended_at=? WHERE id=?", [zonedNowSql(), other[0].id]);
      stopCastOnReceiver(t.display.screenId, other[0].id, 'replaced by admin override');
    }
    openTargets.push(t);
  }
  if (!openTargets.length) {
    throw new HttpError(409, `Every display ${classroom ? `in ${classroom.name}` : 'you picked'} is busy: ${skipped.map((s) => `${s.name} (${s.reason})`).join('; ')}.`);
  }

  if (lectureId) await pool.query("UPDATE lectures SET status='Ongoing' WHERE id=? AND status='Scheduled'", [lectureId]);
  // One cast session per screen: the room's projector and every TV get their own row, their own
  // receiver cue and their own WebRTC path, so one dead TV never disturbs the others.
  const sessions = [];
  for (const t of openTargets) {
    const id = castId('cast');
    const session = { id, screenId: t.display.screenId, facultyUserId: req.user.id, lectureId, status: 'Waiting' };
    await pool.query(
      'INSERT INTO cast_sessions (id, screen_id, faculty_user_id, lecture_id, status) VALUES (?,?,?,?,?)',
      [id, t.display.screenId, req.user.id, lectureId, 'Waiting']
    );
    const notified = startCastToReceiver(t.display.screenId, session);
    await castLog({ sessionId: id, screenId: t.display.screenId, facultyUserId: req.user.id, actor: req.user.id, action: 'session-start', detail: `lecture ${lectureId || 'none'}${classroom ? ` (classroom ${classroom.name})` : ''}${unscheduled ? ' (not on today’s list, asked for)' : ''}${force ? ' (admin override)' : ''}${notified ? '' : ' (receiver not notified yet)'}` });
    sessions.push({ ...session, screenName: t.display.name, notified });
  }
  res.status(201).json({
    success: true,
    session: sessions[0], // kept for older callers that only know about one display
    sessions,
    skipped,
    iceServers: config.castIceServers(),
    notified: sessions[0].notified,
  });
}));

router.post('/sessions/:id/stop', asyncHandler(async (req, res) => {
  const [rows] = await pool.query("SELECT * FROM cast_sessions WHERE id=? AND status IN ('Waiting','Connecting','Live')", [req.params.id]);
  if (!rows.length) throw new HttpError(404, 'No active session with that id.');
  const s = rows[0];
  if (s.faculty_user_id !== req.user.id && !isCastAdmin(req)) throw new HttpError(403, 'Only the presenter or an admin can stop this session.');
  await pool.query("UPDATE cast_sessions SET status='Ended', end_reason='stopped by presenter', ended_at=? WHERE id=?", [zonedNowSql(), s.id]);
  if (s.lecture_id) await pool.query("UPDATE lectures SET status='Completed' WHERE id=? AND status='Ongoing'", [s.lecture_id]);
  stopCastOnReceiver(s.screen_id, s.id, 'stopped by presenter');
  await castLog({ sessionId: s.id, screenId: s.screen_id, facultyUserId: s.faculty_user_id, actor: req.user.id, action: 'session-stopped', detail: 'presenter stop' });
  res.json({ success: true });
}));

/** Receiver tells us (via HTTP, when WebSocket is unavailable) that a session is live/ended. */
router.patch('/sessions/:id', asyncHandler(async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM cast_sessions WHERE id=?', [req.params.id]);
  if (!rows.length) throw new HttpError(404, 'Session not found.');
  const s = rows[0];
  if (s.faculty_user_id !== req.user.id && !isCastAdmin(req)) throw new HttpError(403, 'Not your session.');
  const allowed = ['Connecting', 'Live', 'Ended', 'Failed'];
  const status = allowed.includes(req.body?.status) ? req.body.status : null;
  if (!status) throw new HttpError(400, 'status must be Connecting, Live, Ended or Failed.');
  if (status === 'Ended' || status === 'Failed') {
    await pool.query('UPDATE cast_sessions SET status=?, end_reason=?, ended_at=? WHERE id=?', [status, String(req.body?.reason || '').slice(0, 120), zonedNowSql(), s.id]);
    if (s.lecture_id) await pool.query("UPDATE lectures SET status='Completed' WHERE id=? AND status='Ongoing'", [s.lecture_id]);
  } else {
    await pool.query('UPDATE cast_sessions SET status=? WHERE id=? AND status IN (?,?)', [status, s.id, 'Waiting', 'Connecting']);
  }
  await castLog({ sessionId: s.id, screenId: s.screen_id, facultyUserId: s.faculty_user_id, actor: req.user.id, action: `session-${status.toLowerCase()}`, detail: String(req.body?.reason || '') });
  res.json({ success: true });
}));

router.get('/me/history', asyncHandler(async (req, res) => {
  await requireFaculty(req);
  const [rows] = await pool.query(
    `SELECT ${SESSION_COLS}, s.name AS screenName, l.subject, l.class_label AS classLabel
       FROM cast_sessions cs JOIN screens s ON s.id = cs.screen_id LEFT JOIN lectures l ON l.id = cs.lecture_id
      WHERE cs.faculty_user_id = ? ORDER BY cs.started_at DESC LIMIT 40`,
    [req.user.id]
  );
  res.json({ success: true, sessions: rows });
}));

/* ─────────────────── Faculty portal: real Web Push ─────────────────── */

/**
 * The browser needs the server's public VAPID key before it will subscribe. When the server has
 * no usable key (or no web-push package) the answer says so plainly; the portal shows that reason.
 */
router.get('/me/push-key', asyncHandler(async (req, res) => {
  await requireFaculty(req);
  res.json({ success: true, ...(await pushIdentity()) });
}));

router.post('/me/push-subscription', asyncHandler(async (req, res) => {
  await requireFaculty(req);
  await savePushSubscription(req.user, req.body);
  await castLog({ facultyUserId: req.user.id, action: 'push-enabled', detail: 'this browser will receive class reminders even when closed' });
  res.json({ success: true });
}));

router.delete('/me/push-subscription', asyncHandler(async (req, res) => {
  await requireFaculty(req);
  await forgetPushSubscription(req.body?.endpoint);
  res.json({ success: true });
}));

/** How many browsers this account has listening, so the portal can say what is actually armed. */
router.get('/me/push-devices', asyncHandler(async (req, res) => {
  await requireFaculty(req);
  const [rows] = await pool.query(
    'SELECT id, user_agent AS userAgent, fails, updated_at AS updatedAt FROM push_subscriptions WHERE user_id=? ORDER BY updated_at DESC',
    [req.user.id]
  );
  res.json({ success: true, devices: rows });
}));

/**
 * Whether a lecture reminder can go out as mail from this server, plus the account's own address, so
 * the portal can say "mail reminders are on, going to you@college" or "the college mail server is
 * not set up here" instead of promising a letter nobody will post. The password is never reported.
 */
router.get('/me/mail-status', asyncHandler(async (req, res) => {
  await requireFaculty(req);
  const [rows] = await pool.query('SELECT email FROM users WHERE id=? LIMIT 1', [req.user.id]);
  res.json({ success: true, ready: smtpReady(), to: rows[0]?.email || '' });
}));

/**
 * Send one reminder to this account's own browsers on request, so a faculty member can prove the
 * channel works before a class depends on it. Same delivery path as a lecture reminder.
 */
router.post('/me/push-test', asyncHandler(async (req, res) => {
  await requireFaculty(req);
  try {
    const { total, sent, failures } = await sendTestPush(req.user);
    res.json({
      success: true,
      delivered: sent,
      total,
      reason: sent ? null : (failures[0] || (total ? 'the push service refused this device' : 'this browser has not switched reminders on yet')),
    });
  } catch (err) {
    res.json({ success: true, delivered: 0, total: 0, reason: err?.message || 'push reminders are not available on this server' });
  }
}));

/**
 * Which laptop app files this server actually has. Any signed-in user may ask: it says only whether a
 * file exists, how big it is and when it was built - the app itself is not a secret, it holds nothing
 * but the campus address.
 */
router.get('/app/installers', asyncHandler(async (req, res) => {
  res.json({ success: true, installers: castAppStatus() });
}));

/**
 * The installer itself, sent as a download. Same kind of file as /NEXORA-TV.apk: a program IT hands out.
 * The installer sets itself up for the person who runs it and needs no admin password.
 */
router.get('/app/installer', asyncHandler(async (req, res) => {
  const platform = String(req.query.platform || 'windows').toLowerCase();
  const found = findCastApp(platform);
  if (!found) {
    throw new HttpError(
      404,
      platform === 'mac'
        ? 'No macOS build on this server yet. The .dmg has to be built on a Mac (desktop/mac/build-mac.sh), then put in desktop/installs/.'
        : 'No Windows installer on this server yet. Run desktop\\win\\build.ps1 and put NexoraSmartCastSetup.exe in desktop/installs/.'
    );
  }
  res.download(found.file, path.basename(found.file));
}));

export default router;
