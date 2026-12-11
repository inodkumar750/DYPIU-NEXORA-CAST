/**
 * Smart Cast reminder channels, wired to the lecture clock in castCore.js.
 *
 * Each channel is told what happened and decides for itself whether it can deliver anything:
 * nothing here pretends a reminder was sent when the channel is not configured on this server.
 * What a channel could not do is written to the cast log, so the admin can see it afterwards.
 */
import { pool } from '../db.js';
import { config } from '../config.js';
import { castLog, setReminderSenders, subjectLabel } from './castCore.js';
import { cueLectureOnReceiver, clearLectureCue } from './castSignaling.js';
import { sendPush } from './castPush.js';
import { getSettings } from './serializers.js';

/**
 * Every display that answers to this lecture's room. A classroom can hold one projector and two TVs
 * under the same number, and the timetable usually names only one of them, so the cue has to reach
 * the whole group — a class starting notice that lights up one TV of three looks broken. Returns at
 * least the lecture's own screen, even when it is not filed under any classroom.
 */
async function lectureScreens(lecture) {
  const own = lecture.screen_id || lecture.screenId;
  if (!own) return [];
  const [rows] = await pool.query(
    `SELECT DISTINCT cs2.screen_id AS screenId
       FROM cast_classroom_screens cs1
       JOIN cast_classroom_screens cs2 ON cs2.classroom_id = cs1.classroom_id
      WHERE cs1.screen_id = ?`,
    [own]
  ).catch(() => [[]]);
  return rows.length ? rows.map((r) => r.screenId) : [own];
}

/** The classroom displays themselves show the cue — they need nobody's laptop to be open. */
async function sendTvCue(lecture, cue) {
  // Auto-open is the admin's choice, read fresh at the moment the cue goes out: only a "starting
  // now" cue may take the screen over, a "starting soon" heads-up always stays in the corner.
  const settings = (await getSettings().catch(() => null)) || {};
  const cueOut = { ...cue, autoOpen: cue.at === 'now' && Boolean(settings.castAutoOpenTv) };
  const screens = await lectureScreens(lecture);
  let reached = 0;
  for (const screenId of screens) {
    if (cueLectureOnReceiver(screenId, cueOut)) reached += 1;
  }
  await castLog({
    screenId: lecture.screenId,
    facultyUserId: lecture.facultyUserId,
    action: `reminder-tv-${cue.at}`,
    detail: reached
      ? `${cue.subject} ${cue.classLabel} — ${cueOut.autoOpen ? 'full-screen takeover' : 'cue'} shown on ${reached} of ${screens.length} classroom display${screens.length === 1 ? '' : 's'}`
      : `${cue.subject} ${cue.classLabel} — cue stored, display not connected`,
  });
}

async function clearTvCue(lecture) {
  for (const screenId of await lectureScreens(lecture)) clearLectureCue(screenId);
}

/**
 * E-mail reminders need a real SMTP server (SMTP_HOST / SMTP_USER / SMTP_PASS). Until then every
 * lecture records why nothing went out instead of failing silently, and hands its stamp back
 * (`deferred`) so the class is still mailed once the admin fills those four values in.
 */
async function sendEmail(lecture, info) {
  if (!smtpReady()) {
    await castLog({
      facultyUserId: lecture.facultyUserId,
      screenId: lecture.screenId,
      action: 'reminder-email-skipped',
      detail: 'SMTP is not configured on this server (SMTP_HOST / SMTP_USER / SMTP_PASS)',
    });
    return { deferred: true };
  }
  const [rows] = await pool.query('SELECT name, email FROM users WHERE id=? LIMIT 1', [lecture.facultyUserId]);
  const to = rows[0]?.email;
  if (!to) return;
  const { createTransport } = await import('nodemailer');
  const transporter = createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
  });
  const when = lecture.startLabel || 'the scheduled time';
  const named = subjectLabel(lecture.subject, lecture.classLabel);
  const subjectLine = `${info.at === 'now' ? 'Starting now' : `Starting in about ${info.leadMinutes} minutes`}: ${named}`;
  await transporter.sendMail({
    from: config.smtp.from,
    to,
    subject: `Nexora Smart Cast — ${subjectLine}`,
    text:
      `Hello ${rows[0].name || ''},\n\n` +
      `Your class "${named}" is ${info.at === 'now' ? 'starting now' : `due to start around ${when}`}.\n` +
      `Open the Nexora Faculty Portal to cast your screen to the classroom display.\n`,
  });
  await castLog({ facultyUserId: lecture.facultyUserId, screenId: lecture.screenId, action: 'reminder-email', detail: `sent to ${to}` });
}

export function smtpReady() {
  return Boolean(config.smtp.host && config.smtp.user && config.smtp.pass && config.smtp.from);
}

export function registerCastReminderChannels() {
  setReminderSenders({ cue: sendTvCue, clearCue: clearTvCue, email: sendEmail, push: sendPush });
}
