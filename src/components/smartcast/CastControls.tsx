import React, { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Maximize2, Minimize2, RotateCcw, Square, Volume2, VolumeX } from 'lucide-react';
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

/* Self-preview is OFF unless this laptop was switched on once and remembered. Sharing "Entire screen"
   and mirroring it back into a window on that same screen is a mirror facing a mirror: the picture
   inside the box contains the box, and Chrome repaints it at a different size every frame, which the
   teacher sees as an on/off flicker over the very lecture they are running. It also costs encoding
   and paint time on the laptop that is doing the sharing. The display itself is the real monitor, and
   the class is looking at it, so the box is a choice rather than a default. */
const PREVIEW_KEY = 'nexora.cast.selfpreview';

const previewWanted = () => {
  try { return localStorage.getItem(PREVIEW_KEY) === '1'; } catch { return false; }
};

export const CastControls: React.FC<Props> = ({ state, engine, busy, onStop, onReconnect, displayLabel }) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [full, setFull] = useState(false);
  const [iceNote, setIceNote] = useState('');
  const [previewOn, setPreviewOn] = useState(previewWanted);

  /* Turning it off detaches at once; turning it on is picked up by the effect below on this render. */
  const setPreview = (on: boolean) => {
    setPreviewOn(on);
    try { localStorage.setItem(PREVIEW_KEY, on ? '1' : '0'); } catch { /* private mode */ }
    if (!on) {
      const el = videoRef.current;
      if (el) { el.pause(); el.srcObject = null; }
    }
  };

  useEffect(() => {
    const el = videoRef.current;
    if (previewOn) engine.attachPreview(el);
    else if (el) { el.pause(); el.srcObject = null; }
  });

  useEffect(() => {
    const t = setInterval(() => {
      const el = videoRef.current;
      if (previewOn) engine.attachPreview(el);
      else if (el && el.srcObject) { el.pause(); el.srcObject = null; }
    }, 1000);
    return () => clearInterval(t);
  }, [engine, previewOn]);

  useEffect(() => {
    if (state.phase === 'live' && !iceNote) engine.describeIce().then(setIceNote);
  }, [state.phase, iceNote, engine]);

  /* Full screen is entered on the box around the video, not on the video itself, so a caption can stay
     visible inside it: a bare full-screen <video> hides Chrome's tabs and the desktop with no button
     anywhere, and a teacher who has just clicked it reasonably reads that as "my browser closed". */
  const toggleFull = async () => {
    const el = boxRef.current;
    if (!el) return;
    /* Full screen is how a teacher checks the picture, so it implies the preview: opening it on an
       empty box would look broken. */
    if (!previewOn && !document.fullscreenElement) setPreview(true);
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

  /* The engine holds the switch (not this component), because it also has to tell displays that join
     after this card was drawn, and a display whose player restarted mid-lecture. */
  const soundOn = state.soundOn;
  const soundLevel = state.soundLevel;
  const percent = Math.round(soundLevel * 100);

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
            {!previewOn && !full && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center bg-[#1A1025]">
                <p className="text-[14px] font-semibold text-white/85">
                  Casting to {displayLabel || 'the classroom display'} — your own preview is off
                </p>
                <p className="max-w-[46ch] text-[12px] leading-snug text-white/55">
                  Showing the shared screen inside this window mirrors it back at itself, which flickers
                  and costs the laptop extra work. The class sees the display, not this box.
                </p>
                <button
                  type="button"
                  onClick={() => setPreview(true)}
                  className="mt-1 inline-flex items-center gap-2 rounded-lg border border-white/25 px-3 py-1.5 text-[12px] font-semibold text-white/85 transition-colors hover:bg-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                >
                  <Eye className="w-3.5 h-3.5" />
                  Show my preview
                </button>
              </div>
            )}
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

          {/* Where the sound of the lesson plays. A browser refuses to make a television talk until
              somebody touches it, and most classroom displays are not touch screens and nobody is
              going to reach for a remote, so the teacher decides it from here: ON puts the sound on
              every display in this room, OFF leaves it on his own laptop and keeps the room quiet.
              The switch is carried to displays that join later or whose player restarts mid-class. */}
          <div className="rounded-xl border border-[#E6E0EC] bg-white p-3 space-y-2">
            <p className="text-[12px] uppercase tracking-wide text-[#645573] font-semibold">Sound</p>
            <button
              type="button"
              role="switch"
              aria-checked={soundOn}
              onClick={() => engine.setSound(!soundOn)}
              className={`w-full flex items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78] ${
                soundOn ? 'border-[#D8CCE4] bg-[#FAF7FD] hover:bg-[#F4EEF9]' : 'border-[#E6E0EC] bg-white hover:bg-[#F7F3FA]'
              }`}
            >
              {soundOn
                ? <Volume2 className="w-4 h-4 shrink-0 text-[#500071]" aria-hidden="true" />
                : <VolumeX className="w-4 h-4 shrink-0 text-[#645573]" aria-hidden="true" />}
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-semibold text-[#290044]">
                  {soundOn ? 'Sound on the TV(s)' : 'Sound on my laptop'}
                </span>
                <span className="block text-[11px] text-[#645573] leading-snug">
                  {soundOn ? 'The classroom hears it through the displays.' : 'The displays stay quiet; the sound stays here.'}
                </span>
              </span>
              <span
                className={`shrink-0 w-10 h-5 rounded-full relative transition-colors ${soundOn ? 'bg-[#500071]' : 'bg-[#C9BCD4]'}`}
                aria-hidden="true"
              >
                <span
                  className={`absolute top-0.5 w-4 h-4 rounded-full bg-white transition-all ${soundOn ? 'right-0.5' : 'left-0.5'}`}
                />
              </span>
            </button>
            {/* How loud those displays are. Greyed while the sound is on the laptop, because there is
                nothing over there to turn down. The value is sent on every move; a display that joins
                mid-lecture, or whose player restarts, is set to this number by the server. */}
            <div className={soundOn ? '' : 'opacity-50'}>
              <div className="flex items-center gap-2">
                <VolumeX className="w-3.5 h-3.5 shrink-0 text-[#645573]" aria-hidden="true" />
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={percent}
                  disabled={!soundOn}
                  onChange={(e) => engine.setVolume(Number(e.target.value) / 100)}
                  aria-label="Volume on the TV(s)"
                  aria-valuetext={`${percent} percent`}
                  className="flex-1 min-w-0 h-1.5 accent-[#500071] cursor-pointer rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78] disabled:cursor-not-allowed"
                />
                <Volume2 className="w-3.5 h-3.5 shrink-0 text-[#645573]" aria-hidden="true" />
                <span className="w-10 shrink-0 text-right text-[11px] font-semibold text-[#290044] tabular-nums">
                  {percent}%
                </span>
              </div>
              <p className="mt-1.5 text-[11px] text-[#8A7A98] leading-snug">
                {soundOn
                  ? 'Loudness of the displays themselves. The TV’s own speaker setting still adds on top — a browser cannot reach that.'
                  : 'Turn the sound onto the TV(s) to set their volume.'}
              </p>
            </div>
            {state.hasAudio
              ? <p className="text-[11px] text-[#8A7A98] leading-snug">Turning this on also un-mutes any display that was waiting to be allowed to play.</p>
              : <p className="text-[11px] text-[#8A7A98] leading-snug">This share carries no audio, so there is nothing to send yet — start the cast with “Share tab audio as well” ticked to use this switch.</p>}
          </div>

          {/* A classroom can hold more than one display. The room line above says "Live on 2 of 3", so
              each display gets its own row here: the teacher can see which TV is dark and why, instead
              of guessing whether the whole room stopped. */}
          {state.targets.length > 1 && (
            <div className="rounded-xl border border-[#E6E0EC] bg-white p-3 space-y-1.5">
              <p className="text-[12px] uppercase tracking-wide text-[#645573] font-semibold">
                Screens in this classroom
              </p>
              {state.targets.map((t) => (
                <div key={t.screenId} className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[13px] text-[#290044] truncate">{t.name}</p>
                    {t.detail ? <p className="text-[11px] text-[#8A7A98] leading-snug">{t.detail}</p> : null}
                  </div>
                  <CastPill
                    status={PHASE_TEXT[t.phase]}
                    dot={t.phase === 'live' || t.phase === 'connecting'}
                  />
                </div>
              ))}
            </div>
          )}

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
            {previewOn && (
              <CastButton onClick={() => setPreview(false)} className="justify-center">
                <EyeOff className="w-3.5 h-3.5" /> Hide self-preview
              </CastButton>
            )}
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
