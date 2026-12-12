/** Small shared pieces for the Smart Cast tabs — keeps the existing card/badge look. */
import React from 'react';
import { Loader2 } from 'lucide-react';
import type { CastSession } from '../../api/castingApi';

export const CastCard: React.FC<{
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  /** "lg" is the casting card on the faculty portal: read across a lecture theatre and on the
      desktop app's narrower window, so its heading and support line are set bigger. */
  size?: 'sm' | 'lg';
}> = ({ title, subtitle, action, children, className = '', size = 'sm' }) => (
  <section
    className={`bg-white border border-[#E6E0EC] rounded-xl shadow-[0_1px_2px_rgba(41,0,68,0.04)] ${className}`}
  >
    <header className={`flex items-start justify-between gap-3 border-b border-[#F0EBF4] ${size === 'lg' ? 'px-6 py-5' : 'px-5 py-4'}`}>
      <div className="min-w-0">
        <h3
          className={
            size === 'lg'
              ? 'text-[22px] leading-[1.25] font-bold tracking-[-0.01em] text-[#290044]'
              : 'text-[15px] leading-[1.35] font-semibold text-[#290044]'
          }
        >
          {title}
        </h3>
        {subtitle && (
          <p className={`mt-1 ${size === 'lg' ? 'text-[15px] leading-snug text-[#645573]' : 'type-support text-[#645573]'}`}>
            {subtitle}
          </p>
        )}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </header>
    <div className={size === 'lg' ? 'px-6 py-5' : 'px-5 py-4'}>{children}</div>
  </section>
);

/** One numbered, full-width block of a task — the casting card's steps sit one below the other
    instead of in side-by-side columns, because each one needs the whole width to be readable. */
export const StepBlock: React.FC<{
  n: number;
  title: string;
  note?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}> = ({ n, title, note, children, className = '' }) => (
  <section className={`rounded-xl border border-[#E0D8E6] bg-white ${className}`}>
    <header className="flex items-start gap-3 px-5 py-4 border-b border-[#F0EBF4]">
      <span
        aria-hidden="true"
        className="w-9 h-9 shrink-0 grid place-items-center rounded-full bg-[#500071] text-white text-[16px] font-bold"
      >
        {n}
      </span>
      <div className="min-w-0">
        <h4 className="text-[19px] leading-tight font-bold text-[#290044]">{title}</h4>
        {note && <p className="mt-1.5 text-[14px] leading-snug text-[#645573]">{note}</p>}
      </div>
    </header>
    <div className="px-5 py-4 space-y-3">{children}</div>
  </section>
);

const TONES: Record<string, string> = {
  Live: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  Connecting: 'bg-amber-50 text-amber-800 border-amber-200',
  Waiting: 'bg-[#FAF8FC] text-[#500071] border-[#E6E0EC]',
  Ended: 'bg-[#F4F1F6] text-[#645573] border-[#E0D8E6]',
  Failed: 'bg-rose-50 text-rose-800 border-rose-200',
  Ongoing: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  Scheduled: 'bg-[#FAF8FC] text-[#500071] border-[#E6E0EC]',
  Completed: 'bg-[#F4F1F6] text-[#645573] border-[#E0D8E6]',
  Missed: 'bg-rose-50 text-rose-800 border-rose-200',
  Cancelled: 'bg-[#F4F1F6] text-[#645573] border-[#E0D8E6]',
  Active: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  Inactive: 'bg-[#F4F1F6] text-[#645573] border-[#E0D8E6]',
};

export const CastPill: React.FC<{ status: string; dot?: boolean }> = ({ status, dot }) => (
  <span
    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[12px] font-semibold leading-[1.4] whitespace-nowrap ${
      TONES[status] || 'bg-[#FAF8FC] text-[#500071] border-[#E6E0EC]'
    }`}
  >
    {dot && <span className="w-1.5 h-1.5 rounded-full bg-current opacity-70" />}
    {status}
  </span>
);

/** Small quiet button used inside tables (test / terminate / edit). */
export const CastButton: React.FC<{
  children: React.ReactNode;
  onClick?: () => void;
  tone?: 'default' | 'danger' | 'primary';
  disabled?: boolean;
  busy?: boolean;
  type?: 'button';
  className?: string;
}> = ({ children, onClick, tone = 'default', disabled, busy, type = 'button', className = '' }) => (
  <button
    type={type}
    onClick={onClick}
    disabled={disabled || busy}
    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[13px] font-semibold leading-[1.3] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78] disabled:opacity-60 ${className} ${
      tone === 'danger'
        ? 'border-rose-200 text-rose-700 bg-white hover:bg-rose-50'
        : tone === 'primary'
          ? 'border-[#500071] bg-[#500071] text-white hover:bg-[#8A2A78]'
          : 'border-[#E6E0EC] text-[#290044] bg-white hover:border-[#8A2A78]/60 hover:bg-[#FAF8FC]'
    }`}
  >
    {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
    {children}
  </button>
);

export const Field: React.FC<{
  label: string;
  children: React.ReactNode;
  hint?: string;
  className?: string;
}> = ({ label, children, hint, className = '' }) => (
  <label className={`block space-y-1.5 ${className}`}>
    <span className="block text-[13px] font-semibold text-[#290044]">{label}</span>
    {children}
    {hint && <span className="block text-[12px] leading-snug text-[#645573]">{hint}</span>}
  </label>
);

export const inputClass =
  'w-full px-3 py-2 rounded-lg border border-[#E6E0EC] bg-white text-[14px] text-[#1A1025] placeholder:text-[#A697B4] focus:outline-none focus:ring-2 focus:ring-[#8A2A78] focus:border-[#8A2A78]';

export const EmptyNote: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="text-[13px] leading-relaxed text-[#645573] py-6 text-center">{children}</p>
);

export const ErrorNote: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="text-[13px] leading-snug text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
    {children}
  </p>
);

/** "14:30" or "14:30:00" → "2:30 PM"-style short label without inventing a date. */
export function shortTime(t?: string | null) {
  if (!t) return '—';
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t));
  if (!m) return String(t).slice(0, 5);
  const h = Number(m[1]);
  const suff = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m[2]} ${suff}`;
}

export const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const dayName = (n: number) => DAYS[((Number(n) % 7) + 7) % 7] || String(n);

/** Every action the server writes into cast_logs, in the server's own words. */
export const ACTIVITY_LABEL: Record<string, string> = {
  'session-start': 'Cast started',
  'session-stopped': 'Cast stopped by faculty',
  'session-ended': 'Cast ended',
  'session-lost': 'Cast connection lost',
  'session-terminated': 'Cast terminated by admin',
  'casting-toggle': 'Casting switched for a display',
  'timetable-cancel': 'Class cancelled',
  'timetable-substitute': 'Faculty substituted',
  'timetable-force': 'Timetable clash overridden',
  'lecture-cancel': 'Lecture cancelled',
  'lecture-reschedule': 'Lecture rescheduled',
  'faculty-profile': 'Faculty profile saved',
  'timetable-import': 'Timetable imported from a sheet',
  'faculty-import-created': 'Faculty account created from a sheet',
  'cast-auto-open': 'Classroom auto-open changed',
  'reminder-tv-soon': 'Class reminder shown on the classroom display',
  'reminder-tv-now': 'Class reminder shown on the classroom display',
};

/* ─── Session timing: MySQL datetimes arrive as "YYYY-MM-DD HH:MM:SS", so they are
   sliced rather than parsed — no timezone guessing, no Date round-trip. ─── */
export const clockOf = (s: string | null) => (s || '').slice(11, 19);
export const dayOf = (s: string | null) => (s || '').slice(0, 10);

const clockSeconds = (t: string) => {
  const [h, m, s] = t.split(':').map(Number);
  return (h || 0) * 3600 + (m || 0) * 60 + (s || 0);
};

/** Duration against the server's own clock (nowTime/nowDate come from the same response). */
export function castDuration(x: CastSession, nowTime: string, nowDate = '') {
  void nowDate; // kept for call sites that pass the server date
  const start = clockOf(x.startedAt);
  if (!start) return '—';
  const end = x.endedAt ? clockOf(x.endedAt) : nowTime;
  if (!end) return '—';
  const sameDay = !x.endedAt || dayOf(x.endedAt) === dayOf(x.startedAt);
  let d = clockSeconds(end) - clockSeconds(start);
  if (!sameDay) d += 86400;
  if (d < 0) d = 0;
  const h = Math.floor(d / 3600);
  const m = Math.floor((d % 3600) / 60);
  const s = d % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
}
