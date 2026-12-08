/**
 * Smart Cast signaling over WebSocket on the existing HTTP server (same port, path /ws/cast).
 * Faculty connects with the CMS session token; the TV receiver connects with screen id + device key.
 * WebRTC media never passes through here — only offer/answer/ICE JSON and small state messages.
 */
import { WebSocketServer } from 'ws';
import { pool } from '../db.js';
import { config } from '../config.js';
import { verifySessionToken, verifyDeviceKey } from '../utils/auth.js';
import { castLog, zonedNowSql } from './castCore.js';

const facultySockets = new Map(); // userId -> Set<ws>
const receiverSockets = new Map(); // screenId -> ws
const sessionMembers = new Map(); // sessionId -> { screenId, facultyUserId, lastActivity }
const sessionTails = new Map(); // sessionId -> buffered signals (receiver may join a moment later)
const pendingCues = new Map(); // screenId -> { cue, until } so a display that reconnects mid-cue still sees it
const CUE_KEPT_MS = 20 * 60_000;

function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

/** One heartbeat pass over a socket: second silence in a row means the machine is gone. */
function probeSocket(ws) {
  if (!ws || ws.readyState !== 1) return;
  if (ws.__castPong === false) {
    try { ws.terminate(); } catch { /* already gone */ }
    return;
  }
  ws.__castPong = false;
  try { ws.ping(); } catch { /* the close event handles it */ }
}

/** Same rule as GET /casting/ice: LAN-only unless the admin sets CAST_STUN_URL. */
function iceServers() {
  return config.castStunUrl ? [{ urls: config.castStunUrl }] : [];
}

export function receiverPresence(screenId) {
  const ws = receiverSockets.get(String(screenId));
  return Boolean(ws && ws.readyState === 1);
}

export function facultyPresence(userId) {
  const set = facultySockets.get(String(userId));
  if (!set) return false;
  for (const ws of set) if (ws.readyState === 1) return true;
  return false;
}

/**
 * How long one side may be off the socket before the session is called lost. It matches the length of
 * the presenter's own recovery run (src/cast/facultyCast.ts), on purpose: while that laptop is still
 * re-offering the screen, the server must not be the thing that ends the lecture by telling the TV to
 * go back to signage. A Wi-Fi restart, a TV reboot or a server restart all fit inside it, and an
 * abandoned cast still frees the classroom screen on its own afterwards.
 */
const SESSION_GRACE_MS = 10 * 60_000;

/**
 * Is this cast still going? A Live lecture sends nothing at all over this socket (the media goes
 * laptop → TV directly), so "we have not seen a message from it recently" is not evidence of a dead
 * cast — it used to kill working lectures about a minute after they started and left the room in
 * front of normal signage. What actually says a cast is alive is that both members still hold a
 * connection to this server, so that is what is checked, with a grace window while one side drops.
 * A lecture is ended by the faculty pressing STOP, not by the clock.
 */
export async function sessionAlive(sessionId) {
  const m = await resolveSession(sessionId); // also picks up sessions opened before a server restart
  if (!m) return false; // no such row: let the tidy job clean it up
  if (receiverPresence(m.screenId) && facultyPresence(m.facultyUserId)) {
    m.lastActivity = Date.now();
    m.gapSince = 0;
    return true;
  }
  if (!m.gapSince) m.gapSince = Date.now();
  return Date.now() - m.gapSince < SESSION_GRACE_MS;
}

export function startCastToReceiver(screenId, session) {
  const ws = receiverSockets.get(String(screenId));
  sessionMembers.set(session.id, {
    screenId: String(screenId),
    facultyUserId: String(session.facultyUserId),
    lastActivity: Date.now(),
    gapSince: 0,
  });
  send(ws, { t: 'cast:start', session, iceServers: iceServers() });
  return Boolean(ws && ws.readyState === 1);
}

export function stopCastOnReceiver(screenId, sessionId, reason) {
  send(receiverSockets.get(String(screenId)), { t: 'cast:stop', sessionId, reason });
  notifyFaculty(sessionId, { t: 'session-state', sessionId, status: 'Ended', reason });
  sessionMembers.delete(String(sessionId));
  sessionTails.delete(String(sessionId));
}

/**
 * A lecture cue is not a cast: the display keeps playing its normal signage and shows a small
 * card ("Lecture starting soon — faculty, subject, room"), so the room knows even when nobody
 * has the Faculty Portal open. Nothing to accept, nothing blocks playback.
 */
export function cueLectureOnReceiver(screenId, cue) {
  const key = String(screenId);
  pendingCues.set(key, { cue, until: Date.now() + CUE_KEPT_MS });
  const ws = receiverSockets.get(key);
  send(ws, { t: 'lecture-cue', ...cue });
  return Boolean(ws && ws.readyState === 1);
}

/** Clears a cue early (lecture cancelled, or the cast actually started). */
export function clearLectureCue(screenId) {
  const key = String(screenId);
  pendingCues.delete(key);
  send(receiverSockets.get(key), { t: 'lecture-cue', at: 'none' });
}

function replayPendingCue(screenId) {
  const held = pendingCues.get(String(screenId));
  if (!held) return;
  if (held.until < Date.now()) { pendingCues.delete(String(screenId)); return; }
  send(receiverSockets.get(String(screenId)), { t: 'lecture-cue', ...held.cue });
}

/**
 * For a receiver that cannot hold a WebSocket: the same state arrives over HTTP
 * (device route) and still has to reach the presenter's socket.
 */
export async function pushReceiverState(sessionId, status, reason = '') {
  await resolveSession(sessionId); // a session created before a restart is not in the map yet
  notifyFaculty(sessionId, { t: 'session-state', sessionId, status, reason });
  if (status === 'Ended' || status === 'Failed') {
    sessionMembers.delete(String(sessionId));
    sessionTails.delete(String(sessionId));
  }
}

function notifyFaculty(sessionId, msg) {
  const m = sessionMembers.get(String(sessionId));
  if (!m) return;
  const set = facultySockets.get(m.facultyUserId);
  if (set) for (const ws of set) send(ws, msg);
}

async function resolveSession(sessionId) {
  const key = String(sessionId || '');
  if (sessionMembers.has(key)) return sessionMembers.get(key);
  const [rows] = await pool.query(
    'SELECT id, screen_id, faculty_user_id FROM cast_sessions WHERE id=? LIMIT 1',
    [key]
  );
  if (!rows.length) return null;
  const m = { screenId: String(rows[0].screen_id), facultyUserId: String(rows[0].faculty_user_id), lastActivity: Date.now(), gapSince: 0 };
  sessionMembers.set(key, m);
  return m;
}

async function applyReceiverState(ws, msg) {
  const m = await resolveSession(msg.sessionId);
  if (!m || !ws.__castScreen || m.screenId !== ws.__castScreen) return;
  const allowed = ['Connecting', 'Live', 'Ended', 'Failed'];
  const status = allowed.includes(msg.status) ? msg.status : null;
  if (!status) return;
  await pool.query(
    'UPDATE cast_sessions SET status=?, end_reason=? WHERE id=? AND status IN (?,?,?,?,?)',
    [status, String(msg.reason || '').slice(0, 120), msg.sessionId, 'Waiting', 'Connecting', 'Live', 'Ended', 'Failed']
  );
  if (status === 'Ended' || status === 'Failed') {
    sessionMembers.delete(String(msg.sessionId));
    sessionTails.delete(String(msg.sessionId));
  }
  notifyFaculty(msg.sessionId, { t: 'session-state', sessionId: msg.sessionId, status, reason: msg.reason || '' });
}

async function relaySignal(ws, msg) {
  const m = await resolveSession(msg.sessionId);
  if (!m) return;
  m.lastActivity = Date.now();
  const isFaculty = ws.__castRole === 'faculty' && ws.__castUser === m.facultyUserId;
  const isReceiver = ws.__castRole === 'receiver' && ws.__castScreen === m.screenId;
  if (!isFaculty && !isReceiver) return; // never relay into a session you are not part of
  const data = { t: 'signal', sessionId: msg.sessionId, data: msg.data };
  if (isFaculty) {
    const rws = receiverSockets.get(m.screenId);
    if (rws && rws.readyState === 1) send(rws, data);
    else {
      const tail = sessionTails.get(String(msg.sessionId)) || [];
      if (tail.length < 40) { tail.push(data); sessionTails.set(String(msg.sessionId), tail); }
    }
  } else {
    send(facultySocketFor(m.facultyUserId, msg), data);
  }
}

function facultySocketFor(userId, msg) {
  const set = facultySockets.get(String(userId));
  if (!set) return null;
  for (const ws of set) {
    if (ws.readyState === 1 && ws.__castSessions && ws.__castSessions.has(String(msg.sessionId))) return ws;
  }
  return null;
}

async function authConnection(ws, url) {
  const token = url.searchParams.get('token') || '';
  const screen = url.searchParams.get('screen') || '';
  const key = url.searchParams.get('key') || '';
  if (token) {
    const payload = verifySessionToken(token);
    if (!payload?.userId) { send(ws, { t: 'reject' }); return ws.close(); }
    ws.__castRole = 'faculty';
    ws.__castUser = String(payload.userId);
    let set = facultySockets.get(ws.__castUser);
    if (!set) { set = new Set(); facultySockets.set(ws.__castUser, set); }
    set.add(ws);
    send(ws, { t: 'hello', role: 'faculty' });
  } else if (screen) {
    if (config.requireDeviceKey && !verifyDeviceKey(screen, key)) { send(ws, { t: 'reject' }); return ws.close(); }
    const [rows] = await pool.query('SELECT id FROM screens WHERE id=? AND is_active=1 LIMIT 1', [String(screen)]);
    if (!rows.length) { send(ws, { t: 'reject' }); return ws.close(); }
    ws.__castRole = 'receiver';
    ws.__castScreen = String(screen);
    receiverSockets.set(ws.__castScreen, ws);
    send(ws, { t: 'hello', role: 'receiver' });
    // A receiver coming back mid-session gets the pending session replayed.
    const [live] = await pool.query(
      "SELECT id, faculty_user_id, lecture_id, status FROM cast_sessions WHERE screen_id=? AND status IN ('Waiting','Connecting','Live') ORDER BY started_at DESC LIMIT 1",
      [ws.__castScreen]
    );
    if (live[0]) send(ws, { t: 'cast:start', iceServers: iceServers(), session: { id: live[0].id, sessionId: live[0].id, facultyUserId: live[0].faculty_user_id, lectureId: live[0].lecture_id } });
    else replayPendingCue(ws.__castScreen);
  } else {
    send(ws, { t: 'reject' });
    ws.close();
    return;
  }

  ws.__castSessions = new Set();
  // Set by the WebSocket heartbeat below: a socket that stops answering pings is dropped, so
  // "this socket is open" can be trusted as "this machine is still here".
  ws.__castPong = true;
  ws.on('pong', () => { ws.__castPong = true; });
  ws.on('message', async (buf) => {
    let msg;
    try { msg = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'ping') return send(ws, { t: 'pong' });
    if (msg.t === 'join' && ws.__castRole === 'faculty') ws.__castSessions.add(String(msg.sessionId));
    if (msg.t === 'leave') ws.__castSessions.delete(String(msg.sessionId));
    if (msg.t === 'signal') return relaySignal(ws, msg);
    if (msg.t === 'state' && ws.__castRole === 'receiver') {
      const m = await resolveSession(msg.sessionId);
      if (m) { m.lastActivity = Date.now(); await applyReceiverState(ws, msg); }
      return;
    }
    if (msg.t === 'webrtc-capable') {
      if (ws.__castRole !== 'receiver') return;
      await pool.query('UPDATE screens SET casting_report=? WHERE id=?', [
        JSON.stringify({ webrtc: Boolean(msg.webrtc), receiver: 'browser', at: zonedNowSql() }), ws.__castScreen,
      ]);
      return;
    }
  });

  ws.on('close', () => {
    if (ws.__castRole === 'faculty') {
      const set = facultySockets.get(ws.__castUser);
      if (set) { set.delete(ws); if (!set.size) facultySockets.delete(ws.__castUser); }
    } else if (ws.__castRole === 'receiver' && receiverSockets.get(ws.__castScreen) === ws) {
      receiverSockets.delete(ws.__castScreen);
    }
  });
}

export function attachCastSignaling(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, `http://${req.headers.host || 'localhost'}`); } catch { return socket.destroy(); }
    if (url.pathname !== '/ws/cast') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => authConnection(ws, url));
  });
  /* A closed laptop lid or a TV that lost Wi-Fi often leaves no goodbye on the wire, and a socket
     left half-open looks connected forever. Ping everything on this channel and drop what stops
     answering: sessionAlive() is only as honest as the sockets it looks at. */
  const heartbeat = setInterval(() => {
    for (const set of facultySockets.values()) for (const ws of set) probeSocket(ws);
    for (const ws of receiverSockets.values()) probeSocket(ws);
  }, 20_000);
  heartbeat.unref?.();
  // Buffered faculty offers waiting for a receiver socket get flushed periodically.
  const flusher = setInterval(() => {
    for (const [sessionId, tail] of sessionTails.entries()) {
      const m = sessionMembers.get(sessionId);
      if (!m) { sessionTails.delete(sessionId); continue; }
      const rws = receiverSockets.get(m.screenId);
      if (rws && rws.readyState === 1) {
        for (const data of tail) send(rws, data);
        sessionTails.delete(sessionId);
      }
    }
  }, 2000);
  flusher.unref?.();
  return wss;
}
