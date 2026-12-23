/**
 * Receiver side of Smart Cast, used by the existing TV player page.
 *
 * The TV never guesses about its own hardware: it reports what this browser can actually do
 * (RTCPeerConnection + media playback) and only then accepts a stream. The picture normally arrives
 * as a WebRTC media stream from the faculty laptop directly, with the Node server passing small JSON.
 *
 * When the classroom is on a different network to the laptop, that direct path cannot always be made
 * to work: signalling (outbound) gets through, the picture (inbound to the laptop) does not. In that
 * case the laptop records the same screen and pushes it down the WebSocket this TV already holds,
 * and the server forwards it. Those bytes land in onRelayBytes below and are played with MediaSource,
 * which is why this file has to know about both routes and always prefers the direct one.
 */
import { useEffect, useRef, useState } from 'react';
import {
  castSignalingUrl,
  reportCastingCapabilityAsDevice,
  reportSessionStatusAsDevice,
} from '../api/castingApi';

export type ReceiverStatus =
  | 'ready'
  | 'waiting'
  | 'connecting'
  | 'receiving'
  | 'lost'
  | 'ended'
  /**
   * Another player opened this same screen id somewhere else (a laptop tab left on the TV's address
   * is the usual one), and the server gave the screen to it. Only one player can hold a screen, so
   * this one stands down instead of reconnecting forever — and says why on the screen, because
   * otherwise the room sees plain signage and the portal insists the display is ready.
   */
  | 'taken';

/**
 * A lecture cue comes from the server's timetable clock, not from anyone clicking a button.
 * The player only displays it — signage keeps playing, nothing is accepted or streamed.
 */
export interface LectureCue {
  at: 'soon' | 'now';
  facultyName: string;
  subject: string;
  classLabel: string;
  startTime: string;
  /** Local epoch ms when this cue stops being shown (the server sends the lecture's own clock). */
  until: number;
  /**
   * The admin switched on "open the classroom screen by itself", so a "starting now" cue takes the
   * screen over full-screen instead of sitting in the corner. Only the display can open itself —
   * the faculty's laptop still needs a person to press START CASTING.
   */
  autoOpen: boolean;
}

export interface ReceiverState {
  status: ReceiverStatus;
  detail: string;
  sessionId: string;
  facultyName: string;
  seconds: number;
  /** What this browser really supports, reported to the server once per connection. */
  capable: boolean;
  connection: string;
  cue: LectureCue | null;
  /**
   * The picture arrived but this TV would not start playing it by itself (smart-TV browsers block
   * autoplay until a person touches the page). Without this flag the room sees a black screen with
   * nothing to press, which reads as "the cast did not come through" when it did.
   */
  needsPlay: boolean;
  /**
   * The picture is playing but this TV will not let it carry sound until someone touches the
   * remote — browsers only allow unmuting after a real press. The lecture is visible meanwhile;
   * this flag is what tells the room one button press brings the voice.
   */
  needsSound: boolean;
  /**
   * Does the picture that arrived carry sound at all?
   *
   * A television cannot tell the difference between "the sound is shut behind the autoplay rule, one
   * press of the remote opens it" and "nothing with sound ever left the laptop" — both look and
   * measure exactly the same, silence. Telling the room to press a button for the second one sends a
   * teacher back to the remote while the real problem is on the laptop, so the two are reported
   * apart: this flag is false when the incoming stream has no audio track to switch on.
   */
  sourceAudio: boolean;
}

export interface ReceiverOptions {
  screenId: string;
  /** Only true when casting was switched on for this screen by the admin. */
  enabled: boolean;
  onState: (state: ReceiverState) => void;
  onNotice?: (text: string, tone?: 'info' | 'success' | 'error') => void;
}

export interface TvReceiver {
  readonly state: ReceiverState;
  attachVideo(el: HTMLVideoElement | null): void;
  /** Start the picture when this TV refused to play it by itself (the "Play on this TV" button). */
  resume(): void;
  dispose(): void;
}

/** How often this player tells the server it is still there, on the cast socket. Comfortably inside
 *  the two-round silence window the server allows (2 × 20 s), with room for a slow TV. */
const KEEPALIVE_MS = 12_000;

const base: ReceiverState = {
  status: 'ready',
  detail: '',
  sessionId: '',
  facultyName: '',
  seconds: 0,
  capable: false,
  connection: '',
  cue: null,
  needsPlay: false,
  needsSound: false,
  sourceAudio: false,
};

/** Honest capability probe — nothing is assumed about the TV or the LAN port. */
export function webrtcCapable(): boolean {
  return (
    typeof RTCPeerConnection !== 'undefined' &&
    typeof MediaStream !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof document.createElement('video').canPlayType === 'function'
  );
}

export function createTvReceiver(opts: ReceiverOptions): TvReceiver {
  let state: ReceiverState = { ...base, capable: webrtcCapable() };
  let ws: WebSocket | null = null;
  /** Set when the server hands this screen to another player: stand down, do not reconnect. */
  let superseded = false;
  let pc: RTCPeerConnection | null = null;
  let stream: MediaStream | null = null;
  let video: HTMLVideoElement | null = null;
  let remoteSet = false;
  let queued: RTCIceCandidateInit[] = [];
  let tick: number | null = null;
  let backTimer: number | null = null;
  let retryTimer: number | null = null;
  let wsTimer: number | null = null;
  let cueTimer: number | null = null;
  /** The player's own "still here" beat on the cast socket — see KEEPALIVE_MS. */
  let keepTimer: number | null = null;
  let closed = false;
  /** The ICE servers that came with this session. Kept so the peer connection can be rebuilt later
   *  (buildPeer is otherwise only ever called once, when the session starts). */
  let sessionIce: { urls: string }[] = [];
  /** How many fresh peer connections this TV has opened for the current session. */
  let liveTries = 0;
  /** Has a frame actually been drawn for this session? "Live" is reported only after that. */
  let announced = false;
  /** Is the "someone pressed the remote, let the sound in" listener installed? */
  let gestureHooked = false;
  /** Has someone already unlocked the sound with a real press? A re-attached video must stay unmuted. */
  let soundOn = false;
  /** Where the teacher's "Sound on the TV" switch stands for this room. It belongs to the television,
   *  not to one lecture: a player that restarts mid-class comes back with the sound where he left it. */
  let wantedSound = true;
  /** Where the teacher's TV-volume slider stands, 0 to 1, for the whole class. */
  let wantedVolume = 1;
  /** The listener that lets one press of the remote open the sound, while one is still needed. */
  let wakeGesture: (() => void) | null = null;
  /** How many times the cast socket has been reopened in a row — drives the reconnect spacing. */
  let wsTries = 0;
  /** When this session started, for the "nothing ever painted" bound in retryFromHere. */
  let noPictureSince = 0;
  /** Whether THIS session has painted a single frame yet. A session that has shown the lecture to the
   *  room is never abandoned over a drop; only one that never showed anything is given a time limit. */
  let everPainted = false;
  /** The frozen-picture watchdog (see startWatch): its timer and its reading of the last check. */
  let watchTimer: number | null = null;
  let lastRxBytes = -1;
  let watchQuiet = 0;

  /* ------------------------------------------------------------------ *
   * The server-routed picture (fallback when the direct path is blocked)
   * ------------------------------------------------------------------ */
  /** The MediaSource the relayed blocks are poured into, while the server route is in use. */
  let ms: MediaSource | null = null;
  let sb: SourceBuffer | null = null;
  /** Object URL ms is exposed as — revoked when the sink goes away, or the page leaks a blob. */
  let relayUrl = '';
  /** Blocks waiting for the player to finish its current append (appends must not overlap). Each
   *  carries the laptop's stamp with it, so the one the player has just accepted can be reported back
   *  as the moment this wall has reached — a shared "last stamp seen" variable would be wrong, because
   *  several blocks sit in this queue at once. */
  let pending: { s: number; b: ArrayBuffer }[] = [];
  /** True once the browser has accepted an append; cleared by its updateend event. */
  let appending = false;
  /** Changes every time a fresh sink is built, so a late updateend from the old one is ignored. */
  let relayGen = 0;
  /** Mime the current sink was built for ('' = no sink). */
  let relayMime = '';
  /** A frame from the server route has actually been painted (not just accepted by the parser). */
  let relayFed = false;
  /* True only after a WebRTC frame has really been painted. A remote description alone already makes
     a track exist, and on this campus the track exists while carrying nothing — so the routes have to
     be settled by what reached the screen, not by what the offer promised. */
  let directFed = false;
  /** Complaint about this TV not being able to play the relayed format is said once, not per block. */
  let relayUnsupportedSaid = false;
  /** Runs while the server route is on the wall, keeping the picture close to now. See catchUp(). */
  let catchTimer: number | null = null;
  /** The laptop's own clock, written on every block as it leaves that machine, copied off the newest
   *  block that has actually been appended here. Sent straight back as `relay-echo`: the laptop
   *  subtracts the two readings of ITS clock, so this display's clock — often minutes out on a box
   *  that was unplugged for a summer — never enters the calculation. */
  let relayStamp = 0;
  /** The moment appended, and the moment the player finished accepting it. */
  let appendingStamp = 0;
  let paintedStamp = 0;
  /** When this display last told the laptop how far behind it is; once a second is plenty. */
  let echoAt = 0;
  const ECHO_MS = 1000;

  /** First byte of a relayed frame; must match MEDIA_FRAME in server/services/castSignaling.js. */
  const RELAY_MAGIC = 0xc5;
  /** A quarter-second of picture each, so this is two and a half seconds' worth. Past that the TV is
   *  demonstrably falling behind, and blocks are shed rather than banking a lecture the class would
   *  see seconds late. It used to be 24 — six seconds of tolerated backlog, which is exactly the delay
   *  the teacher complained about, and the player happily played all of it in order. With the tighter
   *  margins in catchUp() the gap is normally closed long before this, so what survives to here is
   *  genuinely unplayable in time and goes in the bin. */
  const RELAY_MAX_PENDING = 10;
  /** When a queue is shed, this much of the newest picture is kept rather than nothing — a few blocks
   *  is all it takes for the fresh keyframe to have somewhere to continue from. */
  const RELAY_KEEP = 4;
  /** How often this TV may ask the laptop for a whole new picture. The ask makes the laptop start a
   *  fresh recording, which costs it CPU, so a queue that is still deep a second later asks again —
   *  not four times a second. */
  const RELAY_ASK_MS = 1000;
  /** When the ask was last sent. */
  let relayNeedAt = 0;
  /** How long the picture may sit on the same frame before this wall calls itself stuck rather than
   *  late. Longer than a normal frame gap, shorter than the two or three seconds a teacher will
   *  accept before saying the wall has frozen. */
  const RELAY_STALL_MS = 4000;
  /** How often this wall may throw its queue away and jump to the newest picture. A jump costs a
   *  re-decode from the nearest whole picture, which on a weak box is a visible blank, so one every
   *  two seconds is already more than a class can stand. */
  const RELAY_JUMP_MS = 2000;
  /** When the last jump was made, and where the hand was when we last looked. */
  let relayJumpAt = 0;
  let relayLastTime = -1;
  let relayPaintAt = 0;

  /** Is the class looking at a picture that came through the server right now? */
  const relayFeeding = () => Boolean(ms) && relayFed;

  const emit = (patch: Partial<ReceiverState> = {}) => {
    state = { ...state, ...patch };
    opts.onState(state);
  };

  const send = (msg: Record<string, unknown>) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  /**
   * Tells the presenter how this display is doing. `via` says how the picture actually arrived:
   * 'webrtc' means the direct laptop-to-TV path worked (the laptop can stop copying bytes to the
   * server), 'relay' means the class is watching the server route and the laptop must keep sending.
   * Left empty for the statuses that are not about a picture at all (Waiting, Ended).
   */
  const tell = (status: string, reason = '', via: 'relay' | 'webrtc' | '' = '') => {
    if (!state.sessionId) return;
    send({ t: 'state', sessionId: state.sessionId, status, reason, via });
    reportSessionStatusAsDevice(opts.screenId, state.sessionId, status, reason).catch(() => undefined);
  };

  const stopTick = () => {
    if (tick !== null) window.clearInterval(tick);
    tick = null;
  };

  const startTick = () => {
    if (tick !== null) return;
    const t0 = Date.now();
    tick = window.setInterval(() => emit({ seconds: Math.round((Date.now() - t0) / 1000) }), 1000);
  };

  const clearTimers = () => {
    stopTick();
    if (backTimer !== null) window.clearTimeout(backTimer);
    if (retryTimer !== null) window.clearTimeout(retryTimer);
    if (wsTimer !== null) window.clearTimeout(wsTimer);
    backTimer = null;
    retryTimer = null;
    wsTimer = null;
  };

  /** Throws away the server-routed player: the object URL, the pending blocks, the MediaSource. */
  function destroyRelay() {
    relayGen += 1;
    pending = [];
    appending = false;
    relayFed = false;
    /* This player is gone, so the moment it reached says nothing about the wall any more. Reported on,
       a stale stamp would be read as a huge delay and the laptop would trim a picture that is fine. */
    paintedStamp = 0;
    appendingStamp = 0;
    sb = null;
    relayMime = '';
    if (ms) {
      /* endStreaming tells the player no more blocks are coming, so it can let go of the buffer.
         It is in the MediaSource spec but missing from TypeScript's DOM types, hence the narrow
         shape instead of a cast that would hide a real typo. */
      const end = (ms as { endStreaming?: () => void }).endStreaming;
      try {
        if (ms.readyState === 'open' && typeof end === 'function') end.call(ms);
      } catch {
        /* the parser was already past the end */
      }
      ms = null;
    }
    if (relayUrl) {
      if (video && video.src === relayUrl) {
        try {
          video.pause();
          video.removeAttribute('src');
          video.load();
        } catch {
          /* element was already detached */
        }
      }
      URL.revokeObjectURL(relayUrl);
      relayUrl = '';
    }
    stopCatchUp();
  }

  /**
   * Opens a player for one block of recorded screen. The first block of a webm/mp4 recording carries
   * the container header, so it starts a fresh MediaSource; everything after it is appended to that
   * one player. `sequence` mode is what lets blocks written at different times play back to back
   * without the timeline being rewritten — a recorded screen has no idea when the TV will get them.
   */
  function openRelaySink(mime: string, first: ArrayBuffer): boolean {
    if (directFed) return false; // a direct picture is already on the wall; the copy is not needed
    if (typeof MediaSource === 'undefined') {
      if (!relayUnsupportedSaid) {
        relayUnsupportedSaid = true;
        emit({ detail: 'The picture is coming through the server, but this TV cannot play that video format.' });
        opts.onNotice?.('This TV cannot play a server-routed picture — it needs MediaSource, which this browser does not have.', 'error');
      }
      return false;
    }
    let supported = false;
    try {
      supported = !mime || MediaSource.isTypeSupported(mime);
    } catch {
      supported = false;
    }
    if (!supported) {
      if (!relayUnsupportedSaid) {
        relayUnsupportedSaid = true;
        emit({ detail: `The picture is coming through the server, but this TV cannot play ${mime}.` });
        opts.onNotice?.(`This TV cannot play the video format the laptop is sending (${mime}).`, 'error');
      }
      return false;
    }
    destroyRelay();
    const source = new MediaSource();
    ms = source;
    relayMime = mime;
    const gen = relayGen;
    relayUrl = URL.createObjectURL(source);
    const ready = () => {
      if (gen !== relayGen || !ms) return;
      try {
        sb = ms.addSourceBuffer(mime || 'video/webm');
      } catch {
        sb = null;
      }
      if (!sb) {
        emit({ detail: 'This TV cannot open the video format the laptop is sending.' });
        return;
      }
      sb.mode = 'sequence';
      reportAudio(); // the container just named its tracks: picture-only, or picture and sound
      sb.onupdateend = () => {
        if (gen !== relayGen) return;
        appending = false;
        /* Everything up to this block is inside the player now, so this is the newest moment the wall
           is certain to reach — the number the laptop measures its own delay by. */
        paintedStamp = appendingStamp;
        pumpRelay();
      };
      sb.onerror = () => {
        if (gen !== relayGen) return;
        appending = false;
      };
      pumpRelay();
    };
    if (source.readyState === 'open') ready();
    else source.addEventListener('sourceopen', ready, { once: true });
    pending.push({ s: relayStamp, b: first });
    if (video) {
      video.src = relayUrl;
      video.muted = !soundOn;
      video.volume = wantedVolume; // a rebuilt player starts at his slider, not at full blast
    }
    startPlaying('relay');
    return true;
  }

  /** Feeds the player one block at a time — MediaSource refuses a second append while one is running. */
  function pumpRelay() {
    if (!sb || appending || !pending.length) return;
    const block = pending.shift();
    if (!block) return;
    appending = true;
    appendingStamp = block.s;
    try {
      sb.appendBuffer(block.b);
    } catch {
      /* buffer full or closed mid-append: drop this block, the next one is a second later */
      appending = false;
    }
  }

  /* ------------------------------------------------------------------ *
   * Staying close to now on the server route
   * ------------------------------------------------------------------ */
  /** How far behind "now" the class may be before the player is hurried up, and how far before it is
   *  simply re-cut to the live edge. A slide change the teacher cannot see for a second reads as a
   *  broken cast even though every frame is arriving. */
  /* These three used to be 0.6 / 3 / 0.25 seconds, and the middle number is the one a teacher felt: a
     picture allowed to drift three seconds back before anything corrected it is exactly the "I clicked
     and the wall did it four seconds later" he is describing, because the drift happened slowly and the
     correction never seemed to arrive. They were first pulled in to a quarter of a second, and now to
     under a tenth: the laptop ships picture in 150 ms blocks with at most 60 Kbyte waiting on its way
     out (see RELAY_QUEUE_BUDGET in facultyCast), so a wall holding more than ~0.1 s is holding delay
     this player chose for itself — and with three walls in the room, chosen delay is also drift between
     them. The jump at a second and a half stays: a small visible stutter reads as a live picture. */
  const BEHIND_HURRY = 0.25;
  const BEHIND_JUMP = 1.5;
  /** A server-routed slide show should never sit more than this far back; below it, normal speed.
   *  Pulled in from 0.15 because the room runs several walls off one lesson: every tenth of a second
   *  this wall is allowed to sit back is a tenth of a second the three screens can drift apart, and
   *  the teacher counts "all three changed at once" as one event, not three. */
  const BEHIND_OK = 0.08;

  /**
   * The direct path has its own jitter buffer and throws old frames away; the server route has
   * nothing, so the player happily sits half a dozen blocks behind the laptop and the class watches
   * last minute's slide. This watches the gap between what has arrived and what is being shown and
   * closes it — first by playing a little fast, which is invisible for a fraction of a second, then
   * (if a stall or a weak uplink put it way back) by jumping to the newest frame. Sound follows the
   * same speed, which is the price; a lecture voice sped up by a quarter for a moment is easier to
   * follow than a slide that is four seconds stale.
   */
  function catchUp() {
    if (!ms) return;
    const now = Date.now();
    /* Seconds of picture this wall holds and has not shown yet: the newest moment in the buffer minus
       the moment being displayed. Everything inside that gap has already arrived and is only waiting,
       which makes it the part of the delay a teacher feels and the laptop cannot see. -1 when there is
       nothing to read. */
    const behind = relayAhead();
    /* Once a second, tell the laptop how far into the lesson this wall has actually got. It is the one
       number that covers the whole journey — the laptop's encoder queue, its uplink, the server, and
       this TV's own buffer — every part of which looks empty from the laptop alone, and all of which
       together are what a teacher counts as the delay. Nothing is sent until a block really arrived
       with a moment attached, so an old laptop that stamps nothing is never read as instant. The
       seconds still waiting in this player come off first, because the lesson the class can see is
       that much older than the newest block to arrive: reporting the newest block plain called a wall
       four seconds behind perfectly in step, so the laptop was never told to make itself lighter. Sent
       before the checks below: a wall that has stopped moving is exactly the one worth reporting. */
    if (paintedStamp && now - echoAt >= ECHO_MS) {
      echoAt = now;
      send({ t: 'relay-echo', sessionId: state.sessionId, stamp: Math.max(0, paintedStamp - behind * 1000) });
    }
    if (!video || !relayFed) return;
    if (behind < 0) return; // nothing buffered, or a rewound buffer
    /* Is the hand actually moving? A wall that has run out of pictures it can decode is not late, it
       is stuck: the block carrying the next frame's whole picture never arrived intact, and nothing
       already sitting in this queue can supply it. So the laptop is asked for a fresh one. Before
       this, a wall in that state just held the same frame and the teacher watched the lecture stop. */
    const time = Number(video.currentTime) || 0;
    const stalled = now - relayPaintAt > RELAY_STALL_MS;
    if (time !== relayLastTime) { relayLastTime = time; relayPaintAt = now; }
    else if (stalled && !video.paused && now - relayNeedAt >= RELAY_ASK_MS) {
      relayNeedAt = now;
      send({ t: 'relay-need', sessionId: state.sessionId });
    }
    if (behind > BEHIND_JUMP) {
      /* A jump is held back until the slow route has plainly failed, then repeated at most once every
         RELAY_JUMP_MS — one blank every two seconds is already more than a class can stand, and the
         uncounted version jumped on every tick, which is what made the wall flicker. While the hand
         has stopped it is not done at all: a seek cannot feed a decoder that has run dry, and it
         threw away the very queue the number above is made of. */
      if (!stalled && now - relayJumpAt >= RELAY_JUMP_MS) {
        relayJumpAt = now;
        try {
          video.currentTime = b0(video) - 0.2;
          video.playbackRate = 1;
        } catch {
          /* a seek while appending can fail; the next tick tries again */
        }
      }
      return;
    }
    let want = 1;
    if (behind > BEHIND_HURRY) want = 1.25;
    else if (behind >= BEHIND_OK && video.playbackRate > 1) want = 1.05; // easing off, not snapping back
    if (video.playbackRate !== want) {
      try {
        video.playbackRate = want;
      } catch {
        /* older webviews refuse; the picture is simply late rather than wrong */
      }
    }
  }

  /** The newest moment in the buffer, or NaN when there is none. */
  function b0(v: HTMLVideoElement): number {
    const b = v.buffered;
    return b.length ? b.end(b.length - 1) : NaN;
  }

  /** How many seconds of picture this wall holds but has not shown, or -1 when there is nothing to
   *  read — no player yet, an empty buffer, a buffer being rebuilt mid-append, or a position that is
   *  not a number. Callers treat -1 as "do not act on it". */
  function relayAhead(): number {
    if (!video) return -1;
    try {
      const b = video.buffered;
      if (!b.length) return -1;
      const ahead = b.end(b.length - 1) - video.currentTime;
      return ahead >= 0 ? ahead : -1;
    } catch {
      return -1;
    }
  }

  const stopCatchUp = () => {
    if (catchTimer !== null) window.clearInterval(catchTimer);
    catchTimer = null;
  };

  const startCatchUp = () => {
    if (catchTimer !== null) return;
    /* Twice a second used to be often enough when the player was allowed to sit three seconds back.
       Now the margin is a few tenths of a second, and a watchdog slower than the blocks themselves
       adds its own stride to the delay it is meant to be removing — the laptop ships a block every
       150 ms, so this looks just as often. */
    catchTimer = window.setInterval(catchUp, 150);
  };

  /**
   * A frame of recorded screen arrived from the server: [0xC5][2-byte header length][header JSON]
   * [the recorded bytes]. The header says which session it belongs to and whether it opens a new
   * player ('init', with the format) or continues the one that is open ('chunk').
   */
  function onRelayBytes(data: ArrayBuffer) {
    if (data.byteLength < 3) return;
    const head = new DataView(data);
    if (head.getUint8(0) !== RELAY_MAGIC) return;
    const hlen = head.getUint16(1, false);
    if (data.byteLength < 3 + hlen) return;
    let hdr: any;
    try {
      hdr = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 3, hlen)));
    } catch {
      return;
    }
    // Blocks for a session this TV is not in are somebody else's lesson; ignore them quietly.
    if (!state.sessionId || String(hdr?.s || '') !== state.sessionId) return;
    /* And ignore them once a direct frame has actually been drawn: the laptop keeps copying bytes to
       the server for a moment after that, and opening a recording player here would knock the better
       picture off the wall. A track that exists but carries nothing (the campus case) leaves this
       false, so the server route is still allowed to start. */
    if (directFed) return;
    const body = data.slice(3 + hlen);
    if (!body.byteLength) return;
    if (hdr.k === 'init') {
      relayUnsupportedSaid = false;
      relayStamp = Number(hdr.t) || 0;
      openRelaySink(String(hdr.m || ''), body);
      return;
    }
    if (!ms || !relayMime) return; // no player open: wait for the next header rather than guess one
    relayStamp = Number(hdr.t) || relayStamp;
    /* The queue is already two and a half seconds deep, so this block would be shown two and a half
       seconds after the teacher did it. Something has to go — the alternative is banking delay, which
       is the complaint all over again. What used to go was THIS block, the newest one on the wire, and
       that is the one wrong choice: everything in front of it is already on its way to the screen, so
       the wall went on showing seconds-old picture while the only block that could have caught it up
       was thrown away, and a wall that drops its own cure stays behind. Now the OLDEST go and the
       newest stay, which is what the laptop is trying to deliver: now, at the cost of a few frames. */
    if (pending.length >= RELAY_MAX_PENDING) {
      pending = pending.slice(-RELAY_KEEP);
      /* The blocks just binned were needed to decode the ones kept, so a whole new picture is asked
         for. The laptop answers with a fresh recording, which starts at a keyframe. */
      if (Date.now() - relayNeedAt >= RELAY_ASK_MS) {
        relayNeedAt = Date.now();
        send({ t: 'relay-need', sessionId: state.sessionId });
      }
    }
    pending.push({ s: relayStamp, b: body });
    pumpRelay();
  }

  /* ------------------------------------------------------------------ *
   * The frozen-picture watchdog (direct path only)
   * ------------------------------------------------------------------ */
  /** How often the watchdog looks, and how many silent looks in a row prove the path is dead. */
  const WATCH_MS = 5_000;
  const WATCH_SILENT = 3;

  /**
   * A peer connection that has quietly gone half-dead keeps reporting "connected" for a while, and
   * the class sits in front of a frozen slide while every status line says the cast is fine. So while
   * a direct picture is on the wall, this asks the connection how many bytes it has actually received.
   * A still slide does not trip it — the connection keeps its own keepalives, so the count keeps
   * moving whenever the way to the laptop is really open. Three silent checks in a row (~15 s) means
   * the path is dead, and the TV opens a fresh one instead of holding a corpse.
   */
  function startWatch() {
    if (watchTimer !== null) return;
    watchTimer = window.setInterval(() => {
      if (!pc || !stream) {
        stopWatch();
        return;
      }
      pc.getStats().then((stats) => {
        let rx = 0;
        stats.forEach((s) => {
          if (s.type === 'transport') rx = Math.max(rx, Number(s.bytesReceived) || 0);
        });
        if (rx <= 0) return; // this player does not report transport stats: nothing to judge by
        if (lastRxBytes < 0 || rx > lastRxBytes) {
          lastRxBytes = rx;
          watchQuiet = 0;
          return;
        }
        watchQuiet += 1;
        if (watchQuiet < WATCH_SILENT) return;
        watchQuiet = 0;
        lastRxBytes = -1;
        if (state.status !== 'receiving') return;
        emit({ status: 'lost', detail: 'The picture stopped arriving from the laptop — opening a new path.' });
        retryFromHere('the picture stopped arriving');
      }).catch(() => stopWatch());
    }, WATCH_MS);
  }

  function stopWatch() {
    if (watchTimer !== null) window.clearInterval(watchTimer);
    watchTimer = null;
    lastRxBytes = -1;
    watchQuiet = 0;
  }

  function closeStream(keepRelay = false) {
    stopWatch(); // a direct picture is on this connection; restarting it is startWatch's job
    if (!keepRelay) destroyRelay();
    if (pc) {
      pc.onicecandidate = pc.onconnectionstatechange = pc.ontrack = null;
      try { pc.close(); } catch { /* already closed */ }
      pc = null;
    }
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    directFed = false; // whatever this path carried belongs to the connection being replaced
    remoteSet = false;
    queued = [];
    /* `keepRelay` is used while the server route is feeding the wall and only the dead WebRTC path
       is being replaced. Then the screen itself must be left alone — pausing it would blank a class
       that is watching the lesson, and this TV would have to announce its own first frame again. */
    if (keepRelay) return;
    announced = false; // the next session has to draw its own first frame before it may say Live
    unhookRemote(); // the next one hooks its own press
    soundOn = wantedSound; // the teacher's switch belongs to the TV, so the next cast starts with it
    if (video) {
      video.onplaying = video.onloadeddata = null;
      video.pause();
      video.srcObject = null;
    }
    /* The next picture has to prove it carries sound before the screen promises it, and a TV left
       saying "no sound is coming" after the cast stopped blames a laptop that has already logged off. */
    if (state.needsPlay || state.needsSound || state.sourceAudio) {
      emit({ needsPlay: false, needsSound: false, sourceAudio: false });
    }
  }

  const clearCue = () => {
    if (cueTimer !== null) window.clearTimeout(cueTimer);
    cueTimer = null;
    if (state.cue) emit({ cue: null });
  };

  /**
   * Shows the "next class" cue from the server clock. It never changes the player's status, so
   * the normal signage keeps running underneath; it disappears on its own or when a cast starts.
   */
  function applyCue(msg: any) {
    if (msg.at !== 'soon' && msg.at !== 'now') return clearCue();
    if (state.status !== 'ready' && state.status !== 'ended') return; // a real session outranks a cue
    const holdMs = Math.max(0, Number(msg.holdMs) || 0);
    if (!holdMs) return clearCue();
    const cue: LectureCue = {
      at: msg.at,
      facultyName: String(msg.facultyName || ''),
      subject: String(msg.subject || ''),
      classLabel: String(msg.classLabel || ''),
      startTime: String(msg.startTime || ''),
      until: Date.now() + holdMs,
      autoOpen: msg.autoOpen === true,
    };
    if (cueTimer !== null) window.clearTimeout(cueTimer);
    cueTimer = window.setTimeout(() => {
      cueTimer = null;
      emit({ cue: null });
    }, holdMs);
    emit({ cue });
  }

  /**
   * Another player registered this same screen id, and the server gave the screen to it. Let go of
   * any picture we hold and stay put WITHOUT reconnecting: if this player grabbed the screen back
   * every few seconds, the two machines would trade the lecture back and forth and the room would
   * see a screen blinking between signage and a half-open cast. The message says what to do about it.
   */
  function standDown() {
    superseded = true;
    clearTimers();
    closeStream();
    clearCue();
    emit({
      status: 'taken',
      sessionId: '',
      facultyName: '',
      seconds: 0,
      connection: '',
      needsPlay: false,
      needsSound: false,
      sourceAudio: false,
      detail: 'Another player opened this screen somewhere else, so the cast is going there. Close that other tab or app, then reload this page to take the screen back.',
    });
  }

  /** Back to the normal signage content — the reason is shown for a moment first. */
  function returnToReady(reason: string) {
    closeStream();
    stopTick();
    emit({ status: 'ended', detail: reason, connection: '' });
    if (backTimer !== null) window.clearTimeout(backTimer);
    backTimer = window.setTimeout(() => {
      backTimer = null;
      emit({ ...base, capable: state.capable, sessionId: '', facultyName: '' });
    }, 5000);
  }

  /** Codecs that only show up in a recording's mime when a sound really was recorded into it. */
  const AUDIO_CODEC = /(opus|vorbis|aac|mp4a|ac3|ec3|flac|alaw|ulaw|pcm)/i;

  /**
   * Is there any sound in the picture this TV is being fed?
   *
   * The two silences look the same from here — a muted-by-policy video and a video with nothing to
   * play are both quiet — so the answer has to come from the track list, not from the volume. On the
   * direct path a laptop that shared a whole screen hands over a stream with a video track and no
   * audio track at all (only a shared browser tab can carry sound), and on the server path the same
   * fact is written in the container the laptop named when it started pouring blocks in.
   */
  function sourceHasAudio(): boolean {
    if (stream) return stream.getAudioTracks().length > 0;
    if (ms) return AUDIO_CODEC.test(relayMime);
    return false;
  }

  /** Tells the screen the above, when it changed since the last look. */
  function reportAudio() {
    const has = sourceHasAudio();
    if (has !== state.sourceAudio) emit({ sourceAudio: has });
  }

  /**
   * Puts the arriving stream on the screen. Two things used to stand between "the track is here"
   * and a picture the class can see: a smart-TV browser (and the Android TV app's WebView, which
   * requires a user gesture by default) refuses play() for a video with sound, and a connection can
   * deliver the track's header while carrying no frames at all. So the video starts MUTED — a muted
   * video is allowed to start by itself everywhere — and the sound comes in on the first real press
   * of the remote. And "Live" is sent only once a frame has actually been drawn, so a laptop can no
   * longer read "display reports Live" about a television that is showing nothing.
   */
  /**
   * Asks the browser for a short jitter buffer on the direct picture.
   * A receiver's default is a couple of hundred milliseconds of slack, which is right for a film and
   * wrong for a lecture: the teacher advances a slide and the wall waits a fifth of a second before it
   * even starts to show it. 80 ms still rides out normal campus jitter but makes the advance feel
   * like it happened on this machine. Browsers without the property simply keep their own default.
   */
  function wantLowLatency() {
    if (!pc) return;
    let receivers: RTCRtpReceiver[];
    try {
      receivers = pc.getReceivers();
    } catch {
      return;
    }
    for (const r of receivers) {
      try {
        (r as unknown as { jitterBufferTarget?: number }).jitterBufferTarget = 80;
      } catch {
        /* not supported here */
      }
    }
  }

  function startPlaying(via: 'relay' | 'webrtc' | '' = '') {
    if (!video) return;
    if (via === 'relay') {
      if (!ms) return; // the sink is built by openRelaySink; nothing to put on the screen yet
    } else {
      if (!stream) return;
      video.srcObject = stream;
    }
    video.muted = !soundOn;
    video.volume = wantedVolume; // every player, on either route, starts at his slider
    /* A picture arriving from the server has to be watched for drift; a direct one has to be asked to
       stop buffering for later. Switching to the direct path also drops any hurry the relay had put
       the player into, so the lecture is not sped up afterwards. */
    if (via === 'relay') startCatchUp();
    else video.playbackRate = 1;
    const route = via === 'relay' ? ' via the server' : '';
    const drawn = () => {
      if (!video || video.readyState < 2 || video.paused) return; // 2 = enough data to paint a frame
      everPainted = true;
      if (via === 'relay') relayFed = true;
      else if (via === 'webrtc') {
        directFed = true;
        startWatch(); // a real frame is on the wall: start watching for it stopping
        wantLowLatency();
      }
      const first = !announced;
      announced = true;
      if (first) tell('Live', '', via);
      const withSound = sourceHasAudio();
      const blocked = soundBlocked();
      // Only speak when there is something new to say — attachVideo calls this on a timer.
      if (
        first ||
        state.status !== 'receiving' ||
        state.needsPlay ||
        state.sourceAudio !== withSound ||
        state.needsSound !== blocked
      ) {
        emit({
          status: 'receiving',
          needsPlay: false,
          needsSound: blocked,
          sourceAudio: withSound,
          detail: soundDetail(route),
        });
      }
      startTick();
    };
    video.onplaying = drawn;
    video.onloadeddata = drawn;
    /* A TV is asked for sound first: the teacher's switch says the room should hear it, and a kiosk or
       TV player that was started for this purpose is normally allowed to play. A player that refuses an
       unmuted start is not allowed to lose the picture over it, so it falls back to muted and asks for
       a press — the same way it always has. */
    const playNow = (muted: boolean) => {
      const el = video;
      if (!el) return; // the player is gone (the page moved on); nothing to start
      el.muted = muted;
      el.play().then(drawn, () => {
        if (!muted) { playNow(true); return; } // refused with sound: try again quietly
        soundOn = false;
        if (state.needsPlay) return; // already asked; the button on screen is the way out
        emit({ needsPlay: true, needsSound: wantedSound, detail: 'The picture arrived — this TV is waiting for someone to press play.' });
      });
    };
    playNow(!soundOn);
    hookRemote();
  }

  /** Is the room being cheated of sound that the teacher asked for? Muted on purpose is not a problem. */
  function soundBlocked() {
    return Boolean(video && video.muted && wantedSound);
  }

  /** What the screen says about sound, including the one case the old wording could not express. */
  function soundDetail(route = '') {
    if (!video) return `Receiving the presentation${route}.`;
    if (!video.muted) return `Receiving the presentation${route}, sound on.`;
    if (wantedSound) return `Receiving the presentation${route}.`; // the player is still refusing
    return `Receiving the presentation${route}, sound from the presenter's laptop.`;
  }

  /**
   * The teacher's "Sound on the TV" switch, carried here by the server.
   *
   * Turning sound off always works — a player may be told to be quiet at any moment. Turning it on can
   * be refused by a player that has never seen a real press, and then this TV says so instead of
   * claiming sound the room cannot hear.
   */
  /**
   * His volume slider, carried here together with the sound switch.
   *
   * This is the loudness of this display's own player. The television's own speaker level (its menu, or
   * its own remote) still sits on top of it and no browser is allowed to reach that, so this is the
   * half a teacher can genuinely run from his laptop. Slider at the end means silence, not a stop: the
   * picture keeps moving, which is what he means when he drags it down mid-sentence.
   */
  function applyVolume(level: number) {
    const asked = Number(level);
    wantedVolume = Number.isFinite(asked) ? Math.min(1, Math.max(0, asked)) : 1;
    if (!video) return; // no player yet; startPlaying puts it on the first one
    video.volume = wantedVolume;
  }

  function applySound(on: boolean, level?: number) {
    if (level !== undefined && level !== null) applyVolume(Number(level));
    wantedSound = on; // remembered for the rest of this class, and for a player that restarts mid-lecture
    if (!video || (!stream && !ms)) return; // nothing on screen yet; the next startPlaying uses it
    if (!on) {
      soundOn = false;
      video.muted = true;
      emit({ needsSound: false, detail: soundDetail(relayFed ? ' via the server' : '') });
      return;
    }
    soundOn = true;
    video.muted = false;
    if (video.paused) video.play().catch(() => undefined);
    if (video.muted) { // this player wants a press before it will make noise
      soundOn = false;
      hookRemote();
      emit({ needsSound: true, detail: 'Sound asked for — this TV is still waiting for someone to press play.' });
      return;
    }
    unhookRemote();
    emit({ needsSound: false, needsPlay: false, detail: soundDetail(relayFed ? ' via the server' : '') });
  }

  /** Stops listening for the unlocking press once sound is where the teacher wants it. */
  function unhookRemote() {
    if (wakeGesture) {
      document.removeEventListener('keydown', wakeGesture, true);
      document.removeEventListener('pointerdown', wakeGesture, true);
      wakeGesture = null;
    }
    gestureHooked = false;
  }

  /** One press of the remote (or a tap) is all a TV needs to allow sound: let it in and stop asking. */
  function hookRemote() {
    if (gestureHooked) return;
    gestureHooked = true;
    wakeGesture = () => {
      // Either route counts: a relayed picture needs the same press to open its sound.
      if (!video || (!stream && !ms)) return;
      if (video.paused) video.play().catch(() => undefined);
      if (!wantedSound) return; // the teacher chose the laptop for this one; the TV stays quiet
      if (video.muted) {
        video.muted = false;
        if (video.paused) video.muted = true; // refused as well: still waiting for a press that works
      }
      if (!video.muted) {
        soundOn = true;
        unhookRemote();
        emit({ needsSound: false, needsPlay: false, detail: 'Receiving the presentation, sound on.' });
      }
    };
    document.addEventListener('keydown', wakeGesture, true);
    document.addEventListener('pointerdown', wakeGesture, true);
  }

  function buildPeer(iceServers: { urls: string }[] = []) {
    pc = new RTCPeerConnection({ iceServers });
    pc.onicecandidate = (ev) => {
      if (ev.candidate) send({ t: 'signal', sessionId: state.sessionId, data: { candidate: ev.candidate.toJSON() } });
    };
    pc.ontrack = (ev) => {
      const incoming = ev.streams[0] || new MediaStream([ev.track]);
      /* A track exists as soon as the offer is accepted, whether or not any video comes through it —
         so this is not proof the direct path works. The server route only starts after the direct one
         has already had its chance and failed, so once it is showing something it keeps the wall for
         the rest of this session: one element cannot show two pictures, and handing the screen to an
         empty track would blank a room in the middle of a lecture.
         A server player that has not painted a single frame is a different matter — there is nothing
         here to protect, the direct path is the better route if it works, and staying loyal to a
         player that produced nothing is how a room ends up waiting. So the direct track is refused
         only while the relay is actually on the wall. */
      if (ms && relayFeeding()) {
        try { incoming.getTracks().forEach((t) => t.stop()); } catch { /* already gone */ }
        emit({ status: 'receiving', detail: 'Picture coming via the server; a direct path opened but is not needed.' });
        return;
      }
      stream = incoming;
      wantLowLatency(); // again for this receiver, before the first frame is buffered
      /* Say straight away whether sound came with it. A TV that refuses autoplay never reaches
         `drawn`, and a room left staring at silence with no reason given blames the television. */
      reportAudio();
      liveTries = 0; // the picture is here: a later drop gets its own fresh set of tries
      /* The recording route is not needed for a direct picture and must not keep playing into the
         same element. Clearing `announced` makes this picture announce itself Live over WebRTC —
         which is what tells the laptop to stop copying bytes to the server for this display. */
      destroyRelay();
      announced = false;
      try {
        const req = document.documentElement.requestFullscreen?.();
        if (req && typeof (req as Promise<void>).catch === 'function') (req as Promise<void>).catch(() => undefined);
      } catch {
        /* fullscreen needs a user gesture on some players */
      }
      emit({ status: 'receiving', detail: 'Receiving the presentation.', connection: 'Peer connection: connected.' });
      startPlaying('webrtc');
    };
    pc.onconnectionstatechange = () => {
      if (!pc) return;
      const c = pc.connectionState;
      emit({ connection: `Peer connection: ${c}.` });
      if (c === 'failed') retryFromHere('receiver peer connection failed');
      else if (c === 'disconnected' && state.status === 'receiving' && !relayFeeding()) {
        emit({ status: 'lost', detail: 'Lost a few packets — holding the picture for a moment.' });
      } else if (c === 'closed' && !relayFeeding()) {
        emit({ status: 'ready', detail: '' });
      }
    };
  }

  /** A failed peer connection is dead for good — an offer sent to it is quietly thrown away, which is
   *  exactly how a laptop that kept "ON AIR" ended up talking to nothing. So the TV drops its dead
   *  connection too and opens a clean one from the ICE settings this session came with. */
  function ensureLivePc() {
    if (pc && pc.signalingState !== 'closed' && pc.connectionState !== 'failed' && pc.connectionState !== 'closed') return;
    const fed = Boolean(ms);
    closeStream(fed); // while the server route is this session's picture, replacing the dead path must not touch it
    buildPeer(sessionIce);
    if (fed) {
      emit({ status: 'receiving', needsPlay: false, detail: 'Picture coming via the server; answering on a new path…' });
      return;
    }
    emit({ status: 'connecting', needsPlay: false, detail: 'Answering on a new path…' });
  }

  /** Fresh paths tried at the fast pace before the TV settles into a slower, patient beat. */
  const TV_FAST_TRIES = 5;
  const FAST_RETRY_MS = 7_000;
  const SLOW_RETRY_MS = 15_000;
  /** How long to keep asking when THIS session never painted a single frame. Past this the room gets
   *  its normal signage back with an honest reason, instead of an hour of "Connecting…". */
  const GIVE_UP_MS = 4 * 60_000;

  /**
   * Both sides used to wait for the other after a break: the TV sat in "lost" doing nothing, the
   * laptop re-offered the screen to a dead connection, and the room stayed on its idle screen while
   * the faculty's laptop showed ON AIR. Now the TV opens a new path at once, says "Connecting" so
   * the laptop's recovery run lands on a connection that is really listening, and checks a few
   * seconds later whether the picture arrived — with a bounded number of tries and an honest ending.
   */
  function retryFromHere(why: string) {
    if (closed || !state.sessionId || state.status === 'ended') return;
    /* A server-routed player is open for this session — whether it has painted yet or not. It is the
       picture the class will see, so a failing direct path underneath must not close it, blank the
       screen, or tell the laptop this display gave up. */
    const fed = Boolean(ms);
    liveTries += 1;
    if (fed) {
      emit({ status: 'receiving', detail: 'Picture coming via the server; still trying for a faster path.' });
      closeStream(true);
      buildPeer(sessionIce);
      return;
    }
    /* Running out of fast tries no longer ends the lecture on the wall. On this campus the direct
       laptop-to-TV path is routinely blocked by the subnet split, and the old "five tries then give
       up" pulled a working class off the screen in front of the room while the laptop was still
       sharing. The TV now keeps the session open and keeps asking, at a patient 15-second beat, until
       the presenter ends the session (its own ten-minute window) or this session never showed a frame
       at all and four minutes have gone by. Telling the laptop "Failed" is deliberate even here: that
       is what keeps it copying the picture to the server for this display. */
    if (!everPainted && noPictureSince && Date.now() - noPictureSince > GIVE_UP_MS) {
      tell('Failed', why);
      returnToReady('This TV could not take the picture — it may be asleep, on another network, or too slow to decode it.');
      return;
    }
    emit({ status: 'lost', detail: 'Connection lost with the presenter.' });
    tell('Failed', why);
    closeStream();
    buildPeer(sessionIce);
    emit({
      status: 'connecting',
      needsPlay: false,
      detail: liveTries > TV_FAST_TRIES
        ? 'No direct path to the laptop yet — keeping the session open and asking again…'
        : `Opening a new path to the laptop (try ${liveTries})…`,
    });
    tell('Connecting', 'receiver opened a new path');
    if (retryTimer !== null) window.clearTimeout(retryTimer);
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      if (closed || !state.sessionId || state.status === 'receiving' || state.status === 'ended' || state.status === 'ready') return;
      retryFromHere('the new path carried nothing either');
    }, liveTries > TV_FAST_TRIES ? SLOW_RETRY_MS : FAST_RETRY_MS);
  }

  async function handleSignal(data: any) {
    if (!data) return;
    if (data.sdp && data.type === 'offer') {
      ensureLivePc(); // the offer is proof the presenter is re-offering: meet it with a live connection
      if (retryTimer !== null) { window.clearTimeout(retryTimer); retryTimer = null; }
    }
    if (!pc) return;
    if (data.sdp && data.type === 'offer') {
      await pc.setRemoteDescription({ type: 'offer', sdp: String(data.sdp) });
      remoteSet = true;
      /* Ask for the short jitter buffer before a single frame has arrived, not after the first one is
         painted. The receivers exist from this moment; asked late, the browser has already filled its
         default couple-of-hundred-milliseconds buffer and the picture starts off the wrong side of now
         and stays there. See wantLowLatency(). */
      wantLowLatency();
      for (const c of queued) {
        try { await pc.addIceCandidate(c); } catch { /* stale */ }
      }
      queued = [];
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      send({ t: 'signal', sessionId: state.sessionId, data: { type: 'answer', sdp: pc.localDescription?.sdp } });
      // While the server route is feeding the wall this answer is only a second attempt at a faster
      // picture, so the lesson on the screen must keep its own message.
      if (relayFeeding()) emit({ status: 'receiving', detail: 'Picture coming via the server; answering the presenter…' });
      else emit({ status: 'connecting', detail: 'Answering the presenter…' });
    } else if (data.candidate !== undefined) {
      if (remoteSet) {
        try { await pc.addIceCandidate(data.candidate); } catch { /* stale */ }
      } else queued.push(data.candidate);
    }
  }

  function beginSession(session: any, iceServers: { urls: string }[]) {
    const id = String(session?.id || session?.sessionId || '');
    if (!id) return;
    clearTimers();
    closeStream();
    sessionIce = Array.isArray(iceServers) ? iceServers : [];
    liveTries = 0;
    noPictureSince = Date.now();
    everPainted = false;
    emit({
      status: 'waiting',
      detail: 'Waiting for the presenter to send the screen…',
      sessionId: id,
      facultyName: String(session?.facultyName || ''),
      seconds: 0,
      connection: '',
      needsPlay: false,
    });
    buildPeer(sessionIce);
    tell('Waiting');
  }

  function connect() {
    if (closed || superseded || !opts.screenId) return;
    if (ws) {
      // Deliberately replaced: the old socket's close event must not schedule another connect.
      ws.onclose = ws.onmessage = ws.onopen = null;
      try { ws.close(); } catch { /* ignore */ }
      ws = null;
    }
    superseded = false; // a deliberate retry (new screen id, page reload) is allowed to try again
    const sock = new WebSocket(castSignalingUrl('receiver', opts.screenId));
    // Server-routed video arrives as binary frames on this same socket; text frames stay JSON.
    sock.binaryType = 'arraybuffer';
    sock.onopen = () => {
      ws = sock;
      wsTries = 0; // the link is back: the next drop starts again at the fast end
      sock.send(JSON.stringify({ t: 'hello', role: 'receiver' }));
      sock.send(JSON.stringify({ t: 'webrtc-capable', webrtc: state.capable }));
      /* Say "I'm here" on the socket, on a timer. The server also asks with a raw WebSocket ping, but
         the browsers on smart TVs and Android TV do not always answer those, and a player killed off
         for silence lost the picture about every fifteen seconds — flicker on the wall, never Live.
         This is a plain message, so it works everywhere, and it also keeps the screen marked Online. */
      if (keepTimer !== null) window.clearInterval(keepTimer);
      keepTimer = window.setInterval(() => {
        if (sock.readyState !== WebSocket.OPEN) return;
        sock.send(JSON.stringify({ t: 'ping' }));
      }, KEEPALIVE_MS);
      // A player without a working socket still has to tell the admin something.
      if (!state.capable) {
        reportCastingCapabilityAsDevice(opts.screenId, false, 'This browser cannot open a WebRTC peer connection.').catch(() => undefined);
      }
      if (state.status === 'ready') emit({ detail: 'Ready to cast — waiting for a scheduled lecture.' });
    };
    sock.onmessage = (ev) => {
      // Binary frame: recorded screen coming through the server instead of direct.
      if (ev.data instanceof ArrayBuffer) {
        onRelayBytes(ev.data);
        return;
      }
      if (typeof ev.data !== 'string') return; // a player that hands us Blobs cannot take this route
      let msg: any;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.t === 'reject') {
        emit({ detail: 'The server did not accept this screen for casting. Check the device key.' });
        return;
      }
      if (msg.t === 'lecture-cue') {
        applyCue(msg);
        return;
      }
      if (msg.t === 'cast:start') {
        clearCue();
        beginSession(msg.session, msg.iceServers || []);
        return;
      }
      if (msg.t === 'replaced') {
        standDown();
        return;
      }
      if (msg.t === 'cast:stop' && String(msg.sessionId || '') === state.sessionId) {
        tell('Ended', String(msg.reason || 'session ended'));
        returnToReady('Session ended by the presenter.');
        return;
      }
      if (msg.t === 'sound' && String(msg.sessionId || '') === state.sessionId) {
        applySound(msg.on !== false, msg.level);
        return;
      }
      if (msg.t === 'signal' && String(msg.sessionId || '') === state.sessionId) {
        handleSignal(msg.data).catch(() => undefined);
      }
    };
    sock.onclose = (ev) => {
      ws = null;
      if (keepTimer !== null) {
        window.clearInterval(keepTimer);
        keepTimer = null;
      }
      if (closed) return;
      // 4001 is the server's own code for "this screen belongs to another player now" (the 'replaced'
      // message above is the polite version; the code catches a player that never saw the message).
      // Reconnecting here would steal the screen back and start a fight over it.
      if (superseded || ev.code === 4001) {
        standDown();
        return;
      }
      if (state.status === 'receiving' || state.status === 'connecting') {
        emit({ status: 'lost', detail: 'Connection lost with the server.' });
      }
      if (wsTimer !== null) window.clearTimeout(wsTimer);
      /* Spaced retries instead of a fixed 4 seconds. On this campus the TV and the laptop sit on
         different subnets and the server goes down for a few seconds now and then; a TV that reopened
         the socket every four seconds while the network was still broken just kept re-failing, and
         several TVs doing it together is load on a server that is trying to come back. First try is
         nearly immediate, then 2s, 4s, 8s, capped at 15s, with a little random spread so a whole
         corridor of TVs does not knock at the same instant. A wake-up event (Wi-Fi back, tab shown)
         skips the wait entirely - see wakeNow. */
      const backoff = Math.min(1000 * 2 ** Math.max(0, wsTries - 1), 15_000);
      const wait = wsTries === 0 ? 300 : backoff + Math.floor(Math.random() * 500);
      wsTries += 1;
      wsTimer = window.setTimeout(() => {
        wsTimer = null;
        connect();
      }, wait);
    };
  }

  /** Reconnect right now instead of waiting out the backoff - used when the TV's own network or screen
   *  comes back. Nothing is forced if the socket is already open; it just says "I'm here" again. */
  function wakeNow() {
    if (closed || superseded) return;
    if (navigator.onLine === false) return; // still no network; let the backoff run
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ t: 'ping' })); } catch { /* the socket is on its way out */ }
      return;
    }
    if (wsTimer !== null) {
      window.clearTimeout(wsTimer);
      wsTimer = null;
    }
    wsTries = 0;
    connect();
  }

  const onWake = () => wakeNow();
  const onVisible = () => {
    if (document.visibilityState === 'visible') onWake();
  };
  window.addEventListener('online', onWake);
  document.addEventListener('visibilitychange', onVisible);

  connect();
  if (!state.capable) {
    emit({ detail: 'This player cannot receive a WebRTC stream — the admin sees it as “no WebRTC”.' });
  }

  const receiver: TvReceiver = {
    get state() {
      return state;
    },
    attachVideo(el) {
      video = el;
      // The player page hands the element over again and again (React remounts it, and on a TV it can
      // be recreated when the signage layout changes). If a cast is already arriving, put it on the
      // new element and start it the same muted way — otherwise the old element kept the only stream.
      if (el && stream && (el.srcObject !== stream || el.paused)) startPlaying('webrtc');
      // Same for a picture arriving through the server: a remounted element lost its player.
      else if (el && ms && (el.src !== relayUrl || el.paused)) {
        el.src = relayUrl;
        startPlaying('relay');
      }
    },
    resume() {
      const el = video; // the element can be swapped while the play promise is pending
      if (!el || (!stream && !ms)) return;
      try {
        const req = document.documentElement.requestFullscreen?.();
        if (req && typeof (req as Promise<void>).catch === 'function') (req as Promise<void>).catch(() => undefined);
      } catch {
        /* some players need a real click for fullscreen — this is one */
      }
      // This button is a real press, so the TV now allows sound as well: the class should hear the
      // lecture, not watch it silently until the presenter notices.
      el.muted = false;
      el.play().then(
        () => {
          soundOn = true;
          emit({ needsPlay: false, needsSound: false, detail: 'Receiving the presentation, sound on.' });
        },
        () => {
          el.muted = true; // still refused: go back to muted so the next try can start by itself
          emit({ needsPlay: true });
        },
      );
    },
    dispose() {
      closed = true;
      window.removeEventListener('online', onWake);
      document.removeEventListener('visibilitychange', onVisible);
      stopWatch();
      clearTimers();
      if (cueTimer !== null) window.clearTimeout(cueTimer);
      cueTimer = null;
      if (keepTimer !== null) window.clearInterval(keepTimer);
      keepTimer = null;
      closeStream();
      if (ws) {
        try { ws.close(); } catch { /* ignore */ }
        ws = null;
      }
    },
  };
  return receiver;
}

/** React wrapper: keeps the receiver alive for as long as the screen id / cast mode is on. */
export type UseReceiverOptions = Omit<ReceiverOptions, 'onState'>;

export function useTvReceiver(opts: UseReceiverOptions) {
  const [state, setState] = useState<ReceiverState>({ ...base, capable: webrtcCapable() });
  const ref = useRef<TvReceiver | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const screenId = opts.screenId;
  const enabled = opts.enabled;

  useEffect(() => {
    if (!screenId || !enabled) {
      ref.current?.dispose();
      ref.current = null;
      setState({ ...base, capable: webrtcCapable() });
      return;
    }
    const rec = createTvReceiver({ screenId, enabled, onState: setState, onNotice: opts.onNotice });
    rec.attachVideo(videoRef.current);
    ref.current = rec;
    const keep = window.setInterval(() => rec.attachVideo(videoRef.current), 1000);
    return () => {
      window.clearInterval(keep);
      rec.dispose();
      ref.current = null;
    };
    // opts.onNotice is a stable callback in the player page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screenId, enabled]);

  useEffect(() => {
    ref.current?.attachVideo(videoRef.current);
  });

  /** For the overlay's "Play on this TV" button (autoplay blocked by the TV's browser). */
  const resume = () => ref.current?.resume();

  return { state, videoRef, resume };
}
