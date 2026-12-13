import crypto from 'crypto';
import { pool } from '../db.js';
import { deviceKeyFor } from '../utils/auth.js';
import { HttpError } from '../utils/http.js';
import { normaliseRole } from './screenRoles.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeCode() {
  return Array.from(crypto.randomBytes(6), (b) => ALPHABET[b % ALPHABET.length]).join('');
}

/** TV side: request a short-lived pairing code to show on screen. */
export async function startPairing(ip = '', userAgent = '') {
  await pool.query('DELETE FROM pairing_requests WHERE expires_at < NOW()');
  for (let i = 0; i < 10; i++) {
    const code = makeCode();
    try {
      await pool.query(
        'INSERT INTO pairing_requests (code, expires_at, ip_address, user_agent) VALUES (?, DATE_ADD(NOW(), INTERVAL 10 MINUTE), ?, ?)',
        [code, String(ip || '').slice(0, 45) || null, String(userAgent || '').slice(0, 255) || null]
      );
      return { code, expiresInSeconds: 600 };
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err;
    }
  }
  throw new Error('Could not allocate pairing code');
}

/**
 * A display that is already registered asks for a code of its own.
 *
 * `startPairing()` hands out an anonymous code, which is right for a TV that has never been paired.
 * The same anonymous code shown by an already-registered display is a trap: the next teacher who
 * types it would run `adoptPairingCode()` and register a second screen for the same television.
 * So an established display gets a code that arrives already bound to its own row — the teacher's
 * card answers "was already paired. Selected it for you." and no screen is created.
 *
 * The row is deleted rather than reused when the display asks again, so only the code currently on
 * the screen is live. Nothing consumes it: the teacher's route reads it with `lookUpPairingCode()`,
 * which does not destroy the row the way the TV's own status endpoint does.
 */
export async function startPairingForScreen({ screenId, ip = '', userAgent = '' }) {
  const [rows] = await pool.query('SELECT id, is_active FROM screens WHERE id=? LIMIT 1', [screenId]);
  if (rows.length === 0) throw new HttpError(404, 'This display is no longer registered. Ask the admin to check the screen list.');
  if (!Number(rows[0].is_active)) throw new HttpError(403, 'This display is switched off in Screen Management, so it cannot pair again.');

  await pool.query('DELETE FROM pairing_requests WHERE expires_at < NOW() OR screen_id = ?', [screenId]);
  for (let i = 0; i < 10; i++) {
    const code = makeCode();
    try {
      await pool.query(
        'INSERT INTO pairing_requests (code, expires_at, ip_address, user_agent, screen_id) VALUES (?, DATE_ADD(NOW(), INTERVAL 10 MINUTE), ?, ?, ?)',
        [code, String(ip || '').slice(0, 45) || null, String(userAgent || '').slice(0, 255) || null, screenId]
      );
      /* The display is told what it is at the same moment it is handed the code, so the corner of the
         screen can read "Classroom 700 · Left TV" instead of a serial number nobody recognises from the
         doorway. A display the server knows nothing about simply keeps showing its id. */
      return { code, expiresInSeconds: 600, screenId, display: await displayLabel(screenId) };
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err;
    }
  }
  throw new Error('Could not allocate pairing code');
}

/** Admin side: bind a pending code to a screen. Returns true when a matching, unexpired request existed. */
export async function claimPairingCode(code, screenId) {
  const [r] = await pool.query(
    'UPDATE pairing_requests SET screen_id=? WHERE code=? AND screen_id IS NULL AND expires_at >= NOW()',
    [screenId, code]
  );
  return r.affectedRows > 0;
}

/**
 * What a code means right now, without consuming it.
 * `pairingStatus()` deletes the row as soon as it reports 'paired' (that is the TV reading its own
 * answer), so an admin or faculty route must not use it to decide what to do — it would destroy the
 * very row it is about to claim. This reads the same row and changes nothing.
 */
export async function lookUpPairingCode(code) {
  const [rows] = await pool.query(
    'SELECT screen_id, ip_address, expires_at < NOW() AS expired FROM pairing_requests WHERE code=?',
    [code]
  );
  const row = rows[0];
  if (!row) return { state: 'none' };
  if (row.screen_id) return { state: 'claimed', screenId: row.screen_id };
  if (row.expired) return { state: 'expired' };
  return { state: 'waiting', ipAddress: row.ip_address || '' };
}

/**
 * Register the TV that is showing this code, and hand it the screen it waits for.
 *
 * One function on purpose: the CMS "Pair a TV" dialog and the Faculty Portal card must not keep two
 * copies of this in step by accident. The INSERT used to sit in the admin route only, and it left
 * `casting_enabled` at its table default of 0 — which is why a freshly adopted display registered fine
 * and then answered "Casting is switched off for this display" forever. Casting is switched on here.
 */
export async function adoptPairingCode({ pairingCode, screenName, building, floor, location, deviceType = 'Android TV 4K', role = '' }) {
  let screenId = null;
  for (let i = 0; i < 20 && !screenId; i++) {
    const candidate = `DYPIU-TV-${Math.floor(1000 + Math.random() * 9000)}`;
    const [rows] = await pool.query('SELECT id FROM screens WHERE id=?', [candidate]);
    if (rows.length === 0) screenId = candidate;
  }
  if (!screenId) throw new HttpError(409, 'Could not allocate a free screen id. Try again.');

  await pool.query(
    `INSERT INTO screens (id, name, building, floor, location, device_type, role, connection_status, last_seen, ip_address, pairing_code, is_active, casting_enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'Offline', 'Never', '0.0.0.0', ?, 1, 1)`,
    [screenId, screenName, building, floor, location, deviceType, normaliseRole(role), pairingCode]
  );
  const boundToTv = await claimPairingCode(pairingCode, screenId);
  return { screenId, deviceKey: deviceKeyFor(screenId), boundToTv };
}

/**
 * What a display should say about itself: its name, the room number it is filed under and which
 * screen in that room it is. The pairing answer and every heartbeat carry this, so a television in
 * the middle of a lecture can read "Classroom 700 · Left TV" instead of a campus-wide serial number
 * that identifies nothing on the wall.
 */
export async function displayLabel(screenId) {
  const [rows] = await pool.query(
    `SELECT s.name, s.location, s.role,
            COALESCE(
              (SELECT c.name FROM cast_classroom_screens cs
                 JOIN cast_classrooms c ON c.id = cs.classroom_id
                WHERE cs.screen_id = s.id ORDER BY cs.created_at LIMIT 1),
              '') AS classroom
       FROM screens s WHERE s.id = ? LIMIT 1`,
    [screenId]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    screenId,
    name: row.name || '',
    classroom: row.classroom || '',
    role: row.role || '',
    location: row.location || '',
  };
}

/** TV side: poll until an admin has claimed the code. */
export async function pairingStatus(code) {
  const [rows] = await pool.query('SELECT screen_id, expires_at < NOW() AS expired FROM pairing_requests WHERE code=?', [code]);
  if (rows.length === 0 || rows[0].expired) return { state: 'expired' };
  if (!rows[0].screen_id) return { state: 'waiting' };
  const screenId = rows[0].screen_id;
  await pool.query('DELETE FROM pairing_requests WHERE code=?', [code]);
  /* Along with the key, the television is told what it is: the room number on the door and which screen
     in that room it is. This poll is the first answer a freshly paired TV ever receives, so it is where
     "Classroom 700 · Left TV" first appears on the screen instead of DYPIU-TV-9201. */
  return { state: 'paired', screenId, deviceKey: deviceKeyFor(screenId), display: await displayLabel(screenId) };
}

/** Admin side: TVs on the network that are showing a pairing code and waiting to be adopted. */
export async function listPendingPairings() {
  await pool.query('DELETE FROM pairing_requests WHERE expires_at < NOW()');
  const [rows] = await pool.query(
    'SELECT code, ip_address, user_agent, created_at, TIMESTAMPDIFF(SECOND, NOW(), expires_at) AS seconds_left FROM pairing_requests WHERE screen_id IS NULL ORDER BY created_at DESC LIMIT 50'
  );
  return rows.map((r) => ({
    code: r.code,
    ipAddress: r.ip_address || '',
    userAgent: r.user_agent || '',
    createdAt: r.created_at,
    secondsLeft: Math.max(0, Number(r.seconds_left) || 0),
  }));
}
