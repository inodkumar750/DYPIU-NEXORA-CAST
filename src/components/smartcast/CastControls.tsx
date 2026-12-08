import React, { useEffect, useRef, useState } from 'react';
import { Maximize2, Minimize2, RotateCcw, Square } from 'lucide-react';
import { CastState, CastPhase, FacultyCast } from '../../cast/facultyCast';
import { CastButton, CastCard, CastPill } from './castUi';

interface Props {
  state: CastState;
  engine: FacultyCast;
  busy: boolean;
  onStop: () => void;
  onReconnect: () => void;
  displayLabel: string;
}

const PHASE_TEXT: Record<CastPhase, string> = {
  idle: 'Not casting',
  starting: 'Starting',
  waiting: 'Waiting for the display',
  connecting: 'Connecting',
  live: 'Live',
  reconnecting: 'Reconnecting',
  stopped: 'Stopped',
  failed: 'Failed',
};

const hhmmss = (n: number) => {
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  const p = (x: number) => String(x).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
};

export const CastControls: React.FC<Props> = ({ state, engine, busy, onStop, onReconnect, displayLabel }) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [full, setFull] = useState(false);
  const [iceNote, setIceNote] = useState('');

  useEffect(() => {
    engine.attachPreview(videoRef.current);
  });

  useEffect(() => {
    const t = setInterval(() => engine.attachPreview(videoRef.current), 1000);
    return () => clearInterval(t);
  }, [engine]);

  useEffect(() => {
    if (state.phase === 'live' && !iceNote) engine.describeIce().then(setIceNote);
  }, [state.phase, iceNote, engine]);

  /* Full screen is entered on the box around the video, not on the video itself, so a caption can stay
     visible inside it: a bare full-screen <video> hides Chrome's tabs and the desktop with no button
     anywhere, and a teacher who has just clicked it reasonably reads that as "my browser closed". */
  const toggleFull = async () => {
    const el = boxRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) { await document.exitFullscreen(); setFull(false); }
      else { await el.requestFullscreen(); setFull(true); }
    } catch {
      /* browser refused fullscreen */
    }
  };

  useEffect(() => {
    const watched = () => setFull(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', watched);
    return () => document.removeEventListener('fullscreenchange', watched);
  }, []);

  /* 'stopped' means the *room* closed the cast (somebody ended it at the display, or the server gave up
     on it) while this laptop still has the screen picked. The card stays up and Reconnect is offered,
     because taking the classroom back is exactly what the teacher wants next — a deliberate STOP from
     here goes back to 'idle' and hides this card altogether. */
  const canReconnect =
    state.phase === 'failed' || state.phase === 'reconnecting' || state.phase === 'live' || state.phase === 'stopped';

  return (
    <CastCard
      title="Your cast right now"
      subtitle={displayLabel ? `Streaming to ${displayLabel} — this picture is what the class sees.` : 'Live cast session.'}
      action={<CastPill status={PHASE_TEXT[state.phase]} dot={state.phase === 'live' || state.phase === 'connecting'} />}
    >
      <div className="grid grid-cols-1 lg:grid-cols-[1fr_260px] gap-4 items-start">
        <div className="space-y-3">
          <div ref={boxRef} className="relative rounded-xl overflow-hidden border border-[#E6E0EC] bg-[#1A1025]">
            <video ref={videoRef} muted playsInline className="w-full block aspect-video object-contain" />
            {full && (
              <div className="absolute inset-x-0 bottom-0 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2 bg-black/60 text-white text-[13px]">
                <span className="font-semibold">Live to {displayLabel || 'the classroom display'}</span>
                <span className="text-white/85">
                  This is what the class sees. Press Esc to leave full screen and get your tabs back.
                </span>
              </div>
            )}
          </div>
          <p className="text-[13px] text-[#290044] leading-snug">
            {state.detail || 'Setting up…'}
            {state.receiver ? <span className="text-[#645573]"> · display reports “{state.receiver}”</span> : null}
          </p>
          {state.ice ? <p className="text-[12px] text-[#8A7A98] leading-snug">{state.ice}</p> : null}
          {iceNote ? <p className="text-[12px] text-[#8A7A98] leading-snug">ICE: {iceNote}</p> : null}
        </div>

        <div className="space-y-3">
          <div className="rounded-xl border border-[#E6E0EC] bg-white p-3 space-y-1.5">
            <p className="text-[12px] uppercase tracking-wide text-[#645573] font-semibold">On air</p>
            <p className="type-kpi text-[#290044] tabular-nums">{hhmmss(state.seconds)}</p>
            <p className="text-[12px] text-[#645573]">
              {state.hasVideo ? 'Screen sharing on' : 'No screen track'} ·{' '}
              {state.hasAudio ? 'audio included' : 'no audio'}
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <CastButton tone="danger" busy={busy} onClick={onStop} className="justify-center">
              <Square className="w-3.5 h-3.5" /> Stop casting
            </CastButton>
            <CastButton busy={busy || !canReconnect} onClick={onReconnect} className="justify-center">
              <RotateCcw className="w-3.5 h-3.5" /> Reconnect
            </CastButton>
            <CastButton onClick={toggleFull} className="justify-center">
              {full ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
              {full ? 'Exit full screen (Esc)' : 'Full screen'}
            </CastButton>
          </div>

          <p className="text-[12px] text-[#8A7A98] leading-snug">
            The picture goes directly from this laptop to that display over the campus Wi-Fi. Stopping the browser’s own
            share bar also ends the session.
          </p>
        </div>
      </div>
    </CastCard>
  );
};
