/**
 * Smart Cast core: shared helpers for routes, signaling and background jobs.
 * All lecture/timetable times are university wall-clock (config.timezone), compared
 * against zonedNow(config.timezone) — never the DB server clock.
 */
import crypto from 'crypto';
import { pool } from '../db.js';
import { config } from '../config.js';
import { zonedNow } from '../utils/schedule.js';

export function zonedNowSql() {
  const n = zonedNow(config.timezone);
  return `${n.date} ${n.time}:00`;
}

export function zonedToday() {
  return zonedNow(config.timezone).date;
}

export function castId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

/**
 * "Python (B.Tech CSE A)", or plain "Python" when the imported sheet carried no batch label.
 * Every reminder (TV cue, toast, push, mail) builds its line with this, so a lecture without a
 * batch never reads "Python () has started" on somebody's screen or in somebody's inbox.
 */
export function subjectLabel(subject, classLabel) {
  const base = String(subject || 'Your class').trim();
  const label = String(classLabel || '').trim();
  return label ? `${base} (${label})` : base;
}

/**
 * The reminder channels live apart from this file (signaling, mail, browser push), and this file
 * must not import them — castSignaling already imports these helpers, so a static import here would
 * be a cycle. monitor.js injects the senders at startup instead; whichever are configured get called.
 */
const channelSenders = { cue: null, clearCue: null, email: null, push: null };

export function setReminderSenders(senders = {}) {
  Object.assign(channelSenders, senders);
}

/**
 * A sender must never break the lecture clock: failures are logged and the stamp is kept, so one
 * bad delivery is not retried forever. A sender may answer `{ deferred: true }` to say "this
 * server cannot do this at all yet" (no SMTP, no push keys) — then its stamp is handed back, so
 * the same lecture is still reminded after the admin switches that channel on.
 */
const stampReleased = new Set();

async function trySend(kind, lecture, payload, stampCol) {
  const fn = channelSenders[kind];
  if (!fn) return false;
  try {
    const out = await fn(lecture, payload);
    // Handed back only once per lecture per channel, so an unconfigured channel stays eligible for
    // one more try without writing the same "skipped" line to the cast log every 30 seconds.
    const key = `${kind}:${lecture.id}`;
    if (out?.deferred && stampCol && !stampReleased.has(key)) {
      stampReleased.add(key);
      await pool.query(`UPDATE lectures SET ${stampCol} = NULL WHERE id=?`, [lecture.id]).catch(() => undefined);
    }
    return true;
  } catch (err) {
    console.warn(`[cast-reminder:${kind}]`, err.message);
    return false;
  }
}

export async function castLog({ sessionId = null, screenId = null, facultyUserId = null, action, detail = '', actor = '' }) {
  try {
    await pool.query(
      'INSERT INTO cast_logs (session_id, screen_id, faculty_user_id, action, detail, actor) VALUES (?,?,?,?,?,?)',
      [sessionId, screenId, facultyUserId, String(action).slice(0, 60), String(detail).slice(0, 255), String(actor).slice(0, 100)]
    );
  } catch {
    /* logging must never break a request */
  }
}

/** Parse screens.casting_report JSON ({webrtc, receiver, at}) reported by the device itself. */
export function parseCastingReport(raw) {
  if (!raw) return null;
  try {
    const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!j || typeof j !== 'object') return null;
    return { webrtc: Boolean(j.webrtc), receiver: String(j.receiver || ''), at: String(j.at || '') };
  } catch {
    return null;
  }
}

/**
 * Materialize today's (and tomorrow's) lectures from Active timetable entries.
 * Idempotent thanks to UNIQUE(timetable_entry_id, lecture_date) — INSERT IGNORE.
 * Times are wall-clock strings matched to the university timezone.
 */
export async function ensureDayLectures(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return 0;
  // Day of week of that calendar date (UTC-noon anchor keeps the date exact).
  const dow = d.getUTCDay();
  const [res] = await pool.query(
    `INSERT IGNORE INTO lectures
       (id, timetable_entry_id, faculty_user_id, screen_id, room_label, department, subject, class_label,
        lecture_date, start_at, end_at, status, created_by)
     SELECT ?, t.id, t.faculty_user_id, t.screen_id, t.room_label, t.department, t.subject, t.class_label,
            ?, CONCAT(?, ' ', t.start_time), CONCAT(?, ' ', t.end_time), 'Scheduled', 'timetable'
       FROM timetable_entries t
      WHERE t.status = 'Active' AND t.day_of_week = ?`,
    [castId('lec'), dateStr, dateStr, dateStr, dow]
  );
  return res.affectedRows || 0;
}

/**
 * Bring one slot's own lecture rows up to date after the slot was changed (edited by hand, or
 * rewritten by a timetable sheet uploaded again). Used by PATCH /timetable/:id and by the import's
 * replace mode, so the two paths cannot drift apart: a slot the portal shows at one time and the
 * classroom display shows at another is exactly the kind of bug nobody notices until a class is
 * missed. base is the slot as it now stands (times as 'HH:MM'); prevScreenId is the display it had
 * before, so attaching a display to a slot that only had a typed classroom can hand its cues back.
 */
export async function syncSlotLectures(entryId, base, { prevScreenId } = {}) {
  if (prevScreenId === undefined) {
    const [row] = await pool.query('SELECT screen_id AS screenId FROM timetable_entries WHERE id=?', [entryId]);
    prevScreenId = row?.[0]?.screenId || null;
  }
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
    [base.startTime, base.endTime, entryId, zonedToday(), base.dayOfWeek, base.endTime, zonedNowSql()]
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
    [entryId, zonedToday()]
  );
  // Today's and later lectures keep up with the slot. Attaching a display to a slot that only had a
  // typed classroom hands its screen cues back, so the classroom display still gets the card for the
  // rest of the day (the reminder channels each look at their own stamp).
  const attached = !prevScreenId && base.screenId;
  await pool.query(
    `UPDATE lectures SET screen_id=?, room_label=?, subject=?, class_label=?, department=?,
       tv_cue_soon_at = CASE WHEN ? = 1 THEN NULL ELSE tv_cue_soon_at END,
       tv_cue_now_at = CASE WHEN ? = 1 THEN NULL ELSE tv_cue_now_at END,
       reminded_at = CASE WHEN ? = 1 THEN NULL ELSE reminded_at END
      WHERE timetable_entry_id=? AND lecture_date >= ? AND status IN ('Scheduled','Ongoing')`,
    [base.screenId || null, base.roomLabel || null, base.subject, base.classLabel, base.department,
      attached ? 1 : 0, attached ? 1 : 0, attached ? 1 : 0, entryId, zonedToday()]
  );
  // The new times too, otherwise a time you change is not the time the portal and the classroom
  // display show (the lecture row was generated from the slot when the day started). A lecture still
  // Ongoing after the step above is one being cast at this moment - that window is left alone on
  // purpose, because a class on air must not have its window moved under it.
  await pool.query(
    `UPDATE lectures SET start_at=CONCAT(DATE(lecture_date), ' ', ?), end_at=CONCAT(DATE(lecture_date), ' ', ?),
       cancel_reason='', reminded_at=NULL, tv_cue_soon_at=NULL, tv_cue_now_at=NULL
      WHERE timetable_entry_id=? AND lecture_date >= ? AND status='Scheduled'
        AND (start_at <> CONCAT(DATE(lecture_date), ' ', ?) OR end_at <> CONCAT(DATE(lecture_date), ' ', ?))`,
    [base.startTime, base.endTime, entryId, zonedToday(), base.startTime, base.endTime]
  );
  // Moved to another weekday: the rows materialised on the old weekday are no longer this slot's
  // class, so drop the not-yet-held ones. The right date's row comes back by itself — today's row on
  // the ensureDayLectures call the caller makes afterwards, a later date's row when that day is
  // generated.
  await pool.query(
    "DELETE FROM lectures WHERE timetable_entry_id=? AND status='Scheduled' AND lecture_date >= ? AND DAYOFWEEK(lecture_date)-1 <> ?",
    [entryId, zonedToday(), base.dayOfWeek]
  );
}

/**
 * Cancel one slot and the classes of hers that have not been held yet. The slot is kept (status
 * 'Cancelled'), so today's lectures and the cast history still read correctly afterwards.
 */
export async function cancelSlot(entryId, { reason = 'Cancelled by admin', actor = {} } = {}) {
  const [r] = await pool.query("UPDATE timetable_entries SET status='Cancelled' WHERE id=?", [entryId]);
  if (!r.affectedRows && !r.changedRows) return false;
  await pool.query(
    "UPDATE lectures SET status='Cancelled', cancel_reason=? WHERE timetable_entry_id=? AND lecture_date >= ? AND status IN ('Scheduled','Ongoing')",
    [String(reason).slice(0, 255), entryId, zonedToday()]
  );
  await castLog({ actor: actor.id, action: 'timetable-cancel', detail: `${String(reason).slice(0, 160)} (entry ${entryId})` });
  return true;
}

/**
 * A slot is either tied to a registered display or carries a typed classroom ("Room 575") with no
 * display yet. Two slots share a classroom when they use the same display, or — when at least one of
 * them is typed — when the typed text says the same room. Compared trimmed and lower-cased, because
 * sheets write "575", "Room 575" and "room-575" for the same place.
 */
export function roomKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * The room_key computed in SQL for a column holding a typed classroom name, so a lecture or a slot
 * written "Room 575" can be joined to the classroom list row "575". REGEXP_REPLACE is not assumed
 * (older MariaDB builds): strip the usual noise with plain REPLACE, then compare.
 */
export function roomKeySql(column) {
  return `REPLACE(REPLACE(REPLACE(REPLACE(LOWER(COALESCE(${column}, '')), ' ', ''), '-', ''), '_', ''), '.', '')`;
}

/** SQL for "this row is in the same classroom as the one being checked"; '' when nothing to compare. */
function sameRoomSql(label) {
  const key = roomKey(label);
  if (!key) return '';
  // A leftover difference only means a typed-room clash goes unnoticed, never a false one.
  const norm = roomKeySql('room_label');
  return ` OR (${norm} <> '' AND ${norm} = ?)`;
}

/**
 * Overlap check used by timetable CRUD and session start.
 * scope: {day:{dayOfWeek,date,start,end}, excludeEntryId, excludeLectureId}
 * Returns {by:'faculty'|'screen', what} for the first clash found, else null.
 */
export async function findTimeClash({ facultyUserId, screenId, roomLabel, dayOfWeek, date, startTime, endTime, excludeEntryId = null, excludeLectureId = null }) {
  const roomSql = sameRoomSql(roomLabel);
  const roomArg = roomKey(roomLabel);
  const who = `(faculty_user_id = ? OR (screen_id IS NOT NULL AND screen_id = ?)${roomSql})`;
  const whoArgs = (exclude) => [exclude, facultyUserId, screenId || '', ...(roomSql ? [roomArg] : [])];

  if (date) {
    const [rows] = await pool.query(
      `SELECT id, faculty_user_id, screen_id, subject, class_label,
              DATE_FORMAT(start_at,'%H:%i') AS s, DATE_FORMAT(end_at,'%H:%i') AS e
         FROM lectures
        WHERE lecture_date = ? AND status IN ('Scheduled','Ongoing')
          AND start_at < CONCAT(?, ' ', ?) AND end_at > CONCAT(?, ' ', ?)
          AND id <> ? AND ${who}
        LIMIT 1`,
      [date, date, endTime, date, startTime, ...whoArgs(excludeLectureId || '')]
    );
    const r = rows[0];
    if (r) return { by: r.faculty_user_id === facultyUserId ? 'faculty' : 'screen', what: `${r.subject} ${r.class_label} (${r.s}–${r.e})` };
    return null;
  }
  const [rows] = await pool.query(
    `SELECT id, faculty_user_id, screen_id, subject, class_label,
            DATE_FORMAT(start_time,'%H:%i') AS s, DATE_FORMAT(end_time,'%H:%i') AS e
       FROM timetable_entries
      WHERE day_of_week = ? AND status = 'Active'
        AND start_time < ? AND end_time > ?
        AND id <> ? AND ${who}
      LIMIT 1`,
    [dayOfWeek, endTime, startTime, ...whoArgs(excludeEntryId || '')]
  );
  const r = rows[0];
  if (r) return { by: r.faculty_user_id === facultyUserId ? 'faculty' : 'screen', what: `${r.subject} ${r.class_label} (${r.s}–${r.e})` };
  return null;
}

/** Background job: lecture status ticking + 10-minute reminders. Wall-clock aware. */
export async function tickLectures() {
  const now = zonedNow(config.timezone);
  const nowSql = `${now.date} ${now.time}:00`;
  await ensureDayLectures(now.date);
  await pool.query(
    `UPDATE lectures SET status='Ongoing'
      WHERE status='Scheduled' AND lecture_date = ? AND start_at <= ? AND end_at > ?`,
    [now.date, nowSql, nowSql]
  );
  // Ended without ever being cast -> Missed; cast at least once -> Completed.
  const [finished] = await pool.query(
    'SELECT id, screen_id FROM lectures WHERE status IN (\'Scheduled\',\'Ongoing\') AND end_at <= ?',
    [nowSql]
  );
  if (finished.length) {
    await pool.query(
      `UPDATE lectures l SET l.status =
         CASE WHEN EXISTS (SELECT 1 FROM cast_sessions s WHERE s.lecture_id = l.id) THEN 'Completed' ELSE 'Missed' END
        WHERE l.status IN ('Scheduled','Ongoing') AND l.end_at <= ?`,
      [nowSql]
    );
    // A classroom screen must not keep showing "class in 5 minutes" for a class that is over.
    for (const r of finished) await trySend('clearCue', r);
  }
  // Reminders appear in the faculty portal (and as desktop notifications) from the lead time before.
  // reminded_at is the stamp of the *last* reminder, not of the only one: a class that has not been cast
  // is reminded again every reminderRepeatMinutes, from the lead time before it until it ends (it stays in
  // scope once it has started too — a class running with no picture on the wall is exactly the case worth
  // saying out loud). The NOT EXISTS drops it out of every channel the moment a cast opens.
  const lead = config.reminderLeadMinutes;
  const repeat = Math.max(1, config.reminderRepeatMinutes);
  await pool.query(
    `UPDATE lectures SET reminded_at = ?
      WHERE status IN ('Scheduled','Ongoing') AND lecture_date = ?
        AND start_at <= DATE_ADD(?, INTERVAL ${lead} MINUTE) AND end_at > ?
        AND (reminded_at IS NULL OR reminded_at <= DATE_SUB(?, INTERVAL ${repeat} MINUTE))
        ${NOT_CASTING}`,
    [nowSql, now.date, nowSql, nowSql, nowSql]
  );
  await fireReminderChannels(nowSql, now.date, lead, repeat);
}

/** True for a lecture nobody is casting right now — the open states of a cast session. A cast that
    failed or ended while the class is still running is not "casting": the room has no picture again,
    so the reminders are allowed to come back. */
const NOT_CASTING = `AND NOT EXISTS (
  SELECT 1 FROM cast_sessions s WHERE s.lecture_id = lectures.id AND s.status IN ('Waiting','Connecting','Live'))`;

/**
 * The other channels (classroom TV cue, e-mail, browser push) each carry their own stamp, so a
 * channel that is not configured — or that failed — can neither block nor repeat another one.
 * The stamp is written before sending, so a channel cannot fire twice under retries.
 *
 * The TV cue and the e-mail are one-shot (a screen showing "class starting" twice is noise, and a
 * repeat mailbox is spam). Push is the exception: it comes again every `repeat` minutes, right up to
 * the end of the class, because one toast ten minutes early is missed by the teacher who is still in
 * the staff room. Every channel skips a lecture that is already being cast — that is the moment all
 * reminders for that class go quiet, which is what the teacher asked for.
 */
async function fireReminderChannels(nowSql, date, lead, repeat) {
  const [rows] = await pool.query(
    `SELECT id, screen_id AS screenId, faculty_user_id AS facultyUserId, subject, class_label AS classLabel,
            department, status,
            (SELECT u.name FROM users u WHERE u.id = lectures.faculty_user_id LIMIT 1) AS facultyName,
            DATE_FORMAT(start_at, '%Y-%m-%d %H:%i:%s') AS startAt,
            DATE_FORMAT(start_at, '%h:%i %p') AS startLabel,
            TIMESTAMPDIFF(SECOND, ?, start_at) AS secsToStart,
            TIMESTAMPDIFF(SECOND, notify_push_at, ?) AS pushAgeSec,
            tv_cue_soon_at AS cueSoon, tv_cue_now_at AS cueNow,
            notify_email_at AS emailedAt, notify_push_at AS pushedAt
       FROM lectures
      WHERE lecture_date = ?
        AND status IN ('Scheduled','Ongoing')
        AND start_at <= DATE_ADD(?, INTERVAL ${lead} MINUTE)
        AND end_at > ?
        ${NOT_CASTING}
      ORDER BY start_at`,
    [nowSql, nowSql, date, nowSql, nowSql]
  );

  for (const l of rows) {
    const startingNow = l.status !== 'Scheduled' || Number(l.secsToStart) <= 0;
    const holdMs = startingNow
      ? lead * 60_000 // keeps the "class is starting" card up while the faculty joins
      : Math.max(0, Number(l.secsToStart)) * 1000;

    // A lecture whose classroom is typed text with no registered display has no screen to cue. Its
    // stamps are written anyway so the row leaves this query (otherwise it is re-checked every tick
    // all day); when the admin attaches a display to that classroom the route hands the stamps back,
    // so the screen still gets its cue for the rest of the day.
    if (!l.screenId) {
      if (!l.cueSoon || !l.cueNow) {
        await pool.query(
          'UPDATE lectures SET tv_cue_soon_at = COALESCE(tv_cue_soon_at, ?), tv_cue_now_at = COALESCE(tv_cue_now_at, ?) WHERE id=?',
          [nowSql, nowSql, l.id]
        ).catch(() => undefined);
      }
    } else if (startingNow ? !l.cueNow : !l.cueSoon) {
      const stampCol = startingNow ? 'tv_cue_now_at' : 'tv_cue_soon_at';
      const [res] = await pool.query(
        `UPDATE lectures SET ${stampCol} = ? WHERE id=? AND ${stampCol} IS NULL`,
        [nowSql, l.id]
      ).catch(() => [{ affectedRows: 0 }]);
      // Another tick (or a second API process) already claimed this cue: skip the cue only,
      // never the channels below — one channel must not hold up the others.
      if (res.affectedRows) await trySend('cue', l, {
        at: startingNow ? 'now' : 'soon',
        facultyName: l.facultyName || '',
        subject: l.subject,
        classLabel: l.classLabel,
        startTime: l.startLabel,
        holdMs,
      }, stampCol);
    }

    // A channel with no sender at all (SMTP not filled in yet, push not installed) leaves its stamp
    // alone, so the lecture can still be reminded once that channel is switched on.
    if (!l.emailedAt && channelSenders.email) {
      const [res] = await pool.query('UPDATE lectures SET notify_email_at = ? WHERE id=? AND notify_email_at IS NULL', [nowSql, l.id]);
      if (res.affectedRows) await trySend('email', l, { at: startingNow ? 'now' : 'soon', leadMinutes: lead }, 'notify_email_at');
    }
    // Push is the one channel that repeats: the claim is "no push yet, or the last one is older than
    // the repeat interval", so two API processes ticking at the same second still send one, and a
    // teacher who has not started casting is reminded again shortly instead of being left alone with a
    // single toast he never saw.
    if (channelSenders.push && (!l.pushedAt || Number(l.pushAgeSec) >= repeat * 60)) {
      const [res] = await pool.query(
        `UPDATE lectures SET notify_push_at = ?
          WHERE id=? AND (notify_push_at IS NULL OR notify_push_at <= DATE_SUB(?, INTERVAL ${repeat} MINUTE))`,
        [nowSql, l.id, nowSql]
      );
      if (res.affectedRows) {
        await trySend('push', l, {
          at: startingNow ? 'now' : 'soon',
          leadMinutes: lead,
          again: Boolean(l.pushedAt),
          sinceStartSec: -Number(l.secsToStart || 0),
        }, 'notify_push_at');
      }
    }
  }
}

/** Background job: close sessions whose members have really gone, so the DB reflects reality. */
/**
 * A session both of whose members have been unreachable for the whole grace window is marked lost.
 * `isAlive` (sessionAlive in castSignaling) asks about *connections*, not about recent traffic: a
 * lecture that is streaming happily sends no signaling at all, and used to be killed for it.
 * `onLost` (injected by the monitor, which already has the signaling module) tells the TV and the
 * presenter so nobody sits on a dead screen.
 */
export async function tidyCastSessions(isAlive, onLost) {
  const [rows] = await pool.query(
    "SELECT id, screen_id, faculty_user_id FROM cast_sessions WHERE status IN ('Waiting','Connecting','Live')"
  );
  for (const r of rows) {
    if (await isAlive(r.id)) continue;
    await pool.query(
      "UPDATE cast_sessions SET status='Failed', end_reason='connection lost', ended_at=? WHERE id=?",
      [zonedNowSql(), r.id]
    );
    await castLog({ sessionId: r.id, screenId: r.screen_id, facultyUserId: r.faculty_user_id, action: 'session-lost', detail: 'no connection to presenter or receiver' });
    if (onLost) await Promise.resolve().then(() => onLost(r)).catch(() => undefined);
  }
}

/** Always used as `FROM cast_sessions cs` joined to screens/users/lectures, so every column is
 *  qualified — `id` and `status` exist on those tables too and are ambiguous otherwise. */
export const SESSION_COLS = `cs.id, cs.screen_id AS screenId, cs.faculty_user_id AS facultyUserId,
  cs.lecture_id AS lectureId, cs.status, cs.end_reason AS endReason,
  DATE_FORMAT(cs.started_at, '%Y-%m-%dT%H:%i:%s') AS startedAt,
  DATE_FORMAT(cs.ended_at, '%Y-%m-%dT%H:%i:%s') AS endedAt`;
