import React, { useCallback, useEffect, useRef, useState } from 'react';
import { KeyRound, RefreshCw, X } from 'lucide-react';
import { getDeviceKey, startScreenPairingApi } from '../../api/signageApi';
import { useDisplayIdle } from './displayIdle';

/**
 * The pairing code on a display that is already registered.
 *
 * A freshly installed TV app shows a code, the teacher types it once, and the display keeps its screen
 * id — after that the app opens straight into the player and there is no number left to type. The old
 * answer was "reinstall the app", which nobody in a classroom is going to do. This chip puts a code
 * back on the screen every time the player opens, and because the display asks for it with its own
 * credentials, the code stands for this display: the teacher's card answers "was already paired" and
 * no second screen is created for the same television.
 *
 * It sits below the cast layer, so the moment a lecture arrives the picture covers it, and it comes
 * back on its own when the cast stops.
 */

const RENEW_AHEAD_SECONDS = 45;
const RETRY_AFTER_SECONDS = 60;

const formatLeft = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** The same three steps a freshly installed TV is shown, in the same words, so whichever screen a
    teacher reads gives the same answer. */
const GUIDE = [
  { title: 'Nothing to install', text: 'This player is already running on the TV. Nothing to download here.' },
  { title: 'Same Wi-Fi network', text: 'The laptop you cast from has to be on the same network as this display.' },
  { title: 'Enter this code', text: 'On the laptop open the Faculty Portal → Class casting → Pair a display, and type the six characters above.' },
];

/**
 * The code on a free screen: the whole glass, the way a display that has never paired shows its own.
 *
 * A registered display used to get only a small pill in the top-left corner, which reads as part of
 * the interface rather than as something to act on — and a remote announcement painted over it, so
 * the number looked like it was living inside the notice bar. While nothing is playing there is
 * nothing to keep clear, so the code takes the screen at the size it was designed for.
 *
 * Laid out with inline styles, matching the pairing screen page for page, so the two cannot drift
 * apart in a future edit; the reference wins on looks. zIndex 70 keeps the layering the chip already
 * had: the cast picture (85) and a standby or identifying screen still cover this.
 */
const FullScreenCode: React.FC<{ screenId: string; code: string; secondsLeft: number; note: string }> = ({
  screenId,
  code,
  secondsLeft,
  note,
}) => (
  <div
    style={{
      position: 'fixed',
      inset: 0,
      zIndex: 70,
      background: '#0F051D',
      color: '#fff',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      textAlign: 'center',
      fontFamily: "'Segoe UI', Arial, sans-serif",
      gap: 18,
      padding: 32,
    }}
  >
    <div style={{ background: '#fff', borderRadius: 20, padding: 14 }}>
      <img src="/dypiu-logo.png" alt="DYPIU" style={{ width: 150, display: 'block' }} />
    </div>
    <div style={{ fontSize: 40, fontWeight: 800, color: '#EEE3B0', letterSpacing: 3 }}>NEXORA TV</div>
    <div style={{ fontSize: 20, opacity: 0.7 }}>Pair this display</div>
    <div
      style={{
        fontSize: 88,
        fontWeight: 800,
        letterSpacing: 14,
        fontFamily: 'monospace',
        background: 'rgba(255,255,255,0.08)',
        border: '2px solid rgba(238,227,176,0.4)',
        borderRadius: 18,
        padding: '14px 40px',
        minWidth: 480,
      }}
    >
      {code || '······'}
    </div>
    <div style={{ display: 'flex', gap: 26, maxWidth: 1120, justifyContent: 'center', flexWrap: 'wrap' }}>
      {GUIDE.map((g, i) => (
        <div key={g.title} style={{ width: 306, textAlign: 'left', display: 'flex', gap: 12, alignItems: 'flex-start' }}>
          <span
            style={{
              flex: '0 0 auto',
              width: 34,
              height: 34,
              borderRadius: '50%',
              border: '2px solid rgba(238,227,176,0.55)',
              color: '#EEE3B0',
              fontSize: 18,
              fontWeight: 700,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {i + 1}
          </span>
          <span>
            <b style={{ fontSize: 19, color: '#EEE3B0' }}>{g.title}</b>
            <span style={{ display: 'block', fontSize: 17, opacity: 0.78, lineHeight: 1.45 }}>{g.text}</span>
          </span>
        </div>
      ))}
    </div>
    <div style={{ fontSize: 16, opacity: 0.5 }}>
      {note || (code ? `Code valid for ${formatLeft(secondsLeft)}` : 'Requesting a code…')}
    </div>
    <div style={{ fontSize: 14, opacity: 0.35 }}>
      Display {screenId} — this screen is chosen for you, so the code does not create a second one.
    </div>
  </div>
);

export const DisplayCodeChip: React.FC<{ screenId: string }> = ({ screenId }) => {
  const [code, setCode] = useState('');
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [expiresAt, setExpiresAt] = useState(0);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [note, setNote] = useState('');
  const [open, setOpen] = useState(false);

  /* The player says when the glass is free; only then does the code take the whole screen. */
  const idle = useDisplayIdle();

  const asked = Boolean(screenId) && Boolean(getDeviceKey());

  /* The earliest moment the next request may be made. A code sets it to a few seconds before its own
     expiry; a failure sets it to a minute later, so a display that cannot reach the server (or has spent
     its rate limit) keeps the old number on screen and tries again calmly instead of hammering every
     second with the TV left showing an error. */
  const nextTryAt = useRef(0);

  const ask = useCallback(async () => {
    if (!asked) return;
    setStatus((current) => (current === 'ready' ? 'ready' : 'loading'));
    try {
      const issued = await startScreenPairingApi(screenId);
      if (!issued.code) throw new Error('The server answered without a code.');
      setCode(issued.code);
      setExpiresAt(Date.now() + issued.expiresInSeconds * 1000);
      nextTryAt.current = Date.now() + (issued.expiresInSeconds - RENEW_AHEAD_SECONDS) * 1000;
      setStatus('ready');
      setNote('');
    } catch (err) {
      nextTryAt.current = Date.now() + RETRY_AFTER_SECONDS * 1000;
      setStatus('error');
      setNote(err instanceof Error ? err.message : 'The pairing code could not be fetched.');
    }
  }, [asked, screenId]);

  /* One request at a time, and only when it is due. Without this a page that refocuses twice in the same
     second, or a tick landing while a request is already on its way, would spend the display's allowance. */
  const inflight = useRef(false);
  const renew = useCallback(() => {
    if (!asked || inflight.current || Date.now() < nextTryAt.current) return;
    inflight.current = true;
    void ask().finally(() => { inflight.current = false; });
  }, [ask, asked]);

  useEffect(() => {
    if (!asked) return;
    nextTryAt.current = 0;
    renew();
  }, [renew, asked]);

  /* The countdown is read off the expiry the server actually granted rather than counted down by hand, so
     a TV whose clock drifts still shows a truthful number. */
  useEffect(() => {
    if (!asked || status !== 'ready') return;
    const tick = window.setInterval(() => {
      setSecondsLeft(Math.max(0, Math.round((expiresAt - Date.now()) / 1000)));
      renew();
    }, 1000);
    return () => window.clearInterval(tick);
  }, [asked, expiresAt, renew, status]);

  /* A TV that has been asleep wakes to an expired code; asking again on focus saves the walk to the remote. */
  useEffect(() => {
    if (!asked) return;
    window.addEventListener('focus', renew);
    document.addEventListener('visibilitychange', renew);
    return () => {
      window.removeEventListener('focus', renew);
      document.removeEventListener('visibilitychange', renew);
    };
  }, [asked, renew]);

  if (!asked) return null;

  /* Nothing is playing, so the code may have the whole screen. A code that failed to arrive is shown as
     blank with the reason underneath rather than as the number it is still holding from before, which a
     teacher would otherwise type into the portal and be refused. */
  if (idle) {
    return (
      <FullScreenCode
        screenId={screenId}
        code={status === 'error' ? '' : code}
        secondsLeft={secondsLeft}
        note={status === 'error' ? note || 'The pairing code could not be fetched. Pick this classroom from the display list in the Faculty Portal instead — no code needed.' : ''}
      />
    );
  }

  if (status === 'error') {
    return (
      <div className="fixed top-5 left-5 z-[70] max-w-sm rounded-xl border border-white/15 bg-black/55 px-4 py-3 text-left text-[13px] text-white/70 backdrop-blur-sm">
        <span className="font-semibold text-white/85">Pairing code unavailable.</span>{' '}
        {note || 'Pick this classroom from the display list in the Faculty Portal instead — no code needed.'}
      </div>
    );
  }

  if (!code) {
    return (
      <div className="fixed top-5 left-5 z-[70] flex items-center gap-2 rounded-full border border-white/12 bg-black/45 px-4 py-2 text-[13px] text-white/60 backdrop-blur-sm">
        <KeyRound className="w-4 h-4" />
        Preparing a pairing code…
      </div>
    );
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`Pairing code ${code.split('').join(' ')}. Open for instructions.`}
        className="fixed top-5 left-5 z-[70] flex items-center gap-3 rounded-full border border-[#EEE3B0]/30 bg-black/55 px-5 py-2.5 text-left backdrop-blur-sm transition-colors hover:bg-black/75 focus:outline-none focus-visible:ring-4 focus-visible:ring-[#EEE3B0]/50"
      >
        <KeyRound className="w-4 h-4 text-[#EEE3B0]" />
        <span className="text-[13px] uppercase tracking-[0.18em] text-white/60">Pair this display</span>
        <span className="font-display text-[22px] font-bold tracking-[0.3em] text-[#EEE3B0]">{code}</span>
        <span className="text-[12px] tabular-nums text-white/45">{formatLeft(secondsLeft)}</span>
      </button>
    );
  }

  return (
    <div className="fixed top-5 left-5 z-[70] w-[420px] max-w-[calc(100vw-40px)] rounded-2xl border border-white/15 bg-[#1A0B2E]/92 p-6 text-left shadow-2xl backdrop-blur-md">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-[12px] uppercase tracking-[0.22em] text-[#EEE3B0]/80">Cast to this display</p>
          <h2 className="mt-1 font-display text-[20px] font-bold text-white">Type this code in the Faculty Portal</h2>
        </div>
        <button
          type="button"
          onClick={() => setOpen(false)}
          aria-label="Close the pairing card"
          className="rounded-lg border border-white/15 p-1.5 text-white/70 transition-colors hover:bg-white/10 hover:text-white focus:outline-none focus-visible:ring-4 focus-visible:ring-[#EEE3B0]/50"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <p className="mt-4 font-display text-[64px] leading-none font-bold tracking-[0.16em] text-[#EEE3B0]">{code}</p>
      <p className="mt-2 text-[13px] text-white/65">
        Valid for <span className="tabular-nums text-white/85">{formatLeft(secondsLeft)}</span> — a new code appears by
        itself.
      </p>

      <ol className="mt-5 space-y-2 text-[14px] text-white/80">
        <li className="flex gap-3">
          <span className="mt-0.5 h-5 w-5 shrink-0 rounded-full bg-[#8A2A78] text-center text-[12px] leading-5 font-bold text-white">1</span>
          On the laptop, open the <strong className="font-semibold">Faculty Portal</strong>.
        </li>
        <li className="flex gap-3">
          <span className="mt-0.5 h-5 w-5 shrink-0 rounded-full bg-[#8A2A78] text-center text-[12px] leading-5 font-bold text-white">2</span>
          In <strong className="font-semibold">Class casting</strong>, press <strong className="font-semibold">Pair a display</strong>.
        </li>
        <li className="flex gap-3">
          <span className="mt-0.5 h-5 w-5 shrink-0 rounded-full bg-[#8A2A78] text-center text-[12px] leading-5 font-bold text-white">3</span>
          Type these six characters and press <strong className="font-semibold">Pair</strong>. This display is chosen for you.
        </li>
      </ol>

      <p className="mt-4 rounded-xl border border-white/10 bg-black/30 px-4 py-3 text-[13px] text-white/60">
        No code is needed when this display is already filed under your classroom — pick the room from the list and
        start casting.
      </p>

      <div className="mt-5 flex items-center justify-between gap-4">
        <p className="text-[12px] text-white/45">
          Display <span className="text-white/70">{screenId}</span>
        </p>
        <button
          type="button"
          onClick={renew}
          className="flex items-center gap-2 rounded-lg border border-[#EEE3B0]/35 px-4 py-2 text-[13px] font-semibold text-[#EEE3B0] transition-colors hover:bg-[#EEE3B0]/10 focus:outline-none focus-visible:ring-4 focus-visible:ring-[#EEE3B0]/50"
        >
          <RefreshCw className="w-4 h-4" />
          Show another code
        </button>
      </div>
    </div>
  );
};

export default DisplayCodeChip;
