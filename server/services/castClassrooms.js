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
  // A classroom is an asset that can hold several displays (1 projector + 2 TVs under one room number),
  // so the list carries every linked screen, not just the first one the old column points at.
  const [linked] = await pool.query(
    `SELECT cs.classroom_id AS classroomId, cs.screen_id AS screenId, s.name AS name,
            s.connection_status AS connectionStatus, s.casting_enabled AS castingEnabled
       FROM cast_classroom_screens cs
       JOIN screens s ON s.id = cs.screen_id
      ORDER BY s.name`
  );
  const byClassroom = new Map();
  for (const row of linked) {
    if (!byClassroom.has(row.classroomId)) byClassroom.set(row.classroomId, []);
    byClassroom.get(row.classroomId).push({
      id: row.screenId,
      name: row.name,
      connectionStatus: row.connectionStatus,
      castingEnabled: Boolean(row.castingEnabled),
    });
  }
  return rows.map((row) => {
    const screens = byClassroom.get(row.id) || [];
    return { ...row, screens, screenCount: screens.length };
  });
}

/**
 * Every display filed under one classroom, by classroom id. The casting routes use this to fan a cast
 * meant for the room number out to all of its screens. Falls back to the single legacy column when a
 * row predates the group table and nothing was written to it (should not happen after migration 016).
 */
export async function classroomScreensFor(classroomId) {
  const [rows] = await pool.query(
    `SELECT cs.screen_id AS id, s.name, s.connection_status AS connectionStatus
       FROM cast_classroom_screens cs
       JOIN screens s ON s.id = cs.screen_id AND s.is_active = 1
      WHERE cs.classroom_id = ?
      ORDER BY s.name`,
    [String(classroomId)]
  );
  if (rows.length) return rows;
  const [legacy] = await pool.query(
    `SELECT c.screen_id AS id, s.name, s.connection_status AS connectionStatus
       FROM cast_classrooms c
       JOIN screens s ON s.id = c.screen_id AND s.is_active = 1
      WHERE c.id = ? AND c.screen_id IS NOT NULL AND c.screen_id <> '' LIMIT 1`,
    [String(classroomId)]
  );
  return legacy;
}

/**
 * File a set of displays under one classroom ("A612 TV-1", "A612 TV-2", "A612 Projector"). This is the
 * whole membership: pass the list you want and it replaces what was there. The old single-display
 * column is kept pointing at the first member so timetable joins stay exact.
 */
export async function setClassroomScreens(id, screenIds, actor = {}) {
  const [found] = await pool.query('SELECT name FROM cast_classrooms WHERE id = ? LIMIT 1', [id]);
  if (!found.length) throw new HttpError(404, 'Classroom not found.');
  const wanted = [...new Set((Array.isArray(screenIds) ? screenIds : []).map((s) => String(s || '').trim()).filter(Boolean))];
  const screens = [];
  for (const sid of wanted) screens.push(await requireActiveScreen(sid));
  // One display lives in one room: a TV filed under A612 must not also answer to B204.
  if (screens.length) {
    const [clash] = await pool.query(
      `SELECT cs.screen_id AS screenId, c.name AS classroomName
         FROM cast_classroom_screens cs
         JOIN cast_classrooms c ON c.id = cs.classroom_id
        WHERE cs.classroom_id <> ? AND cs.screen_id IN (${screens.map(() => '?').join(',')})`,
      [id, ...screens.map((s) => s.id)]
    );
    if (clash.length) {
      const row = clash[0];
      const name = screens.find((s) => s.id === row.screenId)?.name || row.screenId;
      throw new HttpError(409, `"${name}" is already filed under classroom "${row.classroomName}". Remove it there first.`);
    }
  }
  await pool.query('DELETE FROM cast_classroom_screens WHERE classroom_id = ?', [id]);
  for (const s of screens) {
    await pool.query('INSERT INTO cast_classroom_screens (classroom_id, screen_id) VALUES (?,?)', [id, s.id]);
  }
  await pool.query('UPDATE cast_classrooms SET screen_id = ? WHERE id = ?', [screens.length ? screens[0].id : null, id]);
  await castLog({
    actor: actor.id,
    action: 'classroom-screens',
    detail: `classroom "${found[0].name}" now has ${screens.length} screen${screens.length === 1 ? '' : 's'}${screens.length ? ` (${screens.map((s) => s.name).join(', ')})` : ''}`,
  });
  return { screens: screens.map((s) => ({ id: s.id, name: s.name })) };
}

/**
 * File one display under a classroom number, from the Screen Management side ("this TV sits in A612").
 * The room is found by its key, so typing "A-612" here joins the room the timetable calls "A612"
 * instead of starting a second one; a number nobody has added yet is created on the spot. Passing an
 * empty name takes the display out of its group. The group itself is never edited here — only this one
 * display moves — so a room with three screens stays intact when a fourth is registered in it.
 */
export async function assignScreenClassroom(screenId, name, actor = {}) {
  // Not requireActiveScreen: this is the Screen Management side, where a screen is filed while it is
  // being registered (it is Offline until the TV first checks in). A switched-off member simply does
  // not receive a cast — classroomScreensFor() already filters on is_active — so the filing itself
  // stays allowed, and the admin is not told to power on a TV before saying which room it stands in.
  const [self] = await pool.query('SELECT id, name FROM screens WHERE id = ? LIMIT 1', [String(screenId || '').trim()]);
  if (!self.length) throw new HttpError(404, 'Screen not found.');
  const screen = self[0];
  const wanted = String(name ?? '').trim();
  const [where] = await pool.query(
    `SELECT c.id, c.name FROM cast_classrooms c
      WHERE c.id IN (SELECT classroom_id FROM cast_classroom_screens WHERE screen_id = ?)
         OR c.screen_id = ?
      ORDER BY c.name LIMIT 1`,
    [screen.id, screen.id]
  );
  const previous = where.length ? where[0] : null;
  // Take it out of every room first (one display, one room), then put it where it was asked for.
  await pool.query('DELETE FROM cast_classroom_screens WHERE screen_id = ?', [screen.id]);
  const [touched] = await pool.query('SELECT id FROM cast_classrooms WHERE screen_id = ?', [screen.id]);
  for (const row of touched) await refreshRoomMirror(row.id);
  if (!wanted) {
    if (previous) {
      await castLog({
        actor: actor.id,
        action: 'classroom-screens',
        detail: `display "${screen.name}" removed from classroom "${previous.name}"`,
      });
    }
    return { classroom: null };
  }
  const room = await addClassroom({ name: wanted, source: 'manual', actor });
  // Already in the room it is being asked for (saved again with the number spelled another way, or an
  // ordinary screen edit that carries the classroom along): put back the row the delete above took
  // out, and stop there — no log line, because nothing about the grouping actually changed.
  if (previous && previous.id === room.id) {
    await pool.query('INSERT INTO cast_classroom_screens (classroom_id, screen_id) VALUES (?,?)', [room.id, screen.id]);
    await refreshRoomMirror(room.id);
    return { classroom: { id: room.id, name: room.name } };
  }
  await pool.query('INSERT INTO cast_classroom_screens (classroom_id, screen_id) VALUES (?,?)', [room.id, screen.id]);
  await refreshRoomMirror(room.id);
  await castLog({
    actor: actor.id,
    action: 'classroom-screens',
    detail: `display "${screen.name}" filed under classroom "${room.name}"`,
  });
  return { classroom: { id: room.id, name: room.name } };
}

/** The classroom numbers to offer in a dropdown: name plus how many displays already sit in the room. */
export async function classroomOptions() {
  const [rows] = await pool.query(
    `SELECT c.id, c.name,
            (SELECT COUNT(*) FROM cast_classroom_screens cs WHERE cs.classroom_id = c.id) AS screenCount
       FROM cast_classrooms c ORDER BY c.name`
  );
  return rows.map((r) => ({ id: r.id, name: r.name, screenCount: Number(r.screenCount) || 0 }));
}

/** Point the legacy single-display column at the room's current first member (or at nothing). */
async function refreshRoomMirror(classroomId) {
  const [rows] = await pool.query(
    `SELECT cs.screen_id AS id FROM cast_classroom_screens cs
       JOIN screens s ON s.id = cs.screen_id AND s.is_active = 1
      WHERE cs.classroom_id = ? ORDER BY s.name LIMIT 1`,
    [classroomId]
  );
  await pool.query('UPDATE cast_classrooms SET screen_id = ? WHERE id = ?', [rows.length ? rows[0].id : null, classroomId]);
}

/**
 * Add a classroom. Adding one that is already there is not an error — it returns the row you meant
 * (that is what happens when two sheets write "Room 575" and "room-575"), and says so.
 */
export async function addClassroom({ name, screenId = '', screenIds, source = 'manual', actor = {} } = {}) {
  const clean = cleanName(name);
  const key = keyOf(clean);
  const screen = screenId ? await requireActiveScreen(screenId) : null;
  const [existing] = await pool.query('SELECT id, name, screen_id AS screenId FROM cast_classrooms WHERE room_key = ? LIMIT 1', [key]);
  if (existing.length) {
    // The room is already listed under another spelling; keep that wording and only add the link.
    if (screen && !existing[0].screenId) await linkDisplay(existing[0].id, screen.id);
    // A group given with a room that turns out to exist is only applied when the room is still empty,
    // so importing a sheet never silently re-files displays somebody already arranged.
    if (Array.isArray(screenIds) && screenIds.length && !existing[0].screenId) {
      await setClassroomScreens(existing[0].id, screenIds, actor);
    }
    return { id: existing[0].id, name: existing[0].name, existed: true };
  }
  const id = castId('cls');
  await pool.query(
    `INSERT INTO cast_classrooms (id, name, room_key, source, screen_id, created_by) VALUES (?,?,?,?,?,?)`,
    [id, clean, key, source, screen ? screen.id : null, actor.id || null]
  );
  if (Array.isArray(screenIds) && screenIds.length) await setClassroomScreens(id, screenIds, actor);
  if (source === 'manual') {
    await castLog({ actor: actor.id, action: 'classroom-add', detail: `classroom "${clean}" added to the Smart Cast classroom list` });
  }
  return { id, name: clean, existed: false };
}

/** Rename a classroom, or move it to another display. Keeps the room_key in step with the new name. */
export async function updateClassroom(id, { name, screenId, screenIds } = {}, actor = {}) {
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
  // screenIds (a list) replaces the whole membership; a lone screenId (old callers) becomes the only
  // member, so the group table and the legacy column can never disagree.
  if (Array.isArray(screenIds)) await setClassroomScreens(id, screenIds, actor);
  else if (screenId !== undefined) await setClassroomScreens(id, screenIdNext ? [screenIdNext] : [], actor);
  return { name: clean };
}

/** Remove from the list only: timetable slots that name the room keep their text. */
export async function removeClassroom(id, actor = {}) {
  // The name is read first: after the delete there is nothing left to name in the log.
  const [found] = await pool.query('SELECT name FROM cast_classrooms WHERE id = ? LIMIT 1', [id]);
  if (!found.length) throw new HttpError(404, 'Classroom not found.');
  await pool.query('DELETE FROM cast_classroom_screens WHERE classroom_id = ?', [id]);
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
