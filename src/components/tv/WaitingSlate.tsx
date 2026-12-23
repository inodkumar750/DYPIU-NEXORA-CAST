import React, { useEffect, useState } from 'react';
import { WaitingNoticeBar } from './NoticeTape';

/**
 * The whole-glass slate a television shows when it has no Screen ID yet: logo centred,
 * "Waiting for connection", and the short way to give it one.
 *
 * Pairing codes are gone: a display is known by its address — the Screen ID the IT desk
 * files for its classroom (313-PROJ, 313-LTV, 313-RTV). A player that has never been told
 * its ID lands here instead of showing a code nobody has to type any more.
 *
 * Like the slate it replaces, nothing here is a fixed pixel size: a classroom TV browser
 * reports a viewport far smaller than the panel, so the drawing is measured and scaled to
 * what the glass actually gave us, and the outer layer scrolls as a last resort.
 */

/** Nominal block sizes before scaling, on the same scale as the old slate so the TV
    gets the same physical size for the logo and title. */
const BLOCKS = { pad: 48, gap: 22, logo: 178, title: 44, head: 66, sub: 40, hint: 130, status: 24, wide: 980 };
/** Never shrink below this: past it the hint text is unreadable across a classroom. */
const MIN_SCALE = 0.45;

export interface WaitingSlateProps {
  /** Small line at the bottom — the server address, or why we are still waiting. */
  footer?: string;
}

export const WaitingSlate: React.FC<WaitingSlateProps> = ({ footer }) => {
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

  /* One column of short text: the height to fit is mostly the logo and the headline. */
  const tall =
    BLOCKS.pad * 2 +
    BLOCKS.logo +
    BLOCKS.title +
    BLOCKS.head +
    BLOCKS.sub +
    BLOCKS.hint +
    BLOCKS.status +
    (footer ? BLOCKS.status : 0) +
    6 * BLOCKS.gap;
  const s = Math.max(MIN_SCALE, Math.min(1, vp.h / tall, vp.w / (BLOCKS.wide + BLOCKS.pad * 2)));
  const px = (n: number) => Math.round(n * s);

  return (
    <div style={{ position: 'fixed', inset: 0, overflowY: 'auto', background: '#0F051D' }}>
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
        <div
          style={{
            fontSize: px(58),
            fontWeight: 800,
            letterSpacing: px(2),
            display: 'flex',
            alignItems: 'center',
            gap: px(18),
          }}
        >
          <span
            className="nexora-wait-pulse"
            style={{
              width: px(18),
              height: px(18),
              borderRadius: '50%',
              background: '#EEE3B0',
              display: 'inline-block',
              flex: '0 0 auto',
            }}
          />
          Waiting for connection
        </div>
        <div style={{ fontSize: px(22), opacity: 0.85, maxWidth: px(BLOCKS.wide), lineHeight: 1.5 }}>
          This display has not been given its Screen ID yet.
        </div>
        <div
          style={{
            fontSize: px(19),
            opacity: 0.75,
            lineHeight: 1.6,
            maxWidth: px(BLOCKS.wide),
            background: 'rgba(255,255,255,0.06)',
            border: `${Math.max(1, px(1))}px solid rgba(238,227,176,0.25)`,
            borderRadius: px(16),
            padding: `${px(18)}px ${px(28)}px`,
          }}
        >
          Enter this room&apos;s Screen ID — the one the IT desk filed for this classroom, like{' '}
          <b style={{ fontFamily: 'monospace', color: '#EEE3B0' }}>313-LTV</b> — in the Nexora Smart Cast app on
          this TV, or open this address with <b style={{ fontFamily: 'monospace' }}>?screen=</b> after it. The
          wall starts by itself the moment the ID is set.
        </div>
        <div style={{ fontSize: px(16), opacity: 0.5 }}>
          No Screen ID filed for this room yet? Ask the IT desk to tick this classroom under Smart Cast →
          Timetable → Classrooms.
        </div>
          {footer && <div style={{ fontSize: px(14), opacity: 0.35, maxWidth: px(BLOCKS.wide) }}>{footer}</div>}
      </div>
      {/* Campus notices even on the plain slate: a notice pushed from the CMS scrolls along the
          bottom as soon as there is one, and the bar draws nothing while there is not. */}
      <WaitingNoticeBar logoUrl="/dypiu-logo-full.png?v=2" />
      <style>{`
        @keyframes nexoraWaitPulse {
          0%, 100% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.25; transform: scale(0.8); }
        }
        .nexora-wait-pulse { animation: nexoraWaitPulse 1.6s ease-in-out infinite; }
      `}</style>
    </div>
  );
};

export default WaitingSlate;
