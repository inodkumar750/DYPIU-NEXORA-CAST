import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { CastSession, getCastSessions, terminateCastSession } from '../../api/castingApi';
import { CastCard, CastButton, CastPill, EmptyNote, ErrorNote, clockOf, dayOf, castDuration } from './castUi';

interface Props {
  pushToast: (text: string, tone?: 'info' | 'success' | 'error') => void;
}

const LIVE = new Set(['Waiting', 'Connecting', 'Live']);

/** startedAt/endedAt arrive as "YYYY-MM-DD HH:MM:SS" from MySQL — no Date parsing needed. */
const duration = castDuration;

export const CastSessions: React.FC<Props> = ({ pushToast }) => {
  const [rows, setRows] = useState<CastSession[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [ending, setEnding] = useState('');
  const [now, setNow] = useState({ time: '', date: '' });

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setBusy(true);
    try {
      const r = await getCastSessions(60);
      setRows(r.sessions || []);
      // Durations are measured against the server's own clock, not the browser's.
      setNow({ time: r.now?.time || '', date: r.now?.date || '' });
      setError('');
    } catch (err: any) {
      setError(err?.message || 'Could not load cast sessions.');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    load(true);
    const timer = setInterval(() => load(true), 15_000);
    return () => clearInterval(timer);
  }, [load]);

  const end = async (x: CastSession) => {
    setEnding(x.id);
    try {
      await terminateCastSession(x.id);
      pushToast(`Cast on ${x.screenName || 'the display'} terminated.`, 'success');
      await load(true);
    } catch (err: any) {
      pushToast(err?.message || 'Could not terminate the session.', 'error');
    } finally {
      setEnding('');
    }
  };

  const list = rows || [];
  const live = list.filter((x) => LIVE.has(x.status));
  const past = list.filter((x) => !LIVE.has(x.status));

  return (
    <div className="space-y-5">
      {error && <ErrorNote>{error}</ErrorNote>}
      <CastCard
        title={`Cast sessions now (${live.length})`}
        subtitle="Every session in progress, with who is presenting and for how long."
        action={
          <CastButton onClick={() => load()} busy={busy}>
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </CastButton>
        }
      >
        {!rows ? (
          <p className="text-[13px] text-[#645573] py-6 text-center">Loading sessions…</p>
        ) : live.length === 0 ? (
          <EmptyNote>No lecture is casting right now.</EmptyNote>
        ) : (
          <div className="overflow-x-auto -mx-1">
            <Table rows={live} nowTime={now.time} nowDate={now.date} ending={ending} onEnd={end} />
          </div>
        )}
      </CastCard>

      <CastCard title="Recent history" subtitle="Closed sessions, newest first, with how each one ended.">
        {!rows ? (
          <p className="text-[13px] text-[#645573] py-6 text-center">Loading…</p>
        ) : past.length === 0 ? (
          <EmptyNote>No finished cast sessions yet.</EmptyNote>
        ) : (
          <div className="overflow-x-auto -mx-1">
            <Table rows={past} nowTime={now.time} nowDate={now.date} ending={ending} onEnd={end} />
          </div>
        )}
      </CastCard>
    </div>
  );
};

const Table: React.FC<{
  rows: CastSession[];
  nowTime: string;
  nowDate: string;
  ending: string;
  onEnd: (x: CastSession) => void;
}> = ({ rows, nowTime, nowDate, ending, onEnd }) => (
  <table className="w-full text-left border-collapse min-w-[900px]">
    <thead>
      <tr className="text-[12px] uppercase tracking-wide text-[#645573] border-b border-[#E6E0EC]">
        <th className="py-2 pr-3 font-semibold">Faculty / subject</th>
        <th className="py-2 pr-3 font-semibold">Classroom</th>
        <th className="py-2 pr-3 font-semibold">Started</th>
        <th className="py-2 pr-3 font-semibold">Duration</th>
        <th className="py-2 pr-3 font-semibold">Status</th>
        <th className="py-2 font-semibold">Ended</th>
      </tr>
    </thead>
    <tbody>
      {rows.map((x) => {
        const active = LIVE.has(x.status);
        return (
          <tr key={x.id} className="border-b border-[#F0EBF4] align-top hover:bg-[#FAF8FC]">
            <td className="py-3 pr-3">
              <p className="text-[14px] font-semibold text-[#290044]">{x.facultyName || 'Faculty'}</p>
              <p className="text-[12px] text-[#645573]">
                {x.subject || 'Lecture'}
                {x.classLabel ? ` (${x.classLabel})` : ''}
              </p>
            </td>
            <td className="py-3 pr-3 text-[13px] text-[#290044]">
              {x.screenName || x.screenId}
              <p className="text-[12px] text-[#645573]">{[x.building, x.floor].filter(Boolean).join(' · ') || '—'}</p>
            </td>
            <td className="py-3 pr-3 text-[13px] text-[#290044]">
              {clockOf(x.startedAt) || '—'}
              <p className="text-[12px] text-[#645573]">{dayOf(x.startedAt)}</p>
            </td>
            <td className="py-3 pr-3 text-[13px] text-[#290044] tabular-nums">{duration(x, nowTime, nowDate)}</td>
            <td className="py-3 pr-3">
              <CastPill status={x.status} dot={active} />
              {active && x.alive === false && (
                <p className="text-[12px] text-amber-700 mt-1 leading-snug">no signal in the last 45 s</p>
              )}
            </td>
            <td className="py-3">
              {active ? (
                <CastButton tone="danger" busy={ending === x.id} onClick={() => onEnd(x)}>
                  Terminate
                </CastButton>
              ) : (
                <span className="text-[13px] text-[#645573]">
                  {clockOf(x.endedAt) || '—'}
                  {x.endReason ? <span className="block text-[12px] text-[#8A7A98] leading-snug">{x.endReason}</span> : null}
                </span>
              )}
            </td>
          </tr>
        );
      })}
    </tbody>
  </table>
);
