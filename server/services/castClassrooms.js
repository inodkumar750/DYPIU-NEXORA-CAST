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
import { config } from '../config.js';
import { HttpError } from '../utils/http.js';
import { parseHeartbeatMs } from '../utils/heartbeat.js';
import { castId, castLog, parseCastingReport, roomKey } from './castCore.js';
import { receiverPresence } from './castSignaling.js';
import { normaliseRole, roleFromText } from './screenRoles.js';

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
  /* The group editor saves a whole list at once, so the hand-off Screen Management does for a single
     display has to happen here too: ticking the television that actually answers the server into a
     room that still holds a never-connected row for the same set retires that row (renamed, never
     deleted) instead of leaving the room to show Offline next to the working display. */
  const [live] = await pool.query(
    `SELECT s.id, s.name
       FROM cast_classroom_screens cs
       JOIN screens s ON s.id = cs.screen_id AND s.is_active = 1
      WHERE cs.classroom_id = ? AND s.last_heartbeat IS NOT NULL
      ORDER BY s.name LIMIT 1`,
    [id]
  );
  if (live.length) {
    await retireStaleSiblings(id, live[0], actor);
    await refreshRoomMirror(id);
  }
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
    await retireStaleSiblings(room.id, screen, actor);
    await refreshRoomMirror(room.id);
    return { classroom: { id: room.id, name: room.name } };
  }
  await pool.query('INSERT INTO cast_classroom_screens (classroom_id, screen_id) VALUES (?,?)', [room.id, screen.id]);
  await retireStaleSiblings(room.id, screen, actor);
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

/**
 * Hand the room over from a paper row to the television that actually answers.
 *
 * A classroom ends up with two rows for one physical TV whenever a display pairs itself while the
 * registered one is still waiting for its first connection: the admin files "700 Projector" from
 * Screen Management (it is Offline and says "Last Seen: Never" until a TV logs into it, which none
 * ever will, because the TV in that room registered itself under its own id), and the portal lists
 * both — one Online under a serial-number name, one Offline under the name on the door. Nothing here
 * deletes either. The row that has connected keeps its id and its device key, so the TV in the room
 * goes on working untouched; it takes over the name, building, floor and spot the admin typed, and
 * the never-connected twin is left in the list, renamed so nobody picks it again.
 *
 * Only a display that HAS connected can trigger this, and only siblings that have never connected
 * are retired: a second real television in the room is never touched.
 */
async function retireStaleSiblings(roomId, screen, actor = {}) {
  const [mine] = await pool.query('SELECT last_heartbeat FROM screens WHERE id = ? LIMIT 1', [screen.id]);
  if (!mine.length || !mine[0].last_heartbeat) return null;
  const [roomName] = await pool.query('SELECT name FROM cast_classrooms WHERE id = ? LIMIT 1', [roomId]);
  const roomLabel = roomName?.[0]?.name || '';
  // Rows registered for this room's number but never grouped under it join the room now, so they are
  // handed over and retired in this one step rather than left as a second Offline row.
  if (roomLabel) await filePaperRowsNamingRoom(roomId, roomLabel, screen.id);
  const [stale] = await pool.query(
    `SELECT s.id, s.name, s.building, s.floor, s.location
       FROM cast_classroom_screens cs
       JOIN screens s ON s.id = cs.screen_id AND s.is_active = 1
      WHERE cs.classroom_id = ? AND cs.screen_id <> ? AND s.last_heartbeat IS NULL
      ORDER BY s.name`,
    [roomId, screen.id]
  );
  if (!stale.length) return null;
  /* Which of these waiting rows actually belongs to this room is decided by the number on it, not by
     the group it happens to sit in: a row mistyped into the wrong room (a "355 Projector" filed under
     700) must not become the live television's new name. Such a row is filed under the number IT
     names instead, which is where it was meant to go. */
  const keys = roomKeys(roomLabel);
  const rooms = (await pool.query('SELECT id, name FROM cast_classrooms'))[0];
  let renamed = 0;
  let sentHome = 0;
  for (const s of stale) {
    const own = keys.some((key) => [s.name, s.location, s.building].some((field) => namesRoom(field, key)));
    // The live display inherits the admin's naming once, and only from a row for this room's own
    // number, and only while it still has the generic name the pairing gave it — a TV somebody has
    // since renamed by hand stays under its own name.
    if (own && !renamed) {
      const [current] = await pool.query('SELECT name, location FROM screens WHERE id = ? LIMIT 1', [screen.id]);
      const generic = current.length && (/^DYPIU-TV-\d+$/.test(current[0].name) || current[0].name === current[0].location || /TV$/.test(current[0].name));
      if (generic) {
        await pool.query('UPDATE screens SET name = ?, building = ?, floor = ?, location = ? WHERE id = ?',
          [s.name, s.building, s.floor, s.location, screen.id]);
        renamed++;
      }
    }
    if (!own) {
      const homes = rooms.filter((c) => c.id !== roomId
        && roomKeys(c.name).some((key) => [s.name, s.location, s.building].some((field) => namesRoom(field, key))));
      // One unambiguous room carries this row's number: move the row there and leave its name alone.
      if (homes.length === 1) {
        await assignScreenClassroom(s.id, homes[0].name, actor);
        sentHome++;
        continue;
      }
    }
    await pool.query('DELETE FROM cast_classroom_screens WHERE classroom_id = ? AND screen_id = ?', [roomId, s.id]);
    /* The marker is written once. A retired row keeps the room number in its own name, so the next pass
       files it back in by that number and retires it a second time — and the note used to stack:
       "306 R-TV (kept, never connected) (kept, never connected)", growing on every pass. Whatever is
       already on the end comes off before the note is put back, so the name says it once. */
    const marked = `${String(s.name).replace(/(?: \(kept, never connected\))+$/, '')} (kept, never connected)`;
    await pool.query('UPDATE screens SET name = ? WHERE id = ?', [marked.slice(0, 255), s.id]);
  }
  await pool.query('UPDATE cast_classrooms SET screen_id = NULL WHERE id = ? AND screen_id NOT IN (SELECT screen_id FROM cast_classroom_screens WHERE classroom_id = ?)', [roomId, roomId]);
  await castLog({
    actor: actor.id,
    action: 'display-handoff',
    detail: `classroom "${roomName?.[0]?.name || '?'}": "${screen.name}" is the display that actually connects, so the ${stale.length === 1 ? 'waiting row' : `${stale.length} waiting rows`} ${stale.map((s) => `"${s.name}"`).join(', ')} ${stale.length === 1 ? 'was' : 'were'} left out of the room${sentHome ? ` — ${sentHome} ${sentHome === 1 ? 'row names' : 'rows name'} another room number and ${sentHome === 1 ? 'was' : 'were'} filed there instead` : ''} (nothing deleted)`,
  });
  return { retired: stale.map((s) => s.id) };
}

/**
 * Displays registered on paper for this room number that nobody has filed under any classroom.
 *
 * Screen Management has a spot field and a classroom field, and an admin who registers a set in a
 * hurry fills one and not the other: the row ends up named "700 Projector", standing at "Classroom
 * 700", grouped nowhere. Nothing in the classroom list can then see it — the room looks empty, a
 * cast to the number is refused, and the television that pairs itself later gets a second row.
 * These rows are found by their number, not by their grouping, which is exactly the mistake.
 *
 * The number has to appear as its own word ("700 Projector", "Room 700", "700-PROJ"), and a purely
 * numeric room number must not match inside a longer number, so room 700 never claims room 1700.
 */
const ROOM_NOISE = new Set(['room', 'rooms', 'classroom', 'classrooms', 'lab', 'labs', 'hall', 'block', 'floor',
  'the', 'and', 'no', 'number', 'projector', 'display', 'tv', 'screen', 'cast', 'smart']);

/**
 * The forms a room's name can appear in on a display row: the whole thing ("labb204"), and each of
 * its meaningful words on its own ("204"), because an admin types the number in one place and the
 * word in the other — "Classroom 700" and "700 Projector" are the same room. Filler words and single
 * letters are left out, so a room never claims a row for the sake of a stray "b" or "the".
 */
export function roomKeys(raw) {
  const keys = new Set();
  const whole = keyOf(raw);
  if (whole.length > 1) keys.add(whole);
  for (const word of String(raw || '').toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length < 2 || ROOM_NOISE.has(word)) continue;
    keys.add(word);
  }
  return [...keys];
}

export function namesRoom(field, key) {
  const raw = String(field || '');
  if (!raw || !key) return false;
  if (raw.toLowerCase().split(/[^a-z0-9]+/).includes(key)) return true;
  // "Room700" and "Classroom 700" said without the space still mean the same room; a digit glued to
  // either side of the match means it is a different, longer number.
  const compact = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  let at = compact.indexOf(key);
  while (at >= 0) {
    const before = compact[at - 1] || '';
    const after = compact[at + key.length] || '';
    const digits = /^\d/.test(key);
    if (!(digits && /\d/.test(before)) && !(digits && /\d/.test(after))) return true;
    at = compact.indexOf(key, at + 1);
  }
  return false;
}

/** Every never-connected, ungrouped row whose name or spot carries this room's number. */
async function paperScreensNamingRoom(name, exceptId = '') {
  const raw = String(name || '').trim();
  if (!raw) return [];
  const [rows] = await pool.query(
    `SELECT s.id, s.name, s.building, s.floor, s.location
       FROM screens s
      WHERE s.is_active = 1 AND s.last_heartbeat IS NULL
        AND NOT EXISTS (SELECT 1 FROM cast_classroom_screens cs WHERE cs.screen_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM cast_classrooms c WHERE c.screen_id = s.id)
      ORDER BY s.name`
  );
  const keys = roomKeys(raw);
  if (!keys.length) return [];
  return rows.filter((r) => {
    if (r.id === exceptId) return false;
    const fields = [r.name, r.location, r.building, `${r.name} ${r.location}`];
    return keys.some((key) => fields.some((field) => namesRoom(field, key)));
  });
}

/**
 * A display the admin registered for a room that is still waiting for its first connection. The
 * Faculty Portal checks here before registering a newly paired TV: binding the TV's code to that row
 * (claimPairingCode) means one row for one television, and the admin's name and classroom survive.
 * A row registered for the room but never grouped under it counts too — that is the row on the door.
 */
export async function waitingScreenInRoom(name, role = '') {
  const raw = String(name || '').trim();
  if (!raw) return null;
  const wanted = normaliseRole(role);
  const [rows] = await pool.query(
    `SELECT s.id, s.name, s.role
       FROM cast_classrooms c
       JOIN cast_classroom_screens cs ON cs.classroom_id = c.id
       JOIN screens s ON s.id = cs.screen_id AND s.is_active = 1
      WHERE c.room_key = ? AND s.last_heartbeat IS NULL
      ORDER BY s.name`,
    [keyOf(raw)]
  );
  /* The room can hold three waiting rows — the projector and the two televisions IT typed in. When the
     teacher says which one he is standing in front of, that is the row his television takes over. When he
     says nothing, a row already carrying a role is passed over in favour of an unlabelled one, because
     binding the row called "700 Projector" to what turns out to be the left television mislabels the room
     for everybody who reads the list afterwards.
     And when he names a role that no waiting row wears, nothing is handed over at all: pairing then
     registers a fresh display carrying that role, rather than renaming somebody else's projector. A row
     IT labelled by hand carries its role in its name even when the column is still blank, so the name is
     read as well and the teacher choosing "Projector" lands on the right row either way. */
  const roleOf = (row) => normaliseRole(row.role) || roleFromText(row.name, row.location);
  const paper = await Promise.all((await paperScreensNamingRoom(raw))
    .map(async (r) => ({ ...r, role: await screenRole(r.id) })));
  const candidates = [...rows, ...paper];
  if (wanted) return candidates.find((r) => roleOf(r) === wanted) || candidates.find((r) => !roleOf(r)) || null;
  return candidates.find((r) => !roleOf(r)) || candidates[0] || null;
}

/** The role stored on a display row ('' when it carries none). */
async function screenRole(screenId) {
  const [rows] = await pool.query('SELECT role FROM screens WHERE id=? LIMIT 1', [screenId]);
  return rows[0]?.role ? normaliseRole(rows[0].role) : '';
}

/**
 * Pull the paper rows that carry this room's number into the room, so the hand-off in
 * retireStaleSiblings can see them: the live television takes over the name the admin typed, and the
 * waiting row is renamed and left out of the group instead of sitting in the list at Offline for
 * ever next to the working one. Only ever-connected rows are pulled in, and they are never deleted.
 */
async function filePaperRowsNamingRoom(roomId, roomName, exceptId = '') {
  const paper = await paperScreensNamingRoom(roomName, exceptId);
  for (const row of paper) {
    await pool.query(
      `INSERT INTO cast_classroom_screens (classroom_id, screen_id)
       SELECT ?, ? FROM DUAL
       WHERE NOT EXISTS (SELECT 1 FROM cast_classroom_screens WHERE classroom_id = ? AND screen_id = ?)`,
      [roomId, row.id, roomId, row.id]
    );
  }
  return paper;
}

/**
 * Displays that answer the server but belong to no classroom — a TV that paired itself in a room the
 * teacher's timetable did not name. The casting route will only file one of these into a room whose
 * registered displays have never answered, and only when there is a single candidate to choose from.
 */
export async function unfiledLiveScreens() {
  const [rows] = await pool.query(
    `SELECT s.id, s.name, s.last_heartbeat AS lastHeartbeat
       FROM screens s
      WHERE s.is_active = 1 AND s.connection_status = 'Online' AND s.last_heartbeat IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM cast_classroom_screens cs WHERE cs.screen_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM cast_classrooms c WHERE c.screen_id = s.id)
      ORDER BY s.name`
  );
  /* "Alive" is judged the same way the screen list judges it — the same heartbeat window, worked out in
     JavaScript because the stored heartbeat and the database clock are not guaranteed to share a time
     zone. A display that last answered this morning is not a display standing in the room right now. */
  const nowMs = Date.now();
  return rows.filter((r) => {
    const ageSec = (nowMs - parseHeartbeatMs(r.lastHeartbeat)) / 1000;
    return Number.isFinite(ageSec) && ageSec >= 0 && ageSec <= config.heartbeatOfflineSeconds;
  });
}

/**
 * Rooms whose every filed display has never answered the server, listed with the room's name.
 * That state means the row was typed in at a desk and the television in the room was never paired with
 * this server (or was paired under its own DYPIU-TV row) — a cast to that room can never start.
 */
async function roomsWithNoLiveDisplay() {
  const [rows] = await pool.query(
    `SELECT c.id, c.name, COUNT(*) AS members
       FROM cast_classrooms c
       JOIN cast_classroom_screens cs ON cs.classroom_id = c.id
       JOIN screens s ON s.id = cs.screen_id AND s.is_active = 1
      GROUP BY c.id, c.name
     HAVING SUM(CASE WHEN s.last_heartbeat IS NOT NULL THEN 1 ELSE 0 END) = 0
      ORDER BY c.name`
  );
  return rows;
}

/**
 * Repair on boot the mismatch the screen list shows as "700 Projector · Offline · Last Seen: Never"
 * sitting next to "DYPIU-TV-9201 · Online": put the display that actually answers the server into the
 * room it is standing in, which also retires the paper row (renamed, never deleted).
 *
 * Done one certain match at a time, and only along two honest lines:
 *
 *   1. a loose row whose own name or spot carries a room's number ("575 TV", "Classroom 575") is a
 *      label, not a guess, so it is filed in that room — even when several rooms are short and several
 *      displays are loose, and even when this pass fixes rooms one after another;
 *   2. a plain name that carries nothing ("DYPIU-TV-9201") is only filed when exactly one room is short
 *      of a display and exactly one display is loose, so the pairing is forced.
 *
 * Anything else is left alone: a display filed in the wrong room is worse than the state it started in.
 * The classroom editor can settle the leftovers, because the room whose card the admin has opened is the
 * room he is standing in (adoptDisplayIntoRoom), and the cast route offers the same repair the moment a
 * teacher picks a room. Returns the repairs made, for the startup log.
 */
export async function healRoomDisplays() {
  const done = [];
  for (let round = 0; round < 10; round++) {
    const needs = await roomsWithNoLiveDisplay();
    if (!needs.length) break;
    const candidates = await unfiledLiveScreens();
    if (!candidates.length) break;
    const ids = candidates.map((c) => c.id);
    const [rows] = await pool.query(
      `SELECT id, name, building, floor, location FROM screens WHERE id IN (${ids.map(() => '?').join(',')})`,
      ids
    );
    let moved = false;
    for (const room of needs) {
      const keys = roomKeys(room.name);
      const named = rows.filter((r) => keys.some((key) => [r.name, r.location, r.building].some((field) => namesRoom(field, key))));
      const pick = named.length === 1 ? named[0] : (needs.length === 1 && rows.length === 1 ? rows[0] : null);
      if (!pick) continue;
      await assignScreenClassroom(pick.id, room.name, { id: null });
      // It belongs to a room now, so the next room in this pass must not claim the same television.
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i].id === pick.id) rows.splice(i, 1);
      console.log(`📺 ${room.name}: "${pick.name}" is the display that answers the server, so it is filed in that room (the room's never-connected row was kept and renamed, nothing deleted).`);
      done.push({ classroom: room.name, screenId: pick.id, name: pick.name });
      moved = true;
    }
    if (!moved) {
      if (done.length === 0) {
        console.log(`📺 ${needs.length} classroom(s) have only never-connected displays and ${rows.length} unfiled display(s) online — not guessing which belongs where.`);
      }
      break;
    }
  }
  return done;
}

/**
 * Put the loose television into the classroom the admin has open, so he never ticks a display by hand.
 *
 * The periodic repair above refuses to guess, and rightly so: with two short rooms and one loose TV it
 * cannot know which room the set stands in. The editor ends the guessing, because the room whose card
 * he has opened IS the room he is standing in. Two conditions keep it honest:
 *
 *   1. the room must have no display that has ever answered the server — if one has, the room's own TV
 *      is already in place and a loose one belongs to some other room;
 *   2. exactly one online, casting-ready display must be filed nowhere. If several are loose, only a
 *      row whose own name or spot carries this room's number is taken; otherwise nothing is moved.
 *
 * Nothing is deleted. The room's never-connected row keeps its place in the list, renamed and left out
 * of the group (retireStaleSiblings), and the television keeps its id and device key, so the set in the
 * room goes on working without anyone touching a remote.
 */
export async function adoptDisplayIntoRoom(classroomId, actor = {}) {
  const [room] = await pool.query('SELECT id, name FROM cast_classrooms WHERE id = ? LIMIT 1', [Number(classroomId)]);
  if (!room.length) return null;
  const [answered] = await pool.query(
    `SELECT COUNT(*) AS n
       FROM cast_classroom_screens cs
       JOIN screens s ON s.id = cs.screen_id AND s.is_active = 1
      WHERE cs.classroom_id = ? AND s.last_heartbeat IS NOT NULL`,
    [room.id]
  );
  if (Number(answered[0]?.n) > 0) return null;
  const candidates = await unfiledLiveScreens();
  if (!candidates.length) return { adopted: null, waiting: 0 };
  const ids = candidates.map((c) => c.id);
  const [rows] = await pool.query(
    `SELECT id, name, building, floor, location, casting_enabled AS castingEnabled, casting_report AS castingReport
       FROM screens WHERE id IN (${ids.map(() => '?').join(',')})`,
    ids
  );
  // Ready means what the Faculty Portal means by it: casting switched on, the player connected to the
  // server over the websocket, and WebRTC support reported. A ready display is the one worth filing, so
  // it is looked for first; only when none of the loose displays is ready are they considered at all,
  // because grouping them is still the truth about where they stand, and the list says plainly which
  // of them cannot take a cast yet.
  const ready = rows.filter((r) => {
    const report = parseCastingReport(r.castingReport);
    return Number(r.castingEnabled) && receiverPresence(r.id) && (!report || report.webrtc);
  });
  let pick = ready.length ? ready : rows;
  if (pick.length > 1) {
    const keys = roomKeys(room.name);
    const named = pick.filter((r) => keys.some((key) => [r.name, r.location, r.building].some((f) => namesRoom(f, key))));
    if (named.length === 1) pick = named;
  }
  if (pick.length !== 1) return { adopted: null, waiting: pick.length };
  await assignScreenClassroom(pick[0].id, room.name, actor);
  return { adopted: { id: pick[0].id, name: pick[0].name } };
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
