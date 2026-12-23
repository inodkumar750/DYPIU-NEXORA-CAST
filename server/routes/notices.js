import { Router } from 'express';
import { pool } from '../db.js';
import { requireMenu } from '../middleware/auth.js';
import { asyncHandler, badRequest, newId, notFound, oneOf, str } from '../utils/http.js';
import { listNotices, NOTICE_LEVELS, toUtcSql } from '../services/notices.js';

const router = Router();
const canEdit = requireMenu('notifications');

router.get(
  '/',
  canEdit,
  asyncHandler(async (req, res) => {
    res.json({ success: true, data: await listNotices() });
  })
);

function readBody(b) {
  const message = str(b.message, { field: 'Message', max: 500, required: true });
  const level = oneOf(b.level, NOTICE_LEVELS, { field: 'Level', fallback: 'info' });
  const startsAt = toUtcSql(b.startsAt);
  const endsAt = toUtcSql(b.endsAt);
  if (startsAt === undefined || endsAt === undefined) throw badRequest('The start or end time is not a valid date.');
  if (startsAt && endsAt && endsAt < startsAt) throw badRequest('The end time must be after the start time.');
  // Classroom ids this notice is aimed at; empty (or missing) means every classroom.
  const rooms = Array.isArray(b.rooms)
    ? [...new Set(b.rooms.map((r) => String(r).trim()).filter(Boolean))].slice(0, 100)
    : [];
  return { message, level, isActive: b.isActive === false ? 0 : 1, startsAt, endsAt, rooms };
}

router.post(
  '/',
  canEdit,
  asyncHandler(async (req, res) => {
    const n = readBody(req.body || {});
    const id = newId('ntc');
    await pool.query(
      'INSERT INTO tv_notices (id, message, level, is_active, starts_at, ends_at, target_rooms, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [id, n.message, n.level, n.isActive, n.startsAt, n.endsAt, n.rooms.length ? JSON.stringify(n.rooms) : null, String(req.user?.name || '').slice(0, 255)]
    );
    res.json({ success: true, id, message: 'Notification saved' });
  })
);

router.put(
  '/:id',
  canEdit,
  asyncHandler(async (req, res) => {
    const n = readBody(req.body || {});
    const [r] = await pool.query(
      'UPDATE tv_notices SET message=?, level=?, is_active=?, starts_at=?, ends_at=?, target_rooms=? WHERE id=?',
      [n.message, n.level, n.isActive, n.startsAt, n.endsAt, n.rooms.length ? JSON.stringify(n.rooms) : null, String(req.params.id).slice(0, 50)]
    );
    if (r.affectedRows === 0) throw notFound('Notification not found');
    res.json({ success: true, message: 'Notification updated' });
  })
);

router.delete(
  '/:id',
  canEdit,
  asyncHandler(async (req, res) => {
    const [r] = await pool.query('DELETE FROM tv_notices WHERE id=?', [String(req.params.id).slice(0, 50)]);
    if (r.affectedRows === 0) throw notFound('Notification not found');
    res.json({ success: true, message: 'Notification deleted' });
  })
);

export default router;
