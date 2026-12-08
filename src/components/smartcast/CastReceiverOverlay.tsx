import React from 'react';
import { Loader2, MonitorOff, MonitorPlay, Presentation, UserRoundX, WifiOff, CheckCircle2 } from 'lucide-react';
import { ReceiverState } from '../../cast/tvReceiver';

interface Props {
  state: ReceiverState;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  screenName?: string;
}

const clock = (seconds: number) => {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
};

/**
 * The receiver states the classroom TV shows on top of the normal signage:
 * Ready to Cast, Waiting for Faculty, Connecting, Receiving Presentation,
 * Connection Lost, Session Ended. The <video> is always mounted (hidden until a
 * stream arrives) so the receiver can attach to it at any moment.
 */
export const CastReceiverOverlay: React.FC<Props> = ({ state, videoRef, screenName }) => {
  const receiving = state.status === 'receiving';
  const takeOver = state.status !== 'ready';

  return (
    <>
      <video
        ref={videoRef}
        autoPlay
        playsInline
        aria-label="Presentation from the faculty laptop"
        className={`fixed inset-0 w-full h-full bg-black z-[86] transition-opacity duration-300 ${
          receiving ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        /* Explicit letterbox. A shared 4:3 PowerPoint window is not 16:9, and several TV
           WebViews (Google TV, webOS) do not preserve the aspect ratio of a WebRTC stream
           unless told to - they stretch it to the panel, which cut the bottom line of a
           slide off the screen. contain keeps the whole picture on the TV with black bars
           instead of cropping the content. */
        style={{ width: '100%', height: '100%', objectFit: 'contain', backgroundColor: '#000000' }}
      />

      {receiving && (
        <div className="fixed bottom-4 right-5 z-[90] flex items-center gap-2 px-3 py-1.5 rounded-full bg-black/45 text-white/80 text-[13px] backdrop-blur-sm">
          <span className="w-2 h-2 rounded-full bg-emerald-400" />
          {state.facultyName ? `${state.facultyName} · ` : ''}
          {clock(state.seconds)}
        </div>
      )}

      {state.status === 'ready' && (
        <div className="fixed bottom-4 left-5 z-[90] flex items-center gap-2 px-3 py-1.5 rounded-full bg-black/35 text-white/70 text-[12px]">
          {state.capable ? <MonitorPlay className="w-3.5 h-3.5" /> : <MonitorOff className="w-3.5 h-3.5" />}
          {state.capable
            ? `${screenName || 'This display'} is ready to cast`
            : 'Casting unavailable: this player cannot receive a WebRTC stream'}
        </div>
      )}

      {state.cue && !takeOver && (
        <div
          role="status"
          className="fixed bottom-16 right-5 z-[91] w-[min(420px,80vw)] rounded-2xl border-2 border-[#EEE3B0] bg-[#290044]/95 shadow-2xl px-6 py-5 backdrop-blur-sm"
        >
          <p className="flex items-center gap-2 text-[13px] font-semibold uppercase tracking-wide text-[#EEE3B0]">
            <Presentation className="w-4 h-4" />
            {state.cue.at === 'now' ? 'Class starting now' : 'Class starting soon'}
          </p>
          <p className="mt-2 text-[26px] leading-tight font-semibold text-white">
            {state.cue.subject}
            {state.cue.classLabel ? (
              <span className="text-white/70 font-normal"> · {state.cue.classLabel}</span>
            ) : null}
          </p>
          {state.cue.facultyName && (
            <p className="mt-1 text-[16px] text-white/80">{state.cue.facultyName}</p>
          )}
          <p className="mt-3 text-[14px] text-[#EEE3B0]">
            {state.cue.at === 'now'
              ? `Scheduled ${state.cue.startTime} — the faculty is joining now.`
              : `Scheduled ${state.cue.startTime} — please wait for the faculty to start sharing.`}
          </p>
        </div>
      )}

      {/* Auto-open: the admin allowed this display to open the class itself, so the "starting now"
          cue takes the whole screen with the faculty's name and subject instead of a corner card.
          Sharing still begins when the faculty presses START CASTING on their own laptop. */}
      {state.cue && state.cue.autoOpen && !takeOver && !receiving && (
        <div
          role="status"
          className="fixed inset-0 z-[92] flex items-center justify-center bg-[#12001F] px-6"
        >
          <div className="w-full max-w-3xl text-center">
            <p className="flex items-center justify-center gap-2 text-[15px] font-semibold uppercase tracking-[0.18em] text-[#EEE3B0]">
              <Presentation className="w-5 h-5" />
              Class starting now
            </p>
            <h2 className="mt-5 text-[46px] sm:text-[60px] leading-tight font-semibold text-white">
              {state.cue.subject}
            </h2>
            {state.cue.classLabel && (
              <p className="mt-2 text-[26px] text-white/70">{state.cue.classLabel}</p>
            )}
            {state.cue.facultyName && (
              <p className="mt-6 text-[30px] text-[#EEE3B0]">{state.cue.facultyName}</p>
            )}
            <p className="mt-8 text-[19px] leading-relaxed text-white/75">
              {state.cue.facultyName
                ? `Waiting for ${state.cue.facultyName} to start casting`
                : 'Waiting for the faculty to start casting'}
            </p>
            <p className="mt-3 text-[15px] text-white/45">
              Scheduled {state.cue.startTime}
              {screenName ? ` · ${screenName}` : ''}
            </p>
            <p className="mt-8 text-[13px] text-white/35">
              Normal content resumes when the presentation begins or when this class ends.
            </p>
          </div>
        </div>
      )}

      {takeOver && !receiving && (
        <div className="fixed inset-0 z-[92] flex items-center justify-center bg-[#12001F] px-6">
          <div className="w-full max-w-2xl text-center">
            <div
              className={`mx-auto mb-6 w-20 h-20 rounded-2xl flex items-center justify-center ${
                state.status === 'lost' ? 'bg-rose-500/15 text-rose-300' : 'bg-[#500071] text-[#EEE3B0]'
              }`}
            >
              {state.status === 'waiting' ? (
                <UserRoundX className="w-9 h-9" />
              ) : state.status === 'connecting' ? (
                <Loader2 className="w-9 h-9 animate-spin" />
              ) : state.status === 'lost' ? (
                <WifiOff className="w-9 h-9" />
              ) : (
                <CheckCircle2 className="w-9 h-9" />
              )}
            </div>
            <h2 className="text-[34px] sm:text-[40px] font-semibold leading-tight text-white">
              {state.status === 'waiting'
                ? 'Waiting for the faculty to start'
                : state.status === 'connecting'
                  ? 'Connecting…'
                  : state.status === 'lost'
                    ? 'Connection lost'
                    : 'Session ended'}
            </h2>
            <p className="mt-3 text-[17px] leading-relaxed text-white/70">
              {state.detail ||
                (state.status === 'waiting'
                  ? 'The lecture has been opened on this display. Sharing starts as soon as the presenter begins.'
                  : '')}
            </p>
            {state.facultyName && state.status !== 'ended' && (
              <p className="mt-2 text-[15px] text-[#EEE3B0]">{state.facultyName}</p>
            )}
            {state.connection && (
              <p className="mt-4 text-[13px] text-white/45">{state.connection}</p>
            )}
            <p className="mt-6 text-[13px] text-white/40">
              {state.status === 'ended'
                ? 'Normal content resumes in a few seconds.'
                : 'This screen goes back to normal content automatically.'}
            </p>
          </div>
        </div>
      )}
    </>
  );
};
