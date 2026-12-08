/**
 * The classroom list Smart Cast plans lessons in.
 *
 * These are the rooms as they are written on the door ("575", "Room 575", "Lab B-204"), kept as their
 * own list so an admin types a room once and picks it ever after. It is NOT the registered-display
 * list: a classroom exists whether or not a TV has been registered in it yet, and linking a display is
 * a separate, optional step. Rows arrive from three places — an admin typing one, a timetable sheet
 * that names rooms, and a timetable slot saved with a room name nobody had added.
 */
import { pool } from '../db.js';
import { HttpError } from '../utils/http.js';
import { castId, castLog, roomKey } from './castCore.js';

const NAME_MAX = 120;

/** Two names are the same classroom when the letters and digits match: "Room-575" = "room 575". */
const keyOf = (name) => roomKey(name);

function cleanName(raw) {
  const name = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, NAME_MAX);
  if (!name) throw new HttpError(400, 'Type the classroom name first.');
  if (!/[a-z0-9]/i.test(name)) throw new HttpError(400, 'A classroom name needs at least a letter or a number.');
  return name;
}

/** The list with what the campus already knows about each room: how many slots use it, is a display linked. */
export async function listClassrooms() {
  const [rows] = await pool.query(
    `SELECT c.id, c.name, c.source AS source, c.screen_id AS screenId, s.name AS screenName, s.connection_status AS screenStatus,
            DATE_FORMAT(c.created_at, '%Y-%m-%d') AS addedOn,
            (SELECT COUNT(*) FROM timetable_entries t
              WHERE t.status = 'Active'
                AND (c.screen_id IS NOT NULL AND t.screen_id = c.screen_id
                     OR REPLACE(REPLACE(REPLACE(REPLACE(LOWER(COALESCE(t.room_label, '')), ' ', ''), '-', ''), '_', ''), '.', '') = c.room_key)
            ) AS slots
       FROM cast_classrooms c
       LEFT JOIN screens s ON s.id = c.screen_id
      ORDER BY c.name`
  );
  return rows;
}

/**
 * Add a classroom. Adding one that is already there is not an error — it returns the row you meant
 * (that is what happens when two sheets write "Room 575" and "room-575"), and says so.
 */
export async function addClassroom({ name, screenId = '', source = 'manual', actor = {} } = {}) {
  const clean = cleanName(name);
  const key = keyOf(clean);
  const screen = screenId ? await requireActiveScreen(screenId) : null;
  const [existing] = await pool.query('SELECT id, name, screen_id AS screenId FROM cast_classrooms WHERE room_key = ? LIMIT 1', [key]);
  if (existing.length) {
    // The room is already listed under another spelling; keep that wording and only add the link.
    if (screen && !existing[0].screenId) await linkDisplay(existing[0].id, screen.id);
    return { id: existing[0].id, name: existing[0].name, existed: true };
  }
  const id = castId('cls');
  await pool.query(
    `INSERT INTO cast_classrooms (id, name, room_key, source, screen_id, created_by) VALUES (?,?,?,?,?,?)`,
    [id, clean, key, source, screen ? screen.id : null, actor.id || null]
  );
  if (source === 'manual') {
    await castLog({ actor: actor.id, action: 'classroom-add', detail: `classroom "${clean}" added to the Smart Cast classroom list` });
  }
  return { id, name: clean, existed: false };
}

/** Rename a classroom, or move it to another display. Keeps the room_key in step with the new name. */
export async function updateClassroom(id, { name, screenId } = {}, actor = {}) {
  const [found] = await pool.query('SELECT id, name, room_key FROM cast_classrooms WHERE id = ?', [id]);
  if (!found.length) throw new HttpError(404, 'Classroom not found.');
  const current = found[0];
  let clean = current.name;
  let key = current.room_key;
  if (name !== undefined) {
    clean = cleanName(name);
    key = keyOf(clean);
    const [taken] = await pool.query('SELECT id FROM cast_classrooms WHERE room_key = ? AND id <> ? LIMIT 1', [key, id]);
    if (taken.length) throw new HttpError(409, `"${clean}" is already in the classroom list.`);
  }
  let screenIdNext = null;
  if (screenId !== undefined) {
    const trimmed = String(screenId || '').trim();
    screenIdNext = trimmed ? (await requireActiveScreen(trimmed)).id : null;
  } else {
    screenIdNext = (await pool.query('SELECT screen_id FROM cast_classrooms WHERE id = ?', [id]))[0][0].screen_id;
  }
  await pool.query('UPDATE cast_classrooms SET name = ?, room_key = ?, screen_id = ? WHERE id = ?', [clean, key, screenIdNext, id]);
  if (clean !== current.name) {
    await castLog({ actor: actor.id, action: 'classroom-rename', detail: `classroom "${current.name}" renamed to "${clean}"` });
  }
  return { name: clean };
}

/** Remove from the list only: timetable slots that name the room keep their text. */
export async function removeClassroom(id, actor = {}) {
  // The name is read first: after the delete there is nothing left to name in the log.
  const [found] = await pool.query('SELECT name FROM cast_classrooms WHERE id = ? LIMIT 1', [id]);
  if (!found.length) throw new HttpError(404, 'Classroom not found.');
  await pool.query('DELETE FROM cast_classrooms WHERE id = ?', [id]);
  await castLog({ actor: actor.id, action: 'classroom-remove', detail: `classroom "${found[0].name}" removed from the Smart Cast classroom list` });
  return { removed: true };
}

/**
 * Quietly make sure a room name is in the list (used when a slot is saved, and by the sheet importer).
 * Never throws for a name that is merely untidy: a slot must still save if its room cannot be filed.
 */
export async function registerClassroom({ name, screenId = '', source = 'slot', actor = {} } = {}) {
  const raw = String(name || '').trim();
  if (!raw) return { added: false, existed: false };
  try {
    const out = await addClassroom({ name: raw, screenId, source, actor });
    return { added: !out.existed, existed: out.existed, id: out.id };
  } catch {
    return { added: false, existed: false };
  }
}

/** Remember which display belongs to a classroom, so the next slot in that room links itself. */
async function linkDisplay(id, screenId) {
  await pool.query('UPDATE cast_classrooms SET screen_id = ? WHERE id = ?', [screenId, id]);
}

async function requireActiveScreen(id) {
  const [rows] = await pool.query('SELECT id, name FROM screens WHERE id = ? AND is_active = 1 LIMIT 1', [id]);
  if (!rows.length) throw new HttpError(400, 'Unknown classroom display.');
  return rows[0];
}
