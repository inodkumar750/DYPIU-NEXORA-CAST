/**
 * The cast path that goes through the server instead of straight to the TV.
 *
 * WebRTC is always tried first — it is instant and costs the server nothing. But a direct peer
 * connection needs packets to reach the laptop from a network it was never asked about, and on this
 * campus the classroom TVs (10.120.x.x) and the faculty laptops (10.40.x.x) sit on different subnets
 * behind a router that drops exactly those packets. Signalling gets through (it is outbound), the
 * picture does not, and the class looks at an idle screen while the laptop says ON AIR.
 *
 * Both machines already hold a WebSocket to the server, and outbound traffic is never blocked, so
 * this records the same captured screen and ships it down that socket. The server only forwards the
 * bytes. It costs about a second of delay and some CPU here, which is why it starts only after the
 * direct path has had its chance, and stops the moment the TV reports the picture arriving over
 * WebRTC.
 */

/** What the recorder hands over: the first block carries the stream header, the rest are video. */
export type RelaySegment = 'init' | 'chunk';

export interface CastRelay {
  /** The container/codec the TV has to be able to play; also what the server is told in each frame. */
  readonly mime: string;
  /** The wire outside this laptop was measured carrying this many bits a second. Aim the encoder at
   *  that rather than at the ceiling, however short the queue in front of it looks. */
  target(bits: number): void;
  /** Make the picture smaller at once: somewhere downstream said it cannot carry this one. */
  squeeze(): void;
  stop(): void;
}

/**
 * Tried in order. VP8+Opus in webm is the safe choice: Chrome on the laptop writes it and the
 * Android TV / webOS browsers decode it. mp4 is listed last only for browsers without webm
 * recording — a TV that cannot open webm usually cannot open the streamed mp4 either.
 */
const MIME_CANDIDATES = [
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp9,opus',
  'video/webm',
];

/** What this browser can record for the relay ('' = it cannot, so there is no fallback to offer). */
export function relayMime(): string {
  const MR = typeof window === 'undefined' ? undefined : window.MediaRecorder;
  if (!MR || typeof MR.isTypeSupported !== 'function') return '';
  for (const mime of MIME_CANDIDATES) {
    try {
      if (MR.isTypeSupported(mime)) return mime;
    } catch {
      /* keep looking */
    }
  }
  return '';
}

/** Whether this browser can produce a relayed picture at all. */
export function relayAvailable(): boolean {
  return relayMime() !== '';
}

/**
 * A lecture wall is 1920 pixels wide and most of it is text: a slide at 1.6 Mbit is the blur the
 * back row complains about, because the encoder smears small letters rather than spending bits on
 * them. 2.4 Mbit keeps a 1080p slide readable, and audio is voice: 64 kbit.
 *
 * The number is a ceiling, not a promise, and it used to be 3.6 Mbit. That asked more of the uplink
 * than a classroom network can hand over, and a capture the link cannot carry does not arrive at
 * reduced quality — it arrives late, because everything the socket cannot send is picture the room
 * has not seen yet. On a machine that was coping at 1.6 Mbit the same lecture went from in step to
 * several seconds behind the moment the ceiling went up. 2.4 Mbit is the compromise: sharp enough to
 * read from the back row, small enough that a ordinary campus uplink carries it without a queue.
 *
 * This picture travels up the laptop's uplink to the server and back down to the TV, so if that
 * socket starts backing up the recorder is told to spend less (see the congestion watch below) — a
 * softer picture that arrives now beats a sharp one that arrives two seconds late.
 */
const VIDEO_BITS = 2_400_000;
/** What the encoder is allowed to be starved down to before the picture is simply unusable.
 *  Deliberately low: with the sender dropping blocks to stay in step, spending bits the link does not
 *  have buys nothing at all, so the encoder is allowed to go soft rather than hold the queue open. */
const VIDEO_BITS_FLOOR = 900_000;
/** The lowest the encoder may be taken when somebody has actually MEASURED the wire and found it
 *  thinner than that floor.
 *
 *  VIDEO_BITS_FLOOR is a guess about a typical classroom uplink, made from the queue in front of this
 *  socket. The queue cannot tell the difference between "the link is fine" and "the link is far too
 *  thin, so the sender is throwing most of the picture away and the queue looks short because of it" —
 *  and on the thin link that guess is what keeps a 900 kbit capture aimed at a 300 kbit wire, which is
 *  not a soft picture but a queue, and a queue is what the room sees as delay. When the caller measures
 *  the real carrying rate it may walk the encoder down to here; below this the slide stops being worth
 *  sending at this size at all, so the capture is made smaller and slower instead (see facultyCast). */
const LINK_FLOOR = 220_000;
const AUDIO_BITS = 64_000;
/**
 * A block every 150 ms. Each block has to be written, uploaded, forwarded and appended
 * before the TV can show it, so a one-second block alone adds half a second on average to every
 * slide change — the "I clicked and the TV showed it a second later" complaint. At the old quarter
 * second the slicing itself contributed ~125 ms before the laptop's queue, the server and three
 * separate TV buffers added their share on top; with three walls to feed every millisecond of
 * standing delay is multiplied, not added, so the slice came down again. ~7 blocks a second is
 * still nothing for the server.
 *
 * Exported because the caller counts blocks to work out whether the encoder is keeping up with the
 * lesson: a block is only worth 150 ms of the teacher's screen if that is really how often one
 * appears, and every block that arrives later than that is the recorder falling behind.
 */
export const TIMESLICE_MS = 150;
/** How often the congestion watch looks at the socket, and the backlog that means "this uplink is
 *  carrying less than we are pushing into it".
 *
 *  Both numbers used to be far more relaxed (every 3 s, against a backlog of 1.5 Mbyte) and that is
 *  where the "my desktop appears on the wall three seconds after I move it" came from: at 3.6 Mbit a
 *  second, 1.5 Mbyte sitting in the socket is already a third of a second of picture per sample, and
 *  the queue could grow for six seconds before the encoder was even asked to slow down. By then the
 *  class is watching last week. How small the queue is kept, and how often it is looked at, is in the
 *  two marks below. */
/* Looked at more often than once a second: the queue on an uplink too thin for the capture does not
   fill politely, it fills in a fraction of a second, and every second the encoder keeps pushing at
   full size is another second of picture stacked up in front of the television. That stack is the lag
   the teacher sees, not the drop in sharpness he would rather have had instead. */
const WATCH_MS = 500;
/* Both marks sit below the point where the sender starts throwing blocks away (RELAY_QUEUE_BUDGET in
   facultyCast, 60 Kbyte): the watch is meant to be the gentle control that keeps the queue short by
   spending bits, and the dropped blocks the emergency brake behind it. With three walls on one socket
   the queue grows three times as fast, so the marks came down with the budget — every byte allowed to
   wait here is picture the class sees late on all three walls at once. */
const BACKLOG_HIGH = 45_000;
const BACKLOG_LOW = 25_000;
/** How many bad samples in a row before the encoder is walked straight to the floor instead of one
 *  rung at a time. A campus uplink that is losing to a 3.6 Mbit screen capture does not recover in
 *  gentle steps; cutting the loss quickly is what keeps the wall live. */
/* Two, not three. Three samples was nearly three seconds of the encoder going on throwing picture at
   a full stop, and the wall pays for all of it as delay. */
const BAD_RUNS = 2;
/** How long a squeeze asked for from outside holds off the watch's slow climb back up. Without it the
 *  watch would undo the squeeze a second later, because the queue it looks at has already been
 *  measured as short — the congestion it is reacting to is further down the line, past this socket. */
const SQUEEZE_HOLD_MS = 10_000;

/**
 * Records `stream` and hands each block to `onSegment`. The very first block is reported as 'init'
 * (it contains the header a player needs before anything can be decoded) — which is also why a
 * display that comes back later is given a fresh start rather than the middle of the stream.
 *
 * `backlog`, when given, reports how many bytes are waiting to leave this laptop for the server
 * (a WebSocket's `bufferedAmount`). It is the only honest signal this route has about the uplink,
 * and the recorder's bitrate is walked with it.
 *
 * Returns null when this browser cannot record, or the stream has nothing live left in it (the
 * teacher already pressed the browser's own Stop sharing).
 */
export function startCastRelay(
  stream: MediaStream,
  onSegment: (kind: RelaySegment, bytes: Uint8Array) => void,
  backlog?: () => number
): CastRelay | null {
  const MR = typeof window === 'undefined' ? undefined : window.MediaRecorder;
  if (!MR) return null;
  const mime = relayMime();
  if (!mime) return null;
  const tracks = stream.getTracks().filter((t) => t.readyState === 'live');
  if (!tracks.some((t) => t.kind === 'video')) return null;
  const source = new MediaStream(tracks);

  let rec: MediaRecorder;
  /** Whether this browser lets us re-tune the encoder while it is running (Chrome does). */
  let tunable = true;
  /** The bitrate the encoder is actually working at right now. */
  let bits = VIDEO_BITS;
  /** Never aim above this. VIDEO_BITS until somebody measures the link and says otherwise (target()). */
  let linkTarget = VIDEO_BITS;
  /** The bottom of this file's own ladder, which is lower still when the measured link is that thin. */
  const floorNow = () => Math.min(VIDEO_BITS_FLOOR, linkTarget);
  try {
    rec = new MR(source, { mimeType: mime, videoBitsPerSecond: VIDEO_BITS, audioBitsPerSecond: AUDIO_BITS });
  } catch {
    try {
      rec = new MR(source, { mimeType: mime });
      tunable = false; // it would not take a bitrate at the start; it will not take one later either
    } catch {
      return null;
    }
  }

  let stopped = false;
  let first = true;
  rec.ondataavailable = (ev: BlobEvent) => {
    if (stopped || !ev.data || ev.data.size === 0) return;
    const kind: RelaySegment = first ? 'init' : 'chunk';
    first = false;
    ev.data
      .arrayBuffer()
      .then((buf) => {
        if (!stopped) onSegment(kind, new Uint8Array(buf));
      })
      .catch(() => undefined);
  };
  const trackEnded = () => stop();
  tracks.forEach((t) => t.addEventListener('ended', trackEnded));
  rec.onerror = () => undefined;

  /* Keep up with the uplink, or slow down.
     A sharp picture is only useful if it arrives: when blocks are produced faster than the socket
     can drain them, the queue grows, and every block in that queue is a second of delay the class
     pays before the slide changes. So if bytes are piling up on the way out, the encoder is asked
     for fewer of them; once the queue is short again it climbs back. Text at 1.2 Mbit is soft but
     readable, and it is certainly better than 3.6 Mbit arriving three seconds late. */
  let watch: number | null = null;
  /** The queue as of the previous look, and how many looks in a row it has been both high and growing. */
  let lastQueued = 0;
  let bad = 0;
  /** Until when the watch must leave the bitrate alone (see SQUEEZE_HOLD_MS). */
  let holdUntil = 0;

  /** Ask the running encoder for the bitrate in `bits`. Returns false when this browser cannot
   *  re-tune a running recorder at all, which is the caller's cue to stop watching the queue.
   *
   *  setOptions is in the spec and in Chrome, but missing from TypeScript's DOM types and from some
   *  older browsers, so it is looked for rather than assumed. */
  const retune = (): boolean => {
    const setOptions = (rec as unknown as { setOptions?: (o: { videoBitsPerSecond: number }) => void }).setOptions;
    if (typeof setOptions !== 'function') return false;
    try {
      setOptions.call(rec, { videoBitsPerSecond: bits });
      return true;
    } catch {
      return false; // this browser will not re-tune a running recorder
    }
  };

  /** Used by both the watch and the handle, so a browser without setOptions stops being watched once. */
  const giveUpTuning = () => {
    if (watch !== null) window.clearInterval(watch);
    watch = null;
    tunable = false;
  };
  if (tunable && backlog) {
    watch = window.setInterval(() => {
      if (stopped) return;
      let queued = 0;
      try {
        queued = Math.max(0, Number(backlog()) || 0);
      } catch {
        return; // the socket is gone; the recorder stops with it
      }
      /* Growing or shrinking since the last look. A queue that is high but going down needs no help;
         one that is going up while we are already low means this uplink simply cannot carry the
         picture at the current rate, so there is no point negotiating it down a rung a second. */
      const worse = queued > lastQueued;
      lastQueued = queued;
      const floor = floorNow();
      let want = bits;
      if (queued > BACKLOG_HIGH) {
        bad = worse ? bad + 1 : 0;
        want = bad >= BAD_RUNS ? floor : Math.max(floor, Math.round(bits * 0.5));
      } else if (queued < BACKLOG_LOW) {
        bad = 0;
        /* A short queue is normally the cue to climb back. Not while a squeeze is being held: the
           congestion that asked for it is on the way to the television, which this socket cannot see,
           so climbing back would put the same picture back on a wire that just said it is full. */
        if (Date.now() >= holdUntil) want = Math.min(VIDEO_BITS, Math.round(bits * 1.2));
      }
      /* A short queue is not proof that the wire can carry more — it is often proof that the sender
         has given up and is dropping blocks. So the climb stops at whatever the measured link holds,
         and the descent stops at whatever is still worth encoding. */
      want = Math.max(LINK_FLOOR, Math.min(linkTarget, want));
      if (want === bits) return;
      bits = want;
      if (!retune()) giveUpTuning();
    }, WATCH_MS);
  }

  let handle: CastRelay;
  function stop() {
    if (stopped) return;
    stopped = true;
    if (watch !== null) window.clearInterval(watch);
    watch = null;
    tracks.forEach((t) => t.removeEventListener('ended', trackEnded));
    rec.ondataavailable = null;
    rec.onerror = null;
    try {
      if (rec.state !== 'inactive') rec.stop();
    } catch {
      /* already finished */
    }
  }
  /* Somebody downstream — the server, looking at the wire to the television — says this picture is
     too big for the way it has to travel. Go straight to the floor instead of waiting for the watch
     to notice over the next couple of seconds: the delay is already sitting in front of the TV, and
     a soft picture that arrives now is the whole point of this route. */
  function squeeze() {
    if (stopped) return;
    holdUntil = Date.now() + SQUEEZE_HOLD_MS;
    bad = 0;
    const floor = floorNow();
    if (bits <= floor || !tunable) return;
    bits = floor;
    if (!retune()) giveUpTuning();
  }
  /* The queue on this laptop is the only thing this file can look at, and it goes quiet in exactly the
     situation that matters most: once the sender starts throwing blocks away, the queue is short again
     and the socket looks healthy while the class watches last minute's slide. So the rate that was
     actually measured leaving this machine is pushed in from outside, and this file obeys it. */
  function target(bps: number) {
    if (stopped) return;
    const measured = Number(bps) || 0;
    if (measured <= 0) return; // no trustworthy sample: keep aiming where we are
    const want = Math.max(LINK_FLOOR, Math.min(VIDEO_BITS, Math.round(measured)));
    if (want === linkTarget) return;
    linkTarget = want;
    bad = 0;
    if (bits > want) {
      /* Go down now rather than letting the queue grow first: on this route the queue is not a number
         in a log, it is the delay the teacher counts. */
      bits = want;
      holdUntil = Date.now() + SQUEEZE_HOLD_MS;
      if (!retune()) giveUpTuning();
    }
    /* Coming back up is left to the watch, one rung at a time, so a link that only looked wide for one
       lucky second does not get a full-size picture thrown at it. */
  }
  handle = { mime, target, squeeze, stop };

  try {
    rec.start(TIMESLICE_MS);
    /* Ask for the header straight away instead of letting it sit in the recorder until the first
       slice is due. The TV cannot open the stream without it, so every millisecond here is a
       millisecond the room spends looking at a blank wall. */
    try {
      rec.requestData();
    } catch {
      /* not all browsers implement it; the first slice carries it anyway */
    }
  } catch {
    stop();
    return null;
  }
  return handle;
}
