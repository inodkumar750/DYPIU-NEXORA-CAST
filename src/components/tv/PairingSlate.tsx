import React, { useEffect, useState } from 'react';

/**
 * The whole-glass pairing slate a television shows: logo, the six characters, and the three steps.
 *
 * It used to exist twice (the freshly-installed page and the code chip for a display that already knows
 * itself), written page for page in fixed pixels. On a real classroom television those pixels do not fit:
 * the Android TV browser reports a viewport far smaller than the panel's 1920 pixels, and the content was
 * taller than that. Anything taller than the glass inside a vertically centred, non-scrolling box is cut
 * at BOTH ends — the university banner lost its top and the third instruction disappeared entirely, which
 * is the complaint this fixes.
 *
 * So nothing here is a fixed pixel size any more. The slate is drawn at a nominal size and then scaled to
 * the viewport it actually got, from its own height and width, and the instructions pick how many columns
 * fit before that scale is worked out (three across on a television, fewer on a small browser). As a last
 * resort the outer layer scrolls: a teacher with a remote can always reach the bottom, and — because the
 * centring now happens on an inner box that grows with the content — the top can no longer be pushed
 * off-screen either.
 */

/** The three steps, in the words the Faculty Portal uses for the same job, so either screen answers alike. */
const GUIDE = [
  { title: 'Nothing to install', text: 'This player is already running on the TV. Nothing to download here.' },
  { title: 'Same Wi-Fi network', text: 'The laptop you cast from has to be on the same network as this display.' },
  { title: 'Enter this code', text: 'On the laptop open the Faculty Portal → Class casting → Pair a display, and type the six characters above.' },
];

/** How wide one instruction column wants to be, and the gaps between them, before scaling. */
const ITEM_W = 306;
const ITEM_GAP = 26;
/** The tallest an instruction gets when its text wraps, and the height of every other block. */
const ITEM_H = 92;
const BLOCKS = { pad: 32, gap: 18, logo: 178, title: 44, sub: 24, code: 138, note: 20, foot: 36, wide: 1120 };
/** Never shrink below this: past it the code is too small to read across a classroom, and the scroll
    safety net is the better answer. */
const MIN_SCALE = 0.45;

const formatLeft = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export interface PairingSlateProps {
  code: string;
  /** Seconds the current code has left; shown as the countdown underneath it. */
  secondsLeft: number;
  /** Replaces the countdown — an error, or "Requesting a code…". */
  note?: string;
  /** The small identification line at the very bottom, on screens that have one. */
  footer?: string;
  /** The code chip draws this under the cast layer (85 covers it); a page of its own needs none. */
  zIndex?: number;
}

export const PairingSlate: React.FC<PairingSlateProps> = ({ code, secondsLeft, note, footer, zIndex }) => {
  /* Measured, not guessed: a TV browser that scales the page reports a viewport smaller than the panel,
     and that number — not the panel's resolution — is what has to be fitted. */
  const [vp, setVp] = useState({ w: 1280, h: 720 });
  useEffect(() => {
    const measure = () => setVp({ w: window.innerWidth || 1280, h: window.innerHeight || 720 });
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('orientationchange', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('orientationchange', measure);
    };
  }, []);

  /* Columns first, because how the instructions wrap decides how tall the slate is, and the height is what
     we scale by. Measured at full size: an instruction needs to stay readable, so a narrow browser gets
     two columns and a phone-shaped one gets a single stack. */
  const cols = Math.max(1, Math.min(3, Math.floor((vp.w - 2 * BLOCKS.pad + ITEM_GAP) / (ITEM_W + ITEM_GAP))));
  const rows = Math.ceil(GUIDE.length / cols);
  const tall =
    BLOCKS.pad * 2 +
    BLOCKS.logo +
    BLOCKS.title +
    BLOCKS.sub +
    BLOCKS.code +
    (rows * ITEM_H + (rows - 1) * ITEM_GAP) +
    BLOCKS.note +
    (footer ? BLOCKS.foot : 0) +
    (footer ? 6 : 5) * BLOCKS.gap;
  const wide = cols * ITEM_W + (cols - 1) * ITEM_GAP + BLOCKS.pad * 2;
  const s = Math.max(MIN_SCALE, Math.min(1, vp.h / tall, vp.w / wide));
  const px = (n: number) => Math.round(n * s);

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex, overflowY: 'auto', background: '#0F051D' }}>
      <div
        style={{
          minHeight: '100%',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          textAlign: 'center',
          color: '#fff',
          fontFamily: "'Segoe UI', Arial, sans-serif",
          gap: px(BLOCKS.gap),
          padding: px(BLOCKS.pad),
          boxSizing: 'border-box',
        }}
      >
        <div style={{ background: '#fff', borderRadius: px(20), padding: px(14) }}>
          <img src="/dypiu-logo.png" alt="DYPIU" style={{ width: px(150), display: 'block' }} />
        </div>
        <div style={{ fontSize: px(40), fontWeight: 800, color: '#EEE3B0', letterSpacing: px(3) }}>NEXORA TV</div>
        <div style={{ fontSize: px(20), opacity: 0.7 }}>Pair this display</div>
        <div
          style={{
            fontSize: px(88),
            fontWeight: 800,
            letterSpacing: px(14),
            fontFamily: 'monospace',
            background: 'rgba(255,255,255,0.08)',
            border: `${Math.max(1, px(2))}px solid rgba(238,227,176,0.4)`,
            borderRadius: px(18),
            padding: `${px(14)}px ${px(40)}px`,
            minWidth: px(480),
            maxWidth: '100%',
            boxSizing: 'border-box',
            wordBreak: 'break-all',
          }}
        >
          {code || '······'}
        </div>
        <div
          style={{
            display: 'flex',
            gap: px(ITEM_GAP),
            maxWidth: px(BLOCKS.wide),
            justifyContent: 'center',
            flexWrap: 'wrap',
          }}
        >
          {GUIDE.map((g, i) => (
            <div
              key={g.title}
              style={{
                width: px(ITEM_W),
                textAlign: 'left',
                display: 'flex',
                gap: px(12),
                alignItems: 'flex-start',
              }}
            >
              <span
                style={{
                  flex: '0 0 auto',
                  width: px(34),
                  height: px(34),
                  borderRadius: '50%',
                  border: `${Math.max(1, px(2))}px solid rgba(238,227,176,0.55)`,
                  color: '#EEE3B0',
                  fontSize: px(18),
                  fontWeight: 700,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                {i + 1}
              </span>
              <span style={{ minWidth: 0 }}>
                <b style={{ fontSize: px(19), color: '#EEE3B0' }}>{g.title}</b>
                <span
                  style={{
                    display: 'block',
                    fontSize: px(17),
                    opacity: 0.78,
                    lineHeight: 1.45,
                    overflowWrap: 'break-word',
                  }}
                >
                  {g.text}
                </span>
              </span>
            </div>
          ))}
        </div>
        <div style={{ fontSize: px(16), opacity: 0.5 }}>
          {note || (code ? `Code valid for ${formatLeft(secondsLeft)}` : 'Requesting a code…')}
        </div>
        {footer && (
          <div style={{ fontSize: px(14), opacity: 0.35, maxWidth: px(BLOCKS.wide) }}>{footer}</div>
        )}
      </div>
    </div>
  );
};

export default PairingSlate;
