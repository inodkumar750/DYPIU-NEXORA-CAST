import { pool } from '../db.js';

/** Notices pushed from the admin panel; shown as the tape on the DYPIU OS home screen. */
export const NOTICE_LEVELS = ['info', 'important', 'urgent'];

const COLS = `id, message, level, is_active, target_rooms, created_by,
  DATE_FORMAT(starts_at, '%Y-%m-%dT%H:%i:%sZ') AS starts_at,
  DATE_FORMAT(ends_at, '%Y-%m-%dT%H:%i:%sZ') AS ends_at,
  DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%sZ') AS created_at`;

/** The classroom ids a notice is aimed at; empty means every classroom. */
function parseRooms(value) {
  if (!value) return [];
  try {
    const arr = JSON.parse(String(value));
    return Array.isArray(arr) ? arr.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function serialize(r) {
  return {
    id: r.id,
    message: r.message,
    level: r.level,
    isActive: Boolean(r.is_active),
    rooms: parseRooms(r.target_rooms),
    startsAt: r.starts_at || null,
    endsAt: r.ends_at || null,
    createdBy: r.created_by || '',
    createdAt: r.created_at,
  };
}

/** Everything, newest first (admin list). Times are stored and returned in UTC. */
export async function listNotices() {
  const [rows] = await pool.query(`SELECT ${COLS} FROM tv_notices ORDER BY created_at DESC LIMIT 300`);
  return rows.map(serialize);
}

/** The classroom ids a given display belongs to (a room can hold several displays, a display one room). */
async function classroomsForScreen(screenId) {
  const [rows] = await pool.query('SELECT classroom_id FROM cast_classroom_screens WHERE screen_id = ?', [screenId]);
  return new Set(rows.map((r) => String(r.classroom_id)));
}

/**
 * Only what is live right now: switched on and inside its optional time window. Urgent first.
 *
 * With screenId the screen-scoped notices are kept too: one aimed at this display's classroom
 * shows here and nowhere else. Without it (a desk app, a display whose room is not filed) only
 * notices meant for all classrooms come back.
 */
export async function listLiveNotices({ screenId = '' } = {}) {
  const [rows] = await pool.query(
    `SELECT ${COLS} FROM tv_notices
      WHERE is_active = 1
        AND (starts_at IS NULL OR starts_at <= UTC_TIMESTAMP())
        AND (ends_at IS NULL OR ends_at >= UTC_TIMESTAMP())
      ORDER BY FIELD(level, 'urgent', 'important', 'info'), created_at DESC LIMIT 60`
  );
  let rooms = null;
  if (screenId) rooms = await classroomsForScreen(screenId);
  const live = rows
    .map(serialize)
    .filter((n) => !n.rooms.length || (rooms !== null && n.rooms.some((id) => rooms.has(id))));
  return live.slice(0, 20);
}

/** ISO string -> 'YYYY-MM-DD HH:MM:SS' in UTC, or null. Returns undefined when the value is not a valid date. */
export function toUtcSql(value) {
  if (value === undefined || value === null || value === '') return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString().slice(0, 19).replace('T', ' ');
}
