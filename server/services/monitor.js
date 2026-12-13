import { pool } from '../db.js';
import { config } from '../config.js';
import { deriveConnection } from '../utils/heartbeat.js';
import { zonedNow } from '../utils/schedule.js';
import { getSettings } from './serializers.js';
import { logActivity } from './audit.js';
import { tickLectures, tidyCastSessions } from './castCore.js';
import { healRoomDisplays } from './castClassrooms.js';
import { sessionAlive, stopCastOnReceiver } from './castSignaling.js';
import { registerCastReminderChannels } from './castNotify.js';

const offlineSince = new Map(); // screenId -> ms when first seen offline
const alerted = new Set(); // screenIds already alerted
const staleSweeps = new Map(); // screenId -> consecutive sweeps that found the heartbeat stale
/** How many sweeps in a row must agree that a screen is silent before the wall says Offline. */
const OFFLINE_CONFIRM = 2;

async function sendAlert(text) {
  console.warn(`🚨 ${text}`);
  if (!config.alertWebhookUrl) return;
  try {
    await fetch(config.alertWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }), // Slack / Teams / Discord-compatible "text" payload
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    console.warn('Alert webhook failed:', err.message);
  }
}

/** Persists connection state (only rows that changed) and raises offline / recovery alerts. */
export async function sweepScreens() {
  const [rows] = await pool.query('SELECT id, name, is_active, last_heartbeat, connection_status, last_seen FROM screens');
  const settings = (await getSettings()) || {};
  const notifyMs = Math.max(1, Number(settings.notifyOfflineMinutes) || 10) * 60_000;
  const nowMs = Date.now();

  for (const r of rows) {
    const live = deriveConnection(r, nowMs);
    /* One late heartbeat is not a dead screen. A TV in the middle of a cast decodes video as fast as it
       can and its heartbeat can arrive a second or two after the deadline; the old code switched the
       dashboard to Offline on that single late reading and back to Online on the next one, which is the
       flicker the desktop app showed while a class was running. A screen has to look silent on two
       sweeps in a row (30 seconds) before the wall is allowed to say Offline. */
    let connectionStatus = live.connectionStatus;
    if (live.connectionStatus === 'Offline' && r.connection_status !== 'Offline') {
      const seen = (staleSweeps.get(r.id) || 0) + 1;
      if (seen < OFFLINE_CONFIRM) {
        staleSweeps.set(r.id, seen);
        connectionStatus = r.connection_status;
      } else {
        staleSweeps.delete(r.id);
      }
    } else {
      staleSweeps.delete(r.id);
    }
    if (r.connection_status !== connectionStatus || r.last_seen !== live.lastSeen) {
      await pool.query('UPDATE screens SET connection_status=?, last_seen=? WHERE id=?', [connectionStatus, live.lastSeen, r.id]);
    }
    const expectedOnline = Boolean(r.is_active);
    if (expectedOnline && connectionStatus === 'Offline') {
      if (!offlineSince.has(r.id)) offlineSince.set(r.id, nowMs);
      if (nowMs - offlineSince.get(r.id) >= notifyMs && !alerted.has(r.id) && settings.emailAlertsEnabled !== false) {
        alerted.add(r.id);
        const msg = `Screen "${r.name}" (${r.id}) has been offline for more than ${Math.round(notifyMs / 60000)} minutes.`;
        await logActivity('alert', 'Screen offline', msg);
        await sendAlert(msg);
      }
    } else {
      if (alerted.has(r.id)) {
        const msg = `Screen "${r.name}" (${r.id}) is back online.`;
        await logActivity('alert', 'Screen recovered', msg);
        await sendAlert(msg);
      }
      offlineSince.delete(r.id);
      alerted.delete(r.id);
    }
  }
}

/** Marks expired campaigns Completed and promotes Scheduled campaigns that have started to Active. */
export async function refreshCampaignStatuses() {
  const today = zonedNow(config.timezone).date;
  await pool.query("UPDATE campaigns SET status='Completed' WHERE status IN ('Active','Scheduled') AND end_date < ?", [today]);
  await pool.query("UPDATE campaigns SET status='Active' WHERE status='Scheduled' AND start_date <= ? AND end_date >= ?", [today, today]);
}

export async function pruneOldData() {
  await pool.query('DELETE FROM playback_logs WHERE started_at < DATE_SUB(NOW(), INTERVAL 180 DAY)');
  await pool.query('DELETE FROM activity_events WHERE created_at < DATE_SUB(NOW(), INTERVAL 365 DAY)');
  await pool.query('DELETE FROM pairing_requests WHERE expires_at < NOW()');
  await pool.query('DELETE FROM device_commands WHERE created_at < DATE_SUB(NOW(), INTERVAL 14 DAY)');
}

export function startBackgroundJobs() {
  const safe = (name, fn) => () => fn().catch((err) => console.warn(`[${name}]`, err.message));
  registerCastReminderChannels();
  const timers = [
    setInterval(safe('sweepScreens', sweepScreens), 15_000),
    setInterval(safe('campaignStatus', refreshCampaignStatuses), 60_000),
    setInterval(safe('prune', pruneOldData), 6 * 3600_000),
    setInterval(safe('lectures', tickLectures), 30_000),
    setInterval(
      safe('castSessions', () =>
        tidyCastSessions(sessionAlive, (r) => stopCastOnReceiver(r.screen_id, r.id, 'connection lost'))
      ),
      45_000
    ),
  ];
  timers.forEach((t) => t.unref?.());
  /* One classroom whose filed displays have never reported in, plus exactly one display that answers
     the server and belongs to no room, is the mix-up the screen list shows as
     "700 Projector · Offline · Last Seen: Never" next to "DYPIU-TV-9201 · Online". Checked a minute
     after start (the displays need a few seconds to reconnect) and every ten minutes after that, so a
     room repairs itself while the teacher is still walking to it. The repair refuses to guess when
     there is more than one room short a display or more than one display loose, so a television is
     never filed in a room it is not standing in. */
  const healDisplays = async () => {
    const healed = await healRoomDisplays();
    if (healed.length) console.log(`📺 Filed ${healed.map((h) => `${h.classroom} → "${h.name}"`).join(', ')} — that display is the one that actually reports in.`);
  };
  setTimeout(safe('healDisplays', healDisplays), 90_000).unref?.();
  const healTimer = setInterval(safe('healDisplays', healDisplays), 10 * 60_000);
  healTimer.unref?.();
  timers.push(healTimer);
  safe('campaignStatus', refreshCampaignStatuses)();
  safe('sweepScreens', sweepScreens)();
  safe('lectures', tickLectures)();
  return () => timers.forEach(clearInterval);
}
