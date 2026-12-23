/**
 * Faculty side of Smart Cast.
 *
 * The laptop's screen (and optional tab audio) is captured with getDisplayMedia and sent
 * straight to the classroom displays with WebRTC. Only SDP + ICE candidates travel over the
 * server's /ws/cast socket normally; when a direct path cannot be made to work the recorded
 * picture is shipped down that same socket instead (see castRelay), so the class still sees the
 * lesson while a direct path is retried underneath it.
 *
 * A classroom is one asset with several displays (a projector plus two TVs under the same room
 * number), so one START CASTING press shares the screen ONCE (the browser picker appears once,
 * the teacher picks his window once) and opens one peer connection per display in the room. Each
 * display has its own session, its own recovery run and its own state; the line above them all
 * says what the room actually looks like — "Live on 2 of 3 — A612 TV-3: display offline".
 * A classroom with one display, and an ungrouped display picked by name, go through exactly the
 * same engine with one peer: the teacher never has to know which case he is in.
 */
import {
  castSignalingUrl,
  getIceServers,
  startCastSession,
  stopCastSession,
  updateCastSession,
  type SkippedScreen,
} from '../api/castingApi';
import { relayAvailable, startCastRelay, TIMESLICE_MS, type CastRelay, type RelaySegment } from './castRelay';

export type CastPhase =
  | 'idle'
  | 'starting'
  | 'waiting'
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'stopped'
  | 'failed';

/** Where one display in the room currently is. */
export type TargetPhase = 'connecting' | 'live' | 'reconnecting' | 'failed' | 'stopped';

export interface CastTarget {
  screenId: string;
  name: string;
  phase: TargetPhase;
  detail: string;
}

export interface CastState {
  phase: CastPhase;
  /** Short human line shown under the status dot, worded for the whole room. */
  detail: string;
  /** First session/screen — kept so older callers keep working; a classroom cast has several. */
  sessionId: string;
  screenId: string;
  /** One row per display in the room, each with its own state. */
  targets: CastTarget[];
  seconds: number;
  hasVideo: boolean;
  hasAudio: boolean;
  /** What the TV reported back about the stream (first display). */
  receiver: string;
  ice: string;
  /** Where the teacher's "Sound on the TV" switch stands. Off means the room hears the laptop. */
  soundOn: boolean;
  /** How loud the displays play the lesson, 0 to 1 — his slider, not the television's own setting. */
  soundLevel: number;
}

export interface CastOptions {
  onState: (state: CastState) => void;
  onNotice?: (text: string, tone?: 'info' | 'success' | 'error') => void;
}

const base: CastState = {
  phase: 'idle',
  detail: '',
  sessionId: '',
  screenId: '',
  targets: [],
  seconds: 0,
  hasVideo: false,
  hasAudio: false,
  receiver: '',
  ice: '',
  soundOn: true,
  soundLevel: 1,
};

/* Screen-share constraints. Width only, on purpose: asking for 1920x1080 names an aspect ratio,
   and when the shared window is 4:3 (a PowerPoint window, most editors) Chrome's capturer crops
   the source to that ratio before it scales — the class saw the middle of the slide with the
   bottom line cut off, with nothing black around it to give it away. A width alone scales the
   whole window and keeps its shape; the display letterboxes the rest (CastReceiverOverlay). */
const shareVideo: MediaTrackConstraints = { frameRate: { ideal: 30 }, width: { ideal: 1920 } };

export interface FacultyCast {
  readonly state: CastState;
  start(args: { screenId?: string; classroomId?: string; screenIds?: string[]; lectureId?: string; audio: boolean; force?: boolean; unscheduled?: boolean }): Promise<void>;
  stop(reason?: string): Promise<void>;
  reconnect(): Promise<void>;
  /** The teacher's "Sound on the TV" switch: on sends the lesson's sound to the classroom's
   *  televisions, off leaves it on his own laptop. Works before and during a cast. */
  setSound(on: boolean): void;
  /** The teacher's TV volume slider (0 to 1). Applies to every display in the room, before or during
   *  a cast, and is remembered for displays that join later or whose player restarts mid-class. */
  setVolume(level: number): void;
  /** Point a <video> at the captured screen so the presenter can see (and full-screen) it. */
  attachPreview(el: HTMLVideoElement | null): void;
  /** Which ICE servers this browser would use — shown so the LAN setup is not a mystery. */
  describeIce(): Promise<string>;
  dispose(): void;
}

/** One display of the room: its own session, its own peer connection, its own recovery run. */
interface Peer {
  sessionId: string;
  screenId: string;
  name: string;
  pc: RTCPeerConnection | null;
  pendingLocal: RTCSessionDescriptionInit | null;
  remoteSet: boolean;
  queued: RTCIceCandidateInit[];
  /** True once the picture actually reached this display (reported by the display, not guessed). */
  wentLive: boolean;
  /** Fresh peer connections tried after the display said it could not take the stream. A display
   *  that is off, asleep or on another network gets a few real attempts and then an honest
   *  "failed" — neither one hopeless try nor ten minutes of pretending. */
  noLiveTries: number;
  /** Fires a few seconds after an offer goes out: if the display has not confirmed the picture by
   *  then, this display gets another fresh path instead of the laptop showing "ON AIR" alone. */
  confirmTimer: number | null;
  /** The shorter clock beside the confirmation one: it puts the picture on the server route while the
   *  direct path is still trying, instead of waiting for it to admit defeat. See armConfirm. */
  earlyRelayTimer: number | null;
  /** True once the far end closed this session (the display stopped it, or the server gave up). */
  sessionClosed: boolean;
  /** True while this display is being fed through the server (castRelay): either the server is
   *  already carrying its picture or it is about to. Cleared when the display reports the picture
   *  arriving over its own direct path, which is the better route and is always preferred. */
  relaying: boolean;
  /** Set when this display's player was thrown away — it restarted, or dropped off the server and
   *  came back. It needs the first block (the container header) again before later video makes sense. */
  relayInitNeeded: boolean;
  /** How the picture last reached this display, as the display itself reported it ('' = it did not say). */
  mediaVia: 'webrtc' | 'relay' | '';
  /** Set when the server says it has the picture for this display and nowhere to put it: the TV's own
   *  player is not on the server, so waiting is pointless and the teacher needs to go turn it on. */
  displayMissing: boolean;
  /** How far behind this screen that wall really is, in milliseconds, as measured by the display's own
   *  report of what it has just painted (0 = it has not reported yet). See `relay-echo`. */
  pipeAge: number;
  phase: TargetPhase;
  detail: string;
  /* Recovery state lives per display: one TV rebooting must not drag the projector's healthy
     connection into "recovering", and one dead TV must not stop the other two from recovering. */
  recoveryTimer: number | null;
  recoveryTry: number;
  recoverySince: number;
}

export function createFacultyCast(opts: CastOptions): FacultyCast {
  let state: CastState = { ...base };
  let ws: WebSocket | null = null;
  let stream: MediaStream | null = null;
  let iceList: { urls: string }[] = [];
  let tick: number | null = null;
  let peers: Peer[] = [];
  /** What the last START CASTING press asked for (a room, a handful of displays named one by one, or a
   *  single display), so Reconnect can open fresh sessions for the same class and the same screens
   *  without asking the teacher again. */
  let lastStart: { screenId?: string; classroomId?: string; screenIds?: string[]; lectureId?: string; audio: boolean; force?: boolean; unscheduled?: boolean } | null = null;
  let finished = false;
  /** Where the teacher's "Sound on the TV" switch stands for this lecture. It survives a display's
   *  player restarting, so the room is not left without noise because a television rebooted. */
  let soundOn = true;
  /** Where his TV-volume slider stands, 0 to 1. Like the switch above, it belongs to the lecture. */
  let soundLevel = 1;

  /* Both halves of the sound travel as one message, so a display can never get the new volume and the
     old switch (or the other way round) when the teacher moves both in the same second. */
  const soundMsg = (sessionId: string) => ({ t: 'sound', sessionId, on: soundOn, level: soundLevel });

  const emit = (patch: Partial<CastState> = {}) => {
    // soundOn/soundLevel are the engine's own, so a `emit({ ...base, … })` (a fresh cast) keeps his choices.
    state = { ...state, ...patch, soundOn, soundLevel };
    opts.onState(state);
  };

  const send = (msg: Record<string, unknown>) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  /* ------------------------------------------------------------------ server route
     The direct laptop-to-display path is always tried first: it is instant and costs the server
     nothing. When a display cannot confirm the picture (the classroom and the laptop are on
     different subnets, so the router drops the display's inbound packets), the same captured screen
     is recorded here and forwarded by the server over the WebSocket the display already holds. One
     recorder per cast; each display gets its own copy of every block, because on the server each
     session is a separate screen. */
  const RELAY_MAGIC = 0xc5;
  let relay: CastRelay | null = null;
  let relayMimeNow = '';
  /** The recorder's very first block: it carries the container header, so a display whose player was
   *  thrown away is given these bytes again rather than the middle of the stream. */
  let relayInit: Uint8Array | null = null;
  /** Said once per cast, not once per retry, that this browser cannot do the server route. */
  let relayBlocked = false;
  /** Set while waiting for another attempt at a recorder that failed to start (see retryRelay). */
  let relayRetryTimer: number | null = null;
  const RELAY_RETRY_MS = 1_500;
  /** How many bytes this laptop has handed to the socket since the cast began. One end of every link
   *  sample taken below; the other end is how much of it is still sitting there. */
  let relaySent = 0;
  /**
   * How many bytes this laptop is allowed to leave waiting for the server.
   *
   * Whatever sits in that queue is picture that already happened and has not been shown yet — it is
   * not stored, it is delay. A lecture capture produces picture faster than a campus uplink drains it
   * whenever the two are not matched, and the gap between them does not shrink on its own: every
   * second of a 2 Mbit capture over a 1 Mbit link leaves another 125 Kbyte in the socket, so after
   * five seconds the wall is five seconds behind. Nothing downstream can undo that. The television
   * already jumps to the newest thing it has actually received, and the server already trims its own
   * short queue toward the TV — the backlog the teacher sees is sitting here, on the laptop, in front
   * of both of them.
   *
   * So once the queue passes this budget the laptop stops feeding it and throws the new block away
   * instead. Throwing away picture is the whole point: a slightly older, complete frame that arrives
   * now is worth more than a perfect frame that arrives four seconds late. It came down from 140
   * Kbyte because this one queue carries the copy for EVERY wall in the room: with three screens the
   * bytes leave three times as slowly per wall, so 140 Kbyte waiting here was already half a second
   * of the lesson held back from all three at once. 60 Kbyte is roughly an eighth of a second at
   * full quality — the most this route is allowed to run behind.
   */
  const RELAY_QUEUE_BUDGET = 60_000;
  /** Below this the gate opens again and the recording is started afresh, so the wall's next frame is
   *  built from a keyframe rather than from frames whose starting point was thrown away. */
  const RELAY_QUEUE_CLEAR = 25_000;
  /** True while the laptop is refusing to queue more picture. */
  let relayGated = false;
  /** The "the network cannot carry this" notice is said once in a while, not once per stall. */
  let relayGateNoticedAt = 0;

  /** When the block now being handed to the socket left the encoder, on THIS laptop's clock.
   *  Carried in every header so the display can send it back untouched — see pipeAge(). */
  let relayStamp = 0;

  /** [0xC5][header length, 2 bytes][header JSON][video bytes] — what castSignaling forwards verbatim. */
  function sendRelay(sessionId: string, kind: RelaySegment, bytes: Uint8Array): boolean {
    if (!ws || ws.readyState !== WebSocket.OPEN || !relayMimeNow) return false;
    /* `t` is this laptop's own clock at the moment the block was made. The television echoes it back on
       its next look, and the difference is measured with two readings of one clock, so a laptop and a
       TV whose clocks disagree by nine minutes still get an honest delay figure. */
    const header = new TextEncoder().encode(
      JSON.stringify(kind === 'init'
        ? { s: sessionId, k: 'init', m: relayMimeNow, t: relayStamp }
        : { s: sessionId, k: 'chunk', t: relayStamp })
    );
    if (header.length > 0xffff || bytes.byteLength + header.length + 3 > 1_900_000) return false;
    const frame = new Uint8Array(3 + header.length + bytes.byteLength);
    frame[0] = RELAY_MAGIC;
    frame[1] = (header.length >> 8) & 0xff;
    frame[2] = header.length & 0xff;
    frame.set(header, 3);
    frame.set(bytes, 3 + header.length);
    ws.send(frame);
    relaySent += frame.byteLength;
    return true;
  }

  /** Decides whether this block is still worth sending. Returns true when it must be thrown away.
   *
   *  A block that joins the back of a long queue does not make the wall better in any way — the room
   *  will see it several seconds from now, and in the meantime it pushes everything else back further.
   *  Dropping it costs one block (150 ms) of picture, and the recording is started again as soon
   *  as the socket has drained, so the wall comes back on a keyframe instead of freezing.
   */
  function relayGate(): boolean {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    const queued = Math.max(0, Number(ws.bufferedAmount) || 0);
    if (queued > RELAY_QUEUE_BUDGET) {
      if (!relayGated) {
        relayGated = true;
        /* Ask for a smaller picture at once: the queue drains faster when less is pushed into it, and
           by the time it has drained the encoder is already matched to the link. */
        relay?.squeeze();
        const now = Date.now();
        if (now - relayGateNoticedAt > 30_000) {
          relayGateNoticedAt = now;
          opts.onNotice?.('The network to the classroom cannot carry the picture at this quality, so frames are being dropped to keep the wall in step with this screen.', 'info');
        }
      }
      return true;
    }
    if (relayGated && queued <= RELAY_QUEUE_CLEAR) {
      relayGated = false;
      restartRelay();
    }
    return false;
  }

  /* --------------------------------------------------- whether the encoder itself is keeping up
     Every other control on this route looks at bytes. None of them can see the one place a lecture
     really falls behind on an ordinary laptop: inside the recorder. Encoding 1920x1080 thirty times a
     second is more than a small CPU can do while it is also running PowerPoint and a browser, and when
     it cannot, MediaRecorder does not complain — it simply takes longer and longer to hand over each
     150 ms block, so the blocks still arrive in order, still in time for each other, and the
     picture they carry gets further and further behind the teacher's actual screen. Nothing on the
     socket shows it: the queue is short, because the blocks are small and are going out as fast as
     they are made. The room just watches something that happened ten seconds ago.
     The recorder's own cadence is the only witness. Ask it for a block every 150 ms, and if the blocks
     are arriving a second apart while the wire is not being throttled, the delay is being manufactured
     here, and the only cure is to ask for less picture to encode. */
  let segAt = 0;
  /** Consecutive late blocks. One late block is a garbage-collection pause; three is a state. */
  let lateRuns = 0;
  const LATE_MS = 500; // 150 ms asked for, more than three times over, and still nothing
  const LATE_RUNGS = 2;

  /* A recorder that is late in a way no single block reveals.
   *
   *  LATE_MS only fires when one block takes more than twice as long as it was asked for. A laptop
   *  doing PowerPoint and a browser at the same time often does not do that: it hands over each
   *  150 ms of picture every 0.27 s, steadily, forever. No block looks late, so nothing above
   *  ever fired — yet the room is 0.12 s further from the teacher's actual screen after every single
   *  block, which is ten seconds inside a minute and exactly the "sometimes five seconds, sometimes a
   *  whole minute" a teacher reports. The honest question is not "was this block late?" but "how much
   *  picture was the recorder asked for, against how much time it actually had?" — the difference
   *  between those two, added up, is the delay being manufactured on this laptop, and the wall's own
   *  report cannot see it because the stamp is written when the block comes OUT of the recorder. */
  let encoderAge = 0;
  let encoderFixAt = 0;
  /** One long pause (garbage collection, a slide being redrawn) is a hiccup, not a state, so a single
   *  block is only allowed to add this much to the debt. A shortfall in every block still reaches the
   *  threshold in about six blocks, which is a second and a half of teaching. */
  const GAP_COUNTED_MAX_MS = TIMESLICE_MS * 3;
  const ENCODER_TRIM_MS = 1200;

  /** How far this file has already walked the capture down on its own account. */
  let encoderRung = 0;
  /** When the wall was last pulled back by starting its recording again. */
  let reliefAt = 0;
  /** How often a wall may be rebuilt when the picture itself cannot be made any smaller.
   *
   *  Rebuilding throws away the backlog this laptop is sitting on, which is the only cure there is — but
   *  on the television it rebuilds the whole player: a blink, and a moment of "waiting for the first
   *  picture from the server" while the fresh header and keyframe arrive. Done every few seconds with
   *  nothing else to show for it, that is worse than the delay it was meant to cure, so once the picture
   *  is as small as it goes the rebuild becomes rare instead of constant. */
  const RELIEF_MS = 30_000;

  /** Throw away whatever this laptop is sitting on, unless doing so would only blink the wall.
   *  Returns whether the recording was actually started again. */
  function relieveRelay(now: number): boolean {
    /* Not while the gate is deliberately holding picture back: a new recording would join the same full
       queue and be dropped with the rest, and the gate starts the recording itself once it drains. */
    if (relayGated) return false;
    const stillSomethingToTrim = encoderRung < CAPTURE_RUNGS.length - 1 || captureRung < CAPTURE_RUNGS.length - 1;
    if (!stillSomethingToTrim && now - reliefAt < RELIEF_MS) return false;
    reliefAt = now;
    restartRelay();
    return true;
  }

  function watchEncoderCadence() {
    const now = Date.now();
    const gap = segAt ? now - segAt : 0;
    segAt = now;
    if (relayGated) { lateRuns = 0; return; } // the wire is already being held back, not the encoder
    /* The quiet case, block by block: what was asked for against what this machine actually had. It
       pays itself back when the recorder runs ahead again, and it is cleared when the recording is
       started over, because starting over is what throws the backlog away. */
    if (gap) encoderAge = Math.max(0, encoderAge + Math.min(gap, GAP_COUNTED_MAX_MS) - TIMESLICE_MS);
    if (encoderAge >= ENCODER_TRIM_MS) {
      encoderAge = 0;
      if (now >= encoderFixAt) {
        encoderFixAt = now + PIPE_FIX_MS;
        const smaller = stepDownCapture();
        const rebuilt = relieveRelay(now);
        if (smaller || rebuilt) opts.onNotice?.('This laptop could not draw the picture as fast as it was asked, so the wall has been made lighter and started again to bring it back in step.', 'info');
      }
      return;
    }
    if (gap > LATE_MS) lateRuns += 1;
    else if (lateRuns) lateRuns -= 1;
    if (lateRuns < LATE_RUNGS) return;
    lateRuns = 0;
    /* Fewer pixels and fewer frames, which is the only thing that makes the encoder fast again — not a
       lower bitrate: the delay is not the size of the output, it is the cost of producing it. And the
       picture the room is waiting for is already inside the recorder, so rebuilding it is what throws
       that backlog away and puts the wall on this second instead of the last one. */
    const smaller = stepDownCapture();
    const rebuilt = relieveRelay(now);
    if (smaller || rebuilt) opts.onNotice?.('This laptop could not draw the picture as fast as it was asked, so the wall has been made lighter and started again to bring it back in step.', 'info');
  }

  /* --------------------------------------------------- the number the teacher is actually counting
     Everything above looks at what this laptop can see: its own socket queue, and the rate it measured
     on its own way out. None of that can see the rest of the way to the wall — the server's own buffer,
     the wire down to that particular television, or the recorder's internal backlog. So the wall is
     asked the only question that matters: "the picture you are showing — when did it leave the
     teacher's screen?" The display echoes back the stamp carried by the newest block it painted, and
     the difference is taken from two readings of THIS laptop's clock. A television whose clock is nine
     minutes wrong still gives an honest answer, because its clock is never used. */
  let pipeLate = 0;
  let pipeFixAt = 0;
  /** Past this the room is watching the recent past instead of the lesson. */
  const PIPE_TRIM_MS = 2000;
  /** How often one wall is allowed to be pulled back and started again. */
  const PIPE_FIX_MS = 12_000;

  function watchPipeAge(p: Peer, age: number) {
    p.pipeAge = age;
    if (age < PIPE_TRIM_MS) { if (pipeLate) pipeLate -= 1; return; }
    pipeLate += 1;
    if (pipeLate < 2) return; // one late report can be a momentary stall on the way to the TV
    const now = Date.now();
    if (now < pipeFixAt) return;
    pipeFixAt = now + PIPE_FIX_MS;
    pipeLate = 0;
    /* Both possible causes at once, because from here they look identical and the two cures do not
       fight each other: the squeeze puts less on the wire to that television, and a fresh recording
       throws away whatever this laptop has been sitting on — which is also the new keyframe a wall
       that has fallen behind needs in order to start drawing again. */
    relay?.squeeze();
    const smaller = stepDownCapture();
    const rebuilt = relieveRelay(now);
    if (smaller || rebuilt) opts.onNotice?.(`That wall was ${Math.round(age / 100) / 10} seconds behind this screen, so the picture has been made lighter and started again to pull it back in step.`, 'info');
  }

  function onRelaySegment(kind: RelaySegment, bytes: Uint8Array) {
    if (kind === 'init') relayInit = bytes;
    /* The header is tiny and the television is useless without it, so it always goes through; only
       video is subject to the queue. */
    if (kind === 'chunk' && relayGate()) return;
    relayStamp = Date.now();
    watchEncoderCadence();
    for (const p of peers) {
      if (!p.relaying || !p.sessionId) continue;
      /* A display that lost its player has to be handed the header before anything else, or its
         player sits on a stream it cannot open. */
      if (kind === 'chunk' && p.relayInitNeeded) {
        if (!relayInit || !sendRelay(p.sessionId, 'init', relayInit)) continue;
        p.relayInitNeeded = false;
      }
      sendRelay(p.sessionId, kind, bytes);
    }
  }

  /* --------------------------------------------------- how much wire there actually is
     Everything above reacts to the queue on THIS laptop, and on a bad link the queue is the least
     useful thing to look at: once the gate starts throwing blocks away the queue goes short again, so
     the socket reports a healthy connection at the exact moment the connection has failed. That is why
     a wall could sit four seconds behind all lesson and never be fixed by any of the queue logic — the
     encoder kept being told the wire was fine, and the floor under it was a guess (900 kbit) rather
     than a measurement.
     One number cannot lie: how many bytes actually left this laptop per second. Measured here, once a
     second, and used for the two decisions a short queue can never make on its own —
       - how high the encoder may aim at all (relay.target), below the guessed floor when the wire is
         genuinely thin, and
       - how many pixels and how many frames are affordable in the first place (applyRelayCapture),
         which is what the direct path's ladder already does for the displays it can reach. */
  const LINK_SAMPLE_MS = 1_000;
  /** One second must be a real second before a rate is believed. */
  const LINK_MIN_SAMPLE_MS = 500;
  /* The first seconds of a fresh socket measure short no matter how wide the wire is: the path is
     still ramping up and the smoothing starts from the very first (lowest) sample. Shrinking the
     picture on those readings is what made a cast open soft and only sharpen later — so for this
     long the measurement may RAISE the picture back up but never take it down. A genuinely thin
     link is still caught the moment the grace ends, and the queue watch spends bits in the meantime. */
  const LINK_GRACE_MS = 8_000;
  /** When the current link watch started (0 = never armed). */
  let linkArmedAt = 0;
  /** Where the queue, the byte count and the clock stood at the start of the current sample. */
  let linkSampleAt = 0;
  let linkSampleSent = 0;
  let linkSampleQueued = 0;
  /** The measured carrying rate in bits per second (0 = nothing trustworthy seen yet). */
  let linkBits = 0;
  let linkTimer: number | null = null;
  let linkNoticedAt = 0;
  /** Which rung of the capture ladder is on the shared track (−1 = untouched, the teacher's own size). */
  let captureRung = -1;
  /* What each rung wants of the wire. Text on a wall is readable at 1024 pixels from the back row once
     the letters stop smearing, and on a thin link stopping the smear is the whole battle: at 1920x30 a
     slide change costs a burst of bits the wire simply does not have. Width only, never a height —
     naming a height re-crops a 4:3 PowerPoint window (see shareVideo). */
  const CAPTURE_RUNGS = [
    { need: 1_200_000, fps: 30, width: 1920 },
    { need: 700_000, fps: 15, width: 1280 },
    { need: 0, fps: 10, width: 1024 },
  ];

  /** The biggest picture this measured link can pay for. */
  function rungFor(bits: number): number {
    for (let i = 0; i < CAPTURE_RUNGS.length; i += 1) if (bits >= CAPTURE_RUNGS[i].need) return i;
    return CAPTURE_RUNGS.length - 1;
  }

  /** Put rung `rung` on the captured track (−1 = hand it back untouched). Cheap when nothing changed,
   *  so the watch below may call it every second. */
  async function applyRelayCapture(rung: number) {
    if (rung === captureRung) return;
    const track = stream?.getVideoTracks()[0] || null;
    if (!track) return;
    captureRung = rung;
    const step = rung < 0 ? CAPTURE_RUNGS[0] : CAPTURE_RUNGS[rung];
    try {
      await track.applyConstraints({ frameRate: { max: step.fps }, width: { ideal: step.width } });
    } catch { /* this browser will not re-tune a screen share: the picture stays as the teacher chose it */ }
  }

  /** Take the picture one rung smaller, because something downstream said it is arriving late.
   *  Says whether the size actually changed.
   *
   *  Monotonic on purpose. The rung is deliberately NOT given back when the recorder is restarted (see
   *  stopRelay), so a wall that is still behind after the first attempt can be taken a rung further
   *  down instead of being handed the same picture that just failed — which is what used to happen: the
   *  restart wiped the ladder, so every later complaint re-asked for the first, largest rung and the
   *  encoder was never retuned at all.
   *
   *  A measured link has the final say when it is thinner than the rung asked for; while nothing has
   *  been measured yet the ladder is walked one step at a time, not jumped to the bottom. */
  function stepDownCapture(): boolean {
    const measured = linkBits > 0 ? rungFor(linkBits) : 0;
    /* Where the picture stands now, by whichever account is further down: the judgement, the track that
       is actually running, or the wire's own measurement. One rung below that, never above. */
    const at = Math.max(encoderRung, captureRung >= 0 ? captureRung : 0, measured);
    const want = Math.min(CAPTURE_RUNGS.length - 1, at + 1);
    const changed = want !== captureRung;
    encoderRung = want;
    if (changed) void applyRelayCapture(want);
    return changed;
  }

  const stopLink = () => {
    if (linkTimer !== null) window.clearInterval(linkTimer);
    linkTimer = null;
  };

  /** One sample of the wire: bytes accepted by the socket, and how much of them is still waiting. */
  function measureLink() {
    /* A display reached directly owns the picture's size and frame rate (applyQuality). Hand the track
       back to it and leave the socket alone; that path measures its own capacity from its own stats. */
    if (peers.some((p) => p.pc && p.phase === 'live')) {
      if (captureRung >= 0) void applyRelayCapture(-1);
      return;
    }
    if (finished || !relay || !ws || ws.readyState !== WebSocket.OPEN) return;
    let queued = 0;
    try {
      queued = Math.max(0, Number(ws.bufferedAmount) || 0);
    } catch {
      return;
    }
    const now = Date.now();
    const span = now - linkSampleAt;
    const accepted = relaySent - linkSampleSent;
    const left = accepted - (queued - linkSampleQueued); // what reached the server in this window
    linkSampleAt = now;
    linkSampleSent = relaySent;
    linkSampleQueued = queued;
    /* Nothing left, or a window too short to judge: keep the previous rate. A zero read as a
       measurement would take the picture down to the floor on a laptop that merely paused. */
    if (span < LINK_MIN_SAMPLE_MS || accepted <= 0) return;
    const rate = Math.max(0, left) * 8 * (1000 / span);
    /* Smoothed, because Wi-Fi hands over its bandwidth in bursts and one lucky second of an empty
       socket is not a wide wire. */
    linkBits = linkBits ? Math.round(linkBits * 0.6 + rate * 0.4) : Math.round(rate);
    /* Four fifths of it: the signalling on this same socket and the road to the television have to eat
       too, and a rate the encoder is only just allowed to reach is a rate that stays queued. */
    relay.target(Math.round(linkBits * 0.8));
    /* The measurement may hand the picture back or take it down — except in the first seconds of a
       fresh watch (see LINK_GRACE_MS), where a short reading is normal and only sharpening is allowed. */
    const wantRung = rungFor(linkBits);
    const takingItDown = wantRung > (captureRung < 0 ? 0 : captureRung);
    if (!takingItDown || now - linkArmedAt >= LINK_GRACE_MS) void applyRelayCapture(wantRung);
    if (linkBits < 500_000 && now - linkNoticedAt > 60_000) {
      linkNoticedAt = now;
      opts.onNotice?.(
        `The network between this laptop and the classroom is carrying about ${Math.max(1, Math.round(linkBits / 1000))} kbit/s, so the wall is being sent smaller and slower on purpose: a smaller picture that arrives now rather than a sharp one that arrives several seconds late. Move closer to the access point, or close anything else using the internet, to get the sharp picture back.`,
        'info',
      );
    }
  }

  /** Point this display at the server route and make sure something is recording. Safe to call on
   *  every retry: the recorder is shared and starts only once. */
  function startRelayFor(p: Peer) {
    if (finished || !stream) return;
    if (!relay) {
      if (!relayAvailable()) {
        if (!relayBlocked) {
          relayBlocked = true;
          opts.onNotice?.('This browser cannot record the screen, so the picture can only go straight to the display — it cannot be routed through the server.', 'error');
        }
        return;
      }
      /* The recorder is told how full the outgoing queue is, so it stops producing a sharper picture
         than this network can actually carry. bufferedAmount is exactly "bytes still sitting on this
         laptop waiting to reach the server". */
      relay = startCastRelay(stream, onRelaySegment, () =>
        ws && ws.readyState === WebSocket.OPEN ? ws.bufferedAmount : 0
      );
      if (!relay) {
        relayBlocked = true;
        opts.onNotice?.('The screen could not be recorded for the server route, so the picture can only go straight to the display.', 'error');
        return;
      }
      relayMimeNow = relay.mime;
    }
    p.relaying = true;
    p.relayInitNeeded = true;
    /* The link belongs to the socket, not to the recording, so this watch is started once and left
       running: a restarted recorder must not get a fresh, optimistic idea of the wire every time the
       gate opens, and the same wire is still there when the direct path takes the picture away. */
    if (linkTimer === null) {
      linkSampleAt = Date.now();
      linkSampleSent = relaySent;
      linkSampleQueued = 0;
      linkArmedAt = Date.now(); // the grace window (see LINK_GRACE_MS) starts with the watch
      linkTimer = window.setInterval(measureLink, LINK_SAMPLE_MS);
    }
  }

  /** Begin the recording again, so that the next thing a display is handed is a container header and a
   *  keyframe — the only two things it can start from on its own.
   *
   *  This is what a stalled wall needs. The recovery used to be "send the header again", but a header
   *  without a keyframe opens a player that then waits for one the encoder may not produce for many
   *  seconds, and every block in between is painted from frames that were never sent. That is the
   *  teacher clicking through his deck while the television sits on the slide it already had.
   *  Re-starting the recorder costs a fraction of a second of picture and buys a wall that answers.
   */
  function restartRelay() {
    if (finished || !stream || !relay) return;
    const wanting = peers.filter((p) => p.relaying);
    if (!wanting.length) return;
    stopRelay(); // clears `relaying` on every peer and stops the current recorder
    wanting.forEach((p) => startRelayFor(p));
    if (!relay) {
      /* The new recorder did not start, so nothing is being recorded for these walls any more — and the
         two things that would normally notice are both inside the recording: the queue watch is driven by
         blocks coming out of it, and the peer's own recovery is not re-run once it is already LIVE. Left
         like this the wall sits on "waiting for the first picture from the server" for the rest of the
         lesson over one refused recorder start. So: keep these displays pointed at the server route, keep
         their header flag set, and try again shortly. */
      wanting.forEach((p) => { p.relaying = true; p.relayInitNeeded = true; });
      if (!relayBlocked && relayRetryTimer === null) {
        relayRetryTimer = window.setTimeout(retryRelay, RELAY_RETRY_MS);
      }
      return;
    }
    /* The recording that just started carries its own header, and onRelaySegment hands it to every
       relaying display, so none of them needs the stored one. Leaving the flag set would hand the TV
       two headers in a row and make it rebuild its player twice — a visible blink for nothing. */
    wanting.forEach((p) => { p.relayInitNeeded = false; });
  }

  /** Another attempt at a recorder that refused to start (see restartRelay). */
  function retryRelay() {
    relayRetryTimer = null;
    if (finished || relay || relayBlocked || !stream) return;
    const wanting = peers.filter((p) => p.relaying);
    if (!wanting.length) return;
    wanting.forEach((p) => startRelayFor(p));
    if (!relay && !relayBlocked && !finished && relayRetryTimer === null) {
      relayRetryTimer = window.setTimeout(retryRelay, RELAY_RETRY_MS);
    }
  }

  /** The direct path carried the picture, so this display no longer needs the server's copy. When
   *  no display needs it any more the recorder stops too — recording costs the laptop CPU. */
  function stopRelayFor(p: Peer) {
    if (!p.relaying) return;
    p.relaying = false;
    p.relayInitNeeded = false;
    p.pipeAge = 0; // the direct picture has no server delay to report
    if (!peers.some((x) => x.relaying)) stopRelay();
  }

  function stopRelay() {
    if (relay) relay.stop();
    relay = null;
    relayMimeNow = '';
    relayInit = null;
    /* A new recorder starts with nothing owing: the point of starting it again was to hand over the
       backlog. The block interval starts fresh too, or the first block of the new recording would be
       measured against the last block of the old one and look like a two-second hiccup. */
    segAt = 0;
    encoderAge = 0;
    if (relayRetryTimer !== null) { window.clearTimeout(relayRetryTimer); relayRetryTimer = null; }
    /* The judgements and the capture rung are NOT reset here.
       This function runs on every restart of the recorder, and it used to clear them — which made the
       cure defeat itself: the watch would decide the picture is too big, rebuild the recorder to give
       the wall a fresh keyframe, and in doing so forget how small the picture had already been made, so
       the next complaint asked for the largest rung again and the encoder was never retuned a second
       time. The room stayed the same number of seconds behind all lesson and nothing the laptop noticed
       could change it.
       The rung also describes the shared captured track, which carries on being small after this
       recorder stops; pretending otherwise would leave `captureRung` and reality disagreeing. A new
       lecture gets its fresh judgements in closeMedia, where the screen itself is replaced. */
    for (const p of peers) {
      p.relaying = false;
      p.relayInitNeeded = false;
      p.pipeAge = 0;
    }
  }

  const clearPeerRecovery = (p: Peer) => {
    if (p.recoveryTimer !== null) window.clearTimeout(p.recoveryTimer);
    p.recoveryTimer = null;
    p.recoveryTry = 0;
    p.recoverySince = 0;
    if (p.confirmTimer !== null) window.clearTimeout(p.confirmTimer);
    p.confirmTimer = null;
    if (p.earlyRelayTimer !== null) window.clearTimeout(p.earlyRelayTimer);
    p.earlyRelayTimer = null;
  };

  /* ------------------------------------------------------------------ adaptive quality
     A classroom cast is one laptop's uplink shared by up to three displays. At a staff room the
     laptop also has a phone tethering the internet behind it, and the encoder then does what
     encoders do: it keeps pushing the bitrate it was asked for, the router's queue fills, packets
     start coming back as NACKs, and the class watches a slide freeze for two seconds and jump.
     That is the "lag" complaint, and it is not a broken connection - it is a healthy connection
     being asked for more than the wire can carry.

     So the sender reads its own stats every four seconds and moves the whole cast down (or back
     up) a rung of the quality ladder. Slides and code tolerate a lower bitrate and a lower frame
     rate far better than they tolerate a stall, so the ladder trades smoothness for freshness.
     Judged on the WORST display, because they all share one uplink and one encoder. */
  /* A lecture wall is 1920 pixels of small text, and the direct path on the campus Wi-Fi has room:
     the top rung is set for readable letters, not for streaming video. The rungs below it are what a
     struggling uplink gets. The bottom rung is deliberately not very low: below it the picture would
     have to be soft or slow, and a wall that is slow is a wall the teacher cannot teach from. */
  const BITRATE_LADDER = [5_000_000, 3_000_000, 1_800_000, 1_100_000];
  /* The floor used to be 12 frames a second. A mouse pointer at 12 fps is not "a bit choppy", it is
     the three-second delay the teacher blames the cast on — so the rungs now stop at 20, and the
     shortfall is taken out of pixels instead (see degradationPreference in applyQuality). */
  const FRAME_LADDER = [30, 24, 20, 20];
  const TUNE_MS = 2_500;
  /* No step-downs for this long after the cast starts. The first ~10 seconds of a cast are the
     noisiest the wire will ever see: three displays are handshaking, the encoder is warming up on
     its first keyframes, and availableOutgoingBitrate is still an estimate — so the very first
     tuneQuality windows routinely "see" congestion that is only the cast being born. Acting on it
     dropped a freshly started cast onto a softer rung before the teacher had shown a single slide,
     which is exactly the "starting it showing blurry screen" complaint. A real disaster in that
     window is caught by the peer recovery paths anyway (a wall with no frames gets its own relay
     within seconds); this grace only stops the ladder from reacting to the birth pangs. */
  const TUNE_GRACE_MS = 12_000;
  /** When the current cast's quality watch started (0 = never armed). */
  let qualityArmedAt = 0;
  let qualityTimer: number | null = null;
  let qualityStep = 0;
  /** Per display: the last stats reading, so each check can measure what happened since then. */
  const lastTune = new Map<string, { nack: number; sent: number }>();

  const stopTune = () => {
    if (qualityTimer !== null) window.clearInterval(qualityTimer);
    qualityTimer = null;
    lastTune.clear();
  };

  /** Chrome honours it, the DOM lib has never heard of it. Reading and writing it through this view
   *  keeps the compiler honest without pretending the whole sender is `any`. */
  type Encodable = RTCRtpEncodingParameters & {
    degradationPreference?: 'maintain-resolution' | 'maintain-framerate' | 'balanced';
  };

  /** Pushes the current rung onto every live video sender and onto the captured track. */
  async function applyQuality() {
    const cap = BITRATE_LADDER[qualityStep];
    const fps = FRAME_LADDER[qualityStep];
    const track = stream?.getVideoTracks()[0] || null;
    // Width only, again: naming a height would re-crop a 4:3 PowerPoint window (see shareVideo).
    if (track) {
      try { await track.applyConstraints({ frameRate: { max: fps }, width: { ideal: 1920 } }); } catch { /* this player will not re-tune */ }
    }
    for (const p of peers) {
      if (!p.pc) continue;
      const snd = p.pc.getSenders().find((s) => s.track?.kind === 'video');
      if (!snd) continue;
      try {
        const params = snd.getParameters();
        const enc: Encodable | null = params.encodings && params.encodings.length ? params.encodings[0] : null;
        if (!enc) continue;
        /* A live desktop is not a film. When the encoder cannot afford both, this chooses what to
           sacrifice. Keeping resolution (the other setting, and Chrome's old behaviour here) spends a
           shortfall on frames: the wall still shows 1920 pixels, but only twice a second, and a teacher
           moving his mouse sees the cursor arrive three seconds after he moved it — the complaint this
           replaces. Keeping the frame rate spends it on pixels instead: letters go a little soft on a
           bad uplink, but his window, his cursor and his slide change arrive when he makes them.
           Softness is recoverable by moving closer to the router; a frozen wall is not. */
        enc.degradationPreference = 'maintain-framerate';
        if (enc.maxBitrate === cap && enc.degradationPreference === 'maintain-framerate') continue;
        enc.maxBitrate = cap;
        await snd.setParameters(params);
      } catch { /* rejected by this browser version: the encoder keeps its own defaults */ }
    }
  }

  async function tuneQuality() {
    if (!stream || finished) return;
    const live = peers.filter((p) => p.pc && p.phase === 'live');
    if (!live.length) return;
    const cap = BITRATE_LADDER[qualityStep];
    let worstDown = false;
    let everyOneGood = true;
    for (const p of live) {
      let stats: RTCStatsReport | null = null;
      try { stats = await p.pc!.getStats(); } catch { continue; }
      let out: any = null;
      let avail = 0;
      stats.forEach((s: any) => {
        if (s.type === 'outbound-rtp' && s.kind === 'video') out = s;
        else if (s.type === 'transport' && Number(s.availableOutgoingBitrate) > 0) avail = Number(s.availableOutgoingBitrate);
      });
      if (!out) continue; // this browser does not report outbound stats: nothing to judge by
      const nack = Number(out.nackCount) || 0;
      const sent = Number(out.packetsSent) || 0;
      const prev = lastTune.get(p.sessionId);
      lastTune.set(p.sessionId, { nack, sent });
      if (!prev || prev.sent > sent) continue; // first window of a fresh path: no history to compare
      const nackDelta = nack - prev.nack;
      const sentDelta = sent - prev.sent;
      const refused = sentDelta > 300 ? nackDelta / sentDelta : 0; // packets the display asked to resend
      const limited = String(out.qualityLimitationReason || 'none');
      const starved = avail > 0 && avail < cap * 0.6;
      if (limited === 'bandwidth' || refused > 0.03 || starved) worstDown = true;
      /* Only climb when every display is comfortable, not merely the lucky one — but "comfortable"
         must not mean "so comfortable that we could never climb back". Requiring almost twice the
         capacity of the current rung is what parked a cast on a blurry step after one bad minute: the
         uplink recovered, never reached 2x, and the room read the rest of the lecture in soft focus. */
      if (limited !== 'none' || refused > 0.02 || (avail > 0 && avail < cap * 1.3)) everyOneGood = false;
    }
    if (worstDown && Date.now() - qualityArmedAt >= TUNE_GRACE_MS && qualityStep < BITRATE_LADDER.length - 1) {
      qualityStep += 1;
      await applyQuality();
      opts.onNotice?.('Slowing the picture slightly to stop it stalling — the network cannot carry it at full quality.', 'info');
    } else if (!worstDown && everyOneGood && qualityStep > 0) {
      qualityStep -= 1;
      await applyQuality();
      opts.onNotice?.('Network recovered — picture quality restored.', 'success');
    }
  }

  const clearTimers = () => {
    if (tick !== null) window.clearInterval(tick);
    tick = null;
    stopTune();
    stopLink();
    peers.forEach(clearPeerRecovery);
  };

  /* A lecture ends when the TEACHER ends it. Two things used to decide otherwise on their own: the
     laptop going to sleep (the browser stops encoding, the displays lose their source, and the room
     sits on a black screen while the portal still says ON AIR), and the tab being hidden long enough
     for its clocks to slow down while the displays waited. So while a cast is running we ask the
     system to stay awake, and when the tab comes back into view we check the displays again at once
     instead of waiting for the next timer to be allowed to fire. A browser that refuses the ask (or
     has no such API) changes nothing else about the cast. */
  let wakeLock: WakeLockSentinel | null = null;

  const keepAwake = () => {
    if (finished || wakeLock || !navigator.wakeLock) return;
    navigator.wakeLock.request('screen').then((sentinel) => {
      /* The browser takes the lock back by itself the moment the page is hidden, and hands it to
         nobody else: the release listener only keeps our record straight. */
      sentinel.addEventListener('release', () => { if (wakeLock === sentinel) wakeLock = null; });
      if (finished) { sentinel.release().catch(() => undefined); return; }
      wakeLock = sentinel;
    }).catch(() => undefined); // not supported, or the page is not focused: the cast goes on regardless
  };

  const releaseAwake = () => {
    const lock = wakeLock;
    wakeLock = null;
    lock?.release().catch(() => undefined);
  };

  const onVisibleAgain = () => {
    if (finished || document.visibilityState !== 'visible') return;
    keepAwake();
    if (!stream) return;
    /* Coming back to the tab: anything that was still trying is given an attempt now (the timer that
       would have done it may have been throttled away), and anything already given up on while the
       tab was in the background gets another chance — the teacher never asked for it to end. */
    for (const p of peers) {
      if (p.sessionClosed || p.phase === 'live') continue;
      if (p.recoveryTimer === null) recover(p, 'Waiting for the display');
    }
  };
  document.addEventListener('visibilitychange', onVisibleAgain);

  /** keepStream = throw away the peer connections but go on sharing the same screen (Reconnect
   *  without making the teacher pick the window again). */
  const closeMedia = (keepStream = false) => {
    /* The server route goes with the peer connections it belongs to: the sessions it was feeding are
       being closed or rebuilt, and a recorder left running keeps encoding for nobody. */
    stopRelay();
    /* THIS is where a lecture ends and a new one begins, so this is where the judgements are forgiven:
       a laptop that struggled with last period's slides is not presumed guilty during this one. */
    lateRuns = 0;
    pipeLate = 0;
    pipeFixAt = 0;
    reliefAt = 0;
    segAt = 0;
    if (keepStream) {
      /* Same screen, same track — and the track is still whatever size it was taken to, so the ladder
         starts from where that track actually stands rather than from the top. */
      encoderRung = Math.max(0, captureRung);
    } else {
      /* The teacher's next choice of window arrives at its own size, so both accounts start clean. */
      encoderRung = 0;
      captureRung = -1;
    }
    if (stream && !keepStream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    for (const p of peers) {
      if (p.pc) {
        p.pc.onicecandidate = p.pc.onconnectionstatechange = p.pc.ontrack = null;
        try { p.pc.close(); } catch { /* already closed */ }
        p.pc = null;
      }
      p.remoteSet = false;
      p.queued = [];
      p.pendingLocal = null;
    }
  };

  const report = (p: Peer, status: string, reason = '') => {
    if (!p.sessionId) return;
    updateCastSession(p.sessionId, { status, reason }).catch(() => undefined);
  };

  /* The room's story, in one line. One healthy display among three is still a cast that reached
     the class — say "live on 2 of 3" and name the one that did not, rather than either a bare
     "live" (the dead TV looks fine) or a scary "failed" (two of three are showing the lesson). */
  const aggregate = () => {
    if (!peers.length) return;
    const targets: CastTarget[] = peers.map((p) => ({ screenId: p.screenId, name: p.name, phase: p.phase, detail: p.detail }));
    const live = peers.filter((p) => p.phase === 'live');
    const moving = peers.filter((p) => p.phase === 'connecting' || p.phase === 'reconnecting');
    const troubled = peers.filter((p) => p.phase === 'failed' || p.phase === 'stopped');
    const bad = troubled.map((p) => `${p.name}: ${p.detail || p.phase}`).join(' — ');
    /* The teacher is entitled to know which way the picture is travelling: the server route works,
       but it adds about a second, and if the server goes away the room loses the lesson. */
    const routed = peers.filter((p) => p.relaying);
    /* Not "about a second", which is what this sentence used to claim about a route nobody was
       measuring: the teacher could see ten seconds on the wall and was told a second, so he had no way
       to tell a broken lesson from a normal one. The display itself reports what it is showing, so the
       number here is the delay in the room. */
    const ages = routed.map((p) => p.pipeAge).filter((a) => a > 0);
    /* What the wall reports and what this laptop owes are two different stretches of the same journey:
       the wall cannot see the picture still being encoded here, because a block is stamped when it
       LEAVES the recorder, however long the recorder took to make it. Adding the two is the only way to
       tell the teacher the delay he is actually standing in. */
    const worst = Math.max(routed.length ? encoderAge : 0, ages.length ? Math.max(...ages) : 0);
    const route = routed.length
      ? ` Via the server${routed.length < peers.length ? ` for ${routed.map((p) => p.name).join(', ')}` : ''} — the classroom is on a different network.${
          worst ? ` The wall is ${(Math.round(worst / 100) / 10).toFixed(1)} s behind this screen${worst > 1200 ? ' and is being trimmed back.' : '.'}` : ' Measuring the delay to the wall…'
        }`
      : '';
    if (live.length === peers.length) {
      emit({
        targets,
        phase: 'live',
        detail: (peers.length > 1 ? `Live on all ${peers.length} displays in the room.` : 'Streaming to the classroom display.') + route,
      });
    } else if (live.length) {
      emit({ targets, phase: 'live', detail: `Live on ${live.length} of ${peers.length}${bad ? ` — ${bad}` : ''}.${route}` });
    } else if (moving.length) {
      const re = peers.some((p) => p.phase === 'reconnecting');
      /* The server told us it has the picture and no display to give it to. "Connecting…" would be a
         lie and a dead end — say who is missing and where to press. The relay sentence is dropped in
         this case: nothing is reaching anybody, so explaining the route helps nobody. */
      const absent = peers.find((p) => p.displayMissing);
      emit({
        targets,
        phase: re ? 'reconnecting' : 'connecting',
        detail: absent
          ? absent.detail
          : (peers.length === 1
            ? (re ? 'Recovering the cast…' : 'Waiting for the classroom display to answer…')
            : (re ? `Recovering ${moving.length} of ${peers.length} display(s)…` : `Connecting ${moving.length} of ${peers.length} display(s)…`)) + route,
      });
    } else if (troubled.length === peers.length && peers.every((p) => p.phase === 'stopped')) {
      emit({ targets, phase: 'stopped', detail: bad || 'The cast was closed at the displays.' });
    } else {
      emit({ targets, phase: 'failed', detail: bad || 'The classroom displays did not answer.' });
    }
  };

  /* A Wi-Fi hiccup, a TV that restarts, or a laptop that walked a few metres puts a peer connection
     in 'disconnected' and then 'failed'. It used to end the lecture on the spot. Nothing about the
     lecture ended, so nothing here ends it either: each display keeps re-offering the same screen
     over a fresh ICE path, and the only thing that stops a cast on purpose is the presenter pressing
     STOP (or the browser's own share bar). Ten minutes covers a Wi-Fi restart, a TV reboot or a
     server restart without ever asking the teacher to do anything. */
  const RECOVERY_WINDOW_MS = 10 * 60_000;
  const recoveryDelay = (n: number) => Math.min(1500 * n, 10_000);
  /** The pace once the fast window is done: a display that has already carried this lesson is retried
   *  forever, but often enough to come back on its own and rarely enough not to flood the network. */
  const SLOW_RETRY_MS = 20_000;

  /** Same screen, same session, new ICE path — no share picker, no new session on the server. */
  async function retryPeer(p: Peer) {
    p.recoveryTimer = null;
    if (finished || !p.pc || !stream) return;
    try {
      // Talk to the server again first: a lost signaling socket alone does not end the picture, and
      // the display still needs this channel to answer the new offer.
      if (!ws || ws.readyState !== WebSocket.OPEN) await socket();
    } catch {
      recover(p, 'The server casting channel is still unreachable');
      return;
    }
    /* Only the display knows whether the picture arrived, so "back to normal" needs its Live report
       as well as a path — otherwise a laptop that is quietly sending into nothing looks healthy. */
    if (p.pc.connectionState === 'connected' && p.wentLive) {
      clearPeerRecovery(p);
      p.phase = 'live';
      p.detail = '';
      aggregate();
      return;
    }
    /* A connection that never delivered a picture is not worth restarting ICE on: the display has
       already told us (or stayed silent about) this exact path. Make a new peer connection, which
       the display can take as a new offer on a fresh receiver, and try again. */
    if (!p.wentLive) {
      await rebuildPeer(p);
      return;
    }
    try {
      p.pc.restartIce?.();
      const offer = await p.pc.createOffer({ iceRestart: true });
      p.pendingLocal = offer;
      await p.pc.setLocalDescription(offer);
      send({ t: 'signal', sessionId: p.sessionId, data: { type: 'offer', sdp: offer.sdp } });
      p.phase = 'reconnecting';
      p.detail = `re-offering (try ${p.recoveryTry})`;
      aggregate();
    } catch {
      recover(p, 'That reconnect attempt did not go through');
    }
  }

  /**
   * Same session, same screen, a brand-new peer connection: only the WebRTC path is new. Needed when
   * the old path never carried a picture — the display said Failed, or stayed silent while this
   * laptop believed it was connected. Restarting ICE on the same object keeps the far end's
   * half-dead receiver; a new object gives the display a fresh offer to build a new receiver from.
   */
  async function rebuildPeer(p: Peer) {
    if (finished || !stream) return;
    if (p.pc) {
      p.pc.onicecandidate = p.pc.onconnectionstatechange = p.pc.ontrack = null;
      try { p.pc.close(); } catch { /* already closed */ }
    }
    p.pc = null;
    p.remoteSet = false;
    p.queued = [];
    p.pendingLocal = null;
    p.sessionClosed = false;
    /* The signaling channel has to be up before the new offer goes out, or the answer has nowhere
       to come back from and this round is wasted. */
    try {
      if (!ws || ws.readyState !== WebSocket.OPEN) await socket();
      else send({ t: 'join', sessionId: p.sessionId });
    } catch {
      recover(p, 'The server casting channel is still unreachable');
      return;
    }
    /* A brand-new path is a brand-new receiver on the television, which starts from its own defaults.
       The teacher's sound choice belongs to the lecture, so it goes with the new path. */
    send(soundMsg(p.sessionId));
    buildPeer(p);
    p.phase = 'reconnecting';
    p.detail = `new path (try ${p.noLiveTries + 1})`;
    aggregate();
    try {
      const offer = await negotiate(p);
      if (!offer) { recover(p, 'The screen capture stopped'); return; }
      send({ t: 'signal', sessionId: p.sessionId, data: { type: 'offer', sdp: offer.sdp } });
      armConfirm(p);
    } catch {
      recover(p, 'That reconnect attempt did not go through');
    }
  }

  /**
   * A deadline for "the display must tell me it actually has the picture". The laptop's own peer
   * connection reaching 'connected' only proves this machine is sending — the class can still be
   * looking at its idle screen. So every offer is followed by a short clock: when it runs out with
   * no Live report from the display, that display gets a fresh path, and after a few of those it is
   * called what it is instead of holding the teacher in front of a fake ON AIR.
   */
  const CONFIRM_MS = 12_000;
  const NO_LIVE_TRIES = 3;
  /* The class should not have to wait twelve seconds for a picture. Twelve seconds is the right
     length of patience for deciding that a display is switched off, and the wrong length for deciding
     that the direct path is merely slow: a router that drops the display's packets quietly leaves the
     peer connection sitting in 'connecting' with nothing to report, and the teacher stands in front of
     a blank wall watching a laptop that says ON AIR. So a second, much shorter clock runs beside the
     confirmation one. At EARLY_RELAY_MS the picture is put on the server route as well, while the
     direct attempt carries on underneath - the display still prefers a direct picture and says so, and
     then the laptop stops recording its own screen. Starting the recorder early costs a little of the
     laptop's CPU on a cast that would have gone direct anyway; it saves ten seconds of blank wall on
     every cast that would not. */
  const EARLY_RELAY_MS = 3_500;
  function armEarlyRelay(p: Peer) {
    if (p.earlyRelayTimer !== null) window.clearTimeout(p.earlyRelayTimer);
    p.earlyRelayTimer = window.setTimeout(() => {
      p.earlyRelayTimer = null;
      if (finished || p.wentLive || p.sessionClosed || p.relaying || !stream) return;
      /* A path that is already carrying frames needs nothing; everything else gets the server route
         now, because at three and a half seconds the useful question is not why the direct path is
         late but whether the class can see the slide. */
      if (p.pc && p.pc.connectionState === 'connected') return;
      startRelayFor(p);
    }, EARLY_RELAY_MS);
  }
  function armConfirm(p: Peer) {
    if (p.confirmTimer !== null) window.clearTimeout(p.confirmTimer);
    armEarlyRelay(p);
    p.confirmTimer = window.setTimeout(() => {
      p.confirmTimer = null;
      if (finished || p.wentLive || p.sessionClosed || !stream) return;
      /* Silence this long is the signal that the direct path is blocked rather than slow: on this
         campus the classroom TVs and the faculty laptops sit on different subnets, and the router in
         between drops exactly the packets a direct connection needs. So this is the moment the
         picture starts travelling through the server, while direct attempts carry on underneath. */
      startRelayFor(p);
      noLivePath(p, 'The display never confirmed the picture (TV off, asleep, or on another network?)');
    }, CONFIRM_MS);
  }

  /** One more display that did not take this path: try once more over a fresh path, and after a few
   *  of those say so plainly. The count is reset by the display's own Live report. */
  function noLivePath(p: Peer, why: string) {
    p.noLiveTries += 1;
    if (p.noLiveTries > NO_LIVE_TRIES) {
      clearPeerRecovery(p);
      /* A display being fed through the server is not a failure just because its direct path never
         came up — the lesson is on its way. Keep trying direct, and let the ten-minute window be the
         thing that finally calls it off, because that window is the only honest evidence left. */
      if (p.relaying) {
        p.phase = 'connecting';
        p.detail = 'picture going via the server — waiting for the display to confirm it';
        aggregate();
        recover(p, why);
        return;
      }
      p.phase = 'failed';
      p.detail = why.charAt(0).toLowerCase() + why.slice(1);
      aggregate();
      report(p, 'Failed', why);
      return;
    }
    emit({ receiver: 'Connecting' });
    recover(p, why);
  }

  /** Schedule another attempt instead of announcing a failure; "failed" comes only when the window runs out. */
  function recover(p: Peer, reason: string) {
    if (finished || !p.sessionId || p.recoveryTimer !== null) return;
    if (!p.recoverySince) p.recoverySince = Date.now();
    p.recoveryTry += 1;
    if (Date.now() - p.recoverySince > RECOVERY_WINDOW_MS) {
      const minutes = Math.round(RECOVERY_WINDOW_MS / 60_000);
      /* A display that has already shown this lesson to the room is not given up on while the teacher
         is still sharing: he asked for the cast to run until HE stops it, and a television whose box
         rebooted or whose access point dropped associations is exactly the case a ten-minute clock
         used to throw away mid-lecture. Keep trying, on a slow clock so a dead set is not hammered,
         and say what the room is waiting for. A display that never painted a single frame is still
         named a failure — that is the wrong television, not a bad minute, and waiting longer only
         hides it. */
      const stillSharing = Boolean(stream?.getVideoTracks().some((t) => t.readyState === 'live'));
      if (p.wentLive && stillSharing) {
        p.phase = 'reconnecting';
        p.detail = `waiting on the display (no answer for ${minutes} minutes) — the lesson resumes the moment it answers`;
        aggregate();
        p.recoverySince = Date.now(); // a fresh window on the slow clock below
        p.recoveryTry = 0;
        p.recoveryTimer = window.setTimeout(() => void retryPeer(p), SLOW_RETRY_MS);
        return;
      }
      clearPeerRecovery(p);
      p.phase = 'failed';
      p.detail = `no answer for ${minutes} minutes`;
      aggregate();
      report(p, 'Failed', reason);
      return;
    }
    p.phase = 'reconnecting';
    p.detail = `recovering (try ${p.recoveryTry})`;
    aggregate();
    p.recoveryTimer = window.setTimeout(() => void retryPeer(p), recoveryDelay(p.recoveryTry));
  }

  /**
   * The share picker again, keeping the same audio choice as the first pick. Same options as the
   * first pick on purpose (no selfBrowserSurface), so a Reconnect mid-lecture offers exactly the same
   * window list the teacher saw when he pressed START CASTING.
   */
  const pickScreen = () => navigator.mediaDevices.getDisplayMedia({
    video: shareVideo,
    audio: state.hasAudio || false,
  });

  const peerOf = (sessionId: string) => peers.find((p) => p.sessionId === sessionId);

  /**
   * One signaling socket for the whole room: it joins every session this cast opened, and the
   * server routes each display's answers back by session id. A dropped socket puts ALL displays
   * into their own recovery runs at once, which is right — the laptop's Wi-Fi is the common fault.
   */
  const socket = () =>
    new Promise<void>((resolve, reject) => {
      /* Detach the old socket's handlers before closing: this close is ours (we are reconnecting on
         purpose), so it must not read as a lost connection and start a second recovery in parallel. */
      if (ws) {
        ws.onopen = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.onmessage = null;
        try { ws.close(); } catch { /* ignore */ }
        ws = null;
      }
      const sock = new WebSocket(castSignalingUrl('faculty'));
      const fail = window.setTimeout(() => reject(new Error('Could not reach the casting channel on the server.')), 8000);
      sock.onopen = () => {
        window.clearTimeout(fail);
        ws = sock;
        sock.send(JSON.stringify({ t: 'hello', role: 'faculty' }));
        /* Re-joining after a Wi-Fi drop puts the display's player back on the server, and it may have
           restarted its own player meanwhile. Carrying the sound switch with the join means the room
           hears what the teacher chose, not what a restarted television guesses. */
        for (const p of peers) {
          sock.send(JSON.stringify({ t: 'join', sessionId: p.sessionId }));
          sock.send(JSON.stringify(soundMsg(p.sessionId)));
        }
        resolve();
      };
      sock.onerror = () => {
        window.clearTimeout(fail);
        reject(new Error('The casting channel refused the connection.'));
      };
      sock.onclose = () => {
        // A server restart or a dropped Wi-Fi shows up here first. It is not the end of the lecture:
        // the recovery runs that fix the media paths reconnect this socket and re-join.
        for (const p of peers) {
          if (p.phase === 'live' || p.phase === 'connecting' || p.phase === 'reconnecting') {
            recover(p, 'Signaling lost from the server');
          }
        }
      };
      sock.onmessage = (ev) => {
        let msg: any;
        try { msg = JSON.parse(String(ev.data)); } catch { return; }
        if (msg.t === 'reject') {
          // The server refused something outright; with no session id to point at, every peer is
          // equally affected, so say it once and fail them all.
          emit({ phase: 'failed', detail: String(msg.reason || 'The server refused the cast.') });
          return;
        }
        const p = peerOf(String(msg.sessionId || ''));
        if (!p) return;
        if (msg.t === 'signal') handleRemote(p, msg.data).catch(() => undefined);
        if (msg.t === 'session-state') {
          const via = msg.via === 'relay' || msg.via === 'webrtc' ? (msg.via as 'relay' | 'webrtc') : '';
          sessionState(p, String(msg.status || ''), String(msg.reason || ''), via);
        }
        /* The display's player was thrown away while its link to the server was down, and it is
           listening again: it needs the container header before any further video means anything. */
        if (msg.t === 'relay-sync') {
          p.relayInitNeeded = true;
          p.displayMissing = false;
          /* The wall asked to start over, so start the recording over — a header alone is not a start.
             Done after the flag so the peer is back in the relaying list first.
             Not while the laptop is holding back picture on purpose: a fresh recording would join the
             same full queue and be dropped like the rest, churning the encoder for nothing. The gate
             starts the recording by itself the moment the socket has drained, and that start carries
             this display its header. */
          if (!relayGated) restartRelay();
        }
        /* The wire to this television is full: it is being handed less than this laptop is pushing, so
           the picture is queuing up as delay rather than arriving. Smaller and faster beats sharper
           and late — a slide that shows up a second after it is clicked is what a class needs. */
        if (msg.t === 'relay-slow') relay?.squeeze();
        /* The wall's own report of how late it is: the stamp of the newest block it has painted, which
           this laptop put on that block as it left. Measured here, on this laptop's clock, twice — so it
           needs no clock agreement between the two machines, and it is the first number that covers the
           whole journey rather than the part of it this laptop can see. */
        if (msg.t === 'relay-echo') {
          const stamp = Number(msg.stamp) || 0;
          const age = stamp > 0 ? Date.now() - stamp : -1;
          /* Negative means a display with a faster clock or a stale stamp; over two minutes means the
             same. Either way the figure is meaningless and must not be used to steer anything. */
          if (age >= 0 && age < 120_000) { watchPipeAge(p, age); aggregate(); }
        }
        /* The server has this display's picture in hand and nowhere to put it: the TV's own player is
           not on the server. Without this the teacher sits in front of "Waiting for the classroom
           display to answer…" for a whole lesson while the actual problem is a television sitting on
           its home screen, so name it and say what to press. */
        if (msg.t === 'display-missing') {
          p.displayMissing = true;
          p.detail = `The ${p.name} player is not connected to the server. Open the Nexora TV player on that display and press "Save & Launch Fullscreen TV Player".`;
          aggregate();
        }
      };
    });

  async function handleRemote(p: Peer, data: any) {
    if (!p.pc || !data) return;
    if (data.sdp) {
      if (data.type === 'answer') {
        await p.pc.setRemoteDescription({ type: 'answer', sdp: String(data.sdp) });
        p.remoteSet = true;
        for (const c of p.queued) { try { await p.pc.addIceCandidate(c); } catch { /* stale */ } }
        p.queued = [];
        aggregate();
      } else if (data.type === 'offer') {
        await p.pc.setRemoteDescription({ type: 'offer', sdp: String(data.sdp) });
        p.remoteSet = true;
        const answer = await p.pc.createAnswer();
        await p.pc.setLocalDescription(answer);
        send({ t: 'signal', sessionId: p.sessionId, data: { type: 'answer', sdp: p.pc.localDescription?.sdp } });
      }
      return;
    }
    if (data.candidate !== undefined) {
      if (p.remoteSet) { try { await p.pc.addIceCandidate(data.candidate); } catch { /* stale */ } }
      else p.queued.push(data.candidate);
    }
  }

  /**
   * What the server says about one display's session. Two very different things say "Ended": a
   * person at the display (or an admin) closed this cast — a decision, respected; and the server's
   * own tidy job giving up during a Wi-Fi restart — nobody decided anything, the lecture is still
   * happening, so that one display quietly gets a fresh session for the same class while the rest
   * of the room never notices. A dead display must never take the healthy ones down with it.
   */
  function sessionState(p: Peer, st: string, why: string, via: 'relay' | 'webrtc' | '' = '') {
    if (st === 'Live') {
      /* The display saying it: the picture is on the wall. This is the only thing that makes a cast
         live, and it also forgives everything the laptop guessed wrongly on the way there. */
      clearPeerRecovery(p);
      p.wentLive = true;
      p.noLiveTries = 0;
      /* Which way it arrived decides what happens next: over the direct path the server's copy is
         dead weight and stops; through the server it has to keep flowing, or the wall goes blank. */
      if (via === 'webrtc') stopRelayFor(p);
      /* The display says it is playing the server route, so that route has to be alive here — if a
         recovery already let go of it, take it up again rather than leave the wall on its own tail. */
      else if (via === 'relay' && !p.relaying) startRelayFor(p);
      if (via) p.mediaVia = via;
      p.displayMissing = false;
      p.phase = 'live';
      p.detail = '';
      emit({ receiver: st });
      aggregate();
      return;
    }
    if (finished) return;
    if (st === 'Ended') {
      clearPeerRecovery(p);
      p.sessionClosed = true;
      const reason = why || 'The classroom display closed the cast.';
      /* Only a person ends a lecture. Everything else the server can hand back — its own tidy job
         during a Wi-Fi restart, a socket that went quiet, a player that restarted while the teacher
         kept talking — is a machine, and a machine does not decide when a class is over. These four
         sentences are the whole vocabulary of human decisions on the server. */
      const someoneDecided = /stopped by presenter|terminated by admin|casting disabled by admin|replaced by admin override/i.test(reason);
      const stillSharing = Boolean(stream?.getVideoTracks().some((t) => t.readyState === 'live'));
      if (!someoneDecided && p.wentLive && stillSharing) {
        p.phase = 'reconnecting';
        p.detail = 'session dropped, reopening';
        aggregate();
        void reopenPeer(p, stream as MediaStream).catch(() => {
          p.phase = 'stopped';
          p.detail = 'closed';
          aggregate();
        });
        return;
      }
      p.phase = 'stopped';
      p.detail = peers.length > 1 ? 'closed at this display' : reason;
      if (peers.length === 1) p.detail = `${reason} — the room is back to its normal signage. Press Reconnect to take it again.`;
      aggregate();
      return;
    }
    if (st === 'Failed') {
      if (!p.wentLive) {
        // The display refused this path. Another path is worth a few real tries (the TV's receiver
        // may have been mid-restart); after that the message is honest, because a classroom that
        // never took the picture is not a lecture.
        noLivePath(p, why || 'the display could not accept the stream');
        return;
      }
      // The display retries on its own too; join that effort instead of announcing an end.
      emit({ receiver: 'Connecting' });
      recover(p, why || 'The display dropped the stream');
    }
  }

  /* What the picker actually handed over: the whole screen, one window, or one browser tab.
     The three behave differently and the difference is invisible on the TVs: a window or a tab that
     gets minimised or hidden stops producing frames, and the class is left looking at a frozen
     picture with nothing anywhere saying why. Say it once at the start, and say it again the moment
     the frames stop ("mute" is what the browser calls it) and again when they come back. */
  function surfaceOf(t: MediaStreamTrack): string {
    try {
      return String((t.getSettings() as MediaTrackSettings & { displaySurface?: string }).displaySurface || '');
    } catch {
      return '';
    }
  }

  function attachStream(s: MediaStream) {
    stream = s;
    const video = s.getVideoTracks()[0];
    const surface = video ? surfaceOf(video) : '';
    if (surface === 'window') {
      opts.onNotice?.(
        'You are sharing one window only. Minimise it or put it behind another program and the classroom sees a frozen picture — for a full lecture pick "Your Entire Screen" instead.',
        'info',
      );
    } else if (surface === 'browser') {
      opts.onNotice?.(
        'You are sharing one browser tab: only that tab goes to the display, your other tabs and the desktop stay private.',
        'info',
      );
    }
    /* Sound the teacher asked for and did not get. This is a browser rule, not a bug in the cast:
       Chrome and Edge hand over sound only for a shared "Chrome tab" with "Also share tab audio"
       ticked, and Firefox does not capture shared sound at all - a whole-screen or window share
       simply arrives with no audio track, and the display is then silent with nothing saying why.
       Say it at once, in the one form that actually fixes it. */
    if (lastStart?.audio && !s.getAudioTracks().length) {
      opts.onNotice?.(
        surface === 'browser'
          ? 'The class will get the picture but no sound: the browser returned no audio track. Stop, then Start casting again, pick the same tab and tick "Also share tab audio" in the little box at the top of the picker.'
          : 'The class will get the picture but no sound. Chrome only shares sound from a "Chrome tab" with "Also share tab audio" ticked - a whole screen or a window carries no audio. Stop, then Start casting again, choose the Chrome tab that plays the video and tick that box.',
        'error',
      );
    }
    if (video) {
      video.addEventListener('mute', () => {
        if (finished) return;
        opts.onNotice?.(
          surface === 'monitor'
            ? 'The displays have stopped receiving new frames — check the laptop has not gone to sleep.'
            : 'The shared window is minimised or hidden, so the class is looking at a frozen frame. Put it back on screen — or Stop and share "Your Entire Screen" next time.',
          'error',
        );
      });
      video.addEventListener('unmute', () => {
        if (!finished) opts.onNotice?.('The picture is moving again.', 'success');
      });
    }
    s.getTracks().forEach((t) => {
      t.addEventListener('ended', () => {
        if (!finished) {
          opts.onNotice?.('Screen sharing was stopped in the browser bar.', 'info');
          void api.stop('sharing stopped');
        }
      });
    });
    emit({
      hasVideo: s.getVideoTracks().length > 0,
      hasAudio: s.getAudioTracks().length > 0,
      detail:
        (surface === 'monitor'
          ? 'Entire screen shared.'
          : surface === 'window'
            ? 'Single window shared.'
            : surface === 'browser'
              ? 'Single browser tab shared.'
              : 'Screen ready.') +
        (s.getAudioTracks().length
          ? ' Audio on.'
          : lastStart?.audio
            ? ' No sound reached the browser — see the notice.'
            : ' (sound not asked for).'),
    });
  }

  /** Prepares the offer and returns it — callers send it, so nobody has to re-read the peer's field
   *  (which TypeScript has already narrowed to null a few lines above). */
  async function negotiate(p: Peer) {
    if (!p.pc || !stream) return null;
    p.pc.getSenders().forEach((snd) => { try { p.pc!.removeTrack(snd); } catch { /* ignore */ } });
    stream.getTracks().forEach((t) => p.pc!.addTrack(t, stream!));
    const offer = await p.pc.createOffer();
    p.pendingLocal = offer;
    await p.pc.setLocalDescription(offer);
    return offer;
  }

  function buildPeer(p: Peer) {
    p.pc = new RTCPeerConnection({ iceServers: iceList });
    p.pc.onicecandidate = (ev) => {
      if (ev.candidate) send({ t: 'signal', sessionId: p.sessionId, data: { candidate: ev.candidate.toJSON() } });
      else emit({ ice: 'ICE gathering finished.' });
    };
    p.pc.onconnectionstatechange = () => {
      if (!p.pc) return;
      const c = p.pc.connectionState;
      emit({ ice: `Peer connection (${p.name}): ${c}.` });
      if (c === 'connected') {
        /* 'connected' is this laptop's opinion, not the room's: a path can be perfectly open while
           the TV never takes the stream (old decoder, autoplay blocked, a receiver that restarted
           after the offer). Only the display's own Live report makes it live — which is also the
           difference between a lecture that works and one the teacher believes is running alone. */
        if (p.wentLive) {
          clearPeerRecovery(p);
          p.phase = 'live';
          p.detail = '';
          aggregate();
          return;
        }
        p.phase = 'connecting';
        p.detail = 'sending — the display has not confirmed the picture';
        aggregate();
      } else if (c === 'connecting') {
        p.phase = 'connecting';
        p.detail = 'setting up the path';
        aggregate();
      } else if (c === 'disconnected') {
        // The browser often fixes a 'disconnected' by itself in a second or two; if it has not,
        // recover() starts the re-offer run. Either way the lecture goes on — nothing ends it here.
        p.phase = 'reconnecting';
        p.detail = 'path hiccup';
        aggregate();
        window.setTimeout(() => recover(p, `The direct path to ${p.name} dropped`), 3000);
      } else if (c === 'failed') {
        /* A path that was working and broke gets ten minutes of trying (a Wi-Fi restart, a TV
           reboot). A path that never carried a picture gets a few fresh ones and then an honest
           message — neither a hopeless single try nor minutes of pretending the class is fine. */
        if (!p.wentLive) {
          /* The browser has just said this route is dead, so the class should not have to wait for
             the rest of the confirm clock to find out. The server route starts now; the fresh direct
             attempts carry on underneath it and take the picture back the moment one of them lands. */
          startRelayFor(p);
          noLivePath(p, `No direct path to ${p.name} (TV off, asleep, or on another network?)`);
        } else recover(p, `The direct path to ${p.name} broke`);
      } else if (c === 'closed') {
        p.sessionClosed = true;
        p.phase = 'stopped';
        p.detail = 'closed';
        aggregate();
      }
    };
  }

  const startTick = () => {
    if (tick !== null) window.clearInterval(tick);
    let seconds = 0;
    tick = window.setInterval(() => emit({ seconds: (seconds += 1) }), 1000);
  };

  /**
   * One display's session was closed by the server's tidy-up while the teacher was still sharing.
   * Nothing to ask him: get a fresh session for the same screen and the same class (force, because
   * the row he just lost is still the "current" one) and carry on with the same captured stream.
   */
  async function reopenPeer(p: Peer, s: MediaStream) {
    /* Same lecture, same classroom — and the same claim about it. A cast that was started as "not on
       today's list" must reopen the same way, or the recovery hits the 403 meant for someone picking
       a class that is not his and the room loses the picture for good. */
    const res = await startCastSession({
      screenId: p.screenId,
      lectureId: lastStart?.lectureId,
      force: true,
      unscheduled: lastStart?.unscheduled,
    });
    const next = res.sessions?.[0] || res.session;
    if (!next?.id) throw new Error('no session');
    /* Set the id before the socket (re)builds: socket() joins every peer's current session, and the
       display is already listening on the new one. */
    if (p.pc) {
      p.pc.onicecandidate = p.pc.onconnectionstatechange = p.pc.ontrack = null;
      try { p.pc.close(); } catch { /* already closed */ }
    }
    p.sessionId = next.id;
    p.name = next.screenName || p.name;
    p.sessionClosed = false;
    p.remoteSet = false;
    p.queued = [];
    p.pendingLocal = null;
    // A fresh session on a fresh peer connection: this display has not confirmed a picture on it yet.
    p.wentLive = false;
    p.noLiveTries = 0;
    // The old server route fed the old session; this one starts with nothing on the way and no
    // route decided, so the confirm timer underneath gets its normal chance first.
    stopRelayFor(p);
    p.mediaVia = '';
    p.phase = 'connecting';
    p.detail = 'reopened';
    aggregate();
    if (!ws || ws.readyState !== WebSocket.OPEN) await socket(); // its onopen carries join + sound for every peer
    else {
      send({ t: 'join', sessionId: p.sessionId });
      /* A reopened session is a brand-new one as far as the server is concerned, so it has nothing
         remembered about this lecture: without this the display would come back on its own defaults
         and the room would lose the sound the teacher had already set. */
      send(soundMsg(p.sessionId));
    }
    buildPeer(p);
    stream = s;
    const offer = await negotiate(p);
    send({ t: 'signal', sessionId: p.sessionId, data: { type: 'offer', sdp: offer?.sdp } });
    armConfirm(p);
  }

  const api: FacultyCast = {
    get state() {
      return state;
    },

    async describeIce() {
      try {
        const list = await getIceServers();
        return list.length ? list.map((s) => String(s.urls)).join(', ') : 'LAN only — no STUN server configured on this server.';
      } catch {
        return iceList.length ? iceList.map((s) => s.urls).join(', ') : 'LAN only.';
      }
    },

    /**
     * The teacher pressed START CASTING for a classroom (classroomId) or a single display
     * (screenId). The server answers with one session per display in the room and tells us which
     * ones it could not start (TV off, another cast running) — those are reported, they are not a
     * failure of the whole lecture.
     */
    async start(args) {
      if (!window.isSecureContext || !navigator.mediaDevices?.getDisplayMedia) {
        throw new Error('Screen sharing needs this page over HTTPS (or localhost).');
      }
      finished = false;
      // A new cast gets its own chance to complain about a missing server route — the old cast's
      // complaint belongs to the old browser session, and the teacher may well have fixed something.
      relayBlocked = false;
      lastStart = { screenId: args.screenId, classroomId: args.classroomId, screenIds: args.screenIds, lectureId: args.lectureId, audio: args.audio, force: args.force, unscheduled: args.unscheduled };
      peers = [];
      emit({ ...base, phase: 'starting', detail: 'Choose what to share…' });

      /* The picker first, the session second: the share grant is tied to the user gesture, and an
         await before getDisplayMedia makes Chrome refuse the picker. If the server then says no
         (busy display, casting off) we stop the tracks we just took so the bar disappears. */
      let media: MediaStream;
      try {
        media = await navigator.mediaDevices.getDisplayMedia({ video: shareVideo, audio: args.audio });
      } catch {
        throw new Error('Sharing was cancelled — nothing was sent to the classroom.');
      }
      /* What the encoder should optimise for. This is the same trade as degradationPreference below,
         stated the way the track itself states it. It used to be "detail" — keep the letters sharp, put
         up with fewer frames — which is right for a slide nobody touches and wrong for what a teacher
         actually does: move a window, click a link, type. On "detail" those actions sat in the encoder
         until the next frame was affordable, and the room watched a wall that had stopped answering.
         "motion" tells the encoder that arriving now matters more than arriving crisp; the resolution
         gives way instead of the frame rate. */
      try { media.getVideoTracks()[0].contentHint = 'motion'; } catch { /* old player, no hint support */ }
      qualityStep = 0;
      lastTune.clear();
      let res;
      try {
        res = await startCastSession({
          screenId: args.screenId,
          classroomId: args.classroomId,
          screenIds: args.screenIds,
          lectureId: args.lectureId,
          force: args.force,
          unscheduled: args.unscheduled,
        });
      } catch (e) {
        media.getTracks().forEach((t) => t.stop());
        throw e;
      }
      const list = res.sessions?.length ? res.sessions : res.session ? [res.session] : [];
      if (!list.length) {
        media.getTracks().forEach((t) => t.stop());
        throw new Error('The server could not start a cast for that classroom.');
      }
      iceList = res.iceServers || [];
      stream = media;
      peers = list.map((s) => ({
        sessionId: s.id,
        screenId: s.screenId,
        name: s.screenName || s.screenId,
        pc: null,
        pendingLocal: null,
        remoteSet: false,
        queued: [],
        wentLive: false,
        noLiveTries: 0,
        confirmTimer: null,
        earlyRelayTimer: null,
        sessionClosed: false,
        relaying: false,
        relayInitNeeded: false,
        displayMissing: false,
        pipeAge: 0,
        mediaVia: '',
        phase: 'connecting' as TargetPhase,
        detail: 'starting',
        recoveryTimer: null,
        recoveryTry: 0,
        recoverySince: 0,
      }));
      for (const sk of res.skipped || []) {
        opts.onNotice?.(`${sk.name}: skipped (${sk.reason}) — everything else in the room is getting the lesson.`, 'error');
      }
      emit({
        sessionId: peers[0].sessionId,
        screenId: peers[0].screenId,
        phase: 'connecting',
        detail: peers.length > 1 ? `Connecting ${peers.length} displays…` : 'Waiting for the classroom display to answer…',
      });
      try {
        await socket();
      } catch (e) {
        closeMedia();
        peers = [];
        emit({ phase: 'failed', detail: (e as Error).message, targets: [] });
        throw e;
      }
      attachStream(media);
      try {
        for (const p of peers) {
          buildPeer(p);
          const offer = await negotiate(p);
          send({ t: 'signal', sessionId: p.sessionId, data: { type: 'offer', sdp: offer?.sdp } });
          armConfirm(p);
        }
      } catch (e) {
        closeMedia();
        emit({ phase: 'failed', detail: `Could not prepare the stream: ${(e as Error).message}`, targets: state.targets });
        throw e;
      }
      aggregate();
      for (const p of peers) report(p, 'Connecting');
      startTick();
      keepAwake(); // the lesson holds until he ends it, so keep the machine that carries it awake
      /* Cap the encoder from the first second, then watch the wire: an uncapped screen share happily
         asks for 8 Mbps and loses it in pieces, which the room sees as a freeze. */
      void applyQuality();
      if (qualityTimer !== null) window.clearInterval(qualityTimer);
      qualityArmedAt = Date.now(); // the grace window (see TUNE_GRACE_MS) starts with the cast
      qualityTimer = window.setInterval(() => void tuneQuality(), TUNE_MS);
    },

    /** The presenter's own STOP: ends every session of this room (each display goes back to its
     *  normal signage) and gives up the share. */
    async stop(reason = 'stopped by faculty') {
      finished = true;
      clearTimers();
      releaseAwake(); // his laptop may sleep again now — the lesson is over by his hand, not ours
      for (const p of peers) {
        send({ t: 'leave', sessionId: p.sessionId, reason });
        void stopCastSession(p.sessionId, reason).catch(() => undefined);
      }
      closeMedia();
      peers = [];
      if (ws) {
        ws.onclose = null;
        try { ws.close(); } catch { /* ignore */ }
        ws = null;
      }
      emit({ ...base, phase: 'stopped', detail: 'Stopped. The classroom is back to its normal display.' });
    },

    /**
     * Reconnect after a hard failure: fresh sessions for the same class and the same room, the same
     * captured screen if the browser is still sharing it, otherwise the picker once more. The
     * teacher does not have to re-choose anything he chose before.
     */
    async reconnect() {
      if (!lastStart) throw new Error('Nothing to reconnect — start a new cast.');
      const alive = stream?.getVideoTracks().some((t) => t.readyState === 'live');
      if (!alive) {
        stream = await pickScreen();
      }
      finished = false;
      const res = await startCastSession({
        screenId: lastStart.screenId,
        classroomId: lastStart.classroomId,
        screenIds: lastStart.screenIds,
        lectureId: lastStart.lectureId,
        force: true,
        unscheduled: lastStart.unscheduled,
      });
      const list = res.sessions?.length ? res.sessions : res.session ? [res.session] : [];
      if (!list.length) throw new Error('The classroom displays are not available yet.');
      iceList = res.iceServers || iceList;
      const s = stream as MediaStream;
      closeMedia(true);
      peers = list.map((x) => ({
        sessionId: x.id,
        screenId: x.screenId,
        name: x.screenName || x.screenId,
        pc: null,
        pendingLocal: null,
        remoteSet: false,
        queued: [],
        wentLive: false,
        noLiveTries: 0,
        confirmTimer: null,
        earlyRelayTimer: null,
        sessionClosed: false,
        relaying: false,
        relayInitNeeded: false,
        displayMissing: false,
        pipeAge: 0,
        mediaVia: '',
        phase: 'connecting' as TargetPhase,
        detail: 'reconnecting',
        recoveryTimer: null,
        recoveryTry: 0,
        recoverySince: 0,
      }));
      for (const sk of res.skipped || []) {
        opts.onNotice?.(`${sk.name}: still skipped (${sk.reason}).`, 'error');
      }
      emit({
        sessionId: peers[0].sessionId,
        screenId: peers[0].screenId,
        phase: 'connecting',
        detail: 'Reconnecting the room…',
      });
      await socket();
      for (const p of peers) {
        buildPeer(p);
        stream = s;
        await negotiate(p);
        send({ t: 'signal', sessionId: p.sessionId, data: { type: 'offer', sdp: p.pendingLocal?.sdp } });
        armConfirm(p);
        report(p, 'Connecting');
      }
      aggregate();
      startTick();
    },

    /**
     * The teacher's sound switch, sent to every display of the room.
     *
     * Off is always allowed — a player can be told to be quiet at any moment. On is carried the same
     * way, and a television that still refuses sound without a press reports that back rather than
     * sitting silent while the panel claims the room can hear.
     */
    setSound(on) {
      soundOn = Boolean(on);
      for (const p of peers) send(soundMsg(p.sessionId));
      emit({});
    },

    /**
     * The room's loudness, from his slider. This is the level each display's player plays at; the
     * television's own speaker setting still sits on top of it, which is the one thing a browser is
     * not allowed to reach, so the card says so rather than promising a full remote control.
     */
    setVolume(level) {
      const asked = Number(level);
      // A slider is human, so it is clamped instead of trusted: 1.5 or -3 become 1 and 0.
      soundLevel = Number.isFinite(asked) ? Math.min(1, Math.max(0, asked)) : 1;
      for (const p of peers) send(soundMsg(p.sessionId));
      emit({});
    },

    attachPreview(el) {
      if (!el) return;
      /* The controls call this on every render and once a second as a safety net, so re-assigning an
         already-attached stream used to happen about once a second. Chrome tears the frame down and
         re-binds on every assignment, which the teacher sees as the preview box going black for a
         beat, over and over, while the room's picture stays perfect. Only touch the element when it
         actually differs from what we have, or when playback stalled. */
      if (el.srcObject !== stream) el.srcObject = stream;
      el.muted = true;
      if (stream && el.paused) void el.play().catch(() => undefined);
    },

    dispose() {
      finished = true;
      clearTimers();
      releaseAwake();
      document.removeEventListener('visibilitychange', onVisibleAgain);
      closeMedia();
      peers = [];
      if (ws) {
        ws.onclose = null;
        try { ws.close(); } catch { /* ignore */ }
        ws = null;
      }
    },
  };
  return api;
}
