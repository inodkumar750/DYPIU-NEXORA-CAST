import { Router } from 'express';
import { pool, withTx } from '../db.js';
import { requireMenu } from '../middleware/auth.js';
import { asyncHandler, badRequest, conflict, notFound, SCREEN_ID_RE, str } from '../utils/http.js';
import { listScreens } from '../services/serializers.js';
import { deviceKeyFor } from '../utils/auth.js';
import { adoptPairingCode } from '../services/pairing.js';
import { assignScreenClassroom, classroomOptions } from '../services/castClassrooms.js';

const router = Router();
const canEdit = requireMenu('screens');

async function assertPlaylistExists(conn, id) {
  if (!id) return null;
  const [rows] = await conn.query('SELECT id FROM playlists WHERE id=?', [String(id)]);
  if (rows.length === 0) throw badRequest('The selected playlist does not exist.');
  return String(id);
}

router.get(
  '/',
  asyncHandler(async (req, res) => {
    res.json({ success: true, data: await listScreens({ includeKeys: true }) });
  })
);

// Classroom numbers for the "Classroom" dropdown: the same list Smart Cast plans lessons in.
router.get(
  '/classrooms',
  canEdit,
  asyncHandler(async (req, res) => {
    res.json({ success: true, data: await classroomOptions() });
  })
);

// Register / upsert a screen manually
router.post(
  '/',
  canEdit,
  asyncHandler(async (req, res) => {
    const b = req.body || {};
    const id = str(b.id, { field: 'Screen id', max: 50, required: true });
    if (!SCREEN_ID_RE.test(id)) throw badRequest('Screen id may only contain letters, numbers, "-" and "_" (3–50 chars).');
    const name = str(b.name, { field: 'Name', max: 255, required: true });
    /* A display the IT desk registers here is meant to receive casts, exactly like a TV that pairs
       itself. It used to land on the table default of "casting off" — which is what left a whole
       classroom refusing to start with "Casting is switched off for this display", because the switch
       that fixes it is not on this form. An explicit castingEnabled in the request still decides, and
       the flag is deliberately NOT in the ON DUPLICATE KEY UPDATE list: re-saving a screen must not
       quietly undo a switch someone turned off on purpose in Smart Cast → Devices. */
    const castingEnabled = b.castingEnabled === undefined || b.castingEnabled === null ? 1 : b.castingEnabled ? 1 : 0;
    await withTx(async (conn) => {
      const playlistId = await assertPlaylistExists(conn, b.assignedPlaylistId);
      await conn.query(
        `INSERT INTO screens (id, name, building, floor, location, device_type, assigned_playlist_id, ip_address, connection_status, is_active, casting_enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Offline', 1, ?)
         ON DUPLICATE KEY UPDATE name=VALUES(name), building=VALUES(building), floor=VALUES(floor),
           location=VALUES(location), assigned_playlist_id=VALUES(assigned_playlist_id)`,
        [
          id,
          name,
          str(b.building, { field: 'Building', max: 100, required: true }),
          // A floor nobody typed is recorded as blank, not as 'Ground Floor'. Screen lists already drop
          // a blank, so a display with no floor simply shows no floor instead of claiming one.
          str(b.floor, { max: 100, fallback: '' }),
          str(b.location, { max: 255 }),
          str(b.deviceType, { max: 100, fallback: 'Smart TV' }),
          playlistId,
          str(b.ipAddress, { max: 50, fallback: '0.0.0.0' }),
          castingEnabled,
        ]
      );
    });
    // Filed under a classroom number after the row exists: this is what makes a cast to "A612"
    // reach this screen along with the others in that room.
    if (b.classroom !== undefined) await assignScreenClassroom(id, b.classroom, req.user);
    res.json({ success: true, message: 'Screen registered successfully', deviceKey: deviceKeyFor(id) });
  })
);

// Update only the fields that were actually sent (the old code reset omitted fields to defaults).
router.put(
  '/:id',
  canEdit,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const b = req.body || {};
    const sets = [];
    const vals = [];
    const text = (key, col, max, required) => {
      if (b[key] === undefined) return;
      sets.push(`${col}=?`);
      vals.push(str(b[key], { field: key, max, required }));
    };
    text('name', 'name', 255, true);
    text('building', 'building', 100, true);
    text('floor', 'floor', 100, true);
    text('location', 'location', 255, false);
    text('deviceType', 'device_type', 100, true);
    await withTx(async (conn) => {
      if (b.assignedPlaylistId !== undefined) {
        sets.push('assigned_playlist_id=?');
        vals.push(await assertPlaylistExists(conn, b.assignedPlaylistId));
      }
      // Moving a screen to another classroom is a valid save on its own, so only complain about
      // "nothing to update" when neither the screen row nor the classroom was given.
      if (sets.length === 0 && b.classroom === undefined) throw badRequest('No fields to update.');
      if (sets.length > 0) {
        const [r] = await conn.query(`UPDATE screens SET ${sets.join(', ')} WHERE id=?`, [...vals, id]);
        if (r.affectedRows === 0) throw notFound('Screen not found');
      }
    });
    if (b.classroom !== undefined) await assignScreenClassroom(id, b.classroom, req.user);
    res.json({ success: true, message: 'Screen updated successfully' });
  })
);

router.patch(
  '/:id/assign-playlist',
  canEdit,
  asyncHandler(async (req, res) => {
    await withTx(async (conn) => {
      const playlistId = await assertPlaylistExists(conn, req.body?.assignedPlaylistId);
      const [r] = await conn.query('UPDATE screens SET assigned_playlist_id=? WHERE id=?', [playlistId, req.params.id]);
      if (r.affectedRows === 0) throw notFound('Screen not found');
    });
    res.json({ success: true, message: 'Screen playlist assigned successfully' });
  })
);

router.delete(
  '/:id',
  canEdit,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    await withTx(async (conn) => {
      await conn.query('DELETE FROM screen_group_items WHERE screen_id=?', [id]);
      await conn.query("DELETE FROM campaign_targets WHERE target_type='screen' AND target_id=?", [id]);
      await conn.query('DELETE FROM playback_logs WHERE screen_id=?', [id]);
      // Take the display out of its classroom group first: a leftover row would keep counting a screen
      // that no longer exists ("306 · 1 screen" with nothing in it) and the room's first-display
      // mirror would point at a deleted row, so every later join comes back empty.
      const [rooms] = await conn.query('SELECT DISTINCT classroom_id AS id FROM cast_classroom_screens WHERE screen_id=?', [id]);
      await conn.query('DELETE FROM cast_classroom_screens WHERE screen_id=?', [id]);
      for (const room of rooms) {
        const [next] = await conn.query(
          `SELECT cs.screen_id AS sid FROM cast_classroom_screens cs
             JOIN screens s ON s.id = cs.screen_id AND s.is_active = 1
            WHERE cs.classroom_id = ? ORDER BY s.name LIMIT 1`,
          [room.id]
        );
        await conn.query('UPDATE cast_classrooms SET screen_id=? WHERE id=?', [next.length ? next[0].sid : null, room.id]);
      }
      await conn.query('UPDATE cast_classrooms SET screen_id = NULL WHERE screen_id = ?', [id]);
      const [r] = await conn.query('DELETE FROM screens WHERE id=?', [id]);
      if (r.affectedRows === 0) throw notFound('Screen not found');
    });
    res.json({ success: true, message: 'Screen deleted successfully' });
  })
);

router.patch(
  '/:id/toggle-active',
  canEdit,
  asyncHandler(async (req, res) => {
    // MySQL evaluates SET assignments left-to-right, so `is_active` in the IF()s below is the NEW value.
    const [r] = await pool.query(
      `UPDATE screens SET is_active = NOT is_active,
         connection_status = IF(is_active = 0, 'Offline', connection_status),
         last_seen = IF(is_active = 0, 'Turned Off (Standby)', last_seen)
       WHERE id=?`,
      [req.params.id]
    );
    if (r.affectedRows === 0) throw notFound('Screen not found');
    res.json({ success: true, message: 'Screen active state toggled' });
  })
);

// Queue a remote wake; the TV reports Online itself once it really reconnects.
router.patch(
  '/:id/reconnect',
  canEdit,
  asyncHandler(async (req, res) => {
    const [r] = await pool.query('UPDATE screens SET is_active=1, wake_requested=1, playback_error=NULL WHERE id=?', [
      req.params.id,
    ]);
    if (r.affectedRows === 0) throw notFound('Screen not found');
    res.json({ success: true, message: 'Wake signal queued. Display will show Online once the physical TV connects.' });
  })
);

/**
 * Pair a TV. If `pairingCode` matches a code a TV generated via POST /device/pair/start, that TV is bound to the
 * new screen record and receives its id + device key. Unknown codes fall back to manual registration so admins can
 * still pre-create screens.
 */
router.post(
  '/pair-verify',
  canEdit,
  asyncHandler(async (req, res) => {
    const b = req.body || {};
    const pairingCode = str(b.pairingCode, { field: 'Pairing code', max: 10, required: true }).toUpperCase();

    // Allocating the id, registering the screen and claiming the code all live in one service function
    // now, because the Faculty Portal adopts the very same codes and the two copies had already drifted
    // apart (see adoptPairingCode).
    const { screenId, deviceKey, boundToTv } = await adoptPairingCode({
      pairingCode,
      screenName: str(b.screenName, { max: 255 }),
      building: str(b.building, { max: 100, fallback: 'Unassigned building' }),
      // Neither the floor nor the spot is invented any more: the adopt form asks for a name and a
      // building, so anything else stays blank rather than filing the TV on a floor or in a corridor
      // that was never mentioned.
      floor: str(b.floor, { max: 100, fallback: '' }),
      location: str(b.location, { max: 255, fallback: '' }),
    });
    res.json({
      success: true,
      screenId,
      deviceKey,
      boundToTv,
      message: boundToTv
        ? 'TV paired and activated.'
        : 'Screen registered. Enter this screen id on the TV (no pending pairing code matched).',
    });
  })
);

export default router;
