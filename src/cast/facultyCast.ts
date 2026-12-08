/**
 * Faculty side of Smart Cast.
 *
 * The laptop's screen (and optional tab audio) is captured with getDisplayMedia and sent
 * straight to the classroom display with WebRTC. Only SDP + ICE candidates travel over the
 * server's /ws/cast socket — the media itself never touches the Node server.
 */
import {
  castSignalingUrl,
  getIceServers,
  startCastSession,
  stopCastSession,
  updateCastSession,
} from '../api/castingApi';

export type CastPhase =
  | 'idle'
  | 'starting'
  | 'waiting'
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'stopped'
  | 'failed';

export interface CastState {
  phase: CastPhase;
  /** Short human line shown under the status dot. */
  detail: string;
  sessionId: string;
  screenId: string;
  seconds: number;
  hasVideo: boolean;
  hasAudio: boolean;
  /** What the TV reported back about the stream. */
  receiver: string;
  ice: string;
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
  seconds: 0,
  hasVideo: false,
  hasAudio: false,
  receiver: '',
  ice: '',
};

/* Screen-share constraints. Width only, on purpose: asking for 1920x1080 names an aspect ratio,
   and when the shared window is 4:3 (a PowerPoint window, most editors) Chrome's capturer crops
   the source to that ratio before it scales — the class saw the middle of the slide with the
   bottom line cut off, with nothing black around it to give it away. A width alone scales the
   whole window and keeps its shape; the display letterboxes the rest (CastReceiverOverlay). */
const shareVideo: MediaTrackConstraints = { frameRate: { ideal: 30 }, width: { ideal: 1920 } };

export interface FacultyCast {
  readonly state: CastState;
  start(args: { screenId?: string; lectureId?: string; audio: boolean; force?: boolean }): Promise<void>;
  stop(reason?: string): Promise<void>;
  reconnect(): Promise<void>;
  /** Point a <video> at the captured screen so the presenter can see (and full-screen) it. */
  attachPreview(el: HTMLVideoElement | null): void;
  /** Which ICE servers this browser would use — shown so the LAN setup is not a mystery. */
  describeIce(): Promise<string>;
  dispose(): void;
}

export function createFacultyCast(opts: CastOptions): FacultyCast {
  let state: CastState = { ...base };
  let ws: WebSocket | null = null;
  let pc: RTCPeerConnection | null = null;
  let stream: MediaStream | null = null;
  let pendingLocal: RTCSessionDescriptionInit | null = null;
  let remoteSet = false;
  let queuedCandidates: RTCIceCandidateInit[] = [];
  let iceList: { urls: string }[] = [];
  let tick: number | null = null;
  /** Set while the cast is fighting its way back after a network hiccup (see recover()). */
  let recoveryTimer: number | null = null;
  let recoveryTry = 0;
  /** When this run of recovery started, so the giving-up point is a stretch of time, not a count. */
  let recoverySince = 0;
  /** True once the picture actually reached the room. A cast that never got there at all should be
   *  reported as a failure quickly, rather than "recovering" over a display that was never listening. */
  let wentLive = false;
  /** True once the far end has closed this session (the display stopped it, or the server gave up on it).
   *  An offer sent to a session the server has already ended reaches nobody — a display is only handed
   *  sessions that are still Waiting/Connecting/Live — so the next try must open a new one. */
  let sessionClosed = false;
  /** What the last START CASTING press asked for, so Reconnect can open a fresh session for the same
   *  class and the same room without asking the teacher again. */
  let lastStart: { screenId?: string; lectureId?: string; audio: boolean; force?: boolean } | null = null;
  let finished = false;

  const emit = (patch: Partial<CastState> = {}) => {
    state = { ...state, ...patch };
    opts.onState(state);
  };

  const send = (msg: Record<string, unknown>) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  const clearTimers = () => {
    if (tick !== null) window.clearInterval(tick);
    tick = null;
    clearRecovery();
  };

  /** keepStream = throw away the peer connection but go on sharing the same screen (Reconnect without
   *  making the teacher pick the window again). */
  const closeMedia = (keepStream = false) => {
    if (stream && !keepStream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    if (pc) {
      pc.onicecandidate = pc.onconnectionstatechange = pc.ontrack = null;
      try { pc.close(); } catch { /* already closed */ }
      pc = null;
    }
    remoteSet = false;
    queuedCandidates = [];
    pendingLocal = null;
  };

  const report = (status: string, reason = '') => {
    if (!state.sessionId) return;
    updateCastSession(state.sessionId, { status, reason }).catch(() => undefined);
  };

  /* A Wi-Fi hiccup, a TV that restarts, or a laptop that walked a few metres puts the peer
     connection in 'disconnected' and then 'failed'. It used to end the lecture on the spot: the
     portal said "use Reconnect", the room was left looking at normal signage, and the class only
     knew because the wall changed. Nothing about the lecture ended, so nothing here ends it either:
     the cast keeps re-offering the same screen over a fresh ICE path, and the only thing that stops
     a cast on purpose is the presenter pressing STOP (or the browser's own share bar). The attempts
     are tried for a long stretch only so a genuinely unreachable display says so eventually instead
     of spinning forever. Ten minutes covers a Wi-Fi restart, a TV reboot or a server restart without
     ever asking the teacher to do anything. */
  const RECOVERY_WINDOW_MS = 10 * 60_000;
  const recoveryDelay = (n: number) => Math.min(1500 * n, 10_000);

  const clearRecovery = () => {
    if (recoveryTimer !== null) window.clearTimeout(recoveryTimer);
    recoveryTimer = null;
    recoveryTry = 0;
    recoverySince = 0;
  };

  /** Same screen, same session, new ICE path — no share picker, no new session on the server. */
  async function retryCast() {
    recoveryTimer = null;
    if (finished || !pc || !stream) return;
    try {
      // Talk to the server again first: a lost signaling socket alone does not end the picture, and
      // the display still needs this channel to answer the new offer.
      if (!ws || ws.readyState !== WebSocket.OPEN) await socket();
    } catch {
      recover('The server casting channel is still unreachable');
      return;
    }
    if (pc.connectionState === 'connected') {
      // The media path came back on its own while we were waiting: nothing to renegotiate.
      clearRecovery();
      emit({ phase: 'live', detail: 'Back in touch — the classroom display still has the picture.' });
      return;
    }
    try {
      pc.restartIce?.();
      const offer = await pc.createOffer({ iceRestart: true });
      pendingLocal = offer;
      await pc.setLocalDescription(offer);
      send({ t: 'signal', sessionId: state.sessionId, data: { type: 'offer', sdp: offer.sdp } });
      emit({
        phase: 'reconnecting',
        detail: `Re-offering the screen to the display (try ${recoveryTry})…`,
      });
    } catch {
      recover('That reconnect attempt did not go through');
    }
  }

  /** Schedule another attempt instead of announcing a failure; "failed" comes only when the window runs out. */
  function recover(reason: string) {
    if (finished || !state.sessionId || recoveryTimer !== null) return;
    if (!recoverySince) recoverySince = Date.now();
    recoveryTry += 1;
    if (Date.now() - recoverySince > RECOVERY_WINDOW_MS) {
      const minutes = Math.round(RECOVERY_WINDOW_MS / 60_000);
      recoveryTimer = null;
      recoveryTry = 0;
      recoverySince = 0;
      emit({
        phase: 'failed',
        detail: `${reason}. Nothing on the classroom side has answered for ${minutes} minutes of trying — press Reconnect, or check that the display is on the same network as this laptop.`,
      });
      report('Failed', reason);
      return;
    }
    emit({ phase: 'reconnecting', detail: `${reason} — recovering on its own (try ${recoveryTry})…` });
    recoveryTimer = window.setTimeout(() => void retryCast(), recoveryDelay(recoveryTry));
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

  /**
   * A brand-new session on the server for the same room and the same lecture, then straight back to
   * sending. Used by Reconnect when the classroom has already closed the old session: the display is
   * handed a live session the moment it registers, so a new one lands exactly like a fresh START
   * CASTING, while a re-offer on an ended session id would sit in a queue nobody reads. The ON AIR
   * clock is deliberately not restarted — the lesson has been going on the whole time.
   */
  async function openFreshSession(media: MediaStream) {
    const args = lastStart || { screenId: state.screenId, audio: state.hasAudio };
    const res = await startCastSession({ screenId: args.screenId, lectureId: args.lectureId, force: true });
    iceList = res.iceServers || [];
    sessionClosed = false;
    emit({
      sessionId: res.session.id,
      screenId: res.session.screenId,
      detail: 'New cast opened for the same class — sending your screen.',
    });
    await socket();
    buildPeer();
    attachStream(media);
    await negotiate();
    send({ t: 'signal', sessionId: state.sessionId, data: { type: 'offer', sdp: pendingLocal?.sdp } });
    emit({ phase: 'connecting', detail: 'Waiting for the classroom display to answer…' });
    report('Connecting');
    startTick();
  }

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
        sock.send(JSON.stringify({ t: 'join', sessionId: state.sessionId }));
        resolve();
      };
      sock.onerror = () => {
        window.clearTimeout(fail);
        reject(new Error('The casting channel refused the connection.'));
      };
      sock.onclose = () => {
        // A server restart or a dropped Wi-Fi shows up here first. It is not the end of the lecture:
        // the same recovery run that fixes the media path reconnects this socket and re-joins.
        if (state.phase === 'live' || state.phase === 'connecting' || state.phase === 'reconnecting') {
          recover('Signaling lost from the server');
        }
      };
      sock.onmessage = (ev) => {
        let msg: any;
        try { msg = JSON.parse(String(ev.data)); } catch { return; }
        if (msg.t === 'reject') { emit({ phase: 'failed', detail: String(msg.reason || 'The server refused the cast.') }); return; }
        if (msg.t === 'signal' && msg.sessionId === state.sessionId) handleRemote(msg.data).catch(() => undefined);
        if (msg.t === 'session-state' && msg.sessionId === state.sessionId) {
          const st = String(msg.status || '');
          emit({ receiver: st });
          if (st === 'Live') {
            clearRecovery();
            wentLive = true;
            emit({ phase: 'live', detail: 'The classroom display has the picture.' });
            return;
          }
          if (finished) return;
          if (st === 'Ended') {
            clearRecovery();
            sessionClosed = true;
            const why = String(msg.reason || 'The classroom display closed the cast.');
            /* Two very different things say "Ended". A person at the display (or an admin) closed this
               cast: that is a decision, it is respected, and the ON AIR card comes down honestly. The
               other one is the server's own tidy job giving up on the session after the grace window
               while a Wi-Fi restart was still in progress - nobody decided anything, the lecture is
               still happening and the screen is still being shared here, so a new session is opened for
               the same class on its own instead of leaving the room at its normal signage. */
            const serverGaveUp = /connection lost|lost connection|timed out/i.test(why);
            const stillSharing = Boolean(stream?.getVideoTracks().some((t) => t.readyState === 'live'));
            if (serverGaveUp && wentLive && stillSharing && !finished) {
              emit({ phase: 'reconnecting', detail: 'The server dropped the cast session — opening a new one for the same class.' });
              void openFreshSession(stream as MediaStream).catch(() => {
                emit({
                  phase: 'stopped',
                  detail: `${why} — the room is back to its normal signage. Press Reconnect to take it again.`,
                });
              });
              return;
            }
            emit({
              phase: 'stopped',
              detail: `${why} — the room is back to its normal signage. Press Reconnect to take it again.`,
            });
            return;
          }
          if (st === 'Failed') {
            if (!wentLive) {
              emit({ phase: 'failed', detail: String(msg.reason || 'The display could not accept the stream.') });
              return;
            }
            // The display retries on its own too; join that effort instead of announcing an end.
            emit({ receiver: 'Connecting' });
            recover(String(msg.reason || 'The display dropped the stream'));
          }
        }
      };
    });

  async function handleRemote(data: any) {
    if (!pc || !data) return;
    if (data.sdp) {
      if (data.type === 'answer') {
        await pc.setRemoteDescription({ type: 'answer', sdp: String(data.sdp) });
        remoteSet = true;
        for (const c of queuedCandidates) { try { await pc.addIceCandidate(c); } catch { /* stale */ } }
        queuedCandidates = [];
        emit({ phase: 'connecting', detail: 'Negotiating with the classroom display…' });
      } else if (data.type === 'offer') {
        await pc.setRemoteDescription({ type: 'offer', sdp: String(data.sdp) });
        remoteSet = true;
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        send({ t: 'signal', sessionId: state.sessionId, data: { type: 'answer', sdp: pc.localDescription?.sdp } });
      }
      return;
    }
    if (data.candidate !== undefined) {
      if (remoteSet) { try { await pc.addIceCandidate(data.candidate); } catch { /* stale */ } }
      else queuedCandidates.push(data.candidate);
    }
  }

  /* What the picker actually handed over: the whole screen, one window, or one browser tab.
     The three behave differently and the difference is invisible on the TV: a window or a tab that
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
    if (video) {
      video.addEventListener('mute', () => {
        if (finished) return;
        opts.onNotice?.(
          surface === 'monitor'
            ? 'The display has stopped receiving new frames — check the laptop has not gone to sleep.'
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
              : 'Screen ready.') + (s.getAudioTracks().length ? ' Audio on.' : ' (no audio selected).'),
    });
  }

  async function negotiate() {
    if (!pc || !stream) return;
    pc.getSenders().forEach((snd) => { try { pc!.removeTrack(snd); } catch { /* ignore */ } });
    stream.getTracks().forEach((t) => pc!.addTrack(t, stream!));
    const offer = await pc.createOffer();
    pendingLocal = offer;
    await pc.setLocalDescription(offer);
  }

  function buildPeer() {
    pc = new RTCPeerConnection({ iceServers: iceList });
    pc.onicecandidate = (ev) => {
      if (ev.candidate) send({ t: 'signal', sessionId: state.sessionId, data: { candidate: ev.candidate.toJSON() } });
      else emit({ ice: 'ICE gathering finished.' });
    };
    pc.onconnectionstatechange = () => {
      if (!pc) return;
      const c = pc.connectionState;
      emit({ ice: `Peer connection: ${c}.` });
      if (c === 'connected') {
        clearRecovery();
        wentLive = true;
        emit({ phase: 'live', detail: 'Streaming to the classroom display.' });
        report('Live');
      } else if (c === 'connecting') {
        emit({ phase: 'connecting', detail: 'Setting up the direct LAN path to the display…' });
      } else if (c === 'disconnected') {
        // The browser often fixes a 'disconnected' by itself in a second or two; if it has not,
        // recover() starts the re-offer run. Either way the lecture goes on — nothing ends it here.
        emit({ phase: 'reconnecting', detail: 'Stream hiccup — holding the room while the path re-forms.' });
        window.setTimeout(() => recover('The direct path to the display dropped'), 3000);
      } else if (c === 'failed') {
        if (!wentLive) {
          // Never worked at all, so say so now instead of pretending for ten minutes: usually the TV
          // is off, asleep, or on a different network from the laptop.
          emit({ phase: 'failed', detail: 'No direct path to the display. Reconnect, or check that both machines are on the same network.' });
          report('Failed', 'peer connection failed');
          return;
        }
        recover('The direct path to the display broke');
      } else if (c === 'closed') {
        sessionClosed = true;
        emit({ phase: 'stopped', detail: 'Cast closed.' });
      }
    };
  }

  const startTick = () => {
    if (tick !== null) return;
    const t0 = Date.now();
    tick = window.setInterval(() => emit({ seconds: Math.round((Date.now() - t0) / 1000) }), 1000);
  };

  const api: FacultyCast = {
    get state() {
      return state;
    },

    async describeIce() {
      try {
        const list = await getIceServers();
        return list.length ? list.map((s) => s.urls).join(', ') : 'LAN only — no STUN/TURN configured (correct for the campus network).';
      } catch {
        return 'Could not read the server ICE configuration.';
      }
    },

    async start({ screenId, lectureId, audio, force }) {
      if (state.phase !== 'idle' && state.phase !== 'stopped' && state.phase !== 'failed') return;
      /* Screen capture is a secure-context-only API: navigator.mediaDevices simply does not exist when the
         portal is opened over http:// on anything but localhost - and the laptop IP is exactly what the
         classroom display needs, so people land on that address by habit. The raw TypeError ("cannot read
         getDisplayMedia of undefined") named no cause, and the session was already open on the server by the
         time it threw. Check the capability first, on the address actually in use, and say what to do. */
      if (!navigator.mediaDevices?.getDisplayMedia) {
        const port = window.location.port ? `:${window.location.port}` : '';
        throw new Error(window.isSecureContext
          ? 'This browser will not share the screen. Enable screen sharing in its site settings (or use Chrome), then try again.'
          : `Your browser only allows screen sharing on a secure address, and this page is on an insecure one. Use the amber box on this page — "Open the secure address" — or open the portal on this very laptop as http://localhost${port} and sign in again (localhost counts as secure). Nothing has to be installed, and the classroom display keeps its own address either way.`);
      }
      finished = false;
      wentLive = false;
      sessionClosed = false;
      lastStart = { screenId, lectureId, audio, force };
      clearRecovery();
      /* Chrome only opens the share picker while the click that asked for it is still considered "live", and
         a server round trip spends that credit. The session used to be opened on the server first, so by the
         time getDisplayMedia ran the gesture was gone: the click looked accepted (the page had already said
         "casting started") but no picker ever appeared and no stream existed. Ask for the screen first, in the
         same breath as the click, then do the server work. selfBrowserSurface is deliberately not set to
         'exclude' - a faculty member may want to cast the very window he is presenting from. */
      emit({ ...base, phase: 'starting', detail: 'Pick the window or screen the class should see…', screenId: screenId || '' });
      let media: MediaStream;
      try {
        media = await navigator.mediaDevices.getDisplayMedia({
          video: shareVideo,
          audio: audio || false,
        });
      } catch (err: any) {
        emit({ ...base });
        throw new Error(err?.name === 'NotAllowedError'
          ? 'The browser would not open the screen-share window. Click START CASTING once more with this browser window in focus - and do it in a normal Chrome window, the built-in preview browser cannot show that picker.'
          : err?.message || 'The browser refused to share the screen.');
      }
      emit({ phase: 'starting', detail: 'Screen selected — opening the cast session…' });
      try {
        const res = await startCastSession({ screenId, lectureId, force });
        iceList = res.iceServers || [];
        emit({
          sessionId: res.session.id,
          screenId: res.session.screenId,
          detail: res.notified ? 'Display notified — sending your screen.' : 'Session opened, but the display has not acknowledged yet.',
        });
        await socket();
      } catch (err) {
        /* The screen is already being captured; a session that cannot open must not leave it running. */
        media.getTracks().forEach((t) => t.stop());
        emit({ ...base });
        throw err;
      }
      buildPeer();
      attachStream(media);
      await negotiate();
      send({ t: 'signal', sessionId: state.sessionId, data: { type: 'offer', sdp: pendingLocal?.sdp } });
      emit({ phase: 'connecting', detail: 'Waiting for the classroom display to answer…' });
      report('Connecting');
      startTick();
    },

    async stop(reason = 'stopped by presenter') {
      finished = true;
      clearTimers();
      closeMedia();
      send({ t: 'leave', sessionId: state.sessionId });
      if (state.sessionId) { try { await stopCastSession(state.sessionId); } catch { /* already ended */ } }
      if (ws) { try { ws.close(); } catch { /* ignore */ } ws = null; }
      emit({ ...base });
      void reason;
    },

    async reconnect() {
      if (!state.sessionId) return;
      /* A press of Reconnect is a fresh start: it cancels whatever automatic recovery was still
         running and gives the automatic recovery a whole window to work with again. */
      clearRecovery();
      wentLive = false;
      emit({ phase: 'connecting', detail: 'Re-negotiating with the display…', ice: '', receiver: '' });
      /* The screen the teacher picked is still being shared in most cases (the browser's own share bar
         is the only thing that takes it away), so Reconnect keeps that capture and only rebuilds the
         path to the room. He picks his window once per lecture, not once per network hiccup. */
      const reusable = stream?.getVideoTracks().some((t) => t.readyState === 'live') ? stream : null;
      closeMedia(Boolean(reusable));
      try {
        if (sessionClosed) {
          const media = reusable || (await pickScreen());
          await openFreshSession(media);
          return;
        }
        await socket();
        const media = reusable || (await pickScreen());
        buildPeer();
        attachStream(media);
        await negotiate();
        send({ t: 'signal', sessionId: state.sessionId, data: { type: 'offer', sdp: pendingLocal?.sdp } });
      } catch (err: any) {
        // A refused picker is the teacher's own doing, not a broken cast; anything else is reported as is.
        const refused = err?.name === 'NotAllowedError';
        emit({
          phase: refused ? 'stopped' : 'failed',
          detail: refused
            ? 'The browser would not share the screen again. Press Reconnect once more and pick the window in the share bar.'
            : err?.message || 'Reconnect failed.',
        });
      }
    },

    attachPreview(el) {
      if (!el) return;
      if (el.srcObject !== (stream as MediaStream | null)) {
        el.srcObject = stream;
        if (stream) el.play().catch(() => undefined);
      }
    },

    dispose() {
      finished = true;
      clearTimers();
      closeMedia();
      if (ws) { try { ws.close(); } catch { /* ignore */ } ws = null; }
    },
  };
  return api;
}
