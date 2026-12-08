/**
 * Receiver side of Smart Cast, used by the existing TV player page.
 *
 * The TV never guesses about its own hardware: it reports what this browser can actually do
 * (RTCPeerConnection + media playback) and only then accepts a stream. The picture arrives as a
 * WebRTC media stream from the faculty laptop directly — the Node server only passes small JSON.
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
  | 'ended';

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
  dispose(): void;
}

const base: ReceiverState = {
  status: 'ready',
  detail: '',
  sessionId: '',
  facultyName: '',
  seconds: 0,
  capable: false,
  connection: '',
  cue: null,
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
  let closed = false;

  const emit = (patch: Partial<ReceiverState> = {}) => {
    state = { ...state, ...patch };
    opts.onState(state);
  };

  const send = (msg: Record<string, unknown>) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  const tell = (status: string, reason = '') => {
    if (!state.sessionId) return;
    send({ t: 'state', sessionId: state.sessionId, status, reason });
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

  function closeStream() {
    if (pc) {
      pc.onicecandidate = pc.onconnectionstatechange = pc.ontrack = null;
      try { pc.close(); } catch { /* already closed */ }
      pc = null;
    }
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    remoteSet = false;
    queued = [];
    if (video) {
      video.pause();
      video.srcObject = null;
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

  function buildPeer(iceServers: { urls: string }[] = []) {
    pc = new RTCPeerConnection({ iceServers });
    pc.onicecandidate = (ev) => {
      if (ev.candidate) send({ t: 'signal', sessionId: state.sessionId, data: { candidate: ev.candidate.toJSON() } });
    };
    pc.ontrack = (ev) => {
      stream = ev.streams[0] || new MediaStream([ev.track]);
      if (video) {
        video.srcObject = stream;
        video.muted = false;
        video.play().catch(() => emit({ detail: 'The stream arrived but the TV blocked autoplay — press play once.' }));
      }
      try {
        const req = document.documentElement.requestFullscreen?.();
        if (req && typeof (req as Promise<void>).catch === 'function') (req as Promise<void>).catch(() => undefined);
      } catch {
        /* fullscreen needs a user gesture on some players */
      }
      emit({ status: 'receiving', detail: 'Receiving the presentation.', connection: 'Peer connection: connected.' });
      startTick();
      tell('Live');
    };
    pc.onconnectionstatechange = () => {
      if (!pc) return;
      const c = pc.connectionState;
      emit({ connection: `Peer connection: ${c}.` });
      if (c === 'failed') {
        emit({ status: 'lost', detail: 'Connection lost with the presenter.' });
        tell('Failed', 'receiver peer connection failed');
        if (retryTimer === null) {
          retryTimer = window.setTimeout(() => {
            retryTimer = null;
            send({ t: 'state', sessionId: state.sessionId, status: 'Connecting', reason: 'receiver retrying' });
            emit({ status: 'connecting', detail: 'Waiting for the presenter to re-offer the screen…' });
          }, 5000);
        }
      } else if (c === 'disconnected' && state.status === 'receiving') {
        emit({ status: 'lost', detail: 'Lost a few packets — holding the picture for a moment.' });
      } else if (c === 'closed') {
        emit({ status: 'ready', detail: '' });
      }
    };
  }

  async function handleSignal(data: any) {
    if (!pc || !data) return;
    if (data.sdp && data.type === 'offer') {
      await pc.setRemoteDescription({ type: 'offer', sdp: String(data.sdp) });
      remoteSet = true;
      for (const c of queued) {
        try { await pc.addIceCandidate(c); } catch { /* stale */ }
      }
      queued = [];
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      send({ t: 'signal', sessionId: state.sessionId, data: { type: 'answer', sdp: pc.localDescription?.sdp } });
      emit({ status: 'connecting', detail: 'Answering the presenter…' });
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
    emit({
      status: 'waiting',
      detail: 'Waiting for the presenter to send the screen…',
      sessionId: id,
      facultyName: String(session?.facultyName || ''),
      seconds: 0,
      connection: '',
    });
    buildPeer(iceServers || []);
    tell('Waiting');
  }

  function connect() {
    if (closed || !opts.screenId) return;
    if (ws) {
      // Deliberately replaced: the old socket's close event must not schedule another connect.
      ws.onclose = ws.onmessage = ws.onopen = null;
      try { ws.close(); } catch { /* ignore */ }
      ws = null;
    }
    const sock = new WebSocket(castSignalingUrl('receiver', opts.screenId));
    sock.onopen = () => {
      ws = sock;
      sock.send(JSON.stringify({ t: 'hello', role: 'receiver' }));
      sock.send(JSON.stringify({ t: 'webrtc-capable', webrtc: state.capable }));
      // A player without a working socket still has to tell the admin something.
      if (!state.capable) {
        reportCastingCapabilityAsDevice(opts.screenId, false, 'This browser cannot open a WebRTC peer connection.').catch(() => undefined);
      }
      if (state.status === 'ready') emit({ detail: 'Ready to cast — waiting for a scheduled lecture.' });
    };
    sock.onmessage = (ev) => {
      let msg: any;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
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
      if (msg.t === 'cast:stop' && String(msg.sessionId || '') === state.sessionId) {
        tell('Ended', String(msg.reason || 'session ended'));
        returnToReady('Session ended by the presenter.');
        return;
      }
      if (msg.t === 'signal' && String(msg.sessionId || '') === state.sessionId) {
        handleSignal(msg.data).catch(() => undefined);
      }
    };
    sock.onclose = () => {
      ws = null;
      if (closed) return;
      if (state.status === 'receiving' || state.status === 'connecting') {
        emit({ status: 'lost', detail: 'Connection lost with the server.' });
      }
      if (wsTimer !== null) window.clearTimeout(wsTimer);
      wsTimer = window.setTimeout(() => {
        wsTimer = null;
        connect();
      }, 4000);
    };
  }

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
      if (el && stream && el.srcObject !== stream) {
        el.srcObject = stream;
        el.play().catch(() => undefined);
      }
    },
    dispose() {
      closed = true;
      clearTimers();
      if (cueTimer !== null) window.clearTimeout(cueTimer);
      cueTimer = null;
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

  return { state, videoRef };
}
