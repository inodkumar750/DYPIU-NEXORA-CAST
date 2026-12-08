import React, { useCallback, useEffect, useState } from 'react';
import { MonitorPlay, ShieldAlert, X } from 'lucide-react';
import { CastSession, getCastSessions, terminateCastSession } from '../../api/castingApi';
import { CastButton, CastCard, CastPill, EmptyNote, clockOf, castDuration } from './castUi';

interface Props {
  pushToast: (text: string, tone?: 'info' | 'success' | 'error') => void;
}

const LIVE = new Set(['Waiting', 'Connecting', 'Live']);

/**
 * Live Smart Cast sessions inside the existing Monitoring page, so whoever watches the
 * screens also sees who is on which display right now. Roles without the Smart Cast menu
 * simply see nothing here — the server refuses the list and this card stays hidden.
 */
export const CastMonitorStrip: React.FC<Props> = ({ pushToast }) => {
  const [rows, setRows] = useState<CastSession[] | null>(null);
  const [allowed, setAllowed] = useState(true);
  const [ending, setEnding] = useState('');
  const [now, setNow] = useState({ time: '', date: '' });

  const load = useCallback(async () => {
    try {
      const r = await getCastSessions(40);
      setRows(r.sessions || []);
      setNow({ time: r.now?.time || '', date: r.now?.date || '' });
      setAllowed(true);
    } catch (err: any) {
      if (err?.status === 403 || err?.status === 401) setAllowed(false);
    }
  }, []);

  useEffect(() => {
    load();
    const timer = window.setInterval(load, 15_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const end = async (s: CastSession) => {
    setEnding(s.id);
    try {
      await terminateCastSession(s.id);
      pushToast('Session terminated — the display goes back to its normal content.', 'success');
      await load();
    } catch (err: any) {
      pushToast(err?.message || 'Could not terminate that session.', 'error');
    } finally {
      setEnding('');
    }
  };

  if (!allowed) return null;
  if (!rows) return null;

  const live = rows.filter((s) => LIVE.has(s.status));
  const failed = rows.filter((s) => s.status === 'Failed').slice(0, 3);

  return (
    <CastCard
      title="Active classroom casts"
      subtitle="Who is presenting on which display right now, measured on the server clock."
    >
      {live.length === 0 && failed.length === 0 ? (
        <EmptyNote>No lecture is casting right now.</EmptyNote>
      ) : (
        <div className="space-y-4">
          {live.length > 0 && (
            <div className="overflow-x-auto -mx-1">
              <table className="w-full text-left border-collapse min-w-[760px]">
                <thead>
                  <tr className="text-[12px] uppercase tracking-wide text-[#645573] border-b border-[#E6E0EC]">
                    <th className="py-2 pr-3 font-semibold">Faculty</th>
                    <th className="py-2 pr-3 font-semibold">Subject / class</th>
                    <th className="py-2 pr-3 font-semibold">Classroom display</th>
                    <th className="py-2 pr-3 font-semibold">Started</th>
                    <th className="py-2 pr-3 font-semibold">Duration</th>
                    <th className="py-2 font-semibold">Control</th>
                  </tr>
                </thead>
                <tbody>
                  {live.map((s) => (
                    <tr key={s.id} className="border-b border-[#F0EBF4] hover:bg-[#FAF8FC]">
                      <td className="py-2.5 pr-3">
                        <p className="text-[13px] font-semibold text-[#290044]">{s.facultyName || '—'}</p>
                        <p className="text-[12px] text-[#8A7A98]">
                          {s.alive === false ? 'no recent signal from this session' : 'session alive'}
                        </p>
                      </td>
                      <td className="py-2.5 pr-3 text-[13px] text-[#1A1025]">
                        {s.subject || 'Unscheduled'}
                        {s.classLabel ? <span className="text-[#645573]"> · {s.classLabel}</span> : null}
                      </td>
                      <td className="py-2.5 pr-3 text-[13px] text-[#1A1025]">
                        <span className="inline-flex items-center gap-1.5">
                          <MonitorPlay className="w-3.5 h-3.5 text-[#500071]" />
                          {s.screenName || s.screenId}
                        </span>
                        <p className="mt-0.5 flex items-center gap-1.5 text-[12px] text-[#8A7A98]">
                          <CastPill status={s.status} dot />
                          {[s.building, s.floor].filter(Boolean).join(' · ')}
                        </p>
                      </td>
                      <td className="py-2.5 pr-3 text-[13px] text-[#645573] tabular-nums">{clockOf(s.startedAt) || '—'}</td>
                      <td className="py-2.5 pr-3 text-[13px] text-[#290044] tabular-nums">
                        {castDuration(s, now.time, now.date)}
                      </td>
                      <td className="py-2.5">
                        <CastButton onClick={() => end(s)} busy={ending === s.id}>
                          <X className="w-3.5 h-3.5" /> Terminate
                        </CastButton>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {failed.length > 0 && (
            <div className="rounded-lg border border-rose-200 bg-rose-50/60 px-4 py-3">
              <p className="flex items-center gap-2 text-[13px] font-semibold text-rose-800">
                <ShieldAlert className="w-4 h-4" /> Recent cast failures
              </p>
              <ul className="mt-1.5 space-y-1">
                {failed.map((s) => (
                  <li key={s.id} className="text-[12px] text-rose-900/80 leading-snug">
                    {clockOf(s.startedAt)} · {s.facultyName || 'Faculty'} → {s.screenName || s.screenId} ·{' '}
                    {s.endReason || 'the display could not accept the stream'}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {live.length > 0 && (
            <p className="text-[12px] text-[#645573]">
              Full history, per-faculty detail and the timetable live under Smart Cast.
            </p>
          )}
        </div>
      )}
    </CastCard>
  );
};
