import React, { useEffect, useRef, useState } from 'react';
import {
  Loader2,
  MonitorOff,
  MonitorPlay,
  Presentation,
  UserRoundX,
  WifiOff,
  CheckCircle2,
  VolumeX,
  VolumeOff,
  Maximize,
  Minimize,
} from 'lucide-react';
import { ReceiverState } from '../../cast/tvReceiver';
import {
  enterFullSurface,
  exitFullSurface,
  fullSurfaceAvailable,
  isFullSurface,
  watchFullSurface,
} from '../../cast/fullscreen';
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

/** The four safe-area insets, as the arguments of one CSS max() - see the box that uses it. */
const SAFE_AREA = ['top', 'right', 'bottom', 'left']
  .map((side) => `env(safe-area-inset-${side}, 0px)`)
  .join(', ');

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
     system strip late, a kiosk window that is resized, a rotation). The scroll event is listened for
     as well as resize because it is the one that fires when the visible part MOVES - a page that is
     zoomed and then panned sideways keeps exactly the same size and a different offset, and the wall
     has to follow it or the picture drifts off one edge again. */
  useEffect(() => {
    const remeasure = () => setScreen(measureScreen());
    window.addEventListener('resize', remeasure);
    window.addEventListener('orientationchange', remeasure);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', remeasure);
    vv?.addEventListener('scroll', remeasure);
    return () => {
      window.removeEventListener('resize', remeasure);
      window.removeEventListener('orientationchange', remeasure);
      vv?.removeEventListener('resize', remeasure);
      vv?.removeEventListener('scroll', remeasure);
    };
  }, []);

  /* The choice is per display and survives a restart, so a classroom set up once stays set up. */
  useEffect(() => {
    const onChoice = (e: Event) => setFit((e as CustomEvent<CastFit>).detail);
    window.addEventListener(CAST_FIT_EVENT, onChoice);
    return () => window.removeEventListener(CAST_FIT_EVENT, onChoice);
  }, []);

  /* ---- full screen ----
     A page can only paint inside its browser window. Where a display is driven by a browser started
     in a window rather than in kiosk mode, the page is a rectangle smaller than the glass, and the
     black strip the class sees across the top and down the right is the desktop and the browser's own
     bar showing through - outside the page, so no CSS on this wall can reach it. The page has to be
     put into full screen, and the browser only allows that from a press or a key by a person, never
     from a message that arrives over the network. So: a button on the wall for the remote, the same
     request hung off "Play on this TV" (which is already such a press), and one quiet attempt at the
     first press of any kind while the lecture is on the wall. */
  const [fullSurface, setFullSurface] = useState(isFullSurface);
  const canFullScreen = useRef(fullSurfaceAvailable()).current;
  useEffect(() => watchFullSurface(setFullSurface), []);

  useEffect(() => {
    if (!onTheWall || !canFullScreen || fullSurface) return;
    const once = () => {
      void enterFullSurface().then((took) => {
        setFullSurface(took);
        if (took) setSurfaceHint(false);
      });
    };
    window.addEventListener('keydown', once, { once: true });
    window.addEventListener('pointerdown', once, { once: true });
    return () => {
      window.removeEventListener('keydown', once);
      window.removeEventListener('pointerdown', once);
    };
  }, [onTheWall, canFullScreen, fullSurface]);

  const [surfaceHint, setSurfaceHint] = useState(false);
  useEffect(() => {
    if (!onTheWall || fullSurface || !canFullScreen) {
      setSurfaceHint(false);
      return;
    }
    const t = window.setTimeout(() => setSurfaceHint(true), 4000);
    return () => window.clearTimeout(t);
  }, [onTheWall, fullSurface, canFullScreen]);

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

  /* Behind the picture, the wall has to be bigger than anything the engine might paint, so it takes
     the larger of the two widths it reports. A fixed layer cannot be moved by the browser's own
     scrollbar, and a page zoom can make either number the wider one, so taking the largest is the
     only rule that never leaves a strip of signage showing through. */
  const wall = {
    width: Math.max(screen.width, window.innerWidth),
    height: Math.max(screen.height, window.innerHeight),
  };

  return (
    <>
      {/* The black wall the picture hangs on: the whole region the browser can paint, which for a
          fixed layer means the layout viewport - `measureScreen()`'s normal answer.
          This wall used to be cut down to the visual viewport and pushed by its offsets, on the theory
          that a TV reports a visible area smaller than the page (a system strip, an in-app bar). In a
          classroom that theory cost more than it paid: an Android WebView reserves room for a keyboard
          or a remote it never draws over the page, so the wall came out smaller than the glass and
          shifted down and right - black across the top, a wider black band down the right, the slide
          cut off at the bottom-left. Covering the layout viewport cannot leave a band: it is the whole
          drawable area by definition. The only case the smaller box is right for is a genuine pinch
          zoom, and measureScreen() still reports that one, which is why the shift is applied here.
          `100vw` is not used: it counts a scrollbar the browser would not paint into.
          Worst case with a wrong measurement is a slightly smaller picture on black - never a cut-off
          slide and never a stray band of signage. */}
      <div
        onDoubleClick={() => onTheWall && cycleCastFit()}
        className={`fixed left-0 top-0 z-[85] bg-black transition-opacity duration-300 ${
          onTheWall ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        style={{
          width: wall.width,
          height: wall.height,
          boxSizing: 'border-box',
          overflow: 'hidden',
          transform: `translate3d(${screen.left}px, ${screen.top}px, 0)`,
        }}
      >
        {/* The area a person is actually looking at, centred inside the wall. */}
        <div
          className="absolute left-0 top-0 flex items-center justify-center"
          style={{ width: screen.width, height: screen.height, boxSizing: 'border-box' }}
        >
        {/* The box the lecture actually fits in: the part of the glass this panel reports as visible,
            less the 6% in Shrink mode for a panel that overscans and eats its own edges.
            The safe area is kept off symmetrically - the widest of the four insets applied to all
            four sides. Applied per side, one reported inset (a curved edge, a system strip on the
            right only) moves the centring box in from that side, so the picture ends up touching the
            opposite edge with all the black on the other - a band down one side, which is the very
            complaint this layer exists to prevent. Symmetric is never off centre. An engine without
            CSS max() rejects the longhands and keeps the plain padding, which is what those engines
            want anyway: they report no safe area. */}
        <div
          className="flex items-center justify-center"
          style={{
            width: boxWidth,
            height: boxHeight,
            boxSizing: 'border-box',
            padding: 0,
            paddingTop: `max(${SAFE_AREA})`,
            paddingRight: `max(${SAFE_AREA})`,
            paddingBottom: `max(${SAFE_AREA})`,
            paddingLeft: `max(${SAFE_AREA})`,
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

      {/* The other half of "the picture is cut off": when the browser on that display is running in a
          window, the page ends before the glass, and the black is the desktop showing through. This
          button hands the page the whole screen. It has to be a press — the browser refuses the same
          request from a network message — so it lives on the wall where the remote can reach it. */}
      {onTheWall && canFullScreen && !fullSurface && (
        <button
          type="button"
          onClick={() => {
            void enterFullSurface().then(setFullSurface);
            setSurfaceHint(false);
          }}
          aria-label="Make this display fill the whole screen"
          className="fixed bottom-24 right-5 z-[91] flex items-center gap-2 px-4 py-2.5 rounded-full border border-white/25 bg-black/55 text-white/85 text-[14px] backdrop-blur-sm transition-colors hover:bg-black/75 hover:text-white focus:outline-none focus-visible:ring-4 focus-visible:ring-white/60"
        >
          <Maximize className="w-4 h-4" />
          Full screen
        </button>
      )}

      {onTheWall && canFullScreen && fullSurface && (
        <button
          type="button"
          onClick={() => {
            void exitFullSurface().then(setFullSurface);
          }}
          aria-label="Leave full screen"
          className="fixed bottom-24 right-5 z-[91] flex items-center gap-2 px-4 py-2.5 rounded-full border border-white/20 bg-black/45 text-white/70 text-[13px] backdrop-blur-sm transition-colors hover:bg-black/70 hover:text-white focus:outline-none focus-visible:ring-4 focus-visible:ring-white/60"
        >
          <Minimize className="w-4 h-4" />
          Exit full screen
        </button>
      )}

      {onTheWall && surfaceHint && (
        <div
          role="status"
          className="fixed bottom-28 left-1/2 -translate-x-1/2 z-[91] flex max-w-[min(680px,86vw)] items-center gap-2 rounded-full bg-black/60 px-4 py-2 text-center text-[14px] text-white/85 backdrop-blur-sm"
        >
          Black at the edges? The picture can only cover the browser window. Press Full screen to give
          it the whole display.
        </div>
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

      {/* Two silences that look identical from the screen, and only one of them is this TV's doing.
          The first is the player's own autoplay rule: the sound is there, held back until a person
          presses a remote button. The second is that the laptop never sent any sound at all — a
          shared whole screen or window carries picture only, and only a shared browser tab can carry
          audio. Telling somebody to press the remote for that one sends them hunting the wrong thing
          while the class watches a mute lecture, so the two say different sentences. */}
      {receiving && !state.sourceAudio && (
        <div
          role="status"
          className="fixed bottom-4 left-5 z-[91] flex max-w-[min(560px,80vw)] items-center gap-2 px-3 py-1.5 rounded-full bg-[#7c2d12]/90 text-[#FFE8D6] text-[13px] backdrop-blur-sm"
        >
          <VolumeOff className="w-3.5 h-3.5 shrink-0" />
          No sound is coming from the laptop. On it: stop the cast, start casting again, choose
          “Chrome tab” and turn on “Also share tab audio”.
        </div>
      )}

      {receiving && state.needsSound && state.sourceAudio && (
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
              onClick={() => {
                // Borrow the press: this is one of the few user gestures a kiosk display ever gets, so
                // it also asks for the whole screen while it is handing the video permission to play.
                void enterFullSurface().then(setFullSurface);
                onPlay?.();
              }}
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
