import React, { useEffect, useState } from 'react';
import { Loader2, MonitorOff, MonitorPlay, Presentation, UserRoundX, WifiOff, CheckCircle2, VolumeX } from 'lucide-react';
import { ReceiverState } from '../../cast/tvReceiver';
import {
  CAST_FIT_EVENT,
  FIT_LABEL,
  cycleCastFit,
  fitRect,
  measureScreen,
  readCastFit,
  type CastFit,
} from '../../cast/screenFit';

interface Props {
  state: ReceiverState;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  screenName?: string;
  /** Called by the "Play on this TV" button when the TV's browser blocked autoplay. */
  onPlay?: () => void;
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
export const CastReceiverOverlay: React.FC<Props> = ({ state, videoRef, screenName, onPlay }) => {
  const receiving = state.status === 'receiving';
  const takeOver = state.status !== 'ready';

  /* A dropped packet on a Wi-Fi network is normal, and the receiver already says "holding the picture
     for a moment" - but the old behaviour did the opposite: the moment the state left "receiving" the
     video was hidden and the big purple card took the wall, so a one-second blip threw the lecture off
     in front of the class and the last frame they had seen went purple. The picture is now held for
     six seconds while the receiver works out a new path, with a small note in the corner, and the
     full-screen message only appears if it really is gone. */
  const [blipOver, setBlipOver] = useState(false);
  useEffect(() => {
    if (state.status !== 'lost') {
      setBlipOver(false);
      return;
    }
    setBlipOver(false);
    const t = window.setTimeout(() => setBlipOver(true), 6000);
    return () => window.clearTimeout(t);
  }, [state.status]);
  /** What the class should see: the live picture, or the last frame held while it reconnects. */
  const onTheWall = receiving || (state.status === 'lost' && !blipOver);

  /* ---- picture placement ----
     The letterbox is built from two measurements instead of from CSS alone. The first is the part of
     the screen the player can really paint on: on a TV WebView the layout viewport that `fixed
     inset-0` and `100vh` are measured against can be taller than the visible glass, and the signage
     background then shows through as a strip under the picture. The second is the size of the picture
     that actually arrived, which the player reads from the stream itself. The <video> is then given
     that exact rectangle, so the shape is kept by geometry on every engine - including the TV
     WebViews that stretch a WebRTC stream because they ignore object-fit. */
  const [fit, setFit] = useState<CastFit>(readCastFit);
  const [screen, setScreen] = useState(measureScreen);
  const [incoming, setIncoming] = useState({ width: 0, height: 0 });
  const [fitHint, setFitHint] = useState(false);

  /* Re-measure whenever the window or the visible part of it changes (a panel that reports its
     system strip late, a kiosk window that is resized, a rotation). */
  useEffect(() => {
    const remeasure = () => setScreen(measureScreen());
    window.addEventListener('resize', remeasure);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', remeasure);
    return () => {
      window.removeEventListener('resize', remeasure);
      vv?.removeEventListener('resize', remeasure);
    };
  }, []);

  /* The choice is per display and survives a restart, so a classroom set up once stays set up. */
  useEffect(() => {
    const onChoice = (e: Event) => setFit((e as CustomEvent<CastFit>).detail);
    window.addEventListener(CAST_FIT_EVENT, onChoice);
    return () => window.removeEventListener(CAST_FIT_EVENT, onChoice);
  }, []);

  /* Say what the picture is now doing for a few seconds after every change, so whoever is standing
     at the TV with a remote can see the button worked. */
  useEffect(() => {
    setFitHint(true);
    const t = window.setTimeout(() => setFitHint(false), 5000);
    return () => window.clearTimeout(t);
  }, [fit]);

  /* F on a keyboard or a USB remote, and a double tap on the picture itself (a TV screen with a
     touch overlay, or the browser preview on a laptop), cycle Fit → Fill → Shrink. */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'f' || e.key === 'F') cycleCastFit();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  /* The shape of the arriving stream: set on the first frame, and again whenever the faculty
     changes window or resolution mid-lecture. Polled as well as listened for, because several TV
     WebViews never fire the media "resize" event. */
  useEffect(() => {
    if (!onTheWall) return;
    const readShape = () => {
      const el = videoRef.current;
      if (!el || !el.videoWidth || !el.videoHeight) return;
      setIncoming((previous) =>
        previous.width === el.videoWidth && previous.height === el.videoHeight
          ? previous
          : { width: el.videoWidth, height: el.videoHeight },
      );
    };
    readShape();
    const el = videoRef.current;
    el?.addEventListener('loadedmetadata', readShape);
    el?.addEventListener('resize', readShape);
    const timer = window.setInterval(readShape, 500);
    return () => {
      el?.removeEventListener('loadedmetadata', readShape);
      el?.removeEventListener('resize', readShape);
      window.clearInterval(timer);
    };
  }, [onTheWall, videoRef]);

  const boxWidth = fit === 'shrink' ? Math.round(screen.width * 0.94) : screen.width;
  const boxHeight = fit === 'shrink' ? Math.round(screen.height * 0.94) : screen.height;
  const place = fitRect(boxWidth, boxHeight, incoming.width, incoming.height, fit);

  return (
    <>
      {/* The black wall the picture hangs on.
          It is always the WHOLE layout viewport (inset-0 / 100vw x 100vh), never the measured visible
          area. That is deliberate, and it is the reason a classroom TV used to show a blank strip down
          one side: the wall used to be cut to the visible area the TV reported and pinned to the top
          left corner, so an engine that reports its visible area narrower or shorter than the page -
          a system strip, an in-app bar, a page zoom - left the rest of the glass unpainted and the
          stage behind it (or bare black) showed there, while the picture itself stopped short of the
          edge and looked cropped. Now the wall always covers everything the browser can draw, and the
          measured visible area is used only for the box the picture hangs in, centred inside that wall.
          Worst case with a wrong measurement is a slightly smaller picture on black - never a cut-off
          slide and never a stray band of signage. */}
      <div
        onDoubleClick={() => onTheWall && cycleCastFit()}
        className={`fixed inset-0 z-[85] flex items-center justify-center bg-black transition-opacity duration-300 ${
          onTheWall ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        style={{ width: '100vw', height: '100vh', boxSizing: 'border-box', overflow: 'hidden' }}
      >
        {/* The box the lecture actually fits in: the part of the glass this panel reports as visible,
            less the 6% in Shrink mode for a panel that overscans and eats its own edges. */}
        <div
          className="flex items-center justify-center"
          style={{
            width: boxWidth,
            height: boxHeight,
            boxSizing: 'border-box',
            paddingTop: 'env(safe-area-inset-top, 0px)',
            paddingRight: 'env(safe-area-inset-right, 0px)',
            paddingBottom: 'env(safe-area-inset-bottom, 0px)',
            paddingLeft: 'env(safe-area-inset-left, 0px)',
          }}
        >
        <video
          ref={videoRef}
          autoPlay
          playsInline
          /* Starts muted on purpose: a smart-TV browser or the TV app allows a muted video to begin on
             its own and refuses an audible one, and a black screen is what the room would otherwise see.
             The receiver unmutes on the first press of the remote (see the chip below). */
          muted
          aria-label="Presentation from the faculty laptop"
          className="bg-black"
          /* The rectangle the picture fits in, worked out from the stream's own size. Sizing the box
             by geometry is what makes it behave on the TV WebViews that ignore object-fit and stretch
             a WebRTC stream to the panel - that stretching is what pushed the bottom line of a slide
             off the screen. object-fit stays as the second line of defence. */
          style={{
            width: place.width,
            height: place.height,
            maxWidth: '100%',
            maxHeight: '100%',
            objectFit: fit === 'fill' ? 'cover' : 'contain',
            backgroundColor: '#000000',
          }}
        />
        </div>
      </div>

      {/* How the picture is placed, and the one control that changes it. A plain TV remote has no
          letter keys and cannot double-tap, so the button is on the wall itself: point at it with the
          remote and press OK. The modes are Fit (whole picture, black bars, never crops), Fill (edge
          to edge) and Shrink (a little smaller, for a panel that cuts its own edges). */}
      {onTheWall && (
        <button
          type="button"
          onClick={() => cycleCastFit()}
          aria-label="Change how the picture fits the screen"
          className="fixed bottom-12 right-5 z-[91] flex items-center gap-2 px-4 py-2.5 rounded-full border border-white/25 bg-black/55 text-white/85 text-[14px] backdrop-blur-sm transition-colors hover:bg-black/75 hover:text-white focus:outline-none focus-visible:ring-4 focus-visible:ring-white/60"
        >
          <Presentation className="w-4 h-4" />
          Picture: {FIT_LABEL[fit]}
        </button>
      )}

      {onTheWall && fitHint && (
        <div
          role="status"
          className="fixed bottom-16 left-1/2 -translate-x-1/2 z-[91] flex items-center gap-2 px-4 py-2 rounded-full bg-black/60 text-white/85 text-[14px] backdrop-blur-sm"
        >
          Picture: {FIT_LABEL[fit]} — use the Picture button at the bottom right, press F on a keyboard,
          or double-tap the screen to change
        </div>
      )}

      {receiving && (
        <div className="fixed bottom-4 right-5 z-[90] flex items-center gap-2 px-3 py-1.5 rounded-full bg-black/45 text-white/80 text-[13px] backdrop-blur-sm">
          <span className="w-2 h-2 rounded-full bg-emerald-400" />
          {state.facultyName ? `${state.facultyName} · ` : ''}
          {clock(state.seconds)}
        </div>
      )}

      {/* The picture came through but the TV would not let it carry sound without being touched
          (that is its own rule, not a fault in the cast). One press of any remote button fixes it,
          so say so instead of leaving the room watching a silent lecture. */}
      {receiving && state.needsSound && (
        <div
          role="status"
          className="fixed bottom-4 left-5 z-[91] flex items-center gap-2 px-3 py-1.5 rounded-full bg-[#290044]/85 text-[#EEE3B0] text-[13px] backdrop-blur-sm"
        >
          <VolumeX className="w-3.5 h-3.5" />
          Sound is off — press any button on the remote to hear the class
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

      {/* Smart-TV browsers (webOS, Tizen, Google TV) refuse to start a video until a person touches
          the page, so the stream can arrive and still show a black screen - which the room reads as
          "the cast did not come through". The picture is really there; this is the one button that
          lets it out, and it is large enough to hit with a remote. */}
      {receiving && state.needsPlay && (
        <div className="fixed inset-0 z-[93] flex items-center justify-center bg-black/70 px-6">
          <div className="w-full max-w-xl text-center">
            <h2 className="text-[30px] sm:text-[36px] font-semibold leading-tight text-white">
              The lecture is here — this TV is waiting to play it
            </h2>
            <p className="mt-3 text-[16px] leading-relaxed text-white/70">
              {screenName || 'This display'} blocked the video from starting by itself. Press the button
              once with the remote, or tap the screen.
            </p>
            <button
              type="button"
              onClick={() => onPlay?.()}
              className="mt-8 inline-flex items-center gap-3 rounded-2xl bg-[#EEE3B0] px-10 py-6 text-[22px] font-semibold text-[#290044] transition-transform hover:scale-[1.02] active:scale-[0.99] focus:outline-none focus-visible:ring-4 focus-visible:ring-white/60"
            >
              <MonitorPlay className="w-7 h-7" />
              Play on this TV
            </button>
            <p className="mt-6 text-[13px] text-white/40">
              Nothing is wrong with the connection — this is the TV's own autoplay setting.
            </p>
          </div>
        </div>
      )}

      {state.status === 'lost' && !blipOver && (
        <div
          role="status"
          className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[91] flex items-center gap-2 px-4 py-2 rounded-full bg-black/60 text-white/85 text-[14px] backdrop-blur-sm"
        >
          <Loader2 className="w-4 h-4 animate-spin" />
          Brief drop — holding the picture, reopening the path to the laptop…
        </div>
      )}

      {takeOver && !onTheWall && (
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
              ) : state.status === 'taken' ? (
                <MonitorOff className="w-9 h-9" />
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
                    : state.status === 'taken'
                      ? 'Another player took this screen'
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
                : state.status === 'taken'
                  ? `${screenName || 'This display'} stays on its normal content until the other player is closed.`
                  : 'This screen goes back to normal content automatically.'}
            </p>
          </div>
        </div>
      )}
    </>
  );
};
