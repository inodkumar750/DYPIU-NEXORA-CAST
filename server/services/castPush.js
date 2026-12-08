/**
 * Real Web Push for the Faculty Portal — the channel that can reach a laptop whose browser is
 * closed, because the message goes through the push service the browser registered with, not
 * through a tab.
 *
 * Two honest limits, both stated in the portal UI as well:
 *  - The browser only accepts push on a secure origin, so the faculty installs from
 *    http://localhost:5000 (or https), not from a plain http://192.168.x.x address.
 *  - The laptop must be on and connected when the push service delivers. Nothing can notify a
 *    machine that is switched off; that is what the classroom display cue is for.
 *
 * VAPID keys come from the environment when present, otherwise the server generates its own key
 * pair once and keeps it in server/.vapid.json (that file is this server's identity — if it is
 * deleted, every browser subscription has to be renewed).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { pool } from '../db.js';
import { config } from '../config.js';
import { castLog } from './castCore.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KEY_FILE = path.join(HERE, '..', '.vapid.json');

let identity = null;
let load = null; // one in-flight attempt, so the 30s clock never races itself

/** web-push is a CommonJS module whose exports are one ready-made client, not a default export. */
function webPushClient() {
  const client = createRequire(import.meta.url)('web-push');
  if (typeof client?.generateVAPIDKeys !== 'function' || typeof client?.sendNotification !== 'function') {
    throw new Error('the web-push package on this server is not usable');
  }
  return client;
}

async function loadIdentity() {
  if (identity) return identity;
  if (!load) {
    load = (async () => {
      let webpush;
      try {
        webpush = webPushClient();
      } catch {
        throw new Error('the web-push package is not installed on this server');
      }
      const subject = config.pushSubject || `mailto:${config.smtp?.from || 'nexora@localhost'}`;

      if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
        identity = {
          publicKey: process.env.VAPID_PUBLIC_KEY,
          privateKey: process.env.VAPID_PRIVATE_KEY,
          subject,
          webpush,
        };
      } else {
        try {
          if (fs.existsSync(KEY_FILE)) {
            const saved = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
            if (saved.publicKey && saved.privateKey) identity = { ...saved, subject, webpush };
          }
        } catch {
          /* unreadable file: generate a fresh pair below */
        }
      }

      if (!identity) {
        const generated = webpush.generateVAPIDKeys();
        const pair = { publicKey: generated.publicKey, privateKey: generated.privateKey };
        try {
          fs.writeFileSync(KEY_FILE, `${JSON.stringify(pair, null, 2)}\n`);
        } catch {
          throw new Error('the server could not store its push keys (server/.vapid.json is not writable)');
        }
        identity = { ...pair, subject, webpush };
      }

      // Every send has to sign a VAPID token; the client holds these details for that.
      webpush.setVapidDetails(identity.subject, identity.publicKey, identity.privateKey);
      return identity;
    })().catch((err) => {
      load = null; // allow a later attempt after a transient failure
      throw err;
    });
  }
  return load;
}

/** What the portal is allowed to know: the public key, or the reason push is not available. */
export async function pushIdentity() {
  try {
    const id = await loadIdentity();
    return { publicKey: id.publicKey, reason: null };
  } catch (err) {
    return { publicKey: null, reason: err?.message || 'push notifications are not available on this server' };
  }
}

/** Store (or refresh) one browser subscription for the signed-in faculty member. */
export async function savePushSubscription(user, body) {
  const endpoint = String(body?.endpoint || '').slice(0, 500);
  const p256dh = String(body?.keys?.p256dh || '').slice(0, 255);
  const auth = String(body?.keys?.auth || '').slice(0, 255);
  if (!endpoint || !p256dh || !auth) {
    const error = new Error('an incomplete push subscription was sent');
    error.status = 400;
    throw error;
  }
  await pool.query(
    `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE user_id=VALUES(user_id), p256dh=VALUES(p256dh), auth=VALUES(auth),
                             user_agent=VALUES(user_agent), fails=0`,
    [
      `push-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      user.id,
      endpoint,
      p256dh,
      auth,
      String(body?.userAgent || '').slice(0, 160),
    ]
  );
  return true;
}

export async function forgetPushSubscription(endpoint) {
  await pool.query('DELETE FROM push_subscriptions WHERE endpoint=?', [String(endpoint || '').slice(0, 500)]);
  return true;
}

/** Drop subscriptions the push service has already abandoned (their laptop is gone for good). */
async function retire(row, reason) {
  await pool.query('DELETE FROM push_subscriptions WHERE id=?', [row.id]);
  await castLog({
    facultyUserId: row.user_id,
    action: 'push-subscription-dropped',
    detail: `${reason} — this browser has to switch reminders on again`,
  });
}

/**
 * Send one payload to every browser armed for one account, retiring the subscriptions the push
 * service has abandoned. Shared by the lecture clock and by the portal's test reminder, so there
 * is only ever one delivery path to get wrong.
 */
async function deliver(userId, payload, { ttl = 900, topic } = {}) {
  const id = await loadIdentity(); // throws with a plain-language reason when push is not set up
  const [subs] = await pool.query(
    'SELECT id, user_id, endpoint, p256dh, auth, fails FROM push_subscriptions WHERE user_id=?',
    [userId]
  );
  let sent = 0;
  const failures = [];
  for (const sub of subs) {
    try {
      await id.webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        payload,
        { TTL: ttl, topic }
      );
      sent += 1;
    } catch (err) {
      const status = err?.statusCode || err?.status;
      if (status === 404 || status === 410) {
        await retire(sub, 'the browser unsubscribed from push').catch(() => undefined);
        failures.push('1 device gone');
        continue;
      }
      const fails = Number(sub.fails || 0) + 1;
      if (fails >= 5) {
        await retire(sub, 'push failed five times in a row').catch(() => undefined);
      } else {
        await pool.query('UPDATE push_subscriptions SET fails=? WHERE id=?', [fails, sub.id]).catch(() => undefined);
      }
      failures.push(status ? `HTTP ${status}` : (err?.message || 'delivery failed'));
    }
  }
  return { total: subs.length, sent, failures };
}

/**
 * The push channel of the lecture clock. One row in `lectures` can be worth several devices,
 * so this reports how many were actually reached and why the rest were not.
 */
export async function sendPush(lecture, info) {
  try {
    await loadIdentity(); // the reason below is what the portal shows, so keep it plain-language
  } catch (err) {
    await castLog({
      facultyUserId: lecture.facultyUserId,
      screenId: lecture.screenId,
      action: 'reminder-push-skipped',
      detail: err?.message || 'push notifications are not configured on this server',
    });
    // The server itself cannot do push yet (no web-push package, no VAPID keys). Hand the stamp
    // back so this class is still notified after push is switched on, instead of being burned now.
    return { deferred: true };
  }

  const [subs] = await pool.query(
    'SELECT id, user_id, endpoint, p256dh, auth, fails FROM push_subscriptions WHERE user_id=?',
    [lecture.facultyUserId]
  );
  if (!subs.length) {
    await castLog({
      facultyUserId: lecture.facultyUserId,
      screenId: lecture.screenId,
      action: 'reminder-push-skipped',
      detail: 'no browser has push enabled for this faculty account (Faculty Portal → Reminders)',
    });
    // Given once more: a faculty who arms reminders a minute before class still gets this one.
    return { deferred: true };
  }

  const when = lecture.startLabel || 'the scheduled time';
  /* The first reminder says when the class starts. The ones after it say something the teacher can act
     on: the class has begun and the room is still on normal content. Same tag each time, so Windows
     replaces the earlier reminder instead of stacking a row of them, and the portal closes this tag the
     moment the cast is live — the nag disappears by itself once the teacher does the job. */
  const late = info?.at === 'now';
  const minsLate = Math.max(1, Math.round(Number(info?.sinceStartSec || 0) / 60));
  const headline = !late ? `starting in about ${info?.leadMinutes ?? 10} minutes` : 'not on the display yet';
  const payload = JSON.stringify({
    title: `${late && info?.again ? 'Not casting yet' : `Class ${headline}`}: ${lecture.subject} ${lecture.classLabel || ''}`.trim(),
    body: late && info?.again
      ? `Your class started about ${minsLate} minute(s) ago and the display still shows normal content. Open the Faculty Portal and press START CASTING — these reminders stop as soon as the cast starts.`
      : `Scheduled ${when}. Open the Faculty Portal to cast to the classroom display.`,
    tag: `lecture-${lecture.id}`,
    lectureId: lecture.id,
    url: '/?portal=1',
    sticky: Boolean(late),
  });
  const ttl = Math.max(60, Math.min(3600, Number(lecture.secsToStart) > 0 ? Number(lecture.secsToStart) + 600 : 900));

  let result;
  try {
    result = await deliver(lecture.facultyUserId, payload, { ttl, topic: `lecture-${lecture.id}` });
  } catch (err) {
    result = { total: subs.length, sent: 0, failures: [err?.message || 'push is not configured'] };
  }

  await castLog({
    facultyUserId: lecture.facultyUserId,
    screenId: lecture.screenId,
    action: result.sent ? 'reminder-push' : 'reminder-push-failed',
    detail: result.sent
      ? `delivered to ${result.sent} of ${result.total} device(s)`
      : `no device reached (${result.failures.slice(0, 2).join(', ') || 'push service refused'})`,
  });
}

/**
 * One reminder the faculty can ask for themselves, to prove this browser is really armed before
 * a class depends on it. Goes through the same delivery path as a lecture reminder.
 */
export async function sendTestPush(user) {
  const payload = JSON.stringify({
    title: 'Nexora reminders are working',
    body: 'This browser will get class reminders even when Chrome is closed.',
    tag: 'nexora-push-test',
    url: '/?portal=1',
  });
  const result = await deliver(user.id, payload, { ttl: 120, topic: 'nexora-push-test' });
  await castLog({
    facultyUserId: user.id,
    action: result.sent ? 'reminder-push-test' : 'reminder-push-test-failed',
    detail: result.sent
      ? `test reminder delivered to ${result.sent} of ${result.total} device(s)`
      : `no device reached (${result.failures.slice(0, 2).join(', ') || 'this browser is not armed for reminders'})`,
  });
  return result;
}
