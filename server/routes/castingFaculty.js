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
    `SELECT s.id, s.name, s.building, s.floor, s.location, s.connection_status, s.last_seen, s.casting_enabled, s.casting_report,
            (SELECT c.name FROM cast_classrooms c WHERE c.screen_id = s.id ORDER BY c.name LIMIT 1) AS classroom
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
    online,
    wsConnected: ws,
    castingEnabled: Boolean(r.casting_enabled),
    webrtcCapable: report ? report.webrtc : null,
    lastSeen: r.last_seen || '',
    ready: Boolean(r.casting_enabled && online && ws && (!report || report.webrtc)),
    blocker: !r.casting_enabled ? 'Casting is switched off for this display'
      : !online ? 'Display is offline'
      : !ws ? 'Display player is not connected for casting'
      : report && !report.webrtc ? 'This display does not support WebRTC casting'
      : '',
  };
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
    `SELECT l.id, ${EFFECTIVE_SCREEN} AS screenId, s.name AS screenName, l.room_label AS roomLabel,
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
  for (const l of lectures) {
    if (!l.screenId || seen.has(l.screenId)) continue;
    seen.add(l.screenId);
    const d = await displayState(l.screenId);
    if (d) displays.push(d);
  }
  const current = lectures.find((l) => l.status === 'Ongoing') || null;
  const next = lectures.find((l) => l.startAt > nowSql) || null;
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
    current,
    next,
    displays,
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

/** Lectures this faculty may cast from (today + near future, not cancelled). */
router.get('/me/lectures', asyncHandler(async (req, res) => {
  await requireFaculty(req);
  await ensureDayLectures(zonedToday());
  const [rows] = await pool.query(
    `SELECT l.id, ${EFFECTIVE_SCREEN} AS screenId, s.name AS screenName, l.room_label AS roomLabel,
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
  const screenId = String(req.body?.screenId || profile?.defaultScreenId || '').trim();
  if (!screenId) throw new HttpError(400, 'Choose which classroom display to cast to.');
  const display = await displayState(screenId);
  if (!display) throw new HttpError(404, 'That classroom display is not registered or is inactive.');
  if (!display.castingEnabled) throw new HttpError(409, `Casting is switched off for ${display.name}.`);
  if (!display.online) throw new HttpError(409, `${display.name} is offline. Check the TV and its network.`);
  if (!display.wsConnected) throw new HttpError(409, `${display.name} is not connected for casting. Open the Nexora player page on that TV.`);
  if (display.webrtcCapable === false) throw new HttpError(409, `${display.name} cannot receive a WebRTC stream (reported by the TV itself).`);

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
    const [auto] = await pool.query(
      `SELECT l.id, l.subject, l.class_label, l.status FROM lectures l ${CLASSROOM_JOIN}
        WHERE l.faculty_user_id = ? AND ${EFFECTIVE_SCREEN} = ? AND l.lecture_date = ?
          AND l.status IN ('Scheduled','Ongoing') AND l.start_at <= DATE_ADD(?, INTERVAL 15 MINUTE) AND l.end_at > ?
        ORDER BY l.start_at LIMIT 1`,
      [req.user.id, screenId, today, nowSql, nowSql]
    );
    if (auto[0]) lectureId = auto[0].id;
  }
  if (!lectureId && !isCastAdmin(req)) {
    throw new HttpError(403, 'You are not scheduled to cast in this classroom right now. Pick a lecture from your timetable or ask the admin.');
  }
  const [other] = await pool.query(
    `SELECT cs.id, u.name FROM cast_sessions cs JOIN users u ON u.id = cs.faculty_user_id
      WHERE cs.screen_id = ? AND cs.status IN ('Waiting','Connecting','Live') AND cs.faculty_user_id <> ? LIMIT 1`,
    [screenId, req.user.id]
  );
  const force = Boolean(req.body?.force) && isCastAdmin(req);
  if (other.length && !force) {
    throw new HttpError(409, `${display.name} is already being used by ${other[0].name}. Ask them to stop, or an admin can override.`);
  }
  if (other.length && force) {
    await pool.query("UPDATE cast_sessions SET status='Ended', end_reason='admin override', ended_at=? WHERE id=?", [zonedNowSql(), other[0].id]);
    stopCastOnReceiver(screenId, other[0].id, 'replaced by admin override');
  }

  const id = castId('cast');
  const session = { id, screenId, facultyUserId: req.user.id, lectureId, status: 'Waiting' };
  await pool.query(
    'INSERT INTO cast_sessions (id, screen_id, faculty_user_id, lecture_id, status) VALUES (?,?,?,?,?)',
    [id, screenId, req.user.id, lectureId, 'Waiting']
  );
  if (lectureId) await pool.query("UPDATE lectures SET status='Ongoing' WHERE id=? AND status='Scheduled'", [lectureId]);
  const notified = startCastToReceiver(screenId, session);
  await castLog({ sessionId: id, screenId, facultyUserId: req.user.id, actor: req.user.id, action: 'session-start', detail: `lecture ${lectureId || 'none'}${force ? ' (admin override)' : ''}${notified ? '' : ' (receiver not notified yet)'}` });
  res.status(201).json({ success: true, session, iceServers: config.castStunUrl ? [{ urls: config.castStunUrl }] : [], notified });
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
