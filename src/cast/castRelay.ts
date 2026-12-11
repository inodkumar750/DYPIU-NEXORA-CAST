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
 * Screen shares are mostly still slides with the occasional scroll, so 1.6 Mbit is plenty for a
 * classroom wall and keeps one server able to carry several rooms at once. Audio is voice: 64 kbit.
 */
const VIDEO_BITS = 1_600_000;
const AUDIO_BITS = 64_000;
/** One block per second: short enough that a TV joining late waits at most a second for the next
 *  block, long enough that the server is not busy with ten frames a second. */
const TIMESLICE_MS = 1000;

/**
 * Records `stream` and hands each block to `onSegment`. The very first block is reported as 'init'
 * (it contains the header a player needs before anything can be decoded) — which is also why a
 * display that comes back later is given a fresh start rather than the middle of the stream.
 *
 * Returns null when this browser cannot record, or the stream has nothing live left in it (the
 * teacher already pressed the browser's own Stop sharing).
 */
export function startCastRelay(
  stream: MediaStream,
  onSegment: (kind: RelaySegment, bytes: Uint8Array) => void
): CastRelay | null {
  const MR = typeof window === 'undefined' ? undefined : window.MediaRecorder;
  if (!MR) return null;
  const mime = relayMime();
  if (!mime) return null;
  const tracks = stream.getTracks().filter((t) => t.readyState === 'live');
  if (!tracks.some((t) => t.kind === 'video')) return null;
  const source = new MediaStream(tracks);

  let rec: MediaRecorder;
  try {
    rec = new MR(source, { mimeType: mime, videoBitsPerSecond: VIDEO_BITS, audioBitsPerSecond: AUDIO_BITS });
  } catch {
    try {
      rec = new MR(source, { mimeType: mime });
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

  let handle: CastRelay;
  function stop() {
    if (stopped) return;
    stopped = true;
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
  } catch {
    stop();
    return null;
  }
  return handle;
}
