/**
 * Bulk timetable import for Smart Cast.
 *
 * A college keeps its timetable in a spreadsheet, so the sheet is read here and matched against
 * what this server already knows (users, faculty profiles, registered screens). Nothing is
 * invented: a row whose faculty or classroom cannot be found is reported with the reason, never
 * attached to a guess, and an ambiguous classroom names both candidates instead of picking one.
 *
 * The sheet is parsed twice — once to preview, once again at commit time — and every id used for
 * the insert comes from this file's own resolution, not from the browser.
 */
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pool } from '../db.js';
import { newId } from '../utils/http.js';
import { hashPassword } from '../utils/auth.js';
import { invalidateUserCache } from '../middleware/auth.js';
import { castId, castLog, ensureDayLectures, findTimeClash, roomKey, zonedToday } from './castCore.js';
import { registerClassroom } from './castClassrooms.js';

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
/* Words that describe where a display is, not which room it is, so "Screen 2" in a sheet does not
   match every screen in the building. */
const ROOM_STOP = new Set(['screen', 'tv', 'display', 'monitor', 'building', 'floor', 'ground', 'first', 'second',
  'third', 'fourth', 'fifth', 'sixth', 'left', 'right', 'new', 'old', 'main', 'central', 'campus', 'annex']);

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/** Everything the sheet can legitimately be matched against — this server's own data. */
async function loadDirectory() {
  const [users] = await pool.query("SELECT id, name, email, department, role FROM users WHERE status <> 'Suspended'");
  const [profiles] = await pool.query('SELECT user_id, faculty_id FROM faculty_profiles');
  const [screens] = await pool.query('SELECT id, name, building, floor, location FROM screens WHERE is_active = 1');
  const [entries] = await pool.query(
    `SELECT id, faculty_user_id AS facultyUserId, screen_id AS screenId, room_label AS roomLabel, subject, day_of_week AS dayOfWeek,
            DATE_FORMAT(start_time, '%H:%i') AS startTime, DATE_FORMAT(end_time, '%H:%i') AS endTime
       FROM timetable_entries WHERE status = 'Active'`
  );
  const byEmail = new Map();
  const byName = new Map();
  const byFacultyId = new Map();
  const profilesByUser = new Map(profiles.map((p) => [p.user_id, p]));
  for (const u of users) {
    const email = normText(u.email).toLowerCase();
    if (email) byEmail.set(email, u);
    const name = squash(u.name);
    if (name) byName.set(name, [...(byName.get(name) || []), u]);
    const fid = squash(profilesByUser.get(u.id)?.faculty_id);
    if (fid) byFacultyId.set(fid, u);
  }
  const displays = screens.map((s) => ({
    screen: s,
    label: normText([s.name, s.building, s.floor].filter(Boolean).join(' · ')),
    tokens: new Set([...roomTokens(s.name), ...roomTokens(s.location), ...roomTokens(s.building)].filter((t) => t.length > 1)),
  }));
  return { users, byEmail, byName, byFacultyId, profilesByUser, screens, displays, entries };
}

/** A sheet often writes "R. Patel" where the account says "Riya Patel" — that is still the same person. */
function namesAgree(sheetName, accountName) {
  const a = squash(sheetName);
  const b = squash(accountName);
  if (!a || !b || a === b) return true;
  return a.length > 4 && (b.includes(a) || a.includes(b));
}

/**
 * E-mail identifies the account; the name on the sheet is only a cross-check, and a name that
 * clearly belongs to somebody else is an error rather than a guess. Without an e-mail the name (or
 * the staff id from the profile) has to match exactly one account.
 */
function resolveFaculty(row, dir) {
  const name = normText(row.facultyName);
  const email = normText(row.facultyEmail).toLowerCase();
  const staffId = squash(row.facultyId);
  if (email && !EMAIL_RE.test(email)) return { error: `"${email}" is not a valid e-mail address` };

  if (email) {
    const user = dir.byEmail.get(email);
    if (!user) return { needsCreate: { name: name || email.split('@')[0], email, staffId: normText(row.facultyId), department: normText(row.department) } };
    if (name && !namesAgree(name, user.name)) {
      return { error: `the e-mail belongs to ${user.name}, not ${name} — fix the sheet or remove one of them` };
    }
    return { user };
  }
  if (staffId) {
    const byId = dir.byFacultyId.get(staffId);
    if (byId) return { user: byId };
  }
  const matches = dir.byName.get(squash(name)) || [];
  if (matches.length === 1) return { user: matches[0] };
  if (matches.length > 1) return { error: `${matches.length} accounts are named ${name}; add the e-mail column so the sheet says which one` };
  return { error: name ? `no faculty account named ${name} (add the e-mail column, or tick "create missing faculty accounts")` : 'this row has no faculty name' };
}

/**
 * Screen id → exact display name → exact location → the bare room number shared by name or location.
 *
 * A classroom is never a reason to reject a row: a real timetable names every room on campus, and only
 * a handful of them have a registered casting display. So anything that does not match one display on
 * its own is kept as the typed room (screen_id stays NULL) with a short note, and the row still
 * imports. Ambiguous matches are treated the same way on purpose — attaching the wrong classroom is
 * worse than attaching none, and the note tells the admin which displays it could have been.
 */
function resolveScreen(raw, dir) {
  const value = normText(raw);
  if (!value) return { screen: null, label: '' };
  const exactId = dir.screens.find((s) => s.id.toLowerCase() === value.toLowerCase());
  if (exactId) return { screen: exactId };
  const key = squash(value);
  const named = dir.displays.filter((d) => squash(d.screen.name) === key);
  if (named.length === 1) return { screen: named[0].screen };
  const located = dir.displays.filter((d) => squash(d.screen.location) === key);
  if (located.length === 1) return { screen: located[0].screen };

  const wanted = roomTokens(value).filter((t) => t.length > 1 && !ROOM_STOP.has(t));
  const byToken = dir.displays.filter((d) => wanted.some((t) => d.tokens.has(t)));
  if (byToken.length === 1) return { screen: byToken[0].screen };

  const candidates = (byToken.length ? byToken : named.length ? named : located)
    .slice(0, 3)
    .map((d) => d.screen.name);
  const asTyped = { screen: null, label: value };
  if (candidates.length > 1) return { ...asTyped, note: `classroom "${value}" is saved as typed; ${candidates.length} displays look similar (${candidates.join(', ')}), so none was attached` };
  if (candidates.length === 1) return { ...asTyped, note: `classroom "${value}" is saved as typed — the closest display is ${candidates[0]}, and it was not attached` };
  return { ...asTyped, note: `classroom "${value}" is saved as typed — no registered display for it yet, so the classroom screen joins later and the faculty reminders go out from now` };
}

/**
 * Two rows are in the same classroom when they use the same registered display, or — when neither is
 * tied to a display — when their typed text says the same room ("575" = "Room 575" = "room-575").
 * A display-bound row and a typed row are never called the same room on text alone: inventing a clash
 * against the wrong classroom is worse than missing one.
 */
function roomsAgree(a, b) {
  const sa = a.screenId || null;
  const sb = b.screenId || null;
  if (sa || sb) return Boolean(sa) && sa === sb;
  const ka = roomKey(a.roomLabel || a.sheetRoom);
  const kb = roomKey(b.roomLabel || b.sheetRoom);
  return Boolean(ka) && ka === kb;
}

const DAY_ALIASES = {
  sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, weds: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6,
};
const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/**
 * Header matching is loose on purpose: one college writes "Room No.", another "Classroom", another
 * "Class Room (Block C)". A column is therefore matched by the words in its name rather than a fixed
 * pattern, and where two meanings fit the same cell ("Classroom" is both a class and a room) the
 * longer word wins, so "Classroom" is the room and "Class/Section" is the class.
 */
const COLUMN_KEYWORDS = {
  facultyEmail: ['facultyemail', 'teacheremail', 'staffemail', 'emailaddress', 'emailid', 'email', 'mailid', 'mail'],
  facultyId: ['facultyid', 'facultyno', 'facultycode', 'facid', 'employeeid', 'employeeno', 'empid', 'staffid', 'staffno'],
  room: ['classroomno', 'classroom', 'roomno', 'roomnumber', 'room', 'hall', 'laboratory', 'lab', 'venue', 'display', 'screen'],
  subject: ['subjectname', 'subjectcode', 'subject', 'coursename', 'coursecode', 'course', 'paper', 'syllabus'],
  department: ['department', 'dept', 'branch', 'stream', 'programme'],
  classLabel: ['classsection', 'classname', 'classdivision', 'class', 'section', 'division', 'batch', 'standard', 'std', 'semester', 'sem', 'year'],
  facultyName: ['facultyincharge', 'facultyname', 'teachername', 'staffname', 'instructorname', 'lecturername', 'faculty', 'teacher', 'instructor', 'lecturer', 'professor', 'staff', 'name'],
  day: ['dayofweek', 'weekday', 'classday', 'lectureday', 'day', 'dow'],
  startTime: ['starttime', 'startat', 'start', 'begintime', 'begin', 'fromtime', 'from', 'slotstart', 'periodstart'],
  endTime: ['endtime', 'endat', 'end', 'totime', 'finishtime', 'finish', 'to', 'slotend', 'periodend'],
  notes: ['remarks', 'comments', 'notes', 'note'],
};

/** The order optional columns are taken in when a sheet uses a header this list has never seen. */
const KEY_ORDER = ['day', 'subject', 'classLabel', 'facultyName', 'facultyEmail', 'facultyId', 'department', 'room', 'startTime', 'endTime', 'notes'];

/** 3 = exact word, 2 = header starts with the word, 1 = header contains it. */
function ruleFor(squashed) {
  let best = null;
  for (const key of KEY_ORDER) {
    for (const word of COLUMN_KEYWORDS[key]) {
      const tier = squashed === word ? 3 : squashed.startsWith(word) ? 2 : squashed.includes(word) ? 1 : 0;
      if (!tier) continue;
      const score = tier * 100 + word.length;
      if (!best || score > best.score) best = { key, score };
    }
  }
  return best;
}

const REQUIRED = ['day', 'subject', 'facultyName', 'room', 'startTime', 'endTime'];
const HEADERS = {
  day: 'Day', subject: 'Subject', classLabel: 'Class/Section', facultyName: 'Faculty Name',
  facultyEmail: 'Faculty Email', facultyId: 'Faculty ID', department: 'Department', room: 'Classroom',
  startTime: 'Start Time', endTime: 'End Time', notes: 'Notes',
};

export function normText(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

const squash = (v) => normText(v).toLowerCase().replace(/[^a-z0-9]/g, '');

/** "Monday", "Mon", "MONDAY (Week 1)", 1, "2" → 0..6 (Sunday = 0, like day_of_week in the DB). */
export function parseDay(v) {
  if (v === '' || v == null) return null;
  const n = Number(v);
  if (Number.isFinite(n) && typeof v !== 'string' && String(v).trim() !== '') {
    const i = Math.trunc(n);
    if (i === 7) return 0;
    return i >= 0 && i <= 6 ? i : null;
  }
  const s = squash(v);
  if (!s) return null;
  if (/^\d$/.test(s)) return s === '7' ? 0 : Number(s) <= 6 ? Number(s) : null;
  for (const name of DAY_NAMES) if (s.startsWith(name)) return DAY_NAMES.indexOf(name);
  for (const key of Object.keys(DAY_ALIASES)) if (s === key || s.startsWith(key)) return DAY_ALIASES[key];
  return null;
}

const hhmm = (h, m) => (h > 23 || m > 59 || (h === 0 && m === 0) ? null : `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);

/** A spreadsheet time cell holds the share of a day gone by: 09:30 is stored as 0.395833… */
const fromFraction = (x) => {
  const mins = Math.round(x * 1440);
  return mins <= 0 || mins >= 1440 ? null : hhmm(Math.floor(mins / 60), mins % 60);
};

/**
 * "09:00", "9 AM", "9.30 a.m.", "09:00:00", an Excel time cell (0.39583), a hand-typed 9.30, or a
 * full Excel date+time serial (45123.39583) → "HH:MM". Returns null when the cell is not a time.
 */
export function parseTime(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (v > 0 && v < 1) return fromFraction(v);
    if (v >= 1 && v < 24) {
      const h = Math.floor(v);
      const frac = v - h;
      const mins = Math.round(frac * 100); // typed by hand as "9.30", not as a real time cell
      if (Math.abs(frac * 100 - mins) < 0.02 && mins < 60) return hhmm(h, mins);
      return fromFraction(frac);
    }
    return v >= 24 ? fromFraction(v % 1) : null;
  }
  if (v instanceof Date) return v.getHours() || v.getMinutes() ? hhmm(v.getHours(), v.getMinutes()) : null;
  let s = normText(v).toLowerCase().replace(/\s+/g, '').replace(/a\.m\./, 'am').replace(/p\.m\./, 'pm').replace(/[h'’]/g, '');
  s = s.replace(/^(\d{3,4})(am|pm)?$/, (all, digits, suffix) => `${digits.slice(0, -2)}:${digits.slice(-2)}${suffix || ''}`); // "930" and "1630"
  const m = /^(\d{1,2})(?:[:.](\d{2})(?:[:.]\d{2})?)?(am|pm)?$/.exec(s);
  if (!m) return null;
  let h = Number(m[1]);
  const mins = Number(m[2] || 0);
  if (m[3] === 'pm' && h !== 12) h += 12;
  if (m[3] === 'am' && h === 12) h = 0;
  return hhmm(h, mins);
}

/** The bare room token: "Room No. 302" / "CS Block – 302" / "302" all give "302". */
export function roomTokens(s) {
  const raw = normText(s).toLowerCase();
  const out = new Set();
  for (const t of raw.replace(/[^a-z0-9]+/g, ' ').split(' ')) {
    if (t && !['room', 'no', 'classroom', 'lab', 'hall', 'block', 'the', 'of'].includes(t)) out.add(t);
  }
  return [...out];
}

function parseDelimited(text) {
  const clean = text.replace(/^﻿/, '');
  const firstLine = clean.slice(0, clean.indexOf('\n') === -1 ? clean.length : clean.indexOf('\n'));
  const delim = (firstLine.match(/\t/g) || []).length > (firstLine.match(/,/g) || []).length ? '\t' : ',';
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (quoted) {
      if (c === '"') {
        if (clean[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"') { quoted = true; continue; }
    if (c === delim) { row.push(field); field = ''; continue; }
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    if (c === '\r') continue;
    field += c;
  }
  row.push(field);
  rows.push(row);
  return rows;
}

/** Excel and spreadsheet files go through SheetJS; text files through the parser above. */
export function readTable(file) {
  const name = String(file?.originalname || '').toLowerCase();
  const isText = /\.(csv|tsv|txt)$/.test(name);
  const isExcel = /\.(xls|xlsx|xlsm|ods)$/.test(name) || /spreadsheet|excel/i.test(String(file?.mimetype || ''));
  if (!isText && !isExcel) {
    const err = new Error('Upload a timetable sheet (.xlsx, .xls, .csv or .tsv).');
    err.status = 400;
    throw err;
  }
  if (isText) return { rows: parseDelimited(fs.readFileSync(file.path, 'utf8')), sheetName: '' };
  const XLSX = createRequire(import.meta.url)('xlsx');
  const book = XLSX.readFile(file.path, { cellDates: false, sheetRows: 4000 });
  const sheetName = book.SheetNames[0] || '';
  const rows = XLSX.utils.sheet_to_json(book.Sheets[sheetName], { header: 1, raw: true, defval: '', blankrows: false });
  return { rows: rows.map((r) => (Array.isArray(r) ? r : [])), sheetName };
}

/** Finds the header row (the first row with at least 3 recognised names) and the column map. */
export function mapColumns(rows) {
  for (let i = 0; i < Math.min(rows.length, 12); i++) {
    const best = new Map(); // key -> { idx, score }
    rows[i].forEach((cell, idx) => {
      const s = squash(cell);
      if (!s) return;
      const hit = ruleFor(s);
      if (!hit) return;
      const seen = best.get(hit.key);
      if (!seen || hit.score > seen.score) best.set(hit.key, { idx, score: hit.score });
    });
    if ([...best.keys()].filter((k) => k !== 'notes').length < 3) continue;
    const map = {};
    const labels = {};
    for (const [key, hit] of best) {
      map[key] = hit.idx;
      labels[key] = normText(rows[i][hit.idx]);
    }
    return { headerRow: i, map, labels, missing: REQUIRED.filter((k) => map[k] === undefined) };
  }
  const err = new Error('No timetable header row found. The sheet needs columns like Day, Subject, Faculty Name, Classroom, Start Time, End Time.');
  err.status = 400;
  throw err;
}

function tempPassword() {
  // No look-alike characters: an admin reads this out or types it once.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < 12; i++) out += alphabet[crypto.randomBytes(1)[0] % alphabet.length];
  return `Nx-${out}`;
}

/**
 * A faculty who is not in the system yet gets the least the portal needs: one account that can open
 * the Faculty Portal and cast, a temporary password the admin sees once, and nothing else.
 */
async function createFacultyAccount(pending) {
  const id = newId('usr');
  const password = tempPassword();
  await pool.query(
    `INSERT INTO users (id, name, email, password_hash, department, role, allowed_menus, status, last_login)
     VALUES (?,?,?,?,?,?,?,?, 'Pending first login')`,
    [id, pending.name.slice(0, 120), pending.email, await hashPassword(password),
      (pending.department || 'General').slice(0, 120), 'Faculty',
      JSON.stringify(['faculty']), 'Active']
  );
  await pool.query(
    `INSERT INTO faculty_profiles (user_id, faculty_id, department, subject, default_screen_id, can_cast)
     VALUES (?,?,?, '', NULL, 1)
     ON DUPLICATE KEY UPDATE faculty_id = COALESCE(NULLIF(VALUES(faculty_id), ''), faculty_id)`,
    [id, (pending.staffId || '').slice(0, 50), (pending.department || '').slice(0, 120)]
  );
  invalidateUserCache(id);
  return { id, name: pending.name, email: pending.email, password };
}

const clamp = (v, max) => normText(v).slice(0, max);

/**
 * Read the sheet and say, row by row, what it would do — without writing anything. Rows that cannot
 * be used keep the reason in plain words so the admin can fix the sheet and upload it again.
 */
export async function analyse(file, { createFaculty = false } = {}) {
  const { rows, sheetName } = readTable(file);
  const { headerRow, map, labels, missing } = mapColumns(rows);
  if (missing.length) {
    throw badRequest(`The sheet has no ${missing.map((k) => HEADERS[k]).join(' or ')} column. Download the template to see the expected names.`);
  }
  const dir = await loadDirectory();
  const accepted = [];
  const out = [];

  for (let i = headerRow + 1; i < rows.length; i++) {
    const raw = rows[i] || [];
    if (!raw.some((c) => normText(c))) continue;
    const at = (key) => (map[key] === undefined ? '' : raw[map[key]]);
    const item = {
      row: i + 1,
      day: null,
      dayName: '',
      subject: clamp(at('subject'), 120),
      classLabel: clamp(at('classLabel'), 80),
      department: clamp(at('department'), 120),
      notes: clamp(at('notes'), 255),
      sheetFaculty: normText(at('facultyName')),
      sheetEmail: normText(at('facultyEmail')),
      sheetRoom: normText(at('room')),
      faculty: '',
      facultyEmail: '',
      screenId: null,
      screenLabel: '',
      roomLabel: '',
      start: '',
      end: '',
      status: 'ok',
      reason: '',
      facultyUserId: null,
      pendingFaculty: null,
    };
    const fail = (reason) => {
      item.status = 'error';
      item.reason = reason;
    };
    // A note that does not stop the row: the row still imports, the admin just sees why it is
    // saved the way it is (for instance a classroom typed instead of tied to a registered display).
    const soft = (reason) => {
      item.reason = item.reason ? `${item.reason} — ${reason}` : reason;
    };

    const day = parseDay(at('day'));
    const start = parseTime(at('startTime'));
    const end = parseTime(at('endTime'));
    if (day === null) fail(`"${normText(at('day')) || 'blank'}" is not a weekday (Mon, Monday, 2)`);
    else if (!item.subject) fail('no subject in this row');
    else if (!start) fail(`"${normText(at('startTime')) || 'blank'}" is not a start time`);
    else if (!end) fail(`"${normText(at('endTime')) || 'blank'}" is not an end time`);
    else if (end <= start) fail('the end time is not after the start time');

    if (item.status === 'ok') {
      item.day = day;
      item.dayName = DAY_NAMES[day];
      item.start = start;
      item.end = end;

      const fac = resolveFaculty({
        facultyName: item.sheetFaculty,
        facultyEmail: item.sheetEmail,
        facultyId: at('facultyId'),
        department: item.department,
      }, dir);
      if (fac.error) fail(fac.error);
      else if (fac.needsCreate) {
        if (!createFaculty) fail(`no account for ${fac.needsCreate.email} — tick "create missing faculty accounts" or add them first`);
        else {
          item.status = 'newfaculty';
          item.pendingFaculty = fac.needsCreate;
          item.faculty = fac.needsCreate.name;
          item.facultyEmail = fac.needsCreate.email;
        }
      } else {
        item.faculty = fac.user.name;
        item.facultyEmail = normText(fac.user.email);
        item.facultyUserId = fac.user.id;
      }
    }

    if (item.status === 'ok' || item.status === 'newfaculty') {
      // Never an error: a classroom the campus has no display for is saved as typed text.
      const scr = resolveScreen(item.sheetRoom, dir);
      item.screenId = scr.screen ? scr.screen.id : null;
      item.roomLabel = scr.screen ? (scr.screen.location || scr.screen.name) : scr.label;
      item.screenLabel = scr.screen ? scr.screen.name : scr.label;
      if (scr.note) soft(scr.note);
    }

    if (item.status === 'ok' || item.status === 'newfaculty') {
      const dup = dir.entries.find((e) => e.facultyUserId === item.facultyUserId
        && roomsAgree(e, item)
        && Number(e.dayOfWeek) === item.day && e.startTime === item.start && e.endTime === item.end
        && squash(e.subject) === squash(item.subject));
      if (dup) {
        item.status = 'duplicate';
        item.reason = 'this exact slot is already in the timetable';
      } else {
        const inside = accepted.find((a) => a.day === item.day
          && (a.facultyUserId === item.facultyUserId || roomsAgree(a, item))
          && item.start < a.end && item.end > a.start);
        if (inside) {
          item.status = 'clash';
          item.reason = `overlaps row ${inside.row} of this sheet (${inside.subject} ${inside.start}–${inside.end})`;
        } else if (item.facultyUserId || item.screenId || item.roomLabel) {
          const clash = await findTimeClash({
            facultyUserId: item.facultyUserId,
            screenId: item.screenId,
            roomLabel: item.screenId ? '' : item.roomLabel,
            dayOfWeek: item.day, date: null, startTime: item.start, endTime: item.end,
          });
          if (clash) {
            item.status = 'clash';
            item.reason = `${clash.by === 'faculty' ? 'this faculty' : 'this classroom'} already has ${clash.what} at this time`;
          }
        }
      }
    }
    if (item.status === 'ok' || item.status === 'newfaculty') {
      accepted.push({
        row: item.row, day: item.day, subject: item.subject, facultyUserId: item.facultyUserId,
        screenId: item.screenId, roomLabel: item.roomLabel, sheetRoom: item.sheetRoom,
        start: item.start, end: item.end,
      });
    }
    if (item.status === 'error' && !item.faculty) item.faculty = item.sheetFaculty || '—';
    if (!item.screenLabel) item.screenLabel = item.sheetRoom || '';
    out.push(item);
  }

  if (!out.length) throw badRequest('That sheet has a header but no rows to import.');
  const count = (s) => out.filter((r) => r.status === s).length;
  const goingIn = out.filter((r) => r.status === 'ok' || r.status === 'newfaculty');
  return {
    sheetName,
    headerRow: headerRow + 1,
    columns: labels,
    rows: out,
    summary: {
      total: out.length,
      ok: count('ok'),
      newfaculty: count('newfaculty'),
      clash: count('clash'),
      duplicate: count('duplicate'),
      error: count('error'),
      // Slots whose classroom is typed text (no display registered for that room yet) and slots with
      // no classroom at all — both import fine, only the classroom screen cue waits.
      typedRooms: goingIn.filter((r) => !r.screenId && r.roomLabel).length,
      roomless: goingIn.filter((r) => !r.screenId && !r.roomLabel).length,
      // Distinct classrooms this sheet names — these become classroom-list entries on commit.
      classrooms: new Set(goingIn.map((r) => roomKey(r.roomLabel || r.sheetRoom)).filter(Boolean)).size,
    },
    errors: [],
  };
}

/**
 * Write the usable rows. The sheet is analysed again here (the browser only ever says yes/no), so
 * the ids inserted are the ones this file resolved a second ago. Clashes go in only when the caller
 * is allowed to force them, and each override is written to the cast log like a manual one.
 */
export async function commitImport(file, { createFaculty = false, force = false } = {}, actor = {}) {
  const report = await analyse(file, { createFaculty });
  const accounts = [];
  const rows = report.rows;
  const planned = rows.filter((r) => r.status === 'ok' || r.status === 'newfaculty' || (force && r.status === 'clash'));

  // Accounts first: a slot cannot be inserted before its faculty exists.
  for (const r of planned) {
    if (r.status !== 'newfaculty') continue;
    try {
      const acc = await createFacultyAccount(r.pendingFaculty);
      r.facultyUserId = acc.id;
      accounts.push(acc);
      await castLog({
        facultyUserId: acc.id,
        action: 'faculty-import-created',
        detail: `${acc.name} <${acc.email}> created from the timetable sheet with a temporary password`,
        actor: actor.id,
      });
    } catch (err) {
      r.status = 'error';
      r.reason = `the account could not be created (${err.message})`;
    }
  }

  let created = 0;
  let overridden = 0;
  let typedRooms = 0;
  /* Classrooms the sheet named, filed as they arrive: the sheet is where the campus writes which
     rooms it actually teaches in, so an import builds the classroom list by itself. One entry per
     distinct room name, and a room whose text matched a registered display records that display. */
  const sheetClassrooms = new Map();
  for (const r of planned) {
    // A classroom is not required to save a slot: the faculty reminders only need the faculty and the
    // time. A typed classroom keeps its own text, so the admin can attach a display to it later.
    if (r.status === 'error' || !r.facultyUserId) continue;
    const id = castId('tte');
    try {
      await pool.query(
        `INSERT INTO timetable_entries (id, faculty_user_id, screen_id, room_label, department, subject, class_label,
                                        day_of_week, start_time, end_time, notes, created_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, r.facultyUserId, r.screenId || null, r.roomLabel || null, r.department, r.subject, r.classLabel, r.day,
          `${r.start}:00`, `${r.end}:00`, r.notes, actor.id]
      );
      created += 1;
      if (!r.screenId && r.roomLabel) typedRooms += 1;
      const roomName = String(r.roomLabel || r.sheetRoom || '').trim();
      // Only rooms this sheet actually taught in, and only once each however many slots use them.
      if (roomName) sheetClassrooms.set(roomKey(roomName), { name: roomName, screenId: r.screenId || '' });
      if (r.status === 'clash') {
        overridden += 1;
        await castLog({
          actor: actor.id,
          action: 'timetable-force',
          detail: `import overrode the clash on sheet row ${r.row}: ${r.reason}`,
        });
      }
    } catch (err) {
      r.status = 'error';
      r.reason = err.message || 'the database refused this row';
    }
  }

  let classroomsAdded = 0;
  if (created) {
    // The rooms go into the Smart Cast classroom list, with their display when the sheet's text
    // matched one, so the next timetable in that room can be picked instead of typed.
    for (const room of sheetClassrooms.values()) {
      const out = await registerClassroom({ name: room.name, screenId: room.screenId, source: 'sheet', actor });
      if (out.added) classroomsAdded += 1;
    }
    await ensureDayLectures(zonedToday()); // today's lectures, and their reminders, exist straight away
    await castLog({
      actor: actor.id,
      action: 'timetable-import',
      detail: `imported ${created} slot(s) from ${report.sheetName || 'a sheet'}`
        + `${accounts.length ? `, created ${accounts.length} faculty account(s)` : ''}`
        + `${overridden ? `, ${overridden} clash(es) overridden` : ''}`
        + `${typedRooms ? `, ${typedRooms} slot(s) with a typed classroom (no display attached)` : ''}`
        + `${classroomsAdded ? `, ${classroomsAdded} classroom(s) added to the classroom list` : ''}`,
    });
  }

  return {
    created,
    overridden,
    typedRooms,
    classroomsAdded,
    accounts,
    duplicates: report.summary.duplicate,
    skipped: rows.filter((r) => r.status === 'error' || r.status === 'duplicate' || r.status === 'clash').length,
    rows,
    summary: report.summary,
  };
}

/** A header-only sheet, so an admin can fill in their own timetable in the right shape. */
export function templateCsv() {
  return `${KEY_ORDER.map((k) => HEADERS[k]).join(',')}\n`;
}
