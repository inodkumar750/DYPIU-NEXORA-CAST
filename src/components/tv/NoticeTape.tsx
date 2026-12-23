import React, { useEffect, useRef, useState } from 'react';
import { API_BASE } from '../../api/signageApi';

/**
 * The scrolling campus-notice bar, shared by the normal player footer and the
 * waiting-for-cast screens, so a notice pushed from Notifications → Push to TVs
 * keeps scrolling even while the display sits on a "waiting" card.
 *
 * Isolated in its own module (and polling on its own) so its 30-second refresh
 * never re-renders the video player or the slide rotation engine.
 */

export type TapeNotice = { id: string | number; text: string; level?: string };

/**
 * The live campus notices, refreshed every 30 s. Offline the last list simply stays.
 * Pass the display's own screen id and notices aimed at its classroom come back too.
 */
export function useTapeNotices(screenId?: string): TapeNotice[] {
  const [notices, setNotices] = useState<TapeNotice[]>([]);
  const sigRef = useRef('');

  useEffect(() => {
    let stopped = false;
    const screen = encodeURIComponent((screenId || '').trim());
    const load = async () => {
      try {
        const res = await fetch(
          `${API_BASE}/device/os-notifications?t=${Date.now()}${screen ? `&screen=${screen}` : ''}`,
          { cache: 'no-store' }
        );
        if (!res.ok) return;
        const data = await res.json();
        const items: TapeNotice[] = Array.isArray(data?.items) ? data.items : [];
        const sig = JSON.stringify(items);
        if (!stopped && sig !== sigRef.current) {
          sigRef.current = sig;
          setNotices(items);
        }
      } catch {
        // Offline: keep showing the last notices.
      }
    };
    load();
    const timer = window.setInterval(load, 30000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [screenId]);

  return notices;
}

/** Polls the device notices endpoint and scrolls them like the DYPIU OS tape. */
export const NoticeTape: React.FC<{ fallback: string; always?: string; bold?: boolean; screenId?: string }> = ({
  fallback,
  always,
  bold,
  screenId,
}) => {
  const notices = useTapeNotices(screenId);
  const hasNotices = notices.length > 0;
  // The admin's custom bar text (Notifications → TV Bar Notification Setting) is a permanent banner:
  // it always scrolls, even while campus notices are live — notices come first, then the custom text.
  const customText = (always || '').trim();
  const unit = hasNotices || customText ? (
    <>
      {notices.map((n) => (
        <span
          key={n.id}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            fontSize: '18px',
            fontWeight: bold ? 700 : 500,
            color: n.level === 'urgent' ? '#c02020' : '#111111',
          }}
        >
          {(n.level === 'urgent' || n.level === 'important') && (
            <span
              style={{
                fontSize: '12px',
                fontWeight: 700,
                letterSpacing: '1px',
                padding: '2px 8px',
                borderRadius: '5px',
                marginRight: '10px',
                color: '#fff',
                background: n.level === 'urgent' ? '#d93636' : '#6b2d8f',
              }}
            >
              {n.level === 'urgent' ? 'URGENT' : 'IMPORTANT'}
            </span>
          )}
          {n.text}
          <span
            style={{
              display: 'inline-block',
              width: '8px',
              height: '8px',
              borderRadius: '50%',
              background: '#6b2d8f',
              margin: '0 40px',
            }}
          />
        </span>
      ))}
      {customText && (
        <span
          style={{
            fontSize: '14px',
            fontWeight: bold ? 700 : 500,
            color: '#111111',
            paddingRight: hasNotices ? '0' : '64px',
          }}
        >
          {customText} •
          {hasNotices && (
            <span
              style={{
                display: 'inline-block',
                width: '8px',
                height: '8px',
                borderRadius: '50%',
                background: '#6b2d8f',
                margin: '0 40px',
              }}
            />
          )}
        </span>
      )}
    </>
  ) : (
    <span style={{ fontSize: '14px', fontWeight: bold ? 700 : 500, paddingRight: '64px' }}>{fallback}</span>
  );
  // Roughly 110px/s like the OS tape, never faster than 14s per loop.
  const duration =
    hasNotices || customText
      ? Math.max(
          14,
          Math.round(
            (notices.reduce((s, n) => s + n.text.length * 14 + 120, 0) +
              (customText ? customText.length * 14 + 120 : 0)) /
              110,
          ),
        )
      : 30;

  return (
    <div style={{ flex: '1 1 0%', minWidth: 0, display: 'flex', alignItems: 'center', margin: '0 24px', height: '100%' }}>
      {hasNotices && (
        <span
          style={{
            flex: '0 0 auto',
            padding: '0 16px',
            lineHeight: '34px',
            fontSize: '14px',
            fontWeight: 700,
            letterSpacing: '3px',
            background: '#6b2d8f',
            color: '#fff',
            borderRadius: '6px',
            marginRight: '16px',
          }}
        >
          NOTICE
        </span>
      )}
      <div style={{ flex: 1, minWidth: 0, overflow: 'hidden', position: 'relative', height: '100%', display: 'flex', alignItems: 'center' }}>
        <div
          key={hasNotices ? 'n' : 'f'}
          style={{
            display: 'inline-flex',
            whiteSpace: 'nowrap',
            willChange: 'transform',
            animation: `nexora-marquee ${duration}s linear infinite`,
          }}
        >
          {/* Two identical halves: the marquee shifts by 50%, so the loop has no gap. */}
          <span style={{ display: 'inline-flex' }}>{unit}</span>
          <span style={{ display: 'inline-flex' }} aria-hidden="true">{unit}</span>
        </div>
      </div>
    </div>
  );
};

/** Isolated clock so a per-second tick never re-renders the tape or the slate. */
export const LiveClock: React.FC = () => {
  const [time, setTime] = useState('');
  const [date, setDate] = useState('');

  useEffect(() => {
    const update = () => {
      const now = new Date();
      setTime(
        now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true })
      );
      setDate(now.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }));
    };
    update();
    const interval = window.setInterval(update, 1000);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="flex items-center gap-3 text-right" style={{ display: 'flex', alignItems: 'center', gap: '12px', textAlign: 'right', flexShrink: 0 }}>
      <div>
        <div style={{ fontSize: '16px', fontWeight: 700, color: '#111111', fontFamily: 'monospace', lineHeight: 1.2 }}>
          {time}
        </div>
        <div style={{ fontSize: '11px', color: '#555555', fontWeight: 500, lineHeight: 1.2 }}>{date}</div>
      </div>
      <div
        className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse"
        style={{ width: '10px', height: '10px', borderRadius: '9999px', backgroundColor: '#34d399' }}
        title="Live"
      />
    </div>
  );
};

/**
 * The campus-notice bar for a display that is merely WAITING — the logo slate, or a
 * receiver card between casts — where the normal player footer is not on the page.
 *
 * Optional by nature: with no live notice and no custom bar text there is nothing to
 * say, so the bar draws nothing at all. As soon as the admin pushes one from
 * Notifications → Push to TVs it appears at the bottom of the waiting screen and
 * scrolls, exactly like the bar under normal playback.
 */
export const WaitingNoticeBar: React.FC<{
  logoUrl?: string;
  customText?: string;
  bold?: boolean;
  showTime?: boolean;
  /** Respect the campus ticker switch: when the admin hid the bar, it stays hidden here too. */
  show?: boolean;
  /** This display's screen id, so classroom-only notices show here too. */
  screenId?: string;
}> = ({ logoUrl, customText, bold, showTime, show, screenId }) => {
  const notices = useTapeNotices(screenId);
  const custom = (customText || '').trim();
  if (show === false) return null;
  if (!notices.length && !custom) return null;

  return (
    <div
      role="status"
      aria-label="Campus notices"
      style={{
        position: 'fixed',
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 95,
        height: '44px',
        minHeight: '44px',
        backgroundColor: '#FFFFFF',
        color: '#111111',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingLeft: '16px',
        paddingRight: '16px',
        borderTop: '1px solid rgba(0, 0, 0, 0.12)',
        fontFamily: "'Segoe UI', Arial, sans-serif",
      }}
    >
      {logoUrl && (
        <div className="hidden sm:flex items-center" style={{ display: 'flex', alignItems: 'center', flex: '0 0 auto' }}>
          <img
            src={logoUrl}
            alt="D.Y. Patil International University logo"
            draggable={false}
            style={{ height: '30px', width: 'auto', objectFit: 'contain', display: 'block', pointerEvents: 'none' }}
          />
        </div>
      )}
      <NoticeTape fallback="" always={custom} bold={bold} screenId={screenId} />
      {showTime !== false && <LiveClock />}
    </div>
  );
};
