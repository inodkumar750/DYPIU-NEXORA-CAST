/**
 * Smart Cast admin API (mounted at /api/v1/casting behind authRequired + auditMutations).
 * Device capability always comes from what the TV reported (casting_report) — never assumed.
 */
import { Router } from 'express';
import { pool } from '../db.js';
import { config } from '../config.js';
import { asyncHandler, HttpError } from '../utils/http.js';
import { requireMenu } from '../middleware/auth.js';
import { zonedNow, } from '../utils/schedule.js';
import { getSettings } from '../services/serializers.js';
import { SESSION_COLS, castLog, castId, ensureDayLectures, parseCastingReport, zonedNowSql, zonedToday } from '../services/castCore.js';
import { receiverPresence, facultyPresence, stopCastOnReceiver } from '../services/castSignaling.js';
import timetableRouter from './castingTimetable.js';
import facultyRouter from './castingFaculty.js';

const router = Router();
const canManage = requireMenu('smartcast');

function deviceRow(r) {
  return {
    id: r.id,
    name: r.name,
    building: r.building || '',
    floor: r.floor || '',
    location: r.location || '',
    deviceType: r.device_type || '',
    connectionStatus: r.connection_status || 'Offline',
    lastSeen: r.last_seen || '',
    castingEnabled: Boolean(r.casting_enabled),
    report: parseCastingReport(r.casting_report),
    wsConnected: receiverPresence(r.id),
  };
}

router.get('/overview', canManage, asyncHandler(async (req, res) => {
  const today = zonedToday();
  await ensureDayLectures(today);
  const [screens] = await pool.query(
    `SELECT id, name, building, floor, location, device_type, connection_status, last_seen,
            casting_enabled, casting_report
       FROM screens WHERE is_active = 1 ORDER BY name`
  );
  const [sessions] = await pool.query(
    `SELECT ${SESSION_COLS}, u.name AS facultyName, l.subject, l.class_label AS classLabel,
       s2.name AS screenName, s2.building, s2.floor
       FROM cast_sessions cs
       JOIN users u ON u.id = cs.faculty_user_id
       JOIN screens s2 ON s2.id = cs.screen_id
       LEFT JOIN lectures l ON l.id = cs.lecture_id
      WHERE cs.status IN ('Waiting','Connecting','Live')
      ORDER BY cs.started_at DESC LIMIT 30`
  );
  const [lectures] = await pool.query(
    `SELECT l.id, l.faculty_user_id AS facultyUserId, u.name AS facultyName, l.screen_id AS screenId,
       s.name AS screenName, l.room_label AS roomLabel, COALESCE(NULLIF(l.room_label,''), s.name) AS roomName,
       l.subject, l.class_label AS classLabel, l.department,
       l.status, DATE_FORMAT(l.start_at,'%H:%i') AS startTime, DATE_FORMAT(l.end_at,'%H:%i') AS endTime
       FROM lectures l
       JOIN users u ON u.id = l.faculty_user_id
       LEFT JOIN screens s ON s.id = l.screen_id
      WHERE l.lecture_date = ? AND l.status <> 'Cancelled'
      ORDER BY l.start_at LIMIT 60`,
    [today]
  );
  const [logs] = await pool.query(
    `SELECT action, detail, screen_id AS screenId, faculty_user_id AS facultyUserId, actor,
       DATE_FORMAT(created_at,'%Y-%m-%dT%H:%i:%s') AS createdAt
       FROM cast_logs ORDER BY created_at DESC LIMIT 25`
  );
  const devices = screens.map(deviceRow);
  const byStatus = (st) => devices.filter((d) => d.connectionStatus === st).length;
  res.json({
    success: true,
    now: zonedNow(config.timezone),
    stats: {
      devicesOnline: byStatus('Online'),
      devicesOffline: byStatus('Offline'),
      castingEnabled: devices.filter((d) => d.castingEnabled).length,
      liveSessions: sessions.length,
    },
    devices,
    activeSessions: sessions,
    todayLectures: lectures,
    recentActivity: logs,
  });
}));

router.get('/devices', canManage, asyncHandler(async (req, res) => {
  const [screens] = await pool.query(
    `SELECT id, name, building, floor, location, device_type, connection_status, last_seen,
            casting_enabled, casting_report
       FROM screens WHERE is_active = 1 ORDER BY name`
  );
  // Which classroom (if any) each display is filed under, for the Classroom column in Smart Cast.
  const [links] = await pool.query(
    `SELECT cs.screen_id AS screenId, c.name FROM cast_classroom_screens cs
      JOIN cast_classrooms c ON c.id = cs.classroom_id
     ORDER BY c.name`
  );
  const roomBy = new Map();
  for (const l of links) if (!roomBy.has(l.screenId)) roomBy.set(l.screenId, l.name);
  res.json({ success: true, devices: screens.map((s) => ({ ...deviceRow(s), classroom: roomBy.get(s.id) || '' })) });
}));

router.patch('/devices/:screenId', canManage, asyncHandler(async (req, res) => {
  const enabled = req.body?.castingEnabled ? 1 : 0;
  const [r] = await pool.query(
    'UPDATE screens SET casting_enabled=? WHERE id=? AND is_active=1',
    [enabled, req.params.screenId]
  );
  if (!r.affectedRows && !r.changedRows) throw new HttpError(404, 'Screen not found.');
  if (!enabled) {
    // Turning casting off ends any cast on that screen right away.
    const [live] = await pool.query(
      "SELECT id, screen_id, faculty_user_id FROM cast_sessions WHERE screen_id=? AND status IN ('Waiting','Connecting','Live')",
      [req.params.screenId]
    );
    for (const s of live) {
      await pool.query("UPDATE cast_sessions SET status='Ended', end_reason='casting disabled by admin', ended_at=? WHERE id=?", [zonedNowSql(), s.id]);
      stopCastOnReceiver(s.screen_id, s.id, 'casting disabled by admin');
      await castLog({ sessionId: s.id, screenId: s.screen_id, facultyUserId: s.faculty_user_id, actor: req.user.id, action: 'session-ended', detail: 'casting disabled by admin' });
    }
  }
  await castLog({ screenId: req.params.screenId, actor: req.user.id, action: 'casting-toggle', detail: enabled ? 'enabled' : 'disabled' });
  res.json({ success: true, castingEnabled: Boolean(enabled) });
}));

router.post('/devices/:screenId/test', canManage, asyncHandler(async (req, res) => {
  const [rows] = await pool.query(
    'SELECT id, connection_status, last_seen, casting_enabled, casting_report FROM screens WHERE id=? AND is_active=1',
    [req.params.screenId]
  );
  if (!rows.length) throw new HttpError(404, 'Screen not found.');
  const d = deviceRow(rows[0]);
  const report = d.report;
  res.json({
    success: true,
    httpOnline: d.connectionStatus === 'Online',
    signalingConnected: d.wsConnected,
    webrtcCapable: report ? report.webrtc : null, // null = never reported (e.g. legacy player)
    castingEnabled: d.castingEnabled,
    lastSeen: d.lastSeen,
    verdict: !d.castingEnabled ? 'casting is switched off for this display (use the switch in this Devices list)'
      : !d.wsConnected ? 'TV player is not connected for casting (open the player page on the TV)'
      : report && !report.webrtc ? 'this TV browser does not support WebRTC casting'
      : d.connectionStatus !== 'Online' ? 'display is offline'
      : 'ready to receive a cast',
  });
}));

/**
 * Classroom auto-open: when on, the "class starting now" cue takes the classroom display over
 * full-screen with that faculty's name and subject instead of sitting in the corner.
 * Honest limit shown next to this toggle in the UI: the display can open itself, the laptop cannot
 * start sharing by itself (the browser requires a person to pick the screen), so the faculty still
 * presses START CASTING.
 */
router.get('/settings/auto-open', canManage, asyncHandler(async (req, res) => {
  const settings = (await getSettings()) || {};
  res.json({ success: true, castAutoOpenTv: Boolean(settings.castAutoOpenTv) });
}));

router.patch('/settings/auto-open', canManage, asyncHandler(async (req, res) => {
  const castAutoOpenTv = Boolean(req.body?.castAutoOpenTv);
  const existing = (await getSettings()) || {};
  await pool.query(
    'INSERT INTO university_settings (id, settings_json) VALUES (1, ?) ON DUPLICATE KEY UPDATE settings_json=VALUES(settings_json)',
    [JSON.stringify({ ...existing, castAutoOpenTv })]
  );
  await castLog({ actor: req.user.id, action: 'cast-auto-open', detail: castAutoOpenTv ? 'classroom display takes over full-screen at class start' : 'corner card only' });
  res.json({ success: true, castAutoOpenTv });
}));

router.get('/sessions', canManage, asyncHandler(async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const [rows] = await pool.query(
    `SELECT ${SESSION_COLS}, u.name AS facultyName, s.name AS screenName, l.subject, l.class_label AS classLabel
       FROM cast_sessions cs
       JOIN users u ON u.id = cs.faculty_user_id
       JOIN screens s ON s.id = cs.screen_id
       LEFT JOIN lectures l ON l.id = cs.lecture_id
      ORDER BY cs.started_at DESC LIMIT ${limit}`
  );
  res.json({ success: true, now: zonedNow(config.timezone), sessions: rows.map((r) => ({ ...r, alive: r.status === 'Waiting' || r.status === 'Connecting' || r.status === 'Live' ? receiverPresence(r.screenId) || facultyPresence(r.facultyUserId) : false })) });
}));

router.post('/sessions/:id/terminate', canManage, asyncHandler(async (req, res) => {
  const [rows] = await pool.query("SELECT * FROM cast_sessions WHERE id=? AND status IN ('Waiting','Connecting','Live')", [req.params.id]);
  if (!rows.length) throw new HttpError(404, 'No active session with that id.');
  await pool.query("UPDATE cast_sessions SET status='Ended', end_reason='terminated by admin', ended_at=? WHERE id=?", [zonedNowSql(), req.params.id]);
  stopCastOnReceiver(rows[0].screen_id, rows[0].id, 'terminated by admin');
  await castLog({ sessionId: rows[0].id, screenId: rows[0].screen_id, facultyUserId: rows[0].faculty_user_id, actor: req.user.id, action: 'session-terminated', detail: 'admin terminate' });
  res.json({ success: true });
}));

router.get('/logs', canManage, asyncHandler(async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 80, 300);
  const [rows] = await pool.query(
    `SELECT id, action, detail, screen_id AS screenId, faculty_user_id AS facultyUserId, actor,
       DATE_FORMAT(created_at,'%Y-%m-%dT%H:%i:%s') AS createdAt
       FROM cast_logs ORDER BY created_at DESC LIMIT ${limit}`
  );
  res.json({ success: true, logs: rows });
}));

/** WebRTC ICE config: whatever the server is configured with (a public STUN server by default,
 *  TURN if the site supplies one). The laptop and the display must be given the same list. */
router.get('/ice', asyncHandler(async (req, res) => {
  res.json({ success: true, iceServers: config.castIceServers() });
}));

router.use('/', timetableRouter);
router.use('/', facultyRouter);
export default router;
