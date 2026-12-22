import { Router } from 'express';
import { pool } from '../db.js';
import { requireMenu } from '../middleware/auth.js';
import { asyncHandler } from '../utils/http.js';
import { buildCommand, normalizeTargets, PLAYER_COMMANDS } from '../utils/commands.js';
import { enqueueCommand, recentCommands, recordDone } from '../services/commands.js';
import { logActivity } from '../services/audit.js';
import { getOsConfig, saveOsConfig } from '../services/osConfig.js';

const router = Router();
const canControl = requireMenu('control');

/** Command history (newest first). */
router.get(
  '/commands',
  canControl,
  asyncHandler(async (req, res) => {
    res.json({ success: true, data: await recentCommands(60) });
  })
);

/**
 * Send one command to many screens.
 * Body: { screenIds: string[], command, text?, durationSec?, style? }
 * Player commands are queued and delivered through each screen's next heartbeat (≤ 10 s).
 * `standby` / `resume` are applied immediately by the server.
 */
router.post(
  '/commands',
  canControl,
  asyncHandler(async (req, res) => {
    const screenIds = normalizeTargets(req.body?.screenIds);
    const { command, payload, ttlSec } = buildCommand(req.body);
    const actor = req.user?.name || 'admin';
    let queued = 0;
    let unknown = [];

    let online = 0;
    let offline = 0;

    if (PLAYER_COMMANDS.includes(command)) {
      ({ queued, unknown } = await enqueueCommand({ screenIds, command, payload, ttlSec, actor }));
      /* Tell the operator the truth: a command to a screen that is Offline sits in the queue for
         ttlSec and then expires unseen. Saying only "sent to 16 screens" while every TV sits on the
         waiting slate is how this page earned its reputation for "not working". */
      const [states] = await pool.query('SELECT connection_status FROM screens WHERE id IN (?)', [screenIds]);
      online = states.filter((r) => r.connection_status === 'Online').length;
      offline = queued - online;
    } else {
      const [known] = await pool.query('SELECT id FROM screens WHERE id IN (?)', [screenIds]);
      const ids = known.map((r) => r.id);
      unknown = screenIds.filter((id) => !ids.includes(id));
      if (ids.length > 0) {
        if (command === 'standby') {
          await pool.query(
            "UPDATE screens SET is_active=0, connection_status='Offline', last_seen='Turned Off (Standby)' WHERE id IN (?)",
            [ids]
          );
        } else {
          await pool.query('UPDATE screens SET is_active=1, wake_requested=1, playback_error=NULL WHERE id IN (?)', [ids]);
        }
        await recordDone({ screenIds: ids, command, actor });
      }
      queued = ids.length;
    }

    await logActivity('control', `Remote command: ${command}`, `${queued} screen(s)${payload?.text ? ` – "${payload.text}"` : ''}`, actor);
    const label = command.replace('_', ' ');
    let message;
    if (queued === 0) {
      message = 'No matching screens.';
    } else if (!PLAYER_COMMANDS.includes(command)) {
      message = `${label} applied to ${queued} screen${queued === 1 ? '' : 's'}.`;
    } else if (offline === 0) {
      message = `${label} sent to ${queued} screen${queued === 1 ? '' : 's'} — they react within about 10 seconds.`;
    } else if (online === 0) {
      message = `All ${queued} selected screen${queued === 1 ? ' is' : 's are'} Offline, so nothing can receive it right now. It stays queued for ${Math.round((ttlSec || 600) / 60)} min in case a screen reconnects — a screen that is always Offline here is not running the signage player with its Screen ID set.`;
    } else {
      message = `${label} sent to ${online} online screen${online === 1 ? '' : 's'}; queued for ${offline} offline screen${offline === 1 ? '' : 's'} (they receive it only if they reconnect within ${Math.round((ttlSec || 600) / 60)} min).`;
    }
    res.json({ success: true, queued, unknown, online, offline, message });
  })
);

/** DYPIU OS settings (apps on the TV home screen, idle timings, staff PIN). */
router.get(
  '/os-config',
  canControl,
  asyncHandler(async (req, res) => {
    res.json({ success: true, data: await getOsConfig() });
  })
);

router.put(
  '/os-config',
  canControl,
  asyncHandler(async (req, res) => {
    const data = await saveOsConfig(req.body || {});
    await logActivity('control', 'DYPIU OS settings updated', '', req.user?.name || 'admin');
    res.json({ success: true, data });
  })
);

export default router;
