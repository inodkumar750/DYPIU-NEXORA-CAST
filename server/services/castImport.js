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
import { badRequest, newId } from '../utils/http.js';
import { hashPassword } from '../utils/auth.js';
import { invalidateUserCache } from '../middleware/auth.js';
import { cancelSlot, castId, castLog, ensureDayLectures, findTimeClash, roomKey, syncSlotLectures, zonedToday } from './castCore.js';
import { registerClassroom } from './castClassrooms.js';

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
/* Words that describe where a display is, not which room it is, so "Screen 2" in a sheet does not
   match every screen in the building. */
const ROOM_STOP = new Set(['screen', 'tv', 'display', 'monitor', 'building', 'floor', 'ground', 'first', 'second',
  'third', 'fourth', 'fifth', 'sixth', 'left', 'right', 'new', 'old', 'main', 'central', 'campus', 'annex']);

/** Everything the sheet can legitimately be matched against — this server's own data. */
async function loadDirectory() {
  const [users] = await pool.query("SELECT id, name, email, department, role FROM users WHERE status <> 'Suspended'");
  const [profiles] = await pool.query('SELECT user_id, faculty_id FROM faculty_profiles');
  const [screens] = await pool.query('SELECT id, name, building, floor, location FROM screens WHERE is_active = 1');
  // Rooms the admin has set up in Smart Cast → Classrooms, with how many displays are ticked for each.
  const [rooms] = await pool.query(
    `SELECT c.id, c.name, c.room_key AS roomKey, COUNT(s.screen_id) AS displayCount
       FROM cast_classrooms c LEFT JOIN cast_classroom_screens s ON s.classroom_id = c.id
      GROUP BY c.id, c.name, c.room_key`
  );
  const [entries] = await pool.query(
    `SELECT id, faculty_user_id AS facultyUserId, screen_id AS screenId, room_label AS roomLabel, subject,
            department, semester, class_label AS classLabel, day_of_week AS dayOfWeek,
            DATE_FORMAT(start_time, '%H:%i') AS startTime, DATE_FORMAT(end_time, '%H:%i') AS endTime
       FROM timetable_entries WHERE status = 'Active'`
  );
  const byEmail = new Map();
  const byName = new Map();
  const byFacultyId = new Map();
  const profilesByUser = new Map(profiles.map((p) => [p.user_id, p]));
  /* A short code is easy to hand out twice: "PD" for Pooja Dasgupta and for Prasad Deshpande. Until now
     the last account with those letters silently won, so a row about one teacher was filed under the
     other — and then the sheet asked for that wrong account to be renamed, which is how correcting one
     subject appeared to rename every subject. Letters shared by more than one account are held aside
     as ambiguous instead of being believed; resolveFaculty still picks one when the name agrees. */
  const fidOwners = new Map();
  for (const u of users) {
    const fid = squash(profilesByUser.get(u.id)?.faculty_id);
    if (fid) fidOwners.set(fid, [...(fidOwners.get(fid) || []), u]);
  }
  const ambiguousFacultyId = new Map([...fidOwners].filter(([, owners]) => owners.length > 1));
  for (const [fid, owners] of fidOwners) if (owners.length === 1) byFacultyId.set(fid, owners[0]);
  for (const u of users) {
    const email = normText(u.email).toLowerCase();
    if (email) byEmail.set(email, u);
    const name = squash(u.name);
    if (name) byName.set(name, [...(byName.get(name) || []), u]);
  }
  const displays = screens.map((s) => ({
    screen: s,
    label: normText([s.name, s.building, s.floor].filter(Boolean).join(' · ')),
    tokens: new Set([...roomTokens(s.name), ...roomTokens(s.location), ...roomTokens(s.building)].filter((t) => t.length > 1)),
  }));
  const byRoom = new Map(rooms.map((r) => [roomKey(r.roomKey || r.name), {
    name: normText(r.name),
    displayCount: Number(r.displayCount) || 0,
  }]));
  return { users, byEmail, byName, byFacultyId, ambiguousFacultyId, profilesByUser, screens, displays, entries, byRoom };
}

/** A sheet often writes "R. Patel" where the account says "Riya Patel" — that is still the same person. */
function namesAgree(sheetName, accountName) {
  const a = squash(sheetName);
  const b = squash(accountName);
  if (!a || !b || a === b) return true;
  return a.length > 4 && (b.includes(a) || a.includes(b));
}

/**
 * What a row wants to change on the account it matched, if anything.
 *
 * The college edits one Excel copy and re-uploads it when a teacher's name or staff number changes, so
 * the sheet is allowed to correct the account it matched — but only a Faculty account (a sheet must never
 * be able to rename an administrator), only a name that really differs (an abbreviation like "R. Patel"
 * for "Riya Patel" is not a rename), and only the two fields the sheet actually carries: the name and
 * the Faculty ID. Everything else on an account — e-mail, password, role, what menus it can open — is
 * out of a sheet's reach.
 */
function facultyChange(row) {
  const accountName = normText(row.accountName);
  const accountFacultyId = normText(row.accountFacultyId);
  const sheetName = normText(row.sheetName);
  const sheetFacultyId = normText(row.sheetFacultyId);
  if (normText(row.accountRole) !== 'Faculty') return null;
  const renameTo = sheetName && accountName && !namesAgree(sheetName, accountName) ? sheetName : '';
  const retagTo = sheetFacultyId && squash(sheetFacultyId) !== squash(accountFacultyId) ? sheetFacultyId : '';
  if (!renameTo && !retagTo) return null;
  return { renameTo, retagTo };
}

/* A college timetable nearly always lists faculty by name only, so the login has to be built from
   the name. The name comes from their sheet and the domain from the admin typing it in the import
   dialog — the server never invents a college address by itself. */
const TITLE_RE = /^(dr|doctor|prof|professor|proc|mr|mrs|ms|miss|smt|shri|er|ca|cs)\.?\s+/i;

/** `Dr. R.  Patell` → `R. Patell`. Sheets mix the titled and the plain form of the same person. */
function stripTitles(name) {
  let text = normText(name).replace(/\s+/g, ' ');
  while (TITLE_RE.test(text)) text = text.replace(TITLE_RE, '').trim();
  return text;
}

/** The same person however the row writes them: title dropped, punctuation and spacing ignored. */
function nameKey(name) {
  return squash(stripTitles(name));
}

/** `Dr. R.  Patell` + `dypiu.ac.in` → `r.patell@dypiu.ac.in`; '' when either half is unusable. */
function emailFromName(name, domain) {
  const text = stripTitles(name);
  const local = text.toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '');
  if (!local || !domain) return '';
  const address = `${local}@${domain}`;
  return EMAIL_RE.test(address) ? address : '';
}

/**
 * What the admin typed as the faculty e-mail domain. Accepts `dypiu.ac.in` or a whole address (only
 * its domain part is used) and rejects anything that is not a host name. '' means "no domain given".
 */
export function cleanFacultyDomain(value) {
  const typed = normText(value);
  if (!typed) return '';
  const domain = typed.toLowerCase().replace(/^@+/, '').split('@').pop();
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
    throw badRequest(`"${typed}" is not an e-mail domain. Type it like dypiu.ac.in, or leave it empty.`);
  }
  return domain;
}

/**
 * E-mail identifies the account, then the Faculty ID, then the name — the first of those the row
 * answers to is the person the lecture belongs to. A sheet that calls that account by another name is
 * read as a rename (see facultyChange), not as a different person — unless that other name is itself an
 * account on this server, which is the row being moved to a different teacher. Without an e-mail the name (or the
 * staff id from the profile) has to match exactly one account, and only a name that matches nobody is
 * treated as a new faculty member.
 */
function resolveFaculty(row, dir, { domain = '', collisions = new Set() } = {}) {
  const name = normText(row.facultyName);
  const email = normText(row.facultyEmail).toLowerCase();
  const staffId = squash(row.facultyId);
  if (email && !EMAIL_RE.test(email)) return { error: `"${email}" is not a valid e-mail address` };

  if (email) {
    const user = dir.byEmail.get(email);
    if (!user) return { needsCreate: { name: name || email.split('@')[0], email, staffId: normText(row.facultyId), department: normText(row.department) } };
    // A different name next to a known e-mail is the sheet correcting that person's name, not a second
    // person: the address is what identifies the account. It is put in front of the admin on the
    // preview ("updates the account: name … → …") and only applied when they save the sheet.
    return { user };
  }
  if (staffId) {
    const byId = dir.byFacultyId.get(staffId);
    /* A name that belongs to somebody else on this server outranks the letters beside it. Editing the
       name on one row is how the admin moves that one class to another teacher; the Faculty ID left in
       the next cell still points at the old one, and reading the row by those letters alone used to
       demand a rename of the old teacher — which showed on every class they teach, not just this one.
       So the class goes to the account the name answers to, and the row says why. A name that matches
       nobody is still read as a spelling correction of the account the ID names. */
    const byName = (dir.byName.get(squash(name)) || []).filter((u) => normText(u.role) === 'Faculty');
    const moved = !!(byId && name && byName.length && !namesAgree(name, byId.name));
    if (moved && byName.length === 1) return { user: byName[0], namedElsewhere: byId };
    /* The typed name answers to more than one account here — either the college really has two teachers
       of that name, or an earlier import renamed one of them to it. Those letters in the next cell belong
       to one of them or to somebody else entirely, so they cannot decide the row. Reading the row by the
       ID anyway used to land the class on the ID's owner and rename that teacher, which showed on every
       class they teach and made the edited name disappear. So the row says which accounts are in the way,
       by their e-mail addresses, and asks for the e-mail column instead of guessing. */
    if (moved) {
      return {
        error: `${name} is the name of ${byName.length} faculty accounts on the portal `
          + `(${byName.map((u) => normText(u.email) || u.name).join(', ')}), so this row cannot say who teaches it — `
          + 'add the e-mail column, or give those accounts their own names under People',
      };
    }
    if (byId) return { user: byId };
    /* Those letters belong to more than one account on this server, so they identify nobody on their
       own. The name on the row decides between them when it agrees with exactly one; otherwise the row
       is read by name alone, and if the name matches nothing the admin is told which accounts were in
       the way rather than the row quietly landing on the wrong person. */
    const rivals = (dir.ambiguousFacultyId.get(staffId) || []).filter((u) => normText(u.role) === 'Faculty');
    /* Accounts in the way are listed by address, not by name: when the portal holds two accounts with the
       same name (usually because an earlier import renamed one of them), the names say nothing and the
       addresses are the only way the admin can see which two are meant. */
    const who = rivals.map((u) => normText(u.email) || u.name).join(' and ');
    const agreed = rivals.filter((u) => namesAgree(name, u.name));
    if (agreed.length === 1) return { user: agreed[0] };
    if (agreed.length > 1) {
      return { error: `"${normText(row.facultyId)}" is the Faculty ID of ${agreed.length} accounts (${who}) `
        + '— add the e-mail column so the sheet says which one, or give those accounts their own names under People' };
    }
    if (!name) {
      return { error: `"${normText(row.facultyId)}" is the Faculty ID of ${who} — add the name or e-mail column so the sheet says which one` };
    }
  }
  const matches = dir.byName.get(squash(name)) || [];
  if (matches.length === 1) return { user: matches[0] };
  if (matches.length > 1) {
    return { error: `${matches.length} accounts are named ${name} (${matches.map((u) => normText(u.email) || u.name).join(', ')})`
      + ' — add the e-mail column so the sheet says which one, or give those accounts their own names under People' };
  }
  if (!name) return { error: 'this row has no faculty name' };

  // Nobody on this server answers to that name. With a domain from the admin the login is built from
  // the name — and if an account already exists at that address it is reused, so a re-upload of the
  // same sheet can never make a second login for the same person.
  const built = emailFromName(name, domain);
  if (!built) {
    return { error: `no faculty account named ${name} — add the e-mail column, or type the college e-mail domain under "create accounts…" so one can be made` };
  }
  if (collisions.has(built)) {
    return { error: `two different names on this sheet would both get ${built} — add the e-mail column so each person has their own` };
  }
  const existing = dir.byEmail.get(built);
  if (existing) {
    if (!namesAgree(name, existing.name)) {
      return { error: `${built} is already the login of ${existing.name}, not ${name} — add the e-mail column` };
    }
    return { user: existing };
  }
  return {
    needsCreate: {
      name,
      email: built,
      staffId: normText(row.facultyId),
      department: normText(row.department),
      builtFromName: true,
    },
  };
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

  // A room the admin has set up in Smart Cast → Classrooms is answered by the classroom itself, not by
  // one of its displays: the slot keeps the room number and the lecture reaches every display ticked
  // for that room (projector, left TV, right TV), which is what a classroom timetable means.
  // A sheet writes the same room as "406", "Room No. 406" or "CS Block - 406", while the classroom list
  // holds the bare number. So after the whole-string key, try the room's own tokens: one hit is that
  // classroom, two or more is left alone (never guess which room the row meant).
  const byKey = dir.byRoom.get(roomKey(value));
  const room = byKey || (() => {
    const tokens = roomTokens(value).filter((t) => t.length > 1 && !ROOM_STOP.has(t));
    const hits = [...dir.byRoom.entries()].filter(([key]) => tokens.includes(key));
    return hits.length === 1 ? hits[0][1] : null;
  })();
  if (room) {
    return {
      screen: null,
      label: room.name,
      classroom: true,
      note: room.displayCount
        ? `classroom "${value}" is in the classroom list with ${room.displayCount} display(s) attached, so the lecture reaches all of them`
        : `classroom "${value}" is in the classroom list but has no display ticked yet, so the TV joins later and the faculty reminders go out from now`,
    };
  }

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

/**
 * Which person a row belongs to, for overlap and duplicate comparisons inside one sheet.
 *
 * A row for somebody the CMS has no account for yet has no id at all, and comparing two of those by
 * id alone makes them look like the same person — so every Division-B lecture in a different room
 * clashed with the Division-A lecture at the same hour. Until the account exists the person is the
 * address the sheet gives, and failing that the name as written, which keeps two different names
 * apart. Two rows that really are the same person still compare equal, so a genuine double-booking
 * of one faculty member is still reported. Returns null when the row names nobody.
 */
function personKey(row) {
  if (row.facultyUserId) return `id:${row.facultyUserId}`;
  const email = normText(row.facultyEmail).toLowerCase();
  if (email) return `email:${email}`;
  const name = squash(row.faculty || row.sheetFaculty);
  return name ? `name:${name}` : null;
}

/** True only when both rows are known to be the same human being. */
function samePerson(a, b) {
  const ka = personKey(a);
  return Boolean(ka) && ka === personKey(b);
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

/* ------------------------------------------------------------------ grid sheets
 * Most colleges keep the timetable as a GRID: days down the left, periods across the top with their
 * times, and one box per lecture with the subject, the teacher and the room stacked inside it. That
 * shape has no column headings to match, so it is turned here into the same one-row-per-lecture table
 * the rest of this file reads. Everything comes from the sheet itself: the period header gives the
 * times, the day column gives the day, and a box is split into subject / teacher / room by its lines.
 */
const GRID_SKIP = /^(lunch|break|tea|nibbles?|rest|nil|none|n\.?a\.?|free|dummy|library|lib\b|spic|games?|sports?|yoga|navratri|vidyapati|assembly|prayer|self[-\s]?study|remedial|faculty\s*meeting|guest|vacant)/i;
const HONORIFIC = /^(prof|professor|dr|doctor|mr|mrs|ms|miss|smt|shri|sri|ca|er|adv|hon)\b/i;
const DAY_CELL_MAX = 24;

const DAY_START = '04:00';                                 // rejects plain numbers such as an academic year
const DAY_END = '23:59';

/** "9:00 - 9:50", "0900–0950", "II (9.00 to 9.50)" → { start, end }; null when the cell is not a period. */
function periodFrom(cell) {
  const s = normText(cell);
  if (!s || s.length > 60 || GRID_SKIP.test(s)) return null;
  // The times are picked out rather than split on "-", ":" or "to": those characters also sit inside
  // the times themselves and inside words such as "Duration".
  const tokens = s.match(/\d{1,2}[:.]\d{2}(?:[:.]\d{2})?\s*(?:[ap]\.?\s*m\.?)?|\d{1,2}\s*[ap]\.?\s*m\.?|\d{3,4}/gi) || [];
  // Only the upper bound is checked here: a period written "2:00 - 2:50" reads as 02:00 until the
  // afternoon shift in periodTimes, and filtering on the lower bound now would throw it away.
  const times = [...new Set(tokens.map((token) => parseTime(token)).filter(Boolean))].filter((t) => t <= DAY_END);
  // Afternoon periods are written "2:00 - 2:50" as often as "14:00 - 14:50", and only the order of the
  // columns says which it is, so the shift to the afternoon happens later, in periodTimes below.
  if (times.length >= 2) {
    const [first, second] = times;
    if (first < second) return { start: first, end: second };
    const lifted = laterInDay(second);                   // "12:40 - 2:00": the smaller time comes after noon
    return lifted && lifted > first ? { start: first, end: lifted } : { start: second, end: first };
  }
  if (times.length === 1) return { start: times[0], end: '' };   // one time: the end is the next period's start
  return null;
}

/** "2:00" written for an afternoon period → "14:00"; anything already past noon is left alone. */
function laterInDay(t) {
  if (!t || t >= '12:00') return t;
  const h = Number(t.slice(0, 2)) + 12;
  return h > 23 ? '' : `${String(h).padStart(2, '0')}${t.slice(2)}`;
}

/**
 * Read left to right the periods of a day never run backwards, so a time smaller than the period before
 * it was meant for the afternoon. Gaps are filled too: many sheets write only the start of each period.
 */
function periodTimes(periods) {
  const cols = [...periods.keys()].sort((a, b) => a - b);
  let last = '';                                         // the latest period start so far in the day
  for (const col of cols) {
    const period = periods.get(col);
    let start = period.start;
    let end = period.end;
    if (last && start < last) start = laterInDay(start) || start;
    if (last && end && end < last) end = laterInDay(end) || end;
    if (end && end < start) end = laterInDay(end) || '';
    periods.set(col, { ...period, start, end });
    if (start > last) last = start;
  }
  const kept = cols.filter((col) => {
    const start = periods.get(col).start;
    return start >= DAY_START && start <= DAY_END;       // a stray number in the header is not a period
  });
  for (let i = 0; i < kept.length; i++) {
    const period = periods.get(kept[i]);
    if (!period.end) {
      const next = periods.get(kept[i + 1]);
      if (next && next.start > period.start) period.end = next.start;
    }
  }
  return kept;
}

/** The room inside a box: a bare number, or a code marked as a lab. Years and subject codes are not rooms. */
function roomFromLine(line) {
  const s = normText(line).replace(/[().]/g, ' ').trim();
  if (!s || s.length > 28) return '';
  const lab = /\b(lab|laboratory)\b/i.test(s);
  const withDigits = s.split(' ').filter((t) => /\d/.test(t));
  if (!withDigits.length) return /^(lab|laboratory|computer lab|science lab|language lab)$/i.test(s) ? 'Lab' : '';
  if (withDigits.length > 1) return '';                            // "2026 30" is an academic year, not a room
  const token = withDigits[0].replace(/[^A-Za-z0-9-]/g, '');
  if (/^(19|20)\d\d$/.test(token)) return '';
  // A block name written in front of the number belongs to the room: "SBC 905" is not room "905".
  const spaced = s.replace(/\s+/g, ' ').trim();
  if (/^[A-Za-z][A-Za-z& ]{0,10}\d{2,4}$/.test(spaced)) return spaced;
  if (!/^[A-Za-z]{0,4}-?\d{2,4}[A-Za-z]?$/.test(token)) return '';
  if (!lab && /^[A-Za-z]{2,}[-]?\d{2,4}$/.test(token)) return ''; // SBC-101, IT101 on its own is a subject code
  return lab ? `${token} (Lab)` : token;
}

/**
 * A teacher's line, judged from how it is written. Subject lines look just as much like "two capital
 * words" as a name does, so a person needs a mark that says person: "Prof." / "Dr.", an initial such as
 * "R. Patell", or the same name written with an honourific somewhere else in the sheet.
 */
function facultyFromLine(line, known) {
  const s = normText(line).replace(/\(.*?\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s || s.length > 60 || /\d/.test(s)) return '';
  const words = s.split(' ').filter(Boolean);
  if (words.length < 2 || words.length > 6) return '';
  const capital = words.every((w) => /^[A-Z]/.test(w));
  const honour = HONORIFIC.test((words[0] || '').replace(/\.$/, ''));
  const initial = words.some((w) => /^[A-Z]\.$/.test(w));
  if (!capital) return '';
  if (!honour && !initial && !(known && known.has(nameKey(s)))) return '';
  return normText(s.replace(/[,;]+/g, ''));
}

/** Subject code: "SBC-101", "(ME302)". */
function codeFromLine(line) {
  const s = normText(line).replace(/[()]/g, '').trim();
  return /^[A-Za-z]{2,6}-?\d{2,4}[A-Za-z]?$/.test(s) && s.length <= 12 ? s.toUpperCase() : '';
}

/** Which division the box belongs to: "A", "(B)", "for A & B", "Common Elective for A & B". */
function divisionFrom(text) {
  const s = normText(text);
  const m = /\b(?:div(?:ision)?\.?\s*|for\s+|sec(?:tion)?\.?\s*)([A-Z](?:\s*(?:&|and|\/|,)\s*[A-Z])*)\b/i.exec(s);
  if (!m) return '';
  return normText(m[1]).replace(/\s*(?:&|and|\/|,)\s*/g, ' & ').toUpperCase();
}

/** The class the whole sheet is for, from its own title rows: "B.Tech IT, Semester I, Division A". */
function classFromTop(rows) {
  const head = rows.slice(0, 4).map((r) => r.map((c) => normText(c)).join(' ')).join('  ');
  const sem = /(?:sem(?:ester)?\.?\s*)([0-9]{1,2}|[IVX]{1,4})\b/i.exec(head);
  const div = /\b(?:div(?:ision)?\.?\s*|sec(?:tion)?\.?\s*)([A-Z](?:\s*(?:&|and|\/)\s*[A-Z])*)\b/i.exec(head);
  const batch = /\b(\d{4}\s*[-–]\s*\d{4})\b/.exec(head);
  const bits = [];
  if (sem) bits.push(`Sem ${sem[1]}`);
  if (div) bits.push(`Div ${normText(div[1]).replace(/\s*(?:&|and|\/)\s*/g, ' & ').toUpperCase()}`);
  if (batch) bits.push(batch[1].replace(/\s+/g, ''));
  return clamp(bits.join(', '), 80);
}

/** Splits one lecture box into the parts a slot needs. Everything it cannot place is left out. */
function lectureFrom(text, known) {
  const lines = String(text == null ? '' : text).split(/\r?\n/).map((l) => normText(l)).filter(Boolean);
  if (!lines.length) return null;
  const flat = lines.join(' | ');
  if (GRID_SKIP.test(flat)) return null;
  let subject = '';
  let faculty = '';
  let room = '';
  let code = '';
  let division = divisionFrom(flat);
  for (const line of lines) {
    const r = roomFromLine(line);
    const f = facultyFromLine(line, known);
    const c = codeFromLine(line);
    if (!subject && !r && !c && !HONORIFIC.test(line.split(' ')[0] || '') && /[A-Za-z]{3}/.test(line) && line.length > 3 && !f) { subject = line; continue; }
    if (!room && r) { room = r; continue; }
    if (!faculty && f) { faculty = f; continue; }
    // A code written after the teacher is the room the class sits in ("Engineering Chemistry /
    // Prof. Nikita Yadav / IT101"); written before the teacher it is the subject's own code.
    if (!code && c && faculty && !room) { room = c; continue; }
    if (!code && c) { code = c; continue; }
    if (!division) division = divisionFrom(line);
  }
  if (!subject && code) subject = code;
  if (code && subject && subject !== code && !subject.toUpperCase().includes(code.replace(/-/g, ''))) subject = `${subject} (${code})`;
  return { subject: clamp(subject, 120), faculty: clamp(faculty, 80), room, division };
}

/**
 * Converts a grid sheet into rows of { day, subject, class, faculty, room, start, end, where }.
 * Returns null when the sheet is not a grid, so the normal "no such column" message still shows.
 */
/** `I`, `II`, `P3`, `Period 4`, `LRN 5`, `Slot 6`, `7` → that number; 0 when the cell is not a period label. */
const ROMAN_NUM = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10, xi: 11, xii: 12 };
function labelFrom(cell) {
  const s = normText(cell).toLowerCase().replace(/[.:]$/, '');
  if (!s || s.length > 16) return 0;
  if (/^\d{1,2}$/.test(s)) return Number(s) >= 1 && Number(s) <= 12 ? Number(s) : 0;
  if (ROMAN_NUM[s]) return ROMAN_NUM[s];
  const m = s.match(/^(?:period|periods|p|lrn|slot|lec|lecture|ls|link|o\.?d\.?|class[-\s]?hour)\s*[-–:.]?\s*(\d{1,2})$/);
  if (!m) return 0;
  return Number(m[1]) >= 1 && Number(m[1]) <= 12 ? Number(m[1]) : 0;
}

/**
 * A sheet drawn as days down the side and periods across the top, turned into one row per lecture.
 * `why` (optional) is filled with the reason in plain words when nothing could be read, so the import
 * screen can say what it looked at instead of telling the admin to fill in the template.
 */
export function gridToSlots(rows, why = null) {
  const note = (text) => { if (why && !why.reason) why.reason = text; };
  let headerRow = -1;
  let periods = null;
  // A title / logo / academic-year block can be tall, so the period header is looked for in the first
  // 30 rows rather than only just under the top.
  /**
   * A row is the period header only when a timetable really hangs below it: day names in some column and
   * lecture text under these columns, within the next rows. Without this test a block of attendance
   * columns (`1 2 3 4 5 6` of marks) or a code table above the real grid is mistaken for it, and the
   * real grid below is never read.
   */
  const looksLikeGrid = (i, cols) => {
    let firstDay = -1;
    let lectures = 0;
    for (let j = i + 1; j < Math.min(rows.length, i + 20); j++) {
      const row = rows[j] || [];
      if (firstDay < 0) {
        // Only a written day name starts the grid: a column of plain numbers is a mark or date column.
        for (let col = 0; col < row.length; col++) {
          const t = normText(row[col]);
          if (t && /[A-Za-z]{2}/.test(t) && parseDay(t) !== null) { firstDay = j; break; }
        }
        continue;                       // rows above the first day belong to the heading, not to the grid
      }
      for (const col of cols) {
        const text = normText(row[col]);
        if (text.length > 6 && /[A-Za-z]{3}/.test(text) && !GRID_SKIP.test(text) && !periodFrom(text)) lectures++;
      }
    }
    /* The day rows must start straight below the candidate (a times or break row in between is normal).
       A block of numbers well above the real grid — attendance columns `1 2 3 4 5 6` of marks, a code
       table — is not a header, and taking it as one hides the grid that is really below it. */
    return firstDay >= 0 && firstDay - i <= 4 && lectures >= 2;
  };
  /* Many college sheets number the columns only — I, II, III … with the times written in a row of their
     own below — so that row is the header the lecture boxes line up with, and is preferred over a row that
     merely holds times: with merged headings the times sit one column sideways from their boxes. */
  {
    for (let i = 0; i < Math.min(rows.length, 40); i++) {
      const labels = [];
      rows[i].forEach((cell, col) => { if (col > 0) { const n = labelFrom(cell); if (n) labels.push([col, n]); } });
      if (labels.length < 3) continue;
      labels.sort((a, b) => a[0] - b[0]);
      if (!labels.every(([col, n], k) => k === 0 || n > labels[k - 1][1])) continue;   // I, II, III … left to right
      if (!looksLikeGrid(i, labels.map(([col]) => col))) continue;
      const found = new Map(labels.map(([col, n]) => [col, { start: '', end: '', label: `Period ${n}` }]));
      for (let j = i + 1; j <= Math.min(i + 3, rows.length - 1); j++) {
        const row = rows[j] || [];
        const inPlace = labels.filter(([col]) => periodFrom(row[col]));
        const times = [];
        row.forEach((cell, col) => { const p = periodFrom(cell); if (p && p.start) times.push([col, p]); });
        /* Merged period headings push the times row sideways, so the time belonging to "III" is written
           under "II" and no column lines up. When nearly every time does line up with its own heading the
           columns are trusted; otherwise the row is read in the order it is written, which needs exactly
           one time per period. Anything else is left without times rather than guessed. */
        const shifted = times.length === labels.length && inPlace.length < labels.length - 1;
        if (shifted) {
          labels.forEach(([col], k) => found.set(col, { ...found.get(col), start: times[k][1].start, end: times[k][1].end }));
          break;
        }
        if (inPlace.length < 2) continue;
        for (const [col] of inPlace) {
          const p = periodFrom(row[col]);
          found.set(col, { ...found.get(col), start: p.start, end: p.end });
        }
        break;
      }
      periods = found;
      headerRow = i;
      break;
    }
  }
  /* Sheets with no period numbers at all: the row of times is the header, boxes below each time. */
  if (headerRow < 0) {
    for (let i = 0; i < Math.min(rows.length, 30); i++) {
      const found = new Map();
      rows[i].forEach((cell, col) => {
        if (col === 0) return;
        const p = periodFrom(cell);
        if (p) found.set(col, { ...p, label: normText(rows[i][col]).slice(0, 24) });
      });
      if (found.size < 2 || !looksLikeGrid(i, [...found.keys()])) continue;
      if (found.size > (periods ? periods.size : 0)) { periods = found; headerRow = i; }
    }
  }
  if (headerRow < 0) { note('no row of period columns (I, II, III … or a row of times) was found in its first 30 rows'); return null; }
  if (why) why.gridish = true;                     // the sheet really does have period columns: its reason is worth showing
  /* Some sheets write the times inside the boxes instead of above the columns. */
  if ([...periods.values()].every((p) => !p.start)) {
    for (const col of periods.keys()) {
      for (let i = headerRow + 1; i < Math.min(rows.length, headerRow + 16); i++) {
        const p = periodFrom((rows[i] || [])[col]);
        if (p && p.start) { periods.set(col, { ...periods.get(col), start: p.start, end: p.end }); break; }
      }
    }
  }
  const cols = periodTimes(periods);   // afternoon times, and periods that only wrote their start
  if (!cols.length) { note('the period columns carry no times, so the start and end of a lecture cannot be worked out'); return null; }

  // Day labels usually sit in the leftmost column, but many sheets put a second copy of the grid to
  // the right (morning block and afternoon block, or two divisions side by side). Every column holding
  // day names is noted, and each period takes its day from the day column just to its left.
  const dayCols = [];
  for (let col = 0; col < (rows[headerRow + 1] || []).length; col++) {
    let hits = 0;
    for (let i = headerRow + 1; i < Math.min(rows.length, headerRow + 20); i++) if (parseDay((rows[i] || [])[col]) !== null) hits++;
    if (hits >= 2) dayCols.push(col);
  }
  if (!dayCols.length) { note('no column of day names (Monday … Saturday) was found under the period columns'); return null; }
  const dayColFor = (col) => dayCols.reduce((left, d) => (d < col && d > left ? d : left), -1);
  // the periods must sit to the right of their day names
  if (dayColFor(cols[0]) < 0) { note('the day names are written to the right of the period columns, which this reader cannot follow'); return null; }

  // Teachers are recognised from the whole sheet first, so a box that writes "R. Patell" without an
  // honourific still reads as a person and not as a subject.
  const known = new Set();
  for (const row of rows) for (const cell of row) {
    for (const line of String(cell == null ? '' : cell).split(/\r?\n/)) {
      const s = normText(line);
      if (HONORIFIC.test((s.split(' ')[0] || '').replace(/\.$/, '')) && s.split(' ').length >= 2) known.add(nameKey(s));
    }
  }

  const docClass = classFromTop(rows.slice(0, 5));
  const slots = [];
  for (let i = headerRow + 1; i < rows.length && slots.length < 400; i++) {
    const row = rows[i] || [];
    for (let k = 0; k < cols.length; k++) {
      const col = cols[k];
      const dayCol = dayColFor(col);
      const day = parseDay(row[dayCol]);
      if (day === null) continue;
      const text = normText(row[col]);
      if (!text || GRID_SKIP.test(text)) continue;
      // A lecture box spanning two periods (a practical) is one box in the sheet, so the same text in
      // the next column means the same lecture: keep the start, push the end.
      let span = k;
      while (span + 1 < cols.length && normText(row[cols[span + 1]]) === text) span++;
      const lecture = lectureFrom(row[col], known);   // the raw cell: its line breaks are what separate subject, teacher and room
      const start = periods.get(col).start;
      const end = periods.get(cols[span]).end;
      if (!lecture || !start || !end || start >= end) continue;
      if (!lecture.faculty && !lecture.room && !lecture.subject) continue;
      slots.push({
        day,
        subject: lecture.subject || text.slice(0, 120),
        classLabel: clamp(lecture.division || docClass, 80),
        faculty: lecture.faculty,
        room: lecture.room,
        start,
        end,
        where: `${DAY_NAMES[day]} ${periods.get(col).label || `period ${k + 1}`}`,
      });
      k = span;
    }
  }
  if (!slots.length) note('the cells under the period columns hold no lecture (a subject or a faculty name) that could be read');
  return slots.length ? { slots, headerRow, periodCount: cols.length } : null;
}

/* The grid is turned back into the same one-lecture-per-row table an admin would type by hand, so the
   preview, the duplicate check, the clash check, faculty creation and the classroom lookup all work on
   it without knowing where the row came from. */
const GRID_KEYS = ['day', 'subject', 'classLabel', 'facultyName', 'room', 'startTime', 'endTime', 'notes'];
const GRID_HEADERS = ['Day', 'Subject', 'Class / Division', 'Faculty Name', 'Classroom', 'Start Time', 'End Time', 'Position in sheet'];

function gridTable(slots) {
  const rows = [GRID_HEADERS.slice()];
  for (const s of slots) {
    rows.push([DAY_NAMES[s.day], s.subject, s.classLabel, s.faculty, s.room, s.start, s.end, s.where]);
  }
  const map = {};
  GRID_KEYS.forEach((key, idx) => { map[key] = idx; });
  const labels = {};
  GRID_KEYS.forEach((key, idx) => { labels[key] = GRID_HEADERS[idx]; });
  // `grid` carries the positions itself: analyse() reads the column map from it instead of matching
  // column names, because these headings are the ones this function wrote.
  return { rows, headerRow: 0, map, labels, grid: { headerRow: 0, map, labels } };
}

/**
 * A heading match is only trusted once it yields a few real lecture rows; below that it is more likely a
 * legend, a staff list or a stub than the timetable, so a readable grid on another tab wins.
 */
const TRUSTED_COLUMN_ROWS = 3;
function preferGrid(columns, gridSlots) {
  return columns < TRUSTED_COLUMN_ROWS && gridSlots > columns;
}

/**
 * How many rows under a matched heading row really hold a lecture (a day that reads as a day and a start
 * that reads as a time). A cover page, a legend of subject codes or a staff list can carry the words
 * Day / Subject / Faculty and match the headings while nothing under them is a lecture.
 */
function dataRowCount(rows, cols) {
  const day = cols.map.day;
  const start = cols.map.startTime;
  if (day === undefined || start === undefined) return 0;
  let n = 0;
  for (let i = cols.headerRow + 1; i < rows.length; i++) {
    const row = rows[i] || [];
    if (parseDay(row[day]) !== null && parseTime(row[start])) n++;
  }
  return n;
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
  if (isText) {
    const rows = parseDelimited(fs.readFileSync(file.path, 'utf8'));
    let cols = null;
    try {
      cols = mapColumns(rows);                            // headings we know, but maybe not the ones a slot needs
    } catch {
      cols = null;
    }
    const complete = !!(cols && !cols.missing.length);   // headings we know and the ones a slot needs
    const why = {};
    const grid = gridToSlots(rows, why);
    // same rule as the Excel path below: a heading match whose rows hold no lecture loses to a real grid
    if (complete && (!grid || dataRowCount(rows, cols) * 2 >= grid.slots.length)) return { rows, sheetName: '' };
    if (grid) return { ...gridTable(grid.slots), sheetName: '' };
    return !complete && why.reason
      ? { rows, sheetName: '', gridWhy: { sheetName: '', reason: why.reason } }
      : { rows, sheetName: '' };
  }
  const gridTab = (name, why) => {
    const grid = gridToSlots(toRows(name), why);
    return grid ? { ...gridTable(grid.slots), sheetName: name, info: grid } : null;
  };
  const XLSX = createRequire(import.meta.url)('xlsx');
  const book = XLSX.readFile(file.path, { cellDates: false, sheetRows: 4000 });
  const toRows = (name) => (XLSX.utils.sheet_to_json(book.Sheets[name] || book.Sheets[book.SheetNames[0]], { header: 1, raw: true, defval: '', blankrows: false }) || [])
    .map((r) => (Array.isArray(r) ? r : []));
  // A college workbook rarely starts with the timetable: a cover page, a legend or a staff list is
  // usually tab 1, and the lectures sit in "TIME TABLE" / the branch tab. Take the first tab that
  // actually looks like a timetable; the tab used is named in the preview so it can be checked.
  const first = book.SheetNames[0] || '';
  let firstRows = [];
  let grid = null;
  let partial = null;                             // a tab with headings but no Day/Start/End, e.g. a room allotment
  let mapped = null;                              // a tab whose headings matched; its rows are checked before it is accepted
  let gridWhy = null;                             // why the closest-looking grid tab could not be read, for the error message
  for (const name of book.SheetNames) {
    const candidate = toRows(name);
    if (name === first) firstRows = candidate;
    let headings = null;
    try {
      headings = mapColumns(candidate);
    } catch {
      /* no recognisable heading row on this tab */
    }
    // Headings alone are not enough: a "Class Allotment" tab has Subject/Faculty/Room columns but no Day.
    if (headings && !headings.missing.length) { if (!mapped) mapped = { rows: candidate, sheetName: name, headings }; }
    else if (headings && !partial) partial = { rows: candidate, sheetName: name };
    if (!grid) {
      // a grid timetable (days down, periods across); keep the reason so a failure can be explained
      const why = {};
      grid = gridTab(name, why);
      // Prefer the reason from a tab that really had period columns over one from a cover page.
      const best = !gridWhy || (why.gridish && !gridWhy.gridish);
      if (!grid && why.reason && best) gridWhy = { sheetName: name, reason: why.reason, gridish: !!why.gridish };
    }
  }
  /* A legend, a staff list or a cover page often carries the words Day / Subject / Faculty / Room and so
     matches the headings, while every row under it is empty or holds code-to-name pairs. Accepting that
     tab on headings alone hid the real grid sitting on the next tab, and the preview came back with one
     unusable row. The reading with the real lectures wins. */
  if (grid && mapped) {
    if (preferGrid(dataRowCount(mapped.rows, mapped.headings), grid.info.slots.length)) return grid;
  }
  if (mapped) return { rows: mapped.rows, sheetName: mapped.sheetName };
  if (grid) return grid;
  // Nothing looked like a timetable: the closest tab explains which columns are missing (tab 1 otherwise).
  if (partial) return gridWhy ? { ...partial, gridWhy } : partial;
  return gridWhy ? { ...{ rows: firstRows, sheetName: first }, gridWhy } : { rows: firstRows, sheetName: first };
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
  return { id, name: pending.name, email: pending.email, password, builtFromName: !!pending.builtFromName };
}

const clamp = (v, max) => normText(v).slice(0, max);

/* ── department × semester tagging ──────────────────────────────────────────────────────────────
   The college keeps one sheet per department per semester, so a sheet must know which semester its
   rows belong to even when the only place it says so is "BBA SEM-1 - Div-A" or the tab name. */
const SEM_WORD = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8 };
const SEM_ROMAN = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8 };
const semNumber = (token) => {
  const t = normText(token).toLowerCase();
  if (!t) return 0;
  const n = /^\d{1,2}$/.test(t) ? Number(t) : (SEM_ROMAN[t] || SEM_WORD[t] || 0);
  return n >= 1 && n <= 8 ? n : 0;            // 9+ is an academic year or an enrolment number, not a semester
};
const SEM_PATTERNS = [
  /\bsem(?:ester)?\.?\s*[-–]?\s*(\d{1,2}|[ivx]{1,4}|first|second|third|fourth|fifth|sixth|seventh|eighth)\b/i,
  /\b(\d{1,2}|[ivx]{1,4})\s*[-–]?\s*sem(?:ester)?\b/i,
];

/** The semester hidden in a piece of sheet text, canonical ("Semester 1"), or '' when it says none. */
function findSemester(text) {
  const s = normText(text);
  if (!s) return '';
  for (const re of SEM_PATTERNS) {
    const m = re.exec(s);
    if (!m) continue;
    const n = semNumber(m[1]);
    if (n) return `Semester ${n}`;
  }
  return '';
}

/** What to store: a recognised semester becomes canonical, anything else keeps the sheet's own words. */
export function normalizeSemester(value) {
  const text = normText(value);
  if (!text) return '';
  return findSemester(text) || clamp(text, 40);
}

/** The semester a cell gives: usually only a written semester counts ("SEM-1", "Semester I"), but
    under a heading that says Semester a bare `1` or `I` counts too — that is how those sheets write it. */
function cellSemester(text, bareIsSemester) {
  const t = normText(text);
  if (!t) return '';
  const found = findSemester(t);
  if (found) return found;
  if (!bareIsSemester) return '';
  const n = /^([0-9]{1,2}|[ivx]{1,4})$/i.test(t) ? semNumber(t) : 0;
  return n ? `Semester ${n}` : '';
}

/** The semester of the whole sheet when no row carries one: the tab name, then the title rows. */
function sheetSemester(sheetName, rows, headerRow) {
  const fromTab = findSemester(sheetName);
  if (fromTab) return fromTab;
  const head = (rows || []).slice(0, Math.max(0, headerRow)).map((r) => (r || []).map((c) => normText(c)).join(' ')).join('  ');
  return findSemester(head);
}

/** A blank on either side does not break the match: rows saved before semester existed, or from a
    sheet that never says one, must still be recognised as "already in the timetable" when uploaded again. */
function semestersAgree(a, b) {
  const x = normText(a).toLowerCase();
  const y = normText(b).toLowerCase();
  return !x || !y || x === y;
}

/** The one value a sheet uses most, so rows that leave the semester blank share the sheet's own. */
function majority(values) {
  const count = new Map();
  for (const v of values) {
    const k = normText(v);
    if (k) count.set(k, (count.get(k) || 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const [value, n] of count) if (n > bestCount) { best = value; bestCount = n; }
  return best;
}

/**
 * Read the sheet and say, row by row, what it would do — without writing anything. Rows that cannot
 * be used keep the reason in plain words so the admin can fix the sheet and upload it again.
 */
/** Why the closest thing to a grid timetable in the file could not be read, in words for the admin. */
function gridComplaint(why) {
  const where = why.sheetName ? `The tab "${why.sheetName}"` : 'This sheet';
  return `${where} was read as a grid timetable (days down the side, periods across the top), but ${why.reason}. Use the template (one row per lecture) or fix that sheet and upload it again.`;
}

export async function analyse(file, { createFaculty = false, facultyDomain = '', department = '', semester = '' } = {}) {
  const table = readTable(file);
  const { rows, sheetName } = table;
  // A grid sheet arrives already converted, with its own column positions; anything else is matched by
  // column name as usual.
  let cols = null;
  if (table.grid) cols = { ...table.grid, missing: [] };
  else {
    try {
      cols = mapColumns(rows);
    } catch (err) {
      // A grid sheet that could not be read should say what is wrong with it, not complain about columns.
      if (table.gridWhy) throw badRequest(gridComplaint(table.gridWhy));
      throw err;
    }
  }
  if (cols.missing.length) {
    if (table.gridWhy) throw badRequest(gridComplaint(table.gridWhy));
    throw badRequest(`The sheet has no ${cols.missing.map((k) => HEADERS[k]).join(' or ')} column. Download the template to see the expected names.`);
  }
  const { headerRow, map, labels } = cols;
  const domain = cleanFacultyDomain(facultyDomain);
  const appliedDepartment = clamp(department, 120);
  const appliedSemester = normText(semester) ? normalizeSemester(semester) : '';
  /* A sheet that has a column headed "Semester"/"Sem" instead of "Class/Section" has it filed under
     classLabel by the keyword list, on purpose: the class text ("BBA SEM-1 - Div-A") must not be
     lost. So the semester column is that same column when its own heading says Semester. */
  const semCol = (map.classLabel !== undefined && /^sem(?:ester)?\b/i.test(normText(labels.classLabel || ''))) ? map.classLabel : undefined;
  const dir = await loadDirectory();
  const accepted = [];
  const out = [];
  /* Which sheet row already owns an existing timetable slot (existing id → row number). A slot may be
     rewritten by one row only: without this, two sheet rows for the same class would both point at the
     same existing slot and one of the two classes would be quietly lost. */
  const claimed = new Map();

  /* Two people whose names collapse to one address ("R. Patell" and "Riya Patell" do not, but two
     rows written "R. Patel" and "R Patel" do) must not share a login, so the whole sheet is checked
     for that before any row is resolved. */
  const collisions = new Set();
  if (domain) {
    const claim = new Map();
    for (let i = headerRow + 1; i < rows.length; i++) {
      const raw = rows[i] || [];
      const name = normText(map.facultyName === undefined ? '' : raw[map.facultyName]);
      if (!name || normText(map.facultyEmail === undefined ? '' : raw[map.facultyEmail])) continue;
      if ((dir.byName.get(squash(name)) || []).length) continue;   // an existing account answers to it
      const address = emailFromName(name, domain);
      if (!address) continue;
      const previous = claim.get(address);
      if (previous && previous !== nameKey(name)) collisions.add(address);
      else claim.set(address, nameKey(name));
    }
  }

  for (let i = headerRow + 1; i < rows.length; i++) {
    const raw = rows[i] || [];
    if (!raw.some((c) => normText(c))) continue;
    const at = (key) => (map[key] === undefined ? '' : raw[map[key]]);
    const classLabel = clamp(at('classLabel'), 80);
    const subject = clamp(at('subject'), 120);
    const notes = clamp(at('notes'), 255);
    /* What the dialog picked for this file wins over what the sheet says: a sheet written without
       those columns still has to be tagged correctly, and the pick is one click for the admin. Then
       the sheet's own Semester column, then the semester inside its own text ("BBA SEM-1 - Div-A"). */
    const semester = appliedSemester
      || (semCol === undefined ? '' : cellSemester(raw[semCol], true))
      || findSemester(classLabel) || findSemester(notes) || findSemester(subject);
    const item = {
      row: i + 1,
      day: null,
      dayName: '',
      subject,
      classLabel,
      department: appliedDepartment || clamp(at('department'), 120),
      semester,
      notes,
      sheetFaculty: normText(at('facultyName')),
      sheetEmail: normText(at('facultyEmail')),
      /** The Faculty ID as this row writes it, kept apart from the sheet name because a rename and a
          re-tag are two different changes to the account (see facultyChange). */
      sheetFacultyId: normText(at('facultyId')),
      sheetRoom: normText(at('room')),
      faculty: '',
      facultyEmail: '',
      // True when the sheet named no e-mail and this one was built from the name at the admin's domain.
      emailBuilt: false,
      screenId: null,
      screenLabel: '',
      roomLabel: '',
      start: '',
      end: '',
      status: 'ok',
      reason: '',
      facultyUserId: null,
      pendingFaculty: null,
      /** What this row would change on the account it matched ('name', 'id', 'both', or ''). */
      facultyChange: '',
      accountFacultyId: '',
      accountName: '',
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
      }, dir, { domain, collisions });
      if (fac.error) fail(fac.error);
      else if (fac.needsCreate) {
        if (!createFaculty) {
          fail(fac.needsCreate.builtFromName
            ? `no account named ${fac.needsCreate.name} — tick "create missing faculty accounts" to make ${fac.needsCreate.email}`
            : `no account for ${fac.needsCreate.email} — tick "create missing faculty accounts" or add them first`);
        } else {
          item.status = 'newfaculty';
          item.pendingFaculty = fac.needsCreate;
          item.faculty = fac.needsCreate.name;
          item.facultyEmail = fac.needsCreate.email;
          item.emailBuilt = !!fac.needsCreate.builtFromName;
        }
      } else {
        item.faculty = fac.user.name;
        item.facultyEmail = normText(fac.user.email);
        item.facultyUserId = fac.user.id;
        item.accountName = normText(fac.user.name);
        item.accountFacultyId = normText(dir.profilesByUser.get(fac.user.id)?.faculty_id);
        // The sheet may be the newer copy of this teacher's name or staff number. What it wants to
        // correct is worked out once here, shown on the preview, and applied when the sheet is saved.
        // Except when the name on the row belongs to a different account than the letters beside it:
        // then the class moved to that teacher, and neither their name nor their Faculty ID is the
        // sheet's to change — the old teacher's letters in that cell are simply out of date.
        if (fac.namedElsewhere) {
          soft(`the class goes to ${fac.user.name}, whose name is on this row — the Faculty ID `
            + `${item.sheetFacultyId || '(none)'} on it belongs to ${fac.namedElsewhere.name}`);
        }
        const wanted = fac.namedElsewhere ? null : facultyChange({
          accountName: item.accountName,
          accountFacultyId: item.accountFacultyId,
          accountRole: fac.user.role,
          sheetName: item.sheetFaculty,
          sheetFacultyId: item.sheetFacultyId,
        });
        /* A rename must not hand this account a name another teacher already answers to: two accounts
           under one name make every later sheet ambiguous, and the next upload then reads the row by the
           Faculty ID and shows the wrong person — which is what an edited name "not appearing" looks
           like. The row is held back and the accounts in the way are named, with their addresses. */
        const taken = wanted?.renameTo
          ? dir.users.filter((u) => normText(u.role) === 'Faculty' && u.id !== fac.user.id && namesAgree(wanted.renameTo, u.name))
          : [];
        let change = wanted;
        if (taken.length) {
          fail(`the sheet renames ${item.accountName} to ${wanted.renameTo}, but `
            + `${taken.map((u) => normText(u.email) || u.name).join(' and ')} already `
            + (taken.length > 1 ? 'are' : 'is') + ' on the portal under that name — fix those names under People, '
            + 'or add the e-mail column for the teacher who should hold this class');
          change = null;
        }
        if (change) {
          item.facultyChange = [change.renameTo && 'name', change.retagTo && 'id'].filter(Boolean).join('+');
          item.accountWillChange = {
            name: change.renameTo || '',
            facultyId: change.retagTo || '',
            fromName: item.accountName,
            fromFacultyId: item.accountFacultyId,
          };
          soft(`updates the account: ${change.renameTo ? `name ${item.accountName} → ${change.renameTo}` : ''}`
            + `${change.renameTo && change.retagTo ? ', ' : ''}`
            + `${change.retagTo ? `Faculty ID ${item.accountFacultyId || '(none)'} → ${change.retagTo}` : ''}`);
        }
      }
    }

    if (item.status === 'ok' || item.status === 'newfaculty') {
      // Never an error: a classroom the campus has no display for is saved as typed text.
      const scr = resolveScreen(item.sheetRoom, dir);
      item.classroom = Boolean(scr.classroom);
      item.screenId = scr.screen ? scr.screen.id : null;
      item.roomLabel = scr.screen ? (scr.screen.location || scr.screen.name) : scr.label;
      item.screenLabel = scr.screen ? scr.screen.name : scr.label;
      if (scr.note) soft(scr.note);
    }

    if (item.status === 'ok' || item.status === 'newfaculty') {
      /* Is this class already in the timetable? The test is the same faculty, the same weekday and the
         same start time — deliberately not "every field identical": when an admin uploads the sheet
         again after fixing a subject spelling or moving a class ten minutes, the class must be updated,
         not added a second time next to itself. An exact match is reported as already there; anything
         else that matches this well is an update of that same slot with the sheet's values. */
      const roomOf = (e) => (e.screenId ? (dir.screens.find((s) => s.id === e.screenId)?.name || '') : (e.roomLabel || ''));
      const overlap = async (excludeEntryId) => {
        const inside = accepted.find((a) => a.day === item.day
          && (samePerson(a, item) || roomsAgree(a, item))
          && item.start < a.end && item.end > a.start);
        if (inside) return `overlaps row ${inside.row} of this sheet (${inside.subject} ${inside.start}–${inside.end})`;
        if (!(item.facultyUserId || item.screenId || item.roomLabel)) return null;
        const clash = await findTimeClash({
          facultyUserId: item.facultyUserId,
          screenId: item.screenId,
          roomLabel: item.screenId ? '' : item.roomLabel,
          dayOfWeek: item.day, date: null, startTime: item.start, endTime: item.end, excludeEntryId,
        });
        return clash ? `${clash.by === 'faculty' ? 'this faculty' : 'this classroom'} already has ${clash.what} at this time` : null;
      };
      const matching = dir.entries.filter((e) => samePerson(e, item)
        && semestersAgree(e.semester, item.semester)
        && Number(e.dayOfWeek) === item.day && e.startTime === item.start);
      const isExact = (e) => roomsAgree(e, item) && e.endTime === item.end && squash(e.subject) === squash(item.subject);
      const free = matching.filter((e) => !claimed.has(e.id));
      // Best-matching slot to rewrite: the exact one, else the one with this subject, else the one in
      // this classroom, else the only one on the table. Never a guess between two unrelated slots.
      const target = free.find(isExact) || free.find((e) => squash(e.subject) === squash(item.subject))
        || free.find((e) => roomsAgree(e, item)) || (free.length === 1 ? free[0] : null);
      if (target) claimed.set(target.id, item.row);

      if (target && isExact(target)) {
        item.status = 'duplicate';
        item.existingId = target.id;
        item.existingScreenId = target.screenId || null;
        item.reason = 'this exact slot is already in the timetable';
      } else if (target) {
        const what = [];
        if (squash(target.subject) !== squash(item.subject)) what.push(`${target.subject || 'no subject'} becomes ${item.subject}`);
        if (!roomsAgree(target, item)) what.push(`${roomOf(target) || 'no classroom'} becomes ${item.screenLabel || item.roomLabel || 'no classroom'}`);
        if (target.endTime !== item.end) what.push(`ends ${item.end} instead of ${target.endTime}`);
        const why = await overlap(target.id);
        if (why) {
          claimed.delete(target.id);
          item.status = 'clash';
          item.reason = why;
        } else {
          item.status = 'update';
          item.existingId = target.id;
          item.existingScreenId = target.screenId || null;
          item.reason = `updates the slot already in the timetable${what.length ? ` (${what.join(', ')})` : ''}`;
        }
      } else if (matching.length) {
        // Every slot this row matches is already claimed by another row of the same sheet.
        item.status = 'duplicate';
        item.reason = 'this class is listed more than once in this sheet';
      } else {
        const why = await overlap(null);
        if (why) { item.status = 'clash'; item.reason = why; }
      }
    }
    if (item.status === 'ok' || item.status === 'newfaculty' || item.status === 'update') {
      accepted.push({
        row: item.row, day: item.day, subject: item.subject, facultyUserId: item.facultyUserId,
        facultyEmail: item.facultyEmail, sheetFaculty: item.sheetFaculty,
        screenId: item.screenId, roomLabel: item.roomLabel, sheetRoom: item.sheetRoom,
        semester: item.semester, start: item.start, end: item.end,
      });
    }
    if (item.status === 'error' && !item.faculty) item.faculty = item.sheetFaculty || '—';
    if (!item.screenLabel) item.screenLabel = item.sheetRoom || '';
    out.push(item);
  }

  /* A class moved to another hour is the same class, not a second one.
     Matching above needs the same start time, which is right for a re-upload of an unchanged sheet but
     wrong for the commonest edit there is: the admin moves a lecture from 14:00 to 10:30 in the sheet.
     That row used to read as a class the timetable had never heard of, so it went in as a new slot while
     the old one stayed where it was, still carrying the subject and the name it had before the edit — the
     board then showed the old hour and the old name, and only "cancel the slots this sheet no longer
     mentions" cleared it, if that box happened to be ticked. So a row still on its way in takes one more
     look for the slot it must have come from: the same teacher, the same weekday, the same semester, and
     either the same subject or the same classroom. It is adopted only when the choice is clear — one
     candidate stands above the rest, and no other row of this sheet has a claim on it. Where two classes
     could each lay claim to a slot, nothing is guessed and both are added as the sheet says. */
  const roomNamed = (e) => (e.screenId ? (dir.screens.find((s) => s.id === e.screenId)?.name || '') : (e.roomLabel || ''));
  /* How strongly a slot looks like the one this row grew out of: the same subject says a lot, the same
     classroom says something, and a rename plus a move is exactly the case where only the room is left.
     How far apart the two hours are settles it when two slots look equally likely — a class nudged ten
     minutes is the same class, a class an hour away is more likely a second period of it. */
  const atMinutes = (t) => { const p = String(t || '').split(':'); return Number(p[0]) * 60 + Number(p[1] || 0); };
  const proof = (e, r) => ({
    rank: (squash(e.subject) === squash(r.subject) ? 2 : 0) + (roomsAgree(e, r) ? 1 : 0),
    mins: Math.abs(atMinutes(e.startTime) - atMinutes(r.start)),
  });
  const watch = new Map();            // slot id -> the rows that could have come from it, with their proof
  const wants = new Map();            // row -> its candidates, best first
  for (const r of out) {
    if (r.status !== 'ok') continue;
    const from = dir.entries
      .filter((e) => !claimed.has(e.id) && Number(e.dayOfWeek) === r.day && e.startTime !== r.start
        && semestersAgree(e.semester, r.semester) && samePerson(e, r)
        && (squash(e.subject) === squash(r.subject) || roomsAgree(e, r)))
      .map((e) => ({ id: e.id, ...proof(e, r) }))
      .sort((a, b) => b.rank - a.rank || a.mins - b.mins);
    if (!from.length) continue;
    wants.set(r.row, from);
    for (const c of from) watch.set(c.id, [...(watch.get(c.id) || []), { row: r.row, rank: c.rank, mins: c.mins }]);
  }
  for (const r of out) {
    if (r.status !== 'ok') continue;
    const from = wants.get(r.row) || [];
    const best = from.filter((c) => c.rank === from[0].rank && c.mins === from[0].mins);
    if (best.length !== 1) continue;                       // no candidate, or a real choice between two
    const target = dir.entries.find((e) => e.id === best[0].id);
    if (!target || claimed.has(target.id)) continue;       // another row took it in the meantime
    /* A second row of this sheet may have come from the same slot — a lecture renamed and moved, next to
       another lecture of the same teacher in the same room at another hour. The better-matched row takes
       it (the one whose subject still matches, or whose new hour sits nearest the old one), and the rest
       are added as fresh classes. Two rows that argue equally well both stand down, because guessing there
       would move a class nobody moved. */
    const rivals = (watch.get(target.id) || [])
      .filter((c) => c.row !== r.row && (c.rank > best[0].rank || (c.rank === best[0].rank && c.mins <= best[0].mins)));
    if (rivals.length) continue;
    const clash = await findTimeClash({ facultyUserId: r.facultyUserId, screenId: r.screenId,
      roomLabel: r.screenId ? '' : r.roomLabel, dayOfWeek: r.day, date: null,
      startTime: r.start, endTime: r.end, excludeEntryId: target.id });
    if (clash) continue;                                   // it does not fit at the new hour either
    claimed.set(target.id, r.row);
    const what = [];
    if (target.startTime !== r.start) what.push(`starts ${r.start} instead of ${target.startTime}`);
    if (target.endTime !== r.end) what.push(`ends ${r.end} instead of ${target.endTime}`);
    if (squash(target.subject) !== squash(r.subject)) what.push(`${target.subject || 'no subject'} becomes ${r.subject}`);
    if (!roomsAgree(target, r)) what.push(`${roomNamed(target) || 'no classroom'} becomes ${r.screenLabel || r.roomLabel || 'no classroom'}`);
    r.status = 'update';
    r.existingId = target.id;
    r.existingScreenId = target.screenId || null;
    const reason = `updates the ${target.startTime} class already in the timetable${what.length ? ` (${what.join(', ')})` : ''}`;
    r.reason = r.reason ? `${r.reason} — ${reason}` : reason;
  }

  /* Rows that disagree about one account. The sheet is edited by hand, so the same teacher appears under
     two spellings and two rows then demand two different corrections of the same account — and one such
     row used to be enough to rename that teacher on every subject they teach. An account is written once,
     so a field the sheet contradicts itself about is dropped here, the rows that asked say why, and the
     preview stops promising a rename the server would not perform. */
  const asks = new Map();
  for (const r of out) {
    if (!r.facultyChange || r.status === 'error' || r.status === 'clash') continue;
    const a = asks.get(r.facultyUserId) || { name: new Map(), id: new Map() };
    const ch = r.accountWillChange || {};
    if (ch.name) a.name.set(squash(ch.name), ch.name);
    if (ch.facultyId) a.id.set(squash(ch.facultyId), ch.facultyId);
    asks.set(r.facultyUserId, a);
  }
  for (const a of asks.values()) {
    const dropName = a.name.size > 1;
    const dropId = a.id.size > 1;
    if (!dropName && !dropId) continue;
    const what = dropName ? `name (${[...a.name.values()].join(' / ')})` : `Faculty ID (${[...a.id.values()].join(' / ')})`;
    for (const r of out) {
      if (!r.facultyChange || !r.facultyUserId) continue;
      const ch = r.accountWillChange || {};
      const asked = (dropName && ch.name) || (dropId && ch.facultyId);
      const name = dropName ? '' : (ch.name || '');
      const facultyId = dropId ? '' : (ch.facultyId || '');
      const left = [name && 'name', facultyId && 'id'].filter(Boolean).join('+');
      r.facultyChange = left;
      r.accountWillChange = left ? {
        name, facultyId,
        fromName: name ? (ch.fromName || r.accountName || '') : '',
        fromFacultyId: facultyId ? (ch.fromFacultyId || r.accountFacultyId || '') : '',
      } : null;
      if (!asked) continue;
      const why = `this sheet writes this teacher's ${what}, so their account is left as it is — put one spelling in the sheet`;
      r.reason = r.reason ? `${r.reason} — ${why}` : why;
    }
  }

  if (!out.length) throw badRequest(table.gridWhy ? gridComplaint(table.gridWhy) : 'That sheet has a header but no rows to import.');
  const count = (s) => out.filter((r) => r.status === s).length;
  const goingIn = out.filter((r) => r.status === 'ok' || r.status === 'newfaculty');
  /* Which department and semester this sheet speaks for is asked of every row it answered, not only the
     ones that would be inserted: on the second upload of the same sheet the rows going in are empty
     (every class is already there) while the sheet still speaks clearly for one department and
     semester — and that scope is exactly what "the slots this sheet no longer mentions" needs. */
  const described = out.filter((r) => r.status !== 'error');

  /* Rows that never said which semester they belong to take the one this sheet uses most, and then
     the one its tab name or its title rows say: a sheet that mentions "SEM-1" once in its heading
     still tags every row it holds. The same for the department, so the filters work on old sheets. */
  const sheetSemesterTag = majority(described.map((r) => r.semester)) || sheetSemester(sheetName, rows, headerRow);
  if (sheetSemesterTag) for (const r of out) if (!r.semester) r.semester = sheetSemesterTag;
  const semesterTag = appliedSemester || sheetSemesterTag;
  const departmentTag = appliedDepartment || majority(described.map((r) => r.department));
  /* The same for the department: a row whose sheet has no Department column would otherwise be saved
     with it blank, and then the Department filter (and this sheet's own "what is already mine" scope
     for a re-upload) could never find it again. */
  if (departmentTag) for (const r of out) if (!r.department) r.department = departmentTag;

  /* Which slots of this department+semester the sheet does not mention any more. Only answerable when
     both are known — a sheet filed under no department, or one that never says which semester, has no
     honest scope to speak for, and guessing here would cancel somebody else's timetable. Nothing is
     cancelled by this list on its own: the admin has to ask for it, and the dialog shows every slot on
     it first. Slots the sheet rewrites (or already matches) are never on it. */
  const touched = new Set(out.filter((r) => r.existingId).map((r) => r.existingId));
  const stale = (departmentTag && semesterTag)
    ? dir.entries
      .filter((e) => squash(e.department) === squash(departmentTag)
        && squash(e.semester) === squash(semesterTag)
        && !touched.has(e.id))
      .map((e) => ({
        id: e.id,
        faculty: dir.users.find((u) => u.id === e.facultyUserId)?.name || '—',
        subject: normText(e.subject) || '—',
        classroom: e.screenId ? (dir.screens.find((s) => s.id === e.screenId)?.name || '—') : (normText(e.roomLabel) || '—'),
        dayName: DAY_NAMES[Number(e.dayOfWeek)] || '—',
        day: Number(e.dayOfWeek),
        start: e.startTime,
        end: e.endTime,
      }))
      .sort((a, b) => (a.day - b.day) || a.start.localeCompare(b.start) || a.subject.localeCompare(b.subject))
    : [];
  const already = out.filter((r) => r.existingId);
  return {
    sheetName,
    // "grid" = the sheet was days down / periods across, converted before it was read.
    layout: table.grid ? 'grid' : 'columns',
    headerRow: headerRow + 1,
    columns: labels,
    rows: out,
    /* Slots this department+semester still holds that this sheet does not mention. Shown to the admin,
       acted on only when they tick the extra box — see commitImport's removeStale. */
    stale,
    summary: {
      total: out.length,
      // What the whole sheet ended up filed under, so the dialog can say "Tagged as: BBA · Semester 1"
      // and the admin sees the same thing on the preview that the filters will show afterwards.
      department: departmentTag,
      semester: semesterTag,
      ok: count('ok'),
      newfaculty: count('newfaculty'),
      clash: count('clash'),
      duplicate: count('duplicate'),
      error: count('error'),
      /* "Already in the timetable" is what the dialog asks the admin about: rows that match a slot the
         server already holds, whether or not the sheet's wording for it changed. update counts the ones
         that would change something, already is all of them. */
      update: count('update'),
      already: already.length,
      /* Accounts this sheet corrects — a name or a Faculty ID spelt differently from what the portal
         holds. Counted once per account, however many of its lectures say so, because the account is
         written once. */
      corrected: new Set(out
        .filter((r) => r.facultyChange && r.status !== 'error' && r.status !== 'clash')
        .map((r) => r.facultyUserId)).size,
      // Whether this sheet speaks for a whole timetable (a department and a semester are both known),
      // which is the only case where "remove the slots this sheet dropped" can be offered at all.
      scoped: Boolean(departmentTag && semesterTag),
      staleCount: stale.length,
      // Slots that follow a classroom already in the classroom list, slots whose classroom is only
      // typed text (no display registered for that room yet), and slots with no classroom at all —
      // all three import fine, only the classroom screen cue waits for the last two.
      classroomSlots: goingIn.filter((r) => r.classroom).length,
      typedRooms: goingIn.filter((r) => !r.screenId && r.roomLabel && !r.classroom).length,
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
export async function commitImport(
  file,
  { createFaculty = false, force = false, facultyDomain = '', department = '', semester = '',
    mode = 'append', removeStale = false } = {},
  actor = {}
) {
  const report = await analyse(file, { createFaculty, facultyDomain, department, semester });
  const accounts = [];
  const rows = report.rows;
  const replacing = mode === 'replace';
  const planned = rows.filter((r) => r.status === 'ok' || r.status === 'newfaculty' || (force && r.status === 'clash'));
  /* Replace means the sheet wins for the slots it speaks about: a row that matches a slot the server
     already holds rewrites that slot instead of being skipped, so uploading the same sheet a third time
     leaves every class in the timetable exactly once. In "add only what is new" mode those rows stay
     untouched and say so, which is what the admin chose. */
  const updates = replacing ? rows.filter((r) => r.status === 'update') : [];
  if (!replacing) {
    for (const r of rows) {
      if (r.status !== 'update') continue;
      r.status = 'skipped';
      r.reason = 'this class is already in the timetable and would change — choose "Replace with this sheet" to update it';
    }
  }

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

  /* Accounts the sheet corrects, once each however many rows mention them. This is what makes a rename
     on the Excel copy actually arrive: the row matched the account by Faculty ID (or e-mail, or name),
     and the sheet's name/number is newer than what the portal holds. Both writes are the two columns a
     sheet is allowed to own — nothing else about the account is touched, and only a Faculty account can
     be changed this way. */
  const renamed = [];
  const accountErrors = [];
  const wanted = new Map();
  for (const r of rows) {
    /* Every row that resolved to an account, not only the rows being written: re-uploading the same
       sheet with a name corrected leaves the lectures as exact duplicates ("nothing to change"), and the
       correction still has to arrive. A row the sheet could not read at all is left out — a lecture with
       a broken time should not rename a person. */
    if (!r.facultyChange || r.status === 'error') continue;
    // A clash the admin did not override is not being imported, so that row gets no say over the account.
    if (r.status === 'clash' && !force) continue;
    const want = wanted.get(r.facultyUserId) || { row: r, rows: [] };
    want.rows.push(r);
    wanted.set(r.facultyUserId, want);
  }
  /* One account, one answer. The same teacher written several ways across a sheet produces several rows
     that each demand a correction of the same account, and the first row seen used to win — so correcting
     the spelling on one subject renamed that teacher on every subject they teach, which is the thing the
     college saw and did not want. A correction now arrives only when every row mentioning that account
     asks for the same thing (the same name written differently counts as the same ask); a sheet that
     contradicts itself is reported, not obeyed, and its lectures still go in under the account's current
     name. */
  const agreeOn = (rows, field) => {
    const asked = new Map();
    for (const row of rows) {
      const value = normText((row.accountWillChange || {})[field] || '');
      if (!value) continue;
      const key = squash(value);
      if (!asked.has(key)) asked.set(key, value);
    }
    const values = [...asked.values()];
    return values.length > 1 ? { value: '', disputed: values } : { value: values[0] || '' };
  };
  for (const [userId, want] of wanted) {
    const r = want.row;
    const askedName = agreeOn(want.rows, 'name');
    const askedId = agreeOn(want.rows, 'facultyId');
    const change = { name: askedName.value, facultyId: askedId.value };
    const complaints = [];
    if (askedName.disputed) complaints.push(`names for it: ${askedName.disputed.join(' / ')}`);
    if (askedId.disputed) complaints.push(`Faculty IDs for it: ${askedId.disputed.join(' / ')}`);
    if (complaints.length) {
      const why = `the sheet asks for ${complaints.join(' and ')} on the same account, so the account was left as ${r.accountName} — put one spelling of this teacher in the sheet`
        + (change.name || change.facultyId ? ' (the part every row agrees on was applied)' : '');
      for (const row of want.rows) row.reason = row.reason ? `${row.reason} — ${why}` : why;
      accountErrors.push(`${r.accountName}: the sheet gives it more than one ${askedName.disputed ? 'name' : 'Faculty ID'}`);
    }
    if (!change.name && !change.facultyId) continue;
    try {
      if (change.name) {
        await pool.query('UPDATE users SET name = ? WHERE id = ?', [change.name.slice(0, 120), userId]);
        invalidateUserCache(userId);
      }
      if (change.facultyId) {
        const [done] = await pool.query('UPDATE faculty_profiles SET faculty_id = ? WHERE user_id = ?',
          [change.facultyId.slice(0, 50), userId]);
        // A faculty account with no profile row yet (possible for an older account) gets the one its
        // lectures need; the same shape the import uses when it makes an account itself.
        if (!done.affectedRows) {
          await pool.query(
            `INSERT INTO faculty_profiles (user_id, faculty_id, department, subject, default_screen_id, can_cast)
             VALUES (?, ?, '', '', NULL, 1)`,
            [userId, change.facultyId.slice(0, 50)]
          );
        }
      }
      renamed.push({
        id: userId,
        email: r.facultyEmail,
        name: change.name || r.accountName,
        fromName: change.name ? r.accountName : '',
        facultyId: change.facultyId || r.accountFacultyId,
        fromFacultyId: change.facultyId ? r.accountFacultyId : '',
      });
      // The row on the preview keeps the new spelling, so the result reads like the sheet.
      if (change.name) r.faculty = change.name;
      await castLog({
        facultyUserId: userId,
        action: 'faculty-import-corrected',
        detail: `${change.name ? `renamed ${r.accountName} → ${change.name}` : ''}`
          + `${change.name && change.facultyId ? ', ' : ''}`
          + `${change.facultyId ? `Faculty ID ${r.accountFacultyId || '(none)'} → ${change.facultyId}` : ''}`
          + ` for ${r.facultyEmail || userId}, from the timetable sheet`,
        actor: actor.id,
      });
    } catch (err) {
      /* The lectures themselves are still correct — they are linked to the right account — so the rows
         go in with the old spelling and the admin is told the correction did not happen, rather than
         losing the whole department's timetable over one blocked UPDATE. */
      const why = `the sheet could not update this account (${err.message}); the lectures were still added under ${r.accountName}`;
      for (const row of want.rows) row.reason = row.reason ? `${row.reason} — ${why}` : why;
      accountErrors.push(`${r.accountName}: ${err.message}`);
    }
  }

  let created = 0;
  let updated = 0;
  let refreshed = 0;
  let cancelled = 0;
  let overridden = 0;
  let typedRooms = 0;
  let classroomSlots = 0;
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
        `INSERT INTO timetable_entries (id, faculty_user_id, screen_id, room_label, department, semester, subject,
                                        class_label, day_of_week, start_time, end_time, notes, created_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, r.facultyUserId, r.screenId || null, r.roomLabel || null, r.department, r.semester || '', r.subject,
          r.classLabel, r.day, `${r.start}:00`, `${r.end}:00`, r.notes, actor.id]
      );
      created += 1;
      if (!r.screenId && r.roomLabel && !r.classroom) typedRooms += 1;
      if (r.classroom) classroomSlots += 1;
      const roomName = String(r.roomLabel || r.sheetRoom || '').trim();
      // Only rooms this sheet actually taught in, and only once each however many slots use them. A
      // room that resolved to a classroom already in the list is left exactly as the admin set it up.
      if (roomName && !r.classroom) sheetClassrooms.set(roomKey(roomName), { name: roomName, screenId: r.screenId || '' });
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

  /* Replace mode, part 1: a row that matched a slot the server already holds rewrites that slot where
     it stands — the same entry UPDATE an admin's own edit performs, then the same follow-through
     (today's lecture row, the rest of the week, a display attached or removed, a weekday that moved).
     This is what makes the third upload of the same sheet leave every class in the timetable exactly
     once instead of adding a second copy of the ones whose text changed. */
  for (const r of updates) {
    if (r.status !== 'update' || !r.existingId || !r.facultyUserId) continue;
    const base = {
      facultyUserId: r.facultyUserId,
      screenId: r.screenId || null,
      roomLabel: r.roomLabel || null,
      department: r.department || '',
      semester: r.semester || '',
      subject: r.subject,
      classLabel: r.classLabel,
      dayOfWeek: r.day,
      startTime: `${r.start}:00`,
      endTime: `${r.end}:00`,
      notes: r.notes,
    };
    try {
      await pool.query(
        `UPDATE timetable_entries SET faculty_user_id=?, screen_id=?, room_label=?, department=?, semester=?, subject=?,
           class_label=?, day_of_week=?, start_time=?, end_time=?, notes=? WHERE id=?`,
        [base.facultyUserId, base.screenId, base.roomLabel, base.department, base.semester, base.subject,
          base.classLabel, base.dayOfWeek, base.startTime, base.endTime, base.notes, r.existingId]
      );
      await syncSlotLectures(r.existingId, base, { prevScreenId: r.existingScreenId || null });
      updated += 1;
      const roomName = String(r.roomLabel || r.sheetRoom || '').trim();
      if (roomName && !r.classroom && !r.screenId) sheetClassrooms.set(roomKey(roomName), { name: roomName, screenId: '' });
    } catch (err) {
      r.status = 'error';
      r.reason = err.message || 'the database refused to update this slot';
    }
  }

  /* Replace mode, part 2: an exact repeat keeps its slot, its time and its classroom — nothing about
     the class moves. The sheet is still the newest word on the labels, so a slot that was published
     before Department / Semester existed picks them up here rather than staying blank. */
  if (replacing) {
    for (const r of rows) {
      if (r.status !== 'duplicate' || !r.existingId) continue;
      const sets = ['department=?', 'semester=?'];
      const args = [r.department || '', r.semester || ''];
      if (String(r.classLabel || '').trim()) { sets.push('class_label=?'); args.push(r.classLabel); }
      if (String(r.notes || '').trim()) { sets.push('notes=?'); args.push(r.notes); }
      args.push(r.existingId);
      try {
        const [done] = await pool.query(`UPDATE timetable_entries SET ${sets.join(', ')} WHERE id=?`, args);
        if (done.changedRows) {
          refreshed += 1;
          await syncSlotLectures(r.existingId, {
            facultyUserId: r.facultyUserId, screenId: r.screenId || null, roomLabel: r.roomLabel || null,
            department: r.department || '', subject: r.subject, classLabel: r.classLabel,
            dayOfWeek: r.day, startTime: `${r.start}:00`, endTime: `${r.end}:00`,
          }, { prevScreenId: r.existingScreenId || null });
        }
      } catch (err) {
        r.reason = `${r.reason}; the labels could not be refreshed (${err.message})`;
      }
    }
  }

  /* Replace mode, part 3 (only if it was ticked): the sheet was the whole timetable for this
     Department + Semester, so a slot it no longer mentions is a class that stopped happening. Cancelled
     rather than deleted, so the cast history and the reminders already sent stay readable — and never
     on its own, because a file going past a class is not on its own a reason to drop that class. */
  if (replacing && removeStale) {
    for (const s of report.stale || []) {
      const done = await cancelSlot(s.id, {
        reason: `Not in the re-imported timetable sheet (${s.dayName} ${s.start}-${s.end}, ${s.classroom})`,
        actor,
      });
      if (done) cancelled += 1;
    }
  }

  let classroomsAdded = 0;
  if (created || updated || cancelled || renamed.length) {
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
      detail: `imported ${created} slot(s) from ${report.sheetName || 'a sheet'} (mode: ${replacing ? 'replace' : 'append'})`
        + `${updated ? `, updated ${updated} existing slot(s)` : ''}`
        + `${refreshed ? `, refreshed the labels on ${refreshed} slot(s)` : ''}`
        + `${cancelled ? `, cancelled ${cancelled} slot(s) this sheet no longer lists` : ''}`
        + `${accounts.length ? `, created ${accounts.length} faculty account(s)` : ''}`
        + `${overridden ? `, ${overridden} clash(es) overridden` : ''}`
        + `${classroomSlots ? `, ${classroomSlots} slot(s) in classrooms already on the classroom list` : ''}`
        + `${typedRooms ? `, ${typedRooms} slot(s) with a typed classroom (no display attached)` : ''}`
        + `${classroomsAdded ? `, ${classroomsAdded} classroom(s) added to the classroom list` : ''}`
        + `${renamed.length ? `, corrected ${renamed.length} faculty account(s) from the sheet` : ''}`
        + `${accountErrors.length ? `, ${accountErrors.length} account correction(s) failed` : ''}`,
    });
  }

  return {
    mode: replacing ? 'replace' : 'append',
    created,
    /* Replace handled them (a slot rewritten in place, or left alone because it already said exactly
       this), so they are not "skipped" — the numbers have to say what actually happened. */
    updated,
    refreshed,
    cancelled,
    overridden,
    typedRooms,
    classroomSlots,
    classroomsAdded,
    accounts,
    /* Accounts the sheet corrected (a name or a Faculty ID it spells differently), and any correction
       that could not be written — the lectures went in either way, so this is a notice, not a failure. */
    renamed,
    accountErrors,
    duplicates: rows.filter((r) => r.status === 'duplicate').length,
    skipped: rows.filter((r) => r.status === 'error' || r.status === 'clash' || r.status === 'skipped').length,
    rows,
    summary: report.summary,
  };
}

/** A header-only sheet, so an admin can fill in their own timetable in the right shape. */
export function templateCsv() {
  return `${KEY_ORDER.map((k) => HEADERS[k]).join(',')}\n`;
}
