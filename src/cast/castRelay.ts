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
 * them. 3.6 Mbit is what a 1080p slide needs to stay readable, and audio is voice: 64 kbit.
 *
 * The number is a ceiling, not a promise. This picture travels up the laptop's uplink to the server
 * and back down to the TV, so if that socket starts backing up the recorder is told to spend less
 * (see the congestion watch below) — a softer picture that arrives now beats a sharp one that
 * arrives two seconds late.
 */
const VIDEO_BITS = 3_600_000;
/** What the encoder is allowed to be starved down to before the picture is simply unusable. */
const VIDEO_BITS_FLOOR = 1_200_000;
const AUDIO_BITS = 64_000;
/**
 * A block every quarter second. Each block has to be written, uploaded, forwarded and appended
 * before the TV can show it, so a one-second block alone adds half a second on average to every
 * slide change — the "I clicked and the TV showed it a second later" complaint. Four blocks a
 * second is nothing for the server and cuts that wait to about 125 ms.
 */
const TIMESLICE_MS = 250;
/** How often the congestion watch looks at the socket, and the backlog that means "this uplink is
 *  carrying less than we are pushing into it". */
const WATCH_MS = 3_000;
const BACKLOG_HIGH = 1_500_000;
const BACKLOG_LOW = 80_000;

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
  if (tunable && backlog) {
    watch = window.setInterval(() => {
      if (stopped) return;
      let queued = 0;
      try {
        queued = Math.max(0, Number(backlog()) || 0);
      } catch {
        return; // the socket is gone; the recorder stops with it
      }
      const want = queued > BACKLOG_HIGH
        ? Math.max(VIDEO_BITS_FLOOR, Math.round(bits * 0.6))
        : queued < BACKLOG_LOW
          ? Math.min(VIDEO_BITS, Math.round(bits * 1.25))
          : bits;
      if (want === bits) return;
      bits = want;
      /* setOptions is in the spec and in Chrome, but missing from TypeScript's DOM types and from
         some older browsers, so it is looked for rather than assumed. */
      const retune = (rec as unknown as { setOptions?: (o: { videoBitsPerSecond: number }) => void }).setOptions;
      if (typeof retune !== 'function') {
        if (watch !== null) window.clearInterval(watch);
        watch = null;
        return;
      }
      try {
        retune.call(rec, { videoBitsPerSecond: bits });
      } catch {
        if (watch !== null) window.clearInterval(watch);
        watch = null; // this browser will not re-tune a running recorder
      }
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
  handle = { mime, stop };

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
