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

/** How often the heartbeat runs, and how long a socket may stay totally silent before it is dropped. */
const PROBE_MS = 20_000;
const SILENCE_LIMIT_MS = 2 * PROBE_MS;

/**
 * One heartbeat pass over a socket.
 *
 * A raw WebSocket ping is not proof of life on its own: the Chromium-based browsers on smart TVs and
 * Android TV answer our messages but do not always answer unsolicited ping frames, so a TV that was
 * awake, connected and waiting was killed here every other round - the picture reached it for about
 * fifteen seconds at a time, never long enough to go Live, and the wall flickered as the player kept
 * reconnecting. So liveness is "anything at all came from that machine": a ping answer OR any message
 * it sent us (the players keepalive, a state update, a signal). Only a socket silent on both counts
 * for two full rounds is treated as a machine that went away without saying so.
 */
function probeSocket(ws) {
  if (!ws || ws.readyState !== 1) return;
  const lastProof = Math.max(ws.__castPongAt || 0, ws.__castTalkAt || 0);
  if (Date.now() - lastProof >= SILENCE_LIMIT_MS) {
    ws.__castDropped = true;
    try { ws.terminate(); } catch { /* already gone */ }
    return;
  }
  try { ws.ping(); } catch { /* the close event handles it */ }
}

/**
 * Keeps the screens row honest for a display whose only connection is this socket.
 *
 * A screen is marked Online by the signage heartbeat (the player fetching its playlist), which the
 * Android TV and LG apps send on their own. The browser player on a smart TV has no heartbeat of its
 * own: it opens this cast socket and waits. So a TV that was plainly awake, connected and showing the
 * idle screen was filed as "Offline" in Screen Registration, and the Faculty Portal refused to start
 * the class on it with "The display is offline" - the one message that tells the faculty to go check
 * a cable that is fine. An open cast socket means this machine is here right now, so it counts as the
 * heartbeat it does not have: stamped when the display connects, and again on every pong below (every
 * twenty seconds, well inside the sixty-second window the monitor uses). When the socket dies the
 * stamp simply goes stale and the normal sweep marks the screen Offline again.
 */
async function markReceiverAlive(screenId, ip = '') {
  try {
    await pool.query(
      `UPDATE screens SET connection_status='Online', last_seen='Just now', last_heartbeat=?,
              ip_address=IF(? = '', ip_address, ?)
        WHERE id=? AND is_active=1`,
      [new Date().toISOString(), ip, ip, String(screenId)],
    );
  } catch { /* a status write must never interrupt a live cast */ }
}

/** The address the display connected from, without the IPv6 wrapper Node puts on IPv4 peers. */
function clientIp(req) {
  const raw = (req && req.socket && req.socket.remoteAddress) || '';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

/** Same rule as GET /casting/ice: whatever the server's config says, so both ends of one cast are
 *  given the identical list. */
function iceServers() {
  return config.castIceServers();
}

export function receiverPresence(screenId) {
  const ws = receiverSockets.get(String(screenId));
  return Boolean(ws && ws.readyState === 1);
}

/**
 * How recently a screen changed players, so a handoff fight can be recognised: a TV running the old
 * player page reconnects every few seconds when it is superseded, and without a bound the two machines
 * would trade the screen back and forth forever. Entries are only read when a screen re-registers, so
 * they cost nothing between casts.
 */
const receiverHandoffs = new Map(); // screenId -> { at: number, count: number }

function handoffIsFlapping(screenId) {
  const h = receiverHandoffs.get(String(screenId));
  return Boolean(h && Date.now() - h.at < 30_000 && h.count >= 3);
}

function noteHandoff(screenId) {
  const key = String(screenId);
  const h = receiverHandoffs.get(key);
  receiverHandoffs.set(key, h && Date.now() - h.at < 30_000 ? { at: Date.now(), count: h.count + 1 } : { at: Date.now(), count: 1 });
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
  sessionSounds.delete(String(sessionId));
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
 * Ended frees the classroom at once. Failed does not.
 *
 * "Failed" on this channel is usually one peer connection giving up, not the lecture ending: both sides
 * now open a fresh one and meet again within seconds. Dropping the member and the buffered offers here
 * is what turned a two-second wobble into a dead cast - the laptop's next offer had nowhere to be
 * routed, the display went back to its idle screen, and the faculty's laptop stayed on ON AIR. So the
 * session is kept for the same grace the presenter's own recovery run lasts (see SESSION_GRACE_MS) and
 * released by the sweep in attachCastSignaling if nobody brings the picture back.
 */
function releaseSession(sessionId, status) {
  const key = String(sessionId);
  if (status !== 'Failed') {
    sessionMembers.delete(key);
    sessionTails.delete(key);
    return;
  }
  const m = sessionMembers.get(key);
  if (m && !m.failedSince) m.failedSince = Date.now();
}

/** True while a Failed session may still be picked up again by either side. */
function sessionDead(sessionId) {
  const m = sessionMembers.get(String(sessionId));
  return Boolean(m && m.failedSince && Date.now() - m.failedSince >= SESSION_GRACE_MS);
}

/**
 * For a receiver that cannot hold a WebSocket: the same state arrives over HTTP
 * (device route) and still has to reach the presenter's socket.
 */
export async function pushReceiverState(sessionId, status, reason = '') {
  await resolveSession(sessionId); // a session created before a restart is not in the map yet
  notifyFaculty(sessionId, { t: 'session-state', sessionId, status, reason });
  if (status === 'Ended' || status === 'Failed') releaseSession(sessionId, status);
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
  if (status === 'Ended' || status === 'Failed') releaseSession(msg.sessionId, status);
  // The picture came back on a new path: this session is alive again, hold nothing against it.
  if (status === 'Live') {
    const alive = sessionMembers.get(String(msg.sessionId));
    if (alive) { alive.failedSince = 0; alive.gapSince = 0; }
  }
  /* Which way the picture came in matters to the presenter: "Live, via webrtc" means the direct
     laptop-to-TV path worked and the server can stop forwarding bytes for this room; "Live, via
     relay" means it is on the server route and has to keep going. Passed through as it came - the
     status in the database stays the same either way, since the class sees a picture either way. */
  const via = msg.via === 'relay' || msg.via === 'webrtc' ? msg.via : '';
  /* The display's own verdict, written down. Until now the log stopped at "we forwarded bytes to it",
     which left the real question unanswered: bytes arriving is not the class seeing a picture. This
     row is the proof either way - "Live" with the route it came in on, or "Failed" with the player's
     reason (a browser that cannot decode the forwarded video shows up here, not as a mystery). */
  if (status === 'Live' || status === 'Failed') {
    castLog({
      sessionId: String(msg.sessionId), screenId: ws.__castScreen, action: 'display-verdict',
      detail: status === 'Live'
        ? `The player for ${ws.__castScreen} reports the picture is on the wall (came in over ${via || 'the network'}).`
        : `The player for ${ws.__castScreen} could not show the picture${msg.reason ? `: ${String(msg.reason).slice(0, 140)}` : '.'}`,
      actor: 'display',
    });
  }
  notifyFaculty(msg.sessionId, { t: 'session-state', sessionId: msg.sessionId, status, reason: msg.reason || '', via });
}

/**
 * Media relay: the picture, sent by the presenter to the display through THIS socket instead of
 * direct peer-to-peer. Needed because the classroom TVs and the faculty laptops sit on different
 * campus subnets, where the router drops the unsolicited inbound packets WebRTC needs - signalling
 * works, the picture never does. Both sides only ever make outbound connections to this server, so
 * forwarding here always gets through. The trade is about a second of delay, which is why the direct
 * path is always tried first and takes over again the moment it delivers a frame.
 *
 * Frame: [0xC5][uint16 BE header length][header JSON {"s":sessionId,"k":"init"|"chunk","m":mime}]
 * [recorder bytes]. Nothing is buffered here on purpose: video that is two seconds old is worse for
 * a classroom than a blank screen, so a chunk with no display waiting is dropped and the display
 * asks for a fresh start (relay-sync) when it comes back - the presenter then restarts its recorder,
 * which begins again with a keyframe the TV can decode on its own.
 */
const MEDIA_FRAME = 0xc5;
/* Per session: whether bytes reached the display on the last chunk we saw, and whether a display has
   gone missing since (so it must be given a fresh start, not the middle of the stream). */
const mediaPaths = new Map(); // sessionId -> { flowing, syncPending, rekeyAt, squeezeAt, needAt }
/** How often one display may be told to start its picture again, and how often the presenter may be
 *  told to make the picture smaller, when the way to the television is congested. Both are reactions
 *  to a condition that lasts seconds, so reacting faster only turns one hiccup into a visible blink. */
const REKEY_COOLDOWN_MS = 4_000;
const SQUEEZE_COOLDOWN_MS = 12_000;
/** Congestion gets asked to start over less often than a television that plainly asks for it. A
 *  restart throws the display's player away and rebuilds it, which the room sees as the screen going
 *  dark for a moment; on a link that is congested for half a minute that blink used to arrive every
 *  four seconds, and a wall that blinks looks more broken than a wall that holds its last frame.
 *  Eight seconds still recovers from a real stall, and the presenter has been asked to send a smaller
 *  picture in the meantime. */
const CONGESTION_REKEY_MS = 8_000;

function relayMedia(ws, buf) {
  if (ws.__castRole !== 'faculty' || buf.length < 5 || buf[0] !== MEDIA_FRAME) return;
  const hlen = buf.readUInt16BE(1);
  if (hlen <= 0 || buf.length < 3 + hlen) return;
  let head;
  try { head = JSON.parse(buf.toString('utf8', 3, 3 + hlen)); } catch { return; }
  const sessionId = String(head.s || '');
  if (!sessionId) return;
  const m = sessionMembers.get(sessionId);
  if (!m || m.facultyUserId !== ws.__castUser) return; // not your session, not one byte
  m.lastActivity = Date.now();
  const rws = receiverSockets.get(m.screenId);
  const path = mediaPaths.get(sessionId) || { flowing: false, syncPending: false };
  if (!rws || rws.readyState !== 1) {
    /* The presenter is encoding and sending, and there is nobody to send it to. This is the failure
       the classroom sees as a blank wall while the laptop says ON AIR, so it is worth one row: it
       separates "the display was never on this server" from "the picture left the laptop fine". */
    if (!path.dropLogged) {
      path.dropLogged = true;
      castLog({ sessionId, screenId: m.screenId, facultyUserId: m.facultyUserId, action: 'relay-no-display',
        detail: 'The presenter is sending the picture but no player for this screen is connected to the server right now.', actor: 'server' });
      /* The teacher is watching "waiting for the display to answer" while the real problem is that the
         TV itself is not on this server at all — a sentence they can act on, once, is better than a
         spinner. */
      notifyFaculty(sessionId, { t: 'display-missing', sessionId, screenId: m.screenId });
    }
    path.flowing = false;
    path.syncPending = true;
    mediaPaths.set(sessionId, path);
    return;
  }
  /* The display came back while the presenter was still recording. A webm stream can only be decoded
     from its header + keyframe, so say so instead of feeding the TV the middle of a stream: the
     presenter restarts the recorder, which starts with both. */
  if (path.syncPending) {
    path.syncPending = false;
    notifyFaculty(sessionId, { t: 'relay-sync', sessionId });
  }
  /* Bytes sitting in the socket on the way to the television are not lost, they are late. A picture of
     a lecture arrives at roughly one megabyte every two seconds, so a queue allowed to reach four
     megabytes gives the class a wall nine seconds behind the room - and it stays behind for the rest
     of the period, because nothing brings those seconds back. That is the "I changed the slide and the
     TV changed it some seconds later" complaint, and it is a queue, not a broken connection. Dropping
     the newest block instead costs a quarter of a second of movement on the wall, which the television
     never shows and the teacher cannot see; being current is worth more than being smooth, the same
     trade the sender makes when it throws sharpness away to stop a stall.

     The mark used to be four times higher. A presenter whose uplink is short now holds picture back
     before it leaves the laptop (RELAY_QUEUE_BUDGET in facultyCast), so anything still piling up here
     belongs to the last stretch of the route - the way to the television itself - and is worth less
     than the moment it shows. 200 Kbyte is well under a second of picture at the rate the presenter
     sends now. */
  if (rws.bufferedAmount > 200 * 1024) {
    /* Skipping the newest block is the right call, but throwing away a block in the middle of a stream
       is not free: the blocks after it are painted from the one that was just dropped, so the
       television keeps showing the frame it already had - the wall stays on last slide while the
       teacher has moved on, which is far worse than the missing quarter second. So a skip also asks
       for a clean restart: the presenter begins its recording again and the television opens a new
       player on a header plus a keyframe it can paint by itself. Being behind is then cured in one
       frame instead of waiting for a keyframe that may be seconds away.
       A link that is genuinely too thin for this picture needs it to be SMALLER, not only newer, so
       the presenter is told to spend fewer bits as well; on its own a restart every half second would
       just blink, and on its own fewer bits would not catch up with what is already queued.
       Both are rate-limited: a congested link is congested for seconds at a time, and nothing is
       gained by asking five times a second. */
    const now = Date.now();
    if (now - (path.rekeyAt || 0) > CONGESTION_REKEY_MS) {
      path.rekeyAt = now;
      path.syncPending = true;
    }
    if (now - (path.squeezeAt || 0) > SQUEEZE_COOLDOWN_MS) {
      path.squeezeAt = now;
      notifyFaculty(sessionId, { t: 'relay-slow', sessionId });
    }
    mediaPaths.set(sessionId, path);
    return;
  }
  /* Once per session, the other half of the evidence: the picture reached the display's socket here,
     so if the wall is still blank the problem is on the TV (its player cannot play this video), not
     on the network. */
  if (!path.flowing) {
    castLog({ sessionId, screenId: m.screenId, facultyUserId: m.facultyUserId, action: 'relay-to-display',
      detail: `Forwarding the picture to ${m.screenId} through the server (${head.k === 'init' ? 'starting from a keyframe' : 'mid-stream'}).`, actor: 'server' });
  }
  path.flowing = true;
  path.dropLogged = false;
  mediaPaths.set(sessionId, path);
  try { rws.send(buf, { binary: true }); } catch { path.flowing = false; }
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

/** The teacher's sound switch and his TV volume, remembered per session so a TV whose player restarts
 *  in the middle of a lecture comes back with the sound where he left it — both halves together, so a
 *  display never comes back with his volume and the default switch. */
const sessionSounds = new Map();

/**
 * The teacher's sound switch, carried to the one display of that session.
 *
 * It is not signaling for the media path and there is nothing to queue: the receiver's own default is
 * "sound on", so a TV that is off the wire for a moment simply comes back with sound and the sender
 * repeats the current choice whenever it rebuilds that display's path.
 */
async function relaySound(ws, msg) {
  const m = await resolveSession(msg.sessionId);
  if (!m) return;
  if (ws.__castRole !== 'faculty' || ws.__castUser !== m.facultyUserId) return; // not your session
  m.lastActivity = Date.now();
  const on = msg.on !== false; // no value means "sound on", which is the receiver's default anyway
  /* A slider is drawn by a human and sent by a browser, so the number is clamped here as well: one
     buggy tab must not be able to hand a classroom a volume of 15 (or a negative one). A message
     without a level — a sender from before the slider — keeps whatever level this lecture already has. */
  const asked = Number(msg.level);
  const level = Number.isFinite(asked) ? Math.min(1, Math.max(0, asked)) : null;
  const held = sessionSounds.get(String(msg.sessionId));
  const next = { on, level: level === null ? (held && held.level !== undefined ? held.level : 1) : level };
  sessionSounds.set(String(msg.sessionId), next);
  send(receiverSockets.get(m.screenId), { t: 'sound', sessionId: msg.sessionId, on: next.on, level: next.level });
}

function facultySocketFor(userId, msg) {
  const set = facultySockets.get(String(userId));
  if (!set) return null;
  for (const ws of set) {
    if (ws.readyState === 1 && ws.__castSessions && ws.__castSessions.has(String(msg.sessionId))) return ws;
  }
  return null;
}

async function authConnection(ws, url, req) {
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
    /* One player per screen, and the newest registration wins. Before this, a second machine opening
       the same screen id (a laptop tab left on the TV's ?tv=… address is the common one) simply
       replaced the map entry and the first socket stayed open, silent and orphaned: the classroom TV
       kept showing its signage while the portal — which only asks "is a socket open for this screen?" —
       insisted the display was ready, and the lecture went to the wrong machine. The superseded player
       is now told (4001 + 'replaced') so it can say so on its own screen and stand down instead of
       reconnecting every few seconds and fighting the new holder for the screen. */
    const previous = receiverSockets.get(ws.__castScreen);
    if (previous && previous !== ws && previous.readyState === 1 && handoffIsFlapping(ws.__castScreen)) {
      // The same screen id has changed hands several times in half a minute: an old player that has
      // not been refreshed is fighting the new one. Let the holder keep the screen (the cast works)
      // and refuse the challenger, whose own screen says the server did not accept it.
      console.log(`🖥️  Cast: ${ws.__castScreen} keeps its current player; a second player is retrying too fast.`);
      castLog({ screenId: ws.__castScreen, action: 'display-refused',
        detail: `A second player asked for ${ws.__castScreen} while its current player is still answering; the new one was refused.`, actor: 'display' });
      send(ws, { t: 'reject' });
      return ws.close();
    }
    receiverSockets.set(ws.__castScreen, ws);
    if (previous && previous !== ws && previous.readyState === 1) {
      noteHandoff(ws.__castScreen);
      console.log(`🖥️  Cast: ${ws.__castScreen} moved to a newly registered player; the previous one stands down.`);
      castLog({ screenId: ws.__castScreen, action: 'display-moved',
        detail: `${ws.__castScreen} switched to a newly opened player; the previous machine stopped receiving for it.`, actor: 'display' });
      send(previous, { t: 'replaced', screenId: ws.__castScreen });
      try { previous.close(4001, 'replaced'); } catch { /* already gone */ }
    }
    await markReceiverAlive(ws.__castScreen, clientIp(req));
    /* Recorded because "the portal says the display is online" is not the same fact as "the display's
       player is on this socket" — the online dot also comes from the signage heartbeat the TV app sends
       by itself. This row says the player really is here, and from which address. */
    castLog({ screenId: ws.__castScreen, action: 'display-connected',
      detail: `The TV player for ${ws.__castScreen} is connected to the server from ${clientIp(req) || 'an unknown address'}.`, actor: 'display' });
    send(ws, { t: 'hello', role: 'receiver' });
    /* A receiver coming back mid-session gets the pending session replayed. A session that just
       reported Failed counts too, while it is still inside the recovery window (the display's own peer
       connection is the thing that usually failed, and it is about to open a new one): asked only for
       Waiting/Connecting/Live, a TV that blinks for ten seconds comes back to its idle screen and the
       laptop goes on offering the lecture to nothing. The bound is the database's own clock against the
       row's own updated_at, so no time-zone conversion is involved. */
    const [live] = await pool.query(
      `SELECT id, faculty_user_id, lecture_id, status FROM cast_sessions
        WHERE screen_id=? AND (status IN ('Waiting','Connecting','Live')
                               OR (status='Failed' AND updated_at >= DATE_SUB(NOW(), INTERVAL ? MINUTE)))
        ORDER BY started_at DESC LIMIT 1`,
      [ws.__castScreen, Math.round(SESSION_GRACE_MS / 60_000)]
    );
    const row = live[0];
    // A Failed session is only worth taking the screen over for while its presenter is still on the
    // server: with nobody left to send the picture, the honest thing is the idle screen and the cue.
    if (row && (row.status !== 'Failed' || facultyPresence(row.faculty_user_id))) {
      const held = sessionMembers.get(String(row.id)) || {
        screenId: ws.__castScreen, facultyUserId: String(row.faculty_user_id), lastActivity: Date.now(), gapSince: 0,
      };
      held.failedSince = 0; // it is trying again now
      sessionMembers.set(String(row.id), held);
      send(ws, { t: 'cast:start', iceServers: iceServers(), session: { id: row.id, sessionId: row.id, facultyUserId: row.faculty_user_id, lectureId: row.lecture_id } });
      /* The teacher's sound switch was set for this lecture, not for this player: a TV that restarted
         its player mid-class comes back with the sound exactly where he left it. */
      const heldSound = sessionSounds.get(String(row.id));
      if (heldSound) send(ws, { t: 'sound', sessionId: row.id, on: heldSound.on, level: heldSound.level });
    } else replayPendingCue(ws.__castScreen);
  } else {
    send(ws, { t: 'reject' });
    ws.close();
    return;
  }

  ws.__castSessions = new Set();
  // Two stamps the heartbeat below compares: when this socket last answered a ping, and when it last
  // sent us anything at all. Either one counts as proof the machine is still there, which is what lets
  // "this socket is open" be trusted as "this machine is still here" (see probeSocket).
  ws.__castPongAt = Date.now();
  ws.__castTalkAt = Date.now();
  ws.on('pong', () => {
    ws.__castPongAt = Date.now();
    // The display answered its ping, so it is still awake: refresh its liveness (see markReceiverAlive).
    if (ws.__castRole === 'receiver') markReceiverAlive(ws.__castScreen);
  });
  ws.on('message', async (buf, isBinary) => {
    ws.__castTalkAt = Date.now();
    /* Media chunks arrive as raw bytes (see relayMedia). Text frames arrive as a Buffer here as
       well - the ws library hands over bytes for both - so only the isBinary flag tells them apart. */
    if (isBinary) {
      if (Buffer.isBuffer(buf)) relayMedia(ws, buf);
      return;
    }
    let msg;
    try { msg = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'ping') {
      // The player's own keepalive. It counts as proof of life even on a browser that never answers a
      // raw ping frame, and it refreshes the screens row the same way a pong does, so a TV that is
      // plainly awake is not filed as Offline five seconds later.
      ws.__castTalkAt = Date.now();
      if (ws.__castRole === 'receiver') markReceiverAlive(ws.__castScreen);
      return send(ws, { t: 'pong' });
    }
    if (msg.t === 'join' && ws.__castRole === 'faculty') ws.__castSessions.add(String(msg.sessionId));
    if (msg.t === 'leave') ws.__castSessions.delete(String(msg.sessionId));
    if (msg.t === 'signal') return relaySignal(ws, msg);
    if (msg.t === 'sound' && ws.__castRole === 'faculty') return relaySound(ws, msg);
    if (msg.t === 'state' && ws.__castRole === 'receiver') {
      const m = await resolveSession(msg.sessionId);
      if (m) { m.lastActivity = Date.now(); await applyReceiverState(ws, msg); }
      return;
    }
    /* "My picture has stopped moving." A display can be perfectly connected, still being handed every
       chunk, and still paint the same slide for twenty seconds: the block it needed to start a new
       picture from was dropped on a congested stretch of wire, so the decoder keeps repeating its last
       good frame and no amount of further chunks can help. The only cure is a fresh start from a
       keyframe, which is what syncPending asks the presenter for. Rate-limited so a television that
       complains every half second cannot make the laptop restart its recorder every half second. */
    if (msg.t === 'relay-need' && ws.__castRole === 'receiver') {
      const sessionId = String(msg.sessionId || '');
      const m = sessionMembers.get(sessionId);
      if (!m || m.screenId !== ws.__castScreen) return;
      const path = mediaPaths.get(sessionId) || { flowing: false, syncPending: false };
      const now = Date.now();
      if (now - (path.needAt || 0) > REKEY_COOLDOWN_MS) {
        path.needAt = now;
        path.syncPending = true;
      }
      mediaPaths.set(sessionId, path);
      return;
    }
    /* "This is the moment on the teacher's screen that I have just painted." The laptop stamps every
       block with its own clock as it leaves; the display echoes back the stamp of the newest block it
       actually appended, and the laptop subtracts the two readings of ITS OWN clock. The server is only
       a postman for the number, and cannot compute it either: this is the one figure that covers the
       whole road — the laptop's encoder, the upload, this process, and the wire down to that television —
       instead of the part of it each machine can see in its own queue. */
    if (msg.t === 'relay-echo' && ws.__castRole === 'receiver') {
      const sessionId = String(msg.sessionId || '');
      const m = sessionMembers.get(sessionId);
      if (!m || m.screenId !== ws.__castScreen) return;
      const stamp = Number(msg.stamp);
      if (!Number.isFinite(stamp) || stamp <= 0 || stamp > 4e12) return;
      send(facultySocketFor(m.facultyUserId, { sessionId }), { t: 'relay-echo', sessionId, stamp });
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

  ws.on('close', (code, reason) => {
    if (ws.__castRole === 'faculty') {
      const set = facultySockets.get(ws.__castUser);
      if (set) { set.delete(ws); if (!set.size) facultySockets.delete(ws.__castUser); }
    } else if (ws.__castRole === 'receiver' && receiverSockets.get(ws.__castScreen) === ws) {
      receiverSockets.delete(ws.__castScreen);
      // Who ended it matters: the TV closing (page reloaded, Wi-Fi off) and the server giving up on a
      // silent socket look the same on the wire but mean opposite things.
      castLog({ screenId: ws.__castScreen, action: 'display-disconnected',
        detail: ws.__castDropped
          ? `The server dropped the player for ${ws.__castScreen}: nothing at all came from it for ${Math.round(SILENCE_LIMIT_MS / 1000)} seconds.`
          : `The TV player for ${ws.__castScreen} closed its connection to the server${code ? ` (code ${code}${reason && reason.length ? `: ${reason.toString('utf8').slice(0, 60)}` : ''})` : ''}.`,
        actor: 'display' });
      // A display that drops off the wire mid-relay must not come back to the middle of a stream.
      for (const [sessionId, m] of sessionMembers.entries()) {
        if (m.screenId === ws.__castScreen && mediaPaths.has(sessionId)) {
          const path = mediaPaths.get(sessionId);
          path.flowing = false;
          path.syncPending = true;
          // If the presenter is still recording, the next chunk should tell them the wall went dark.
          path.dropLogged = false;
        }
      }
    }
  });
}

export function attachCastSignaling(server) {
  /* Relayed media arrives as binary frames here: one second of screen video at the rates we record is
     a few hundred kilobytes, so the old 256 KB cap would drop the picture. */
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, `http://${req.headers.host || 'localhost'}`); } catch { return socket.destroy(); }
    if (url.pathname !== '/ws/cast') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => authConnection(ws, url, req));
  });
  /* A closed laptop lid or a TV that lost Wi-Fi often leaves no goodbye on the wire, and a socket
     left half-open looks connected forever. Ping everything on this channel and drop what stops
     answering: sessionAlive() is only as honest as the sockets it looks at. */
  const heartbeat = setInterval(() => {
    for (const set of facultySockets.values()) for (const ws of set) probeSocket(ws);
    for (const ws of receiverSockets.values()) probeSocket(ws);
  }, PROBE_MS);
  heartbeat.unref?.();
  // Buffered faculty offers waiting for a receiver socket get flushed periodically, and a session that
  // failed and never came back is released once its grace window is over (see releaseSession).
  const flusher = setInterval(() => {
    for (const sessionId of sessionMembers.keys()) {
      if (!sessionDead(sessionId)) continue;
      sessionMembers.delete(sessionId);
      sessionTails.delete(sessionId);
    }
    for (const sessionId of mediaPaths.keys()) {
      if (!sessionMembers.has(sessionId)) mediaPaths.delete(sessionId);
    }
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
