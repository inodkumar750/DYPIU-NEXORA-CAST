/**
 * Smart Cast timetable + faculty-profile + lecture routes (mounted inside /api/v1/casting).
 * Everything is DB-driven; conflicts (same faculty or same classroom overlapping) are rejected
 * with a 409 naming the clash, unless a Super/IT Administrator sends force:true (logged).
 */
import { Router } from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import { pool } from '../db.js';
import { asyncHandler, HttpError } from '../utils/http.js';
import { requireMenu } from '../middleware/auth.js';
import { castId, castLog, findTimeClash, ensureDayLectures, zonedToday, zonedNowSql } from '../services/castCore.js';
import { analyse, commitImport, templateCsv } from '../services/castImport.js';
import { addClassroom, listClassrooms, registerClassroom, removeClassroom, updateClassroom } from '../services/castClassrooms.js';

const router = Router();

const canManage = requireMenu('smartcast');
const isOverrideRole = (req) => ['Super Administrator', 'IT Administrator'].includes(req.user?.role);

/* A whole timetable sheet is small text: the cap is a guard against a wrong file, not a limit on
   real sheets. Uploads land in a temp folder of their own and are deleted with the request. */
const IMPORT_DIR = path.join(os.tmpdir(), 'nexora-timetable-imports');
fs.mkdirSync(IMPORT_DIR, { recursive: true });
const SHEET_EXT = new Set(['.csv', '.tsv', '.txt', '.xls', '.xlsx', '.xlsm', '.ods']);

const sheetUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, IMPORT_DIR),
    filename: (req, file, cb) => cb(null, `tt_${crypto.randomBytes(10).toString('hex')}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (SHEET_EXT.has(path.extname(file.originalname).toLowerCase())) return cb(null, true);
    cb(new HttpError(400, 'Upload a timetable sheet (.xlsx, .xls, .csv or .tsv).'));
  },
}).single('file');

const forgetSheet = (file) => { if (file?.path) fs.promises.unlink(file.path).catch(() => undefined); };

/* A slot may name its classroom in text instead of being tied to a registered display, so the screen
   join is a LEFT JOIN and roomName is whatever the campus actually knows about that classroom. */
const TT_SELECT = `SELECT t.id, t.facultyUserId, u.name AS facultyName, t.screenId, s.name AS screenName,
  t.roomLabel, COALESCE(NULLIF(t.roomLabel,''), s.name) AS roomName,
  s.building, s.floor, t.department, t.subject, t.classLabel, t.dayOfWeek,
  DATE_FORMAT(t.startTime24,'%H:%i') AS startTime, DATE_FORMAT(t.endTime24,'%H:%i') AS endTime,
  t.status, t.notes
  FROM (SELECT id, faculty_user_id AS facultyUserId, screen_id AS screenId, room_label AS roomLabel,
          department, subject, class_label AS classLabel, day_of_week AS dayOfWeek, start_time AS startTime24,
          end_time AS endTime24, status, notes FROM timetable_entries) t
  JOIN users u ON u.id = t.facultyUserId
  LEFT JOIN screens s ON s.id = t.screenId`;

function cleanTime(v) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(String(v || '').trim());
  if (!m) throw new HttpError(400, 'Times must be 24-hour HH:MM.');
  return `${m[1].padStart(2, '0')}:${m[2]}:00`;
}

function cleanBody(b = {}) {
  const day = Number(b.dayOfWeek);
  if (!Number.isInteger(day) || day < 0 || day > 6) throw new HttpError(400, 'Pick a valid weekday.');
  const startTime = cleanTime(b.startTime);
  const endTime = cleanTime(b.endTime);
  if (startTime >= endTime) throw new HttpError(400, 'End time must be after start time.');
  return {
    facultyUserId: String(b.facultyUserId || '').trim(),
    // The classroom is not forced to be a registered display: it may be typed text ("Room 575").
    screenId: String(b.screenId || '').trim(),
    roomLabel: String(b.roomLabel || '').trim().slice(0, 80),
    department: String(b.department || '').trim().slice(0, 120),
    subject: String(b.subject || '').trim().slice(0, 120),
    classLabel: String(b.classLabel || '').trim().slice(0, 80),
    dayOfWeek: day,
    startTime,
    endTime,
    notes: String(b.notes || '').trim().slice(0, 255),
  };
}

async function requireFacultyUser(id) {
  const [rows] = await pool.query('SELECT id, name FROM users WHERE id=? AND status<>?', [id, 'Suspended']);
  if (!rows.length) throw new HttpError(400, 'Unknown faculty account.');
  return rows[0];
}

async function requireScreen(id) {
  const [rows] = await pool.query('SELECT id, name FROM screens WHERE id=? AND is_active=1 LIMIT 1', [id]);
  if (!rows.length) throw new HttpError(400, 'Unknown classroom display.');
  return rows[0];
}

/* The classrooms Smart Cast plans lessons in — typed by the admin, or brought in by a timetable
   sheet. Deliberately its own list and not the registered displays: a classroom exists before a TV
   is put in it. */
router.get('/classrooms', canManage, asyncHandler(async (req, res) => {
  res.json({ success: true, classrooms: await listClassrooms() });
}));

router.post('/classrooms', canManage, asyncHandler(async (req, res) => {
  const out = await addClassroom({ ...req.body, source: 'manual', actor: req.user });
  res.status(out.existed ? 200 : 201).json({ success: true, ...out });
}));

router.patch('/classrooms/:id', canManage, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const out = await updateClassroom(req.params.id, {
    name: body.name,
    // screenId is only touched when the request mentions it, so a rename never unlinks the display.
    ...(body.screenId === undefined ? {} : { screenId: body.screenId }),
  }, req.user);
  res.json({ success: true, ...out });
}));

router.delete('/classrooms/:id', canManage, asyncHandler(async (req, res) => {
  res.json({ success: true, ...(await removeClassroom(req.params.id, req.user)) });
}));

router.get('/timetable', canManage, asyncHandler(async (req, res) => {
  const day = Number.isInteger(Number(req.query.day)) && req.query.day >= 0 && req.query.day <= 6 ? Number(req.query.day) : null;
  const args = [];
  let where = '';
  if (day !== null) { where += ' AND t.dayOfWeek = ?'; args.push(day); }
  if (req.query.facultyUserId) { where += ' AND t.facultyUserId = ?'; args.push(String(req.query.facultyUserId)); }
  if (req.query.screenId) { where += ' AND t.screenId = ?'; args.push(String(req.query.screenId)); }
  /* Filter by classroom from the master list, not by display: a slot in room 575 belongs to that
     classroom whether it was saved with the room typed or with the display in it linked. */
  if (req.query.classroomId) {
    const [rooms] = await pool.query('SELECT room_key, screen_id AS screenId FROM cast_classrooms WHERE id = ? LIMIT 1', [String(req.query.classroomId)]);
    if (!rooms.length) throw new HttpError(404, 'Classroom not found.');
    const parts = [`REPLACE(REPLACE(REPLACE(REPLACE(LOWER(COALESCE(t.roomLabel, '')), ' ', ''), '-', ''), '_', ''), '.', '') = ?`];
    args.push(rooms[0].room_key);
    if (rooms[0].screenId) { parts.push('t.screenId = ?'); args.push(rooms[0].screenId); }
    where += ` AND (${parts.join(' OR ')})`;
  }
  const [rows] = await pool.query(`${TT_SELECT} WHERE 1=1 ${where.replace(/t\./g, 't.')} ORDER BY t.dayOfWeek, t.startTime24`, args);
  res.json({ success: true, entries: rows });
}));

router.post('/timetable', canManage, asyncHandler(async (req, res) => {
  const b = cleanBody(req.body);
  await requireFacultyUser(b.facultyUserId);
  // Only checked when a display was actually picked; a typed classroom cannot be verified.
  if (b.screenId) await requireScreen(b.screenId);
  const clash = await findTimeClash({ ...b, roomLabel: b.screenId ? '' : b.roomLabel });
  if (clash && !req.body?.force) {
    throw new HttpError(409, `Clash: ${clash.by === 'faculty' ? 'this faculty already has' : 'this classroom already hosts'} ${clash.what} at the same time.`);
  }
  const id = castId('tte');
  await pool.query(
    `INSERT INTO timetable_entries (id, faculty_user_id, screen_id, room_label, department, subject, class_label,
       day_of_week, start_time, end_time, notes, created_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, b.facultyUserId, b.screenId || null, b.roomLabel || null, b.department, b.subject, b.classLabel, b.dayOfWeek, b.startTime, b.endTime, b.notes, req.user.id]
  );
  if (clash) await castLog({ actor: req.user.id, action: 'timetable-force', detail: `overrode clash with ${clash.what} on create ${id}` });
  /* A typed classroom on a slot is a classroom the campus has: keep it in the list so the next slot
     in that room can be picked instead of typed again. Only the typed ones — a slot whose classroom
     came from a linked display adds the room when the admin puts it in the classroom list, so display
     names never creep in on their own. */
  if (!b.screenId) await registerClassroom({ name: b.roomLabel, actor: req.user });
  await ensureDayLectures(zonedToday());
  res.status(201).json({ success: true, id });
}));

router.patch('/timetable/:id', canManage, asyncHandler(async (req, res) => {
  const [old] = await pool.query('SELECT * FROM timetable_entries WHERE id=?', [req.params.id]);
  if (!old.length) throw new HttpError(404, 'Timetable entry not found.');
  const merged = {
    ...old[0],
    facultyUserId: old[0].faculty_user_id,
    screenId: old[0].screen_id,
    roomLabel: old[0].room_label,
    dayOfWeek: old[0].day_of_week,
    startTime: req.body?.startTime || null,
    endTime: req.body?.endTime || null,
    ...req.body,
  };
  if (merged.startTime == null) merged.startTime = old[0].start_time;
  if (merged.endTime == null) merged.endTime = old[0].end_time;
  const dayOfWeek = Number(merged.dayOfWeek ?? old[0].day_of_week);
  const base = cleanBody({ ...merged, dayOfWeek });
  if (req.body?.facultyUserId) await requireFacultyUser(base.facultyUserId);
  if (base.screenId) await requireScreen(base.screenId);
  const clash = await findTimeClash({ ...base, roomLabel: base.screenId ? '' : base.roomLabel, excludeEntryId: req.params.id });
  if (clash && !req.body?.force) {
    throw new HttpError(409, `Clash: ${clash.by === 'faculty' ? 'this faculty already has' : 'this classroom already hosts'} ${clash.what} at the same time.`);
  }
  await pool.query(
    `UPDATE timetable_entries SET faculty_user_id=?, screen_id=?, room_label=?, department=?, subject=?, class_label=?,
       day_of_week=?, start_time=?, end_time=?, notes=? WHERE id=?`,
    [base.facultyUserId, base.screenId || null, base.roomLabel || null, base.department, base.subject, base.classLabel, base.dayOfWeek, base.startTime, base.endTime, base.notes, req.params.id]
  );
  /* A class whose old window already passed was closed as Missed (never cast) or Completed (cast at
     least once), and every update below only touches Scheduled/Ongoing rows — so moving the slot to a
     later time today left the portal showing the dead time forever and the teacher could not cast in
     the new window at all. Give the row back as today's class when the new window has not finished yet.
     "Has any cast session" is the wrong test and was the bug: a class already cast in the old window is
     exactly the one that must be castable in the new one, and its past sessions stay in cast history.
     Only an *unfinished* session — that classroom is on air at this very moment — may not have the
     window pulled out from under it. */
  await pool.query(
    `UPDATE lectures SET start_at=CONCAT(DATE(lecture_date), ' ', ?), end_at=CONCAT(DATE(lecture_date), ' ', ?),
       status='Scheduled', cancel_reason='', reminded_at=NULL, tv_cue_soon_at=NULL, tv_cue_now_at=NULL,
       notify_email_at=NULL, notify_push_at=NULL
      WHERE timetable_entry_id=? AND lecture_date=? AND status IN ('Missed','Completed')
        AND DAYOFWEEK(lecture_date)-1=?
        AND CONCAT(DATE(lecture_date), ' ', ?) > ?
        AND NOT EXISTS (SELECT 1 FROM cast_sessions s WHERE s.lecture_id = lectures.id
                         AND s.status IN ('Waiting','Connecting','Live'))`,
    [base.startTime, base.endTime, req.params.id, zonedToday(), base.dayOfWeek, base.endTime, zonedNowSql()]
  );
  /* "Ongoing" written by the clock is not "someone is teaching": the row is opened the moment its start
     time arrives, whether or not anybody ever cast it. The updates below deliberately skip Ongoing rows
     (a classroom in the middle of a live cast must not have its window pulled away), so moving a slot to
     a later time left the portal showing the old window for the rest of the day. A row whose cast
     sessions have all ended is not on air - close it back to Scheduled first and the updates below
     bring it up to date; the next tick opens it again if the new window has already started, or closes
     it as Missed if the new window is over. Only an unfinished session holds the row where it is. */
  await pool.query(
    `UPDATE lectures SET status='Scheduled', cancel_reason='', reminded_at=NULL, tv_cue_soon_at=NULL,
       tv_cue_now_at=NULL, notify_email_at=NULL, notify_push_at=NULL
      WHERE timetable_entry_id=? AND lecture_date >= ? AND status='Ongoing'
        AND NOT EXISTS (SELECT 1 FROM cast_sessions s WHERE s.lecture_id = lectures.id
                         AND s.status IN ('Waiting','Connecting','Live'))`,
    [req.params.id, zonedToday()]
  );
  // Today's and later lectures keep up with the slot. Attaching a display to a slot that only had a
  // typed classroom hands its screen cues back, so the classroom display still gets the card for the
  // rest of the day (the reminder channels each look at their own stamp).
  const attached = !old[0].screen_id && base.screenId;
  await pool.query(
    `UPDATE lectures SET screen_id=?, room_label=?, subject=?, class_label=?, department=?,
       tv_cue_soon_at = CASE WHEN ? = 1 THEN NULL ELSE tv_cue_soon_at END,
       tv_cue_now_at = CASE WHEN ? = 1 THEN NULL ELSE tv_cue_now_at END,
       reminded_at = CASE WHEN ? = 1 THEN NULL ELSE reminded_at END
      WHERE timetable_entry_id=? AND lecture_date >= ? AND status IN ('Scheduled','Ongoing')`,
    [base.screenId || null, base.roomLabel || null, base.subject, base.classLabel, base.department,
      attached ? 1 : 0, attached ? 1 : 0, attached ? 1 : 0, req.params.id, zonedToday()]
  );
  // The new times too, otherwise a time you change here is not the time the portal and the classroom
  // display show (the lecture row was generated from the slot when the day started). A lecture still
  // Ongoing after the step above is one being cast at this moment - that window is left alone on
  // purpose, because a class on air must not have its window moved under it.
  await pool.query(
    `UPDATE lectures SET start_at=CONCAT(DATE(lecture_date), ' ', ?), end_at=CONCAT(DATE(lecture_date), ' ', ?),
       cancel_reason='', reminded_at=NULL, tv_cue_soon_at=NULL, tv_cue_now_at=NULL
      WHERE timetable_entry_id=? AND lecture_date >= ? AND status='Scheduled'
        AND (start_at <> CONCAT(DATE(lecture_date), ' ', ?) OR end_at <> CONCAT(DATE(lecture_date), ' ', ?))`,
    [base.startTime, base.endTime, req.params.id, zonedToday(), base.startTime, base.endTime]
  );
  // Moved to another weekday: the rows materialised on the old weekday are no longer this slot's
  // class, so drop the not-yet-held ones. The right date's row comes back by itself — today's row on
  // the ensureDayLectures below, a later date's row when that day is generated.
  await pool.query(
    "DELETE FROM lectures WHERE timetable_entry_id=? AND status='Scheduled' AND lecture_date >= ? AND DAYOFWEEK(lecture_date)-1 <> ?",
    [req.params.id, zonedToday(), base.dayOfWeek]
  );
  // Same as on create: a typed classroom is filed in the classroom list, so it is there to pick next
  // time (a room renamed on this slot adds the new spelling).
  if (!base.screenId) await registerClassroom({ name: base.roomLabel, actor: req.user });
  await ensureDayLectures(zonedToday());
  if (clash) await castLog({ actor: req.user.id, action: 'timetable-force', detail: `overrode clash with ${clash.what} on edit ${req.params.id}` });
  res.json({ success: true });
}));

router.post('/timetable/:id/cancel', canManage, asyncHandler(async (req, res) => {
  const [r] = await pool.query("UPDATE timetable_entries SET status='Cancelled' WHERE id=?", [req.params.id]);
  if (!r.affectedRows && !r.changedRows) throw new HttpError(404, 'Timetable entry not found.');
  await pool.query(
    "UPDATE lectures SET status='Cancelled', cancel_reason=? WHERE timetable_entry_id=? AND lecture_date >= ? AND status IN ('Scheduled','Ongoing')",
    [String(req.body?.reason || 'Cancelled by admin').slice(0, 255), req.params.id, zonedToday()]
  );
  await castLog({ actor: req.user.id, action: 'timetable-cancel', detail: `entry ${req.params.id}` });
  res.json({ success: true });
}));

router.post('/timetable/:id/substitute', canManage, asyncHandler(async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM timetable_entries WHERE id=?', [req.params.id]);
  if (!rows.length) throw new HttpError(404, 'Timetable entry not found.');
  const t = rows[0];
  const next = String(req.body?.facultyUserId || '').trim();
  await requireFacultyUser(next);
  const clash = await findTimeClash({
    facultyUserId: next, screenId: t.screen_id, dayOfWeek: t.day_of_week,
    roomLabel: t.screen_id ? '' : t.room_label,
    startTime: t.start_time, endTime: t.end_time, excludeEntryId: t.id,
  });
  if (clash && clash.by === 'faculty' && !req.body?.force) {
    throw new HttpError(409, `Clash: the substitute faculty already has ${clash.what} at the same time.`);
  }
  await pool.query('UPDATE timetable_entries SET faculty_user_id=? WHERE id=?', [next, t.id]);
  await pool.query(
    "UPDATE lectures SET faculty_user_id=? WHERE timetable_entry_id=? AND lecture_date >= ? AND status='Scheduled'",
    [next, t.id, zonedToday()]
  );
  await castLog({ actor: req.user.id, action: 'timetable-substitute', detail: `entry ${t.id} -> ${next}` });
  res.json({ success: true });
}));

/** One single occurrence: cancel (faculty may cancel their own) . */
router.post('/lectures/:id/cancel', asyncHandler(async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM lectures WHERE id=?', [req.params.id]);
  if (!rows.length) throw new HttpError(404, 'Lecture not found.');
  const mine = rows[0].faculty_user_id === req.user.id && req.user.menus.includes('faculty');
  if (!mine && !canManageCheck(req)) throw new HttpError(403, 'Only the assigned faculty or an admin can cancel this lecture.');
  if (rows[0].status === 'Ongoing') throw new HttpError(409, 'Stop the ongoing cast before cancelling.');
  await pool.query(
    "UPDATE lectures SET status='Cancelled', cancel_reason=? WHERE id=? AND status IN ('Scheduled','Missed')",
    [String(req.body?.reason || 'Cancelled').slice(0, 255), req.params.id]
  );
  await castLog({ screenId: rows[0].screen_id, facultyUserId: rows[0].faculty_user_id, actor: req.user.id, action: 'lecture-cancel', detail: `${req.params.id}` });
  res.json({ success: true });
}));

function canManageCheck(req) {
  return req.user.menus.includes('smartcast') || isOverrideRole(req);
}

/** One single occurrence: move it (reschedule), with conflict check. */
router.post('/lectures/:id/reschedule', asyncHandler(async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM lectures WHERE id=?', [req.params.id]);
  if (!rows.length) throw new HttpError(404, 'Lecture not found.');
  const l = rows[0];
  const mine = l.faculty_user_id === req.user.id && req.user.menus.includes('faculty');
  if (!mine && !canManageCheck(req)) throw new HttpError(403, 'Only the assigned faculty or an admin can reschedule this lecture.');
  if (!['Scheduled', 'Missed', 'Cancelled'].includes(l.status)) throw new HttpError(409, 'This lecture already started or finished.');
  const date = String(req.body?.date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'New date required (YYYY-MM-DD).');
  const startTime = cleanTime(req.body?.startTime);
  const endTime = cleanTime(req.body?.endTime);
  if (startTime >= endTime) throw new HttpError(400, 'End time must be after start time.');
  const clash = await findTimeClash({
    facultyUserId: l.faculty_user_id, screenId: l.screen_id, roomLabel: l.screen_id ? '' : l.room_label,
    date, startTime, endTime, excludeLectureId: l.id,
  });
  if (clash && !req.body?.force) {
    throw new HttpError(409, `Clash: ${clash.by === 'faculty' ? 'this faculty already has' : 'this classroom already hosts'} ${clash.what} at the same time.`);
  }
  await pool.query(
    /* Every reminder stamp is cleared too: each channel sends once per stamp, so a lecture moved to a new
       time would otherwise sit at its old time's "already reminded" mark and stay quiet in its new slot. */
    "UPDATE lectures SET lecture_date=?, start_at=CONCAT(?, ' ', ?), end_at=CONCAT(?, ' ', ?), status='Scheduled', cancel_reason='', reminded_at=NULL, tv_cue_soon_at=NULL, tv_cue_now_at=NULL, notify_email_at=NULL, notify_push_at=NULL WHERE id=?",
    [date, date, startTime, date, endTime, l.id]
  );
  await castLog({ screenId: l.screen_id, facultyUserId: l.faculty_user_id, actor: req.user.id, action: 'lecture-reschedule', detail: `${l.id} -> ${date} ${startTime}` });
  res.json({ success: true });
}));

/** Faculty profiles (reuses existing user accounts). */
router.get('/faculty', canManage, asyncHandler(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT f.user_id AS userId, u.name, u.email, u.role, f.faculty_id AS facultyId,
       f.department, f.subject, f.default_screen_id AS defaultScreenId, s.name AS defaultScreenName,
       f.can_cast AS canCast
      FROM faculty_profiles f
      JOIN users u ON u.id = f.user_id
      LEFT JOIN screens s ON s.id = f.default_screen_id
     ORDER BY u.name`
  );
  res.json({ success: true, faculty: rows });
}));

/** Pick list for assigning faculty (no need for the Users menu). */
router.get('/faculty/accounts', canManage, asyncHandler(async (req, res) => {
  const [rows] = await pool.query(
    "SELECT id AS userId, name, email, role FROM users WHERE status<>'Suspended' ORDER BY name LIMIT 300"
  );
  res.json({ success: true, accounts: rows });
}));

router.post('/faculty', canManage, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const userId = String(b.userId || '').trim();
  await requireFacultyUser(userId);
  const defaultScreenId = String(b.defaultScreenId || '').trim() || null;
  if (defaultScreenId) await requireScreen(defaultScreenId);
  await pool.query(
    `INSERT INTO faculty_profiles (user_id, faculty_id, department, subject, default_screen_id, can_cast)
     VALUES (?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE faculty_id=VALUES(faculty_id), department=VALUES(department),
       subject=VALUES(subject), default_screen_id=VALUES(default_screen_id), can_cast=VALUES(can_cast)`,
    [userId, String(b.facultyId || '').trim().slice(0, 50), String(b.department || '').trim().slice(0, 120),
      String(b.subject || '').trim().slice(0, 120), defaultScreenId, b.canCast === false ? 0 : 1]
  );
  await castLog({ actor: req.user.id, facultyUserId: userId, action: 'faculty-profile', detail: `saved for ${userId}` });
  res.json({ success: true });
}));

router.delete('/faculty/:userId', canManage, asyncHandler(async (req, res) => {
  await pool.query('DELETE FROM faculty_profiles WHERE user_id=?', [req.params.userId]);
  await castLog({ actor: req.user.id, facultyUserId: req.params.userId, action: 'faculty-profile', detail: 'removed profile' });
  res.json({ success: true });
}));

/* ---------------------------------------------------------------- bulk timetable import
   The manual form above is unchanged; this is a second way in for a whole sheet. Nothing from the
   browser carries an id: commit re-reads and re-validates the same uploaded file. */

const yesFlag = (v) => v === true || v === 'true' || v === '1' || v === 'on';

router.get('/timetable/import/template', canManage, asyncHandler(async (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="nexora-timetable-template.csv"');
  res.send(templateCsv());
}));

router.post('/timetable/import/preview', canManage, (req, res, next) => {
  sheetUpload(req, res, (err) => (err ? next(err) : next()));
}, asyncHandler(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Choose the timetable sheet to upload.');
  try {
    const report = await analyse(req.file, { createFaculty: yesFlag(req.body?.createFaculty) });
    res.json({ success: true, ...report });
  } finally {
    forgetSheet(req.file);
  }
}));

router.post('/timetable/import/commit', canManage, (req, res, next) => {
  sheetUpload(req, res, (err) => (err ? next(err) : next()));
}, asyncHandler(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Choose the timetable sheet to upload.');
  try {
    // Only Super/IT Administrator may save rows that clash, and only when they asked for it.
    const force = yesFlag(req.body?.force) && isOverrideRole(req);
    const result = await commitImport(
      req.file,
      { createFaculty: yesFlag(req.body?.createFaculty), force },
      req.user
    );
    res.json({ success: true, ...result });
  } finally {
    forgetSheet(req.file);
  }
}));

export default router;
