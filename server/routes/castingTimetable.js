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
import { cancelSlot, castId, castLog, findTimeClash, ensureDayLectures, syncSlotLectures, zonedToday, zonedNowSql } from '../services/castCore.js';
import { analyse, commitImport, normalizeSemester, templateCsv } from '../services/castImport.js';
import { addClassroom, adoptDisplayIntoRoom, listClassrooms, registerClassroom, removeClassroom, updateClassroom } from '../services/castClassrooms.js';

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

/* Uploads are deleted as soon as the sheet has been read. For diagnosis only: when CAST_IMPORT_KEEP names a
   folder, the last sheet is also copied there before deletion, so a preview that read too few rows can be
   checked afterwards. Off unless that variable is set when the server starts. */
const forgetSheet = (file) => {
  if (!file?.path) return;
  const keep = (process.env.CAST_IMPORT_KEEP || '').trim();
  if (!keep) { fs.promises.unlink(file.path).catch(() => undefined); return; }
  const copy = path.join(keep, `last-sheet${path.extname(file.path)}`);
  fs.promises.mkdir(keep, { recursive: true })
    .then(() => fs.promises.copyFile(file.path, copy))
    .catch(() => undefined)
    .then(() => fs.promises.unlink(file.path).catch(() => undefined));
};

/* A slot may name its classroom in text instead of being tied to a registered display, so the screen
   join is a LEFT JOIN and roomName is whatever the campus actually knows about that classroom. */
const TT_SELECT = `SELECT t.id, t.facultyUserId, u.name AS facultyName, t.screenId, s.name AS screenName,
  t.roomLabel, COALESCE(NULLIF(t.roomLabel,''), s.name) AS roomName,
  s.building, s.floor, t.department, t.semester, t.subject, t.classLabel, t.dayOfWeek,
  DATE_FORMAT(t.startTime24,'%H:%i') AS startTime, DATE_FORMAT(t.endTime24,'%H:%i') AS endTime,
  t.status, t.notes
  FROM (SELECT id, faculty_user_id AS facultyUserId, screen_id AS screenId, room_label AS roomLabel,
          department, semester, subject, class_label AS classLabel, day_of_week AS dayOfWeek, start_time AS startTime24,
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
    // Written the same way the import writes it, so "Sem 2" typed here and "SEM-2" in a sheet both
    // become "Semester 2" and land in the same bucket when the admin filters by semester.
    semester: normalizeSemester(b.semester).slice(0, 40),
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
    // screenIds (a list) is the group editor: it replaces every display filed under this classroom.
    ...(body.screenIds === undefined ? {} : { screenIds: body.screenIds }),
  }, req.user);
  res.json({ success: true, ...out });
}));

router.delete('/classrooms/:id', canManage, asyncHandler(async (req, res) => {
  res.json({ success: true, ...(await removeClassroom(req.params.id, req.user)) });
}));

/* "Filed under no classroom yet" is a state nobody should have to fix by ticking: the television that
   answers the server is found and put in the room the admin has open, when there is only one of them
   and the room has no display that has ever answered. Asking for it here is honest because the room he
   is looking at is the room the set stands in — the one thing the periodic repair will not guess.
   Asking twice is harmless: after the first call the room has a live display and nothing moves. */
router.post('/classrooms/:id/adopt', canManage, asyncHandler(async (req, res) => {
  const out = await adoptDisplayIntoRoom(req.params.id, req.user);
  res.json({ success: true, adopted: out?.adopted || null, waiting: out?.waiting || 0 });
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
  /* The college keeps one sheet per department per semester, so both are first-class filters: a
     department narrows to its own stream, a semester narrows to the year of study inside it. The
     values come from /timetable/facets, so what can be picked is always what is actually saved. */
  if (req.query.department) {
    const v = String(req.query.department);
    /* NO_TAG: the "No department" choice, for slots no sheet ever named — everything imported before
       tagging existed, and rows from a sheet whose Department column was left empty. */
    if (v === '__none__') where += " AND t.department = ''";
    else { where += ' AND t.department = ?'; args.push(v); }
  }
  if (req.query.semester) {
    const v = String(req.query.semester);
    if (v === '__none__') where += " AND t.semester = ''";
    else { where += ' AND t.semester = ?'; args.push(v); }
  }
  const [rows] = await pool.query(`${TT_SELECT} WHERE 1=1 ${where.replace(/t\./g, 't.')} ORDER BY t.dayOfWeek, t.startTime24`, args);
  res.json({ success: true, entries: rows });
}));

/* What the timetable can be filtered by: the departments and semesters the saved slots actually
   carry, each with how many slots it holds so the dropdown can show "BBA (24)". A blank tag is
   returned as "" — a slot from an old sheet with neither column — so those are reachable too. */
router.get('/timetable/facets', canManage, asyncHandler(async (req, res) => {
  const grab = async (column) => {
    const [rows] = await pool.query(
      `SELECT ${column} AS value, COUNT(*) AS slots FROM timetable_entries
        WHERE status = 'Active' GROUP BY ${column} ORDER BY slots DESC, value ASC`
    );
    return rows.map((r) => ({ value: String(r.value ?? ''), slots: Number(r.slots) }));
  };
  res.json({ success: true, departments: await grab('department'), semesters: await grab('semester') });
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
    `INSERT INTO timetable_entries (id, faculty_user_id, screen_id, room_label, department, semester, subject, class_label,
       day_of_week, start_time, end_time, notes, created_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, b.facultyUserId, b.screenId || null, b.roomLabel || null, b.department, b.semester, b.subject, b.classLabel, b.dayOfWeek, b.startTime, b.endTime, b.notes, req.user.id]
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
    `UPDATE timetable_entries SET faculty_user_id=?, screen_id=?, room_label=?, department=?, semester=?, subject=?, class_label=?,
       day_of_week=?, start_time=?, end_time=?, notes=? WHERE id=?`,
    [base.facultyUserId, base.screenId || null, base.roomLabel || null, base.department, base.semester, base.subject, base.classLabel, base.dayOfWeek, base.startTime, base.endTime, base.notes, req.params.id]
  );
  // Everything that has to follow the slot — today's lecture row, the ones for the rest of the week,
  // a display that was just attached, a weekday that moved — lives in one helper the import's replace
  // mode uses too, so the two paths cannot drift apart.
  await syncSlotLectures(req.params.id, base, { prevScreenId: old[0].screen_id || null });
  // Same as on create: a typed classroom is filed in the classroom list, so it is there to pick next
  // time (a room renamed on this slot adds the new spelling).
  if (!base.screenId) await registerClassroom({ name: base.roomLabel, actor: req.user });
  await ensureDayLectures(zonedToday());
  if (clash) await castLog({ actor: req.user.id, action: 'timetable-force', detail: `overrode clash with ${clash.what} on edit ${req.params.id}` });
  res.json({ success: true });
}));

router.post('/timetable/:id/cancel', canManage, asyncHandler(async (req, res) => {
  const done = await cancelSlot(req.params.id, { reason: req.body?.reason, actor: req.user });
  if (!done) throw new HttpError(404, 'Timetable entry not found.');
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

/* What the admin picked in the upload dialog: "From the sheet" is sent as an empty value, which the
   importer reads as "work it out from the rows" — so the dialog can always send both fields. */
const sheetTags = (body = {}) => ({
  department: String(body.department || '').trim().slice(0, 120),
  semester: String(body.semester || '').trim().slice(0, 40),
});

router.post('/timetable/import/preview', canManage, (req, res, next) => {
  sheetUpload(req, res, (err) => (err ? next(err) : next()));
}, asyncHandler(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Choose the timetable sheet to upload.');
  try {
    const report = await analyse(req.file, {
      createFaculty: yesFlag(req.body?.createFaculty),
      facultyDomain: req.body?.facultyDomain,
      ...sheetTags(req.body),
    });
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
      {
        createFaculty: yesFlag(req.body?.createFaculty),
        force,
        facultyDomain: req.body?.facultyDomain,
        // "replace" is the sheet winning its own timetable: classes it describes are rewritten in
        // place instead of added a second time. removeStale is the extra, ticked-by-hand half of it.
        mode: req.body?.mode === 'replace' ? 'replace' : 'append',
        removeStale: yesFlag(req.body?.removeStale),
        ...sheetTags(req.body),
      },
      req.user
    );
    res.json({ success: true, ...result });
  } finally {
    forgetSheet(req.file);
  }
}));

export default router;
