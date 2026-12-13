import { Router } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import QRCode from 'qrcode';
import { fileURLToPath } from 'url';
import { pool } from '../db.js';
import { config } from '../config.js';
import { deviceAuth } from '../middleware/auth.js';
import { asyncHandler, HttpError, notFound } from '../utils/http.js';
import { pickLiveCampaign, zonedNow } from '../utils/schedule.js';
import { publicBaseUrl, toDeviceUrl } from '../utils/network.js';
import { rateLimitMiddleware } from '../utils/rateLimit.js';
import { pairingStatus, startPairing, startPairingForScreen } from '../services/pairing.js';
import { verifyDeviceKey } from '../utils/auth.js';
import { ackCommands, takePending } from '../services/commands.js';
import { cleanIp } from '../utils/commands.js';
import { getOsConfig, publicOsConfig } from '../services/osConfig.js';
import { listLiveNotices } from '../services/notices.js';
import { getUnisyncEvents } from '../services/unisyncEvents.js';
import { getSettings, listCampaigns, listGroups, listMedia, listPlaylists, listScreens } from '../services/serializers.js';
import { parseCastingReport, zonedNowSql } from '../services/castCore.js';
import { pushReceiverState } from '../services/castSignaling.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const router = Router();

const sha1 = (v) => crypto.createHash('sha1').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex').slice(0, 16);

/* ───────────────────────── OTA ───────────────────────── */

const apkPath = path.join(__dirname, '..', '..', 'public', 'NEXORA-TV.apk');
const otaMetaPath = path.join(__dirname, '..', 'ota.json');
let apkHashCache = { mtimeMs: 0, sha256: '' };

function apkSha256() {
  try {
    const st = fs.statSync(apkPath);
    if (st.mtimeMs !== apkHashCache.mtimeMs) {
      apkHashCache = { mtimeMs: st.mtimeMs, sha256: crypto.createHash('sha256').update(fs.readFileSync(apkPath)).digest('hex') };
    }
    return apkHashCache.sha256;
  } catch {
    return '';
  }
}

function otaMeta() {
  try {
    const m = JSON.parse(fs.readFileSync(otaMetaPath, 'utf8'));
    return { versionCode: Number(m.versionCode) || 1, versionName: String(m.versionName || '1.0.0') };
  } catch {
    return { versionCode: 1, versionName: '1.0.0' };
  }
}

router.get('/app-version', (req, res) => {
  const sha256 = apkSha256();
  res.set('Cache-Control', 'no-store');
  res.json({
    success: true,
    ...otaMeta(),
    apkUrl: sha256 ? `${publicBaseUrl(req)}/NEXORA-TV.apk` : '',
    sha256, // the Android app refuses to install an APK whose hash does not match
    build: tvBuildId(), // the TV pages poll this and reload themselves when a new signage build is deployed
  });
});

/* ── DYPIU OS (webOS) update channel ──
 * `npm run build:webos` rewrites server/ota-webos.json with the version of the IPK it just built.
 * Set "enabled": false in that file to pause rollouts (TVs keep what they have). */
const ipkPath = path.join(__dirname, '..', '..', 'public', 'NEXORA-TV.ipk');
const webosMetaPath = path.join(__dirname, '..', 'ota-webos.json');
let ipkHashCache = { mtimeMs: 0, sha256: '', size: 0 };

function ipkInfo() {
  try {
    const st = fs.statSync(ipkPath);
    if (st.mtimeMs !== ipkHashCache.mtimeMs) {
      ipkHashCache = { mtimeMs: st.mtimeMs, size: st.size, sha256: crypto.createHash('sha256').update(fs.readFileSync(ipkPath)).digest('hex') };
    }
    return ipkHashCache;
  } catch {
    return { sha256: '', size: 0 };
  }
}

function webosMeta() {
  try {
    const m = JSON.parse(fs.readFileSync(webosMetaPath, 'utf8'));
    return { version: String(m.version || ''), enabled: m.enabled !== false };
  } catch {
    return { version: '', enabled: false };
  }
}

const verParts = (v) => String(v || '').split('.').map((n) => parseInt(n, 10) || 0);
function isNewer(a, b) {
  const x = verParts(a), y = verParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

/* ── Build id of the TV pages ──
 * TV players poll this and reload themselves when it changes, so a deployed signage update reaches every TV
 * without a restart. It is a hash of the files that make up the player (cached by modification time). */
let buildIdCache = { key: '', id: '' };
function tvBuildId() {
  const files = [
    path.join(__dirname, '..', '..', 'dist', 'index.html'),
    path.join(__dirname, '..', '..', 'public', 'tv-compat.html'),
  ];
  try {
    const key = files.map((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0)).join('|');
    if (key !== buildIdCache.key) {
      const h = crypto.createHash('sha1');
      for (const f of files) if (fs.existsSync(f)) h.update(fs.readFileSync(f));
      buildIdCache = { key, id: h.digest('hex').slice(0, 12) };
    }
    return buildIdCache.id;
  } catch {
    return '';
  }
}
router.get('/webos-update', (req, res) => {
  const meta = webosMeta();
  const ipk = ipkInfo();
  const current = String(req.query.v || '').slice(0, 20);
  const ready = meta.enabled && meta.version && ipk.sha256;
  res.set('Cache-Control', 'no-cache');
  res.json({
    success: true,
    enabled: meta.enabled,
    version: meta.version,
    updateAvailable: Boolean(ready && current && isNewer(meta.version, current)),
    ipkUrl: ready ? `${publicBaseUrl(req)}/NEXORA-TV.ipk` : '',
    sha256: ipk.sha256,
    size: ipk.size,
  });
});

/* ───────────────────────── Pairing (TV side) ───────────────────────── */

const pairLimiter = rateLimitMiddleware({ windowMs: 60_000, max: 30 });

/**
 * A display that is already registered (it holds a screen id and the device key that came back with
 * the pairing) may ask for a code that belongs to itself. This call puts the display's own id on the
 * code, so it should prove it is that display: without a key, an anonymous code shown on a paired TV
 * would make the next teacher who typed it register a second screen for the same set.
 *
 * A key that no longer verifies is the other case, and in practice the common one. The key is a
 * signature made with the server's secret, so a redeploy that renews that secret (no
 * CAMPUSCAST_AUTH_SECRET set, nothing left of server/.auth-secret) invalidates every display's copy
 * in the same second the update lands. Refusing there is a dead end the TV cannot walk out of by
 * itself: it has no picture, no code, and no way to hand back a key it stopped believing in, so the
 * wall stays blank until someone reinstalls the app. So when the id is a screen we actually run, the
 * code for that screen is issued anyway. The id is the display's own, the code appears only on that
 * one screen, and the pairing still completes only when a teacher types it; and a bound code cannot
 * create the second screen the strict check was written to prevent. The adoption that follows sends
 * the display a key signed with the current secret, which is what heals it for good.
 * CAMPUSCAST_REQUIRE_DEVICE_KEY=1 still demands the key, and an id we do not run is answered with
 * the same anonymous code a never-paired TV gets rather than with news about the screen list.
 */
router.post(
  '/pair/start',
  pairLimiter,
  asyncHandler(async (req, res) => {
    const screenId = String(req.headers['x-screen-id'] || req.body?.screenId || '').trim();
    const deviceKey = String(req.headers['x-device-key'] || req.body?.deviceKey || req.query.key || '').trim();
    if (screenId) {
      const recognised = verifyDeviceKey(screenId, deviceKey);
      if (!recognised) {
        if (config.requireDeviceKey) throw new HttpError(401, 'This display could not be recognised, so no code was issued.');
        console.warn(`[pairing] ${screenId} at ${cleanIp(req.ip)} asked for a code with a key that no longer matches`);
      }
      try {
        res.json({ success: true, ...(await startPairingForScreen({ screenId, ip: cleanIp(req.ip), userAgent: req.headers['user-agent'] })) });
        return;
      } catch (err) {
        // Only a display whose key checked out is told its screen is gone; a stranger guessing ids
        // just gets an anonymous code, the same one a TV that has never paired receives.
        if (recognised || err?.status !== 404) throw err;
      }
    }
    res.json({ success: true, ...(await startPairing(cleanIp(req.ip), req.headers['user-agent'])) });
  })
);

router.get(
  '/pair/status/:code',
  pairLimiter,
  asyncHandler(async (req, res) => {
    res.json({ success: true, ...(await pairingStatus(String(req.params.code).toUpperCase().slice(0, 10))) });
  })
);

/* ───────────────────────── DYPIU OS (home screen settings) ───────────────────────── */

router.get(
  '/os-config',
  asyncHandler(async (req, res) => {
    const platform = req.query.platform === 'android' ? 'android' : 'webos';
    res.json({ success: true, config: publicOsConfig(await getOsConfig(), platform) });
  })
);

/** Campus pictures for the DYPIU OS hero banner: what the live campaigns are showing, newest first (public signage content only). */
let highlightsCache = { at: 0, rows: [] };
router.get(
  '/os-highlights',
  asyncHandler(async (req, res) => {
    if (Date.now() - highlightsCache.at > 60_000) {
      const cols = 'ma.id, ma.title, ma.category, ma.description, ma.type, ma.file_url, ma.thumbnail_url';
      const where = "(ma.type = 'Image' OR ma.thumbnail_url IS NOT NULL) AND COALESCE(ma.thumbnail_url, ma.file_url) IS NOT NULL";
      let [rows] = await pool.query(
        `SELECT DISTINCT ${cols}, ma.created_at FROM media_assets ma
           JOIN playlist_items pi ON pi.media_id = ma.id
           JOIN campaigns c ON c.playlist_id = pi.playlist_id
          WHERE c.status = 'Active' AND ${where} ORDER BY ma.created_at DESC LIMIT 8`
      );
      if (rows.length === 0) [rows] = await pool.query(`SELECT ${cols}, ma.created_at FROM media_assets ma WHERE ${where} ORDER BY ma.created_at DESC LIMIT 8`);
      highlightsCache = { at: Date.now(), rows };
    }
    const base = publicBaseUrl(req);
    res.set('Cache-Control', 'no-cache');
    res.json({
      success: true,
      items: highlightsCache.rows.map((r) => ({
        id: r.id,
        title: r.title,
        category: r.category,
        description: r.description ? String(r.description).slice(0, 160) : '',
        type: r.type,
        imageUrl: toDeviceUrl(r.thumbnail_url || r.file_url, base),
      })),
    });
  })
);

/** UniSync events (live, upcoming, past) for the home screen. */
router.get(
  '/os-events',
  asyncHandler(async (req, res) => {
    const { ok, events } = await getUnisyncEvents();
    res.set('Cache-Control', 'no-cache');
    res.json({ success: true, ok, events });
  })
);

/** The tape: notices that are switched on and inside their time window. */
router.get(
  '/os-notifications',
  asyncHandler(async (req, res) => {
    const rows = await listLiveNotices();
    res.set('Cache-Control', 'no-cache');
    res.json({ success: true, items: rows.map((n) => ({ id: n.id, text: n.message, level: n.level })) });
  })
);

const pinLimiter = rateLimitMiddleware({ windowMs: 60_000, max: 8 });
/** Staff menu on the TV: the PIN is checked here so it never has to be stored on the device. */
router.post(
  '/staff-pin',
  pinLimiter,
  asyncHandler(async (req, res) => {
    const cfg = await getOsConfig();
    const given = String(req.body?.pin || '');
    const ok = given.length === cfg.staffPin.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(cfg.staffPin));
    res.json({ success: true, ok });
  })
);

/* ───────────────────────── Per-screen endpoints ───────────────────────── */

router.get(
  '/:screenId/wake-status',
  deviceAuth,
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT is_active, wake_requested FROM screens WHERE id=?', [req.params.screenId]);
    if (rows.length === 0) throw notFound('Screen not registered');
    res.json({ success: true, isActive: Boolean(rows[0].is_active), wakeRequested: Boolean(rows[0].wake_requested) });
  })
);

/** Decides what a screen must play right now and why. Shared by the manifest and the feed. */
async function resolvePlayback(screen) {
  const now = zonedNow(config.timezone);
  const [campaignRows] = await pool.query(
    `SELECT DISTINCT c.* FROM campaigns c
       JOIN campaign_targets ct ON ct.campaign_id = c.id
       LEFT JOIN screen_group_items sgi ON ct.target_type = 'group' AND sgi.group_id = ct.target_id
      WHERE c.status IN ('Active', 'Scheduled')
        AND c.start_date <= ? AND c.end_date >= ?
        AND ((ct.target_type = 'screen' AND ct.target_id = ?) OR sgi.screen_id = ?)`,
    [now.date, now.date, screen.id, screen.id]
  );
  const live = pickLiveCampaign(campaignRows, now);
  if (live) return { playlistId: live.playlist_id, source: 'campaign', campaign: live, now };
  const [groupRows] = await pool.query(
    `SELECT sg.assigned_playlist_id FROM screen_groups sg
       JOIN screen_group_items sgi ON sgi.group_id = sg.id
      WHERE sgi.screen_id = ? AND sg.assigned_playlist_id IS NOT NULL LIMIT 1`,
    [screen.id]
  );
  if (groupRows[0]) return { playlistId: groupRows[0].assigned_playlist_id, source: 'group', campaign: null, now };
  if (screen.assigned_playlist_id) return { playlistId: screen.assigned_playlist_id, source: 'screen', campaign: null, now };
  return { playlistId: null, source: 'none', campaign: null, now };
}

async function qrFor(screen, now) {
  const [rows] = await pool.query(
    `SELECT DISTINCT c.* FROM campaigns c
       JOIN campaign_targets ct ON ct.campaign_id = c.id
       LEFT JOIN screen_group_items sgi ON ct.target_type = 'group' AND sgi.group_id = ct.target_id
      WHERE c.status IN ('Active', 'Scheduled') AND c.start_date <= ? AND c.end_date >= ?
        AND c.qr_url IS NOT NULL AND c.qr_url != ''
        AND ((ct.target_type = 'screen' AND ct.target_id = ?) OR sgi.screen_id = ?)
      ORDER BY FIELD(c.priority,'Urgent','High','Normal') ASC LIMIT 1`,
    [now.date, now.date, screen.id, screen.id]
  );
  const c = rows[0];
  if (!c?.qr_url) return null;
  try {
    const dataUrl = await QRCode.toDataURL(String(c.qr_url).trim(), { width: 240, margin: 1, color: { dark: '#111827', light: '#FFFFFF' } });
    return { url: String(c.qr_url).trim(), label: (c.qr_label && String(c.qr_label).trim()) || 'Scan QR Code', dataUrl };
  } catch {
    return null;
  }
}

/**
 * Authoritative manifest for a TV. Supports ETag / If-None-Match so unchanged playlists cost a tiny 304.
 */
router.get(
  '/:screenId/manifest',
  deviceAuth,
  asyncHandler(async (req, res) => {
    const { screenId } = req.params;
    const [screens] = await pool.query('SELECT * FROM screens WHERE id=?', [screenId]);
    if (screens.length === 0) throw notFound('Screen not registered');
    const screen = screens[0];

    // A manifest fetch proves the TV is alive (clears the wake flag, refreshes liveness).
    if (screen.is_active) {
      await pool.query("UPDATE screens SET connection_status='Online', last_seen='Just now', last_heartbeat=?, wake_requested=0 WHERE id=?", [
        new Date().toISOString(),
        screenId,
      ]);
    }

    const settingsRow = (await getSettings()) || {};
    const showTvTicker = settingsRow.showTvTicker !== false;
    // Bar overrides edited in the CMS (Notifications → "TV Bar Notification Setting").
    const tvBar = settingsRow.tvBar || null;
    let body;
    if (!screen.is_active) {
      body = { success: true, screenId, isActive: false, showTvTicker, tvBar, standbyMessage: 'Screen in scheduled standby mode', playlist: null };
    } else {
      const play = await resolvePlayback(screen);
      const base = { success: true, screenId, screenName: screen.name, building: screen.building, floor: screen.floor, isActive: true, showTvTicker, tvBar };
      if (!play.playlistId) {
        body = { ...base, source: 'none', playlist: null };
      } else {
        const [pls] = await pool.query('SELECT * FROM playlists WHERE id=?', [play.playlistId]);
        const playlist = pls[0] || { id: play.playlistId, name: 'Default Loop', default_image_duration: 10 };
        const [items] = await pool.query(
          `SELECT pi.id AS item_id, pi.order_index, pi.display_duration_seconds, pi.mute_audio, pi.loop_video,
                  ma.id AS media_id, ma.title, ma.type, ma.duration_seconds, ma.file_url, ma.thumbnail_url
             FROM playlist_items pi JOIN media_assets ma ON pi.media_id = ma.id
            WHERE pi.playlist_id = ? ORDER BY pi.order_index ASC`,
          [play.playlistId]
        );
        const baseUrl = publicBaseUrl(req);
        const slides = items.map((it) => ({
          slideId: it.item_id,
          mediaId: it.media_id,
          title: it.title,
          type: it.type,
          order: it.order_index,
          durationSeconds: it.type === 'Video' ? it.duration_seconds || 30 : it.display_duration_seconds,
          muteAudio: Boolean(it.mute_audio),
          loopVideo: Boolean(it.loop_video),
          downloadUrl: toDeviceUrl(it.file_url || it.thumbnail_url || '', baseUrl),
        }));
        body = {
          ...base,
          source: play.source, // 'campaign' | 'screen' | 'group' — tells admins WHY this is playing
          campaignId: play.campaign?.id || null,
          campaignName: play.campaign?.name || null,
          campaignQr: await qrFor(screen, play.now),
          playlist: { id: playlist.id, name: playlist.name, totalSlides: slides.length, slides },
        };
      }
    }

    const etag = `"${sha1(body)}"`;
    res.set('ETag', etag);
    res.set('Cache-Control', 'no-cache');
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    res.json({ ...body, syncTimestamp: new Date().toISOString(), version: etag.replace(/"/g, '') });
  })
);

/**
 * Lightweight data feed for the browser/kiosk player — replaces the old "poll 6 admin endpoints every 3 s".
 * `?v=<version>` returns {unchanged:true} when nothing relevant changed.
 */
router.get(
  '/:screenId/feed',
  deviceAuth,
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id FROM screens WHERE id=?', [req.params.screenId]);
    if (rows.length === 0) throw notFound('Screen not registered');

    const [screens, playlists, media, campaigns, groups, settings] = await Promise.all([
      listScreens(),
      listPlaylists(),
      listMedia(),
      listCampaigns(),
      listGroups(),
      getSettings(),
    ]);
    // Telemetry that changes every heartbeat must not invalidate the version.
    const stable = screens.map(({ lastSeen, lastHeartbeat, currentMediaId, storageUsedPct, ipAddress, connectionStatus, playbackError, ...rest }) => rest);
    const version = sha1({ stable, playlists, media, campaigns, groups, settings });
    // The client uses this value (rather than its device clock) to calculate
    // group slide boundaries. Return it even for unchanged feeds so clock
    // offset remains fresh on devices with inaccurate system time.
    const serverNowMs = Date.now();
    if (req.query.v === version) return res.json({ success: true, unchanged: true, version, serverNowMs });
    res.json({ success: true, version, serverNowMs, data: { screens, playlists, media, campaigns, groups, settings } });
  })
);

/** Smart Cast: what this display must know about casting (opt-in flag + its own last report). */
router.get(
  '/:screenId/casting-config',
  deviceAuth,
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT casting_enabled, casting_report FROM screens WHERE id=? AND is_active=1', [req.params.screenId]);
    if (rows.length === 0) throw notFound('Screen not registered');
    res.json({
      success: true,
      castingEnabled: Boolean(rows[0].casting_enabled),
      report: parseCastingReport(rows[0].casting_report),
      wsPath: '/ws/cast',
      serverNowMs: Date.now(),
    });
  })
);

/** Smart Cast capability report (HTTP fallback for players that cannot hold a WebSocket). */
router.post(
  '/:screenId/casting-report',
  deviceAuth,
  asyncHandler(async (req, res) => {
    const webrtc = Boolean(req.body?.webrtc);
    const receiver = String(req.body?.receiver || 'browser').slice(0, 30);
    await pool.query('UPDATE screens SET casting_report=? WHERE id=? AND is_active=1', [
      JSON.stringify({ webrtc, receiver, at: zonedNowSql() }),
      req.params.screenId,
    ]);
    res.json({ success: true });
  })
);

/**
 * Smart Cast session progress from a receiver that has no WebSocket (HTTP fallback).
 * Only the display that owns the session may report for it; the presenter is told over
 * the signaling socket when one is open.
 */
router.patch(
  '/:screenId/casting-session/:sessionId',
  deviceAuth,
  asyncHandler(async (req, res) => {
    const allowed = ['Connecting', 'Live', 'Ended', 'Failed'];
    const status = String(req.body?.status || '');
    if (!allowed.includes(status)) throw new HttpError(400, 'status must be Connecting, Live, Ended or Failed');
    const reason = String(req.body?.reason || '').slice(0, 120);
    const { sessionId } = req.params;
    const [done] = await pool.query(
      `UPDATE cast_sessions SET status=?, end_reason=?
       WHERE id=? AND screen_id=? AND status IN ('Waiting','Connecting','Live','Ended','Failed')`,
      [status, reason, sessionId, req.params.screenId]
    );
    if (!done.changedRows) {
      const [rows] = await pool.query('SELECT id FROM cast_sessions WHERE id=? AND screen_id=?', [sessionId, req.params.screenId]);
      if (rows.length === 0) throw notFound('Cast session not found for this display');
    }
    await pushReceiverState(sessionId, status, reason);
    res.json({ success: true });
  })
);

/** Heartbeat from the player. Validated, and unknown screens are rejected instead of silently ignored. */
router.post(
  '/:screenId/heartbeat',
  deviceAuth,
  asyncHandler(async (req, res) => {
    const { screenId } = req.params;
    const b = req.body || {};
    /* The row also carries what the display should say about itself — the room it is filed under and
       which screen in that room it is. Read here rather than in a second query: the heartbeat is the one
       request every player makes every few seconds, and the answer already goes back to it anyway. */
    const [rows] = await pool.query(
      `SELECT id, is_active, current_media_id, name, location, role,
              COALESCE(
                (SELECT c.name FROM cast_classroom_screens cs
                   JOIN cast_classrooms c ON c.id = cs.classroom_id
                  WHERE cs.screen_id = s.id ORDER BY cs.created_at LIMIT 1),
                '') AS classroom
         FROM screens s WHERE s.id=?`,
      [screenId]
    );
    if (rows.length === 0) throw notFound('Screen not registered');

    const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.min(100, Math.max(0, Math.round(Number(v)))) : null);
    const text = (v, max) => (v === undefined || v === null || v === '' ? null : String(v).slice(0, max));
    const mediaId = text(b.currentMediaId, 50);
    const now = new Date().toISOString();
    const active = Boolean(rows[0].is_active);

    await pool.query(
      `UPDATE screens SET
         connection_status = ?, last_seen = ?, last_heartbeat = ?, wake_requested = 0,
         current_media_id = ?, storage_used_pct = COALESCE(?, storage_used_pct),
         player_app_version = COALESCE(?, player_app_version), playback_error = ?, ip_address = COALESCE(?, ip_address)
       WHERE id = ?`,
      [
        active ? 'Online' : 'Offline',
        active ? 'Just now' : 'Turned Off (Standby)',
        now,
        mediaId,
        num(b.storageUsedPct),
        text(b.playerAppVersion, 50),
        text(b.playbackError, 1000),
        cleanIp(req.ip) || text(b.ipAddress, 50),
        screenId,
      ]
    );

    // Proof-of-play: one row each time the visible media changes.
    if (mediaId && mediaId !== rows[0].current_media_id) {
      pool.query('INSERT INTO playback_logs (screen_id, media_id) VALUES (?, ?)', [screenId, mediaId]).catch(() => {});
    }
    await ackCommands(screenId, b.ackCommands);
    const commands = active ? await takePending(screenId) : [];
    const row = rows[0];
    res.json({
      success: true, timestamp: now, ack: 'heartbeat_received', commands,
      /* So a television in the middle of a lecture can read "Classroom 700 · Left TV" on its own corner:
         a campus-wide serial number identifies nothing to the teacher standing under it, and a room that
         holds three screens cannot be pointed at by number alone. It rides the response the player
         already makes every few seconds, so a rename in the room editor shows on the TV shortly after. */
      display: { screenId, name: row.name || '', classroom: row.classroom || '', role: row.role || '', location: row.location || '' },
    });
  })
);

export default router;
