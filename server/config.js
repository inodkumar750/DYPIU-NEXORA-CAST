import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function intEnv(name, fallback) {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Session signing secret.
 * Priority: CAMPUSCAST_AUTH_SECRET env var -> persisted random secret in server/.auth-secret.
 * There is intentionally NO hard-coded fallback (the old default was public in the repo).
 */
function loadAuthSecret() {
  const fromEnv = (process.env.CAMPUSCAST_AUTH_SECRET || '').trim();
  if (fromEnv.length >= 16) return fromEnv;
  if (fromEnv) {
    console.warn('⚠️  CAMPUSCAST_AUTH_SECRET is shorter than 16 chars — ignoring it.');
  }
  const file = path.join(__dirname, '.auth-secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {
    /* generate below */
  }
  const generated = crypto.randomBytes(48).toString('hex');
  try {
    fs.writeFileSync(file, generated, { mode: 0o600 });
    console.log('🔐 Generated a new random session secret (server/.auth-secret).');
  } catch (err) {
    console.warn('⚠️  Could not persist session secret; sessions reset on restart:', err.message);
  }
  /* Set CAMPUSCAST_AUTH_SECRET in the hosting environment and this branch never runs. It is worth the
     noise: this secret signs the login cookies AND every display's device key (deviceKeyFor), so a
     deploy that renews it logs everyone out and invalidates every TV's key in the same second — each TV
     then shows a fresh pairing code and has to be adopted again. The symptom reads as a broken TV, so
     say in the log that it is a missing setting. See docs/DEPLOY-HOSTINGER.md §11. */
  console.warn(
    '⚠️  CAMPUSCAST_AUTH_SECRET is not set, so this process signed its keys with a random secret that ' +
      'will not survive the next deploy. Add the variable in the deploy screen and restart.'
  );
  return generated;
}

export const config = {
  port: intEnv('PORT', 5000),
  // Second, secure listener (see server/index.js). 0 disables it.
  httpsPort: intEnv('CAMPUSCAST_HTTPS_PORT', 5443),
  isProd: process.env.NODE_ENV === 'production',
  authSecret: loadAuthSecret(),
  sessionHours: intEnv('CAMPUSCAST_SESSION_HOURS', 12),
  timezone: process.env.CAMPUSCAST_TIMEZONE || 'Asia/Kolkata',
  publicUrl: (process.env.CAMPUSCAST_PUBLIC_URL || '').replace(/\/+$/, ''),
  corsOrigins: (process.env.CAMPUSCAST_CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  requireDeviceKey: process.env.CAMPUSCAST_REQUIRE_DEVICE_KEY === '1',
  // Smart Cast: the laptop (10.40.x.x) and the classroom displays (10.120.x.x) are not on the same
  // subnet, so a direct connection cannot be made from private addresses alone — the two machines
  // need their server-reflexive addresses to have anything routable to try. With no STUN configured
  // the direct attempt quietly never confirms, the cast drops to the server route after a few
  // seconds, and the class sees a soft, half-a-second-late picture. So a public STUN server is the
  // default; it costs nothing when a direct path was already possible, and a site behind a filter
  // that blocks it simply falls back to the server route exactly as before.
  // Override through CAMPUSCAST_CAST_STUN_URL; set it to the word "none" on a site whose firewall
  // blocks STUN, so the laptop does not waste time asking a server that will never answer.
  castStunUrl: (() => {
    const raw = (process.env.CAMPUSCAST_CAST_STUN_URL || process.env.CAST_STUN_URL || '').trim();
    if (raw.toLowerCase() === 'none') return '';
    return raw || 'stun:stun.l.google.com:19302';
  })(),
  // A TURN server is only useful where STUN is not enough (both ends behind firewalls that never
  // accept an inbound connection). Point these at your own coturn and the laptop and TV will use it;
  // left unset, nothing changes. This is NOT the server route above — it would be a second copy of
  // the same video through this box, which is what the relay already does better.
  castTurnUrl: (process.env.CAMPUSCAST_CAST_TURN_URL || process.env.CAST_TURN_URL || '').trim(),
  castTurnUser: (process.env.CAMPUSCAST_CAST_TURN_USER || process.env.CAST_TURN_USER || '').trim(),
  castTurnCredential: (process.env.CAMPUSCAST_CAST_TURN_CREDENTIAL || process.env.CAST_TURN_CREDENTIAL || '').trim(),
  /** The ICE list every cast peer connection is built from. One place on purpose: a laptop and a TV
   *  given different lists can never find each other, because neither can guess the other's address. */
  castIceServers() {
    const list = [];
    if (this.castStunUrl) list.push({ urls: this.castStunUrl });
    if (this.castTurnUrl) {
      list.push({
        urls: this.castTurnUrl,
        username: this.castTurnUser || undefined,
        credential: this.castTurnCredential || undefined,
      });
    }
    return list;
  },
  heartbeatOfflineSeconds: intEnv('CAMPUSCAST_HEARTBEAT_OFFLINE_SECONDS', 60),
  // 0 (default) = no size limit: every media file goes to the server disk in full (set the env var to re-cap).
  maxImageMb: intEnv('CAMPUSCAST_MAX_IMAGE_MB', 0),
  maxVideoMb: intEnv('CAMPUSCAST_MAX_VIDEO_MB', 0),
  alertWebhookUrl: (process.env.CAMPUSCAST_ALERT_WEBHOOK_URL || '').trim(),
  // Smart Cast reminders: how long before a lecture the faculty (and the classroom TV) are alerted.
  reminderLeadMinutes: intEnv('CAMPUSCAST_REMINDER_LEAD_MINUTES', 10),
  // A reminder one time only is a reminder nobody hears: the point of the lead time is that the teacher
  // is still walking to the room or still opening the laptop. So the reminder comes again on this
  // cadence until the class is actually being cast — and stops the second a cast session opens.
  // E-mail stays a single message (repeating mail is spam); this drives the push + on-screen nagging.
  reminderRepeatMinutes: intEnv('CAMPUSCAST_REMINDER_REPEAT_MINUTES', 2),
  // E-mail reminders. Nothing is sent until a real SMTP server is configured; the app says so
  // instead of pretending. SMTP_HOST + SMTP_USER + SMTP_PASS are the minimum.
  smtp: {
    host: (process.env.SMTP_HOST || '').trim(),
    port: intEnv('SMTP_PORT', 587),
    secure: ['1', 'true', 'yes'].includes((process.env.SMTP_SECURE || '').toLowerCase()),
    user: (process.env.SMTP_USER || '').trim(),
    pass: process.env.SMTP_PASS || '',
    from: (process.env.SMTP_FROM || process.env.SMTP_USER || '').trim(),
  },
  // Web Push (VAPID). Keys are generated once into server/.vapid.json (or set by env);
  // the library itself is optional — see services/pushCore.js.
  pushSubject: (process.env.VAPID_SUBJECT || 'mailto:smartcast@dypiu.ac.in').trim(),
  // UniSync (college events portal). Set UNISYNC_URL to an empty string to hide events on the TV home screen.
  unisyncUrl: (process.env.UNISYNC_URL ?? 'https://unisync.dypiu.ac.in').trim().replace(/\/+$/, ''),
  bootstrapPassword: process.env.CAMPUSCAST_BOOTSTRAP_PASSWORD || '',
  bootstrapAdminEmail: (process.env.CAMPUSCAST_ADMIN_EMAIL || 'admin@dypiu.ac.in').toLowerCase(),
};
