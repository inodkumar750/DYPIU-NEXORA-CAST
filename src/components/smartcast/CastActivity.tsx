import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { CastLogRow, getCastLogs } from '../../api/castingApi';
import { ACTIVITY_LABEL, CastCard, CastButton, EmptyNote, ErrorNote } from './castUi';

/** Casting activity log — every start, stop, override and timetable change the server recorded. */
export const CastActivity: React.FC = () => {
  const [rows, setRows] = useState<CastLogRow[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setBusy(true);
    try {
      setRows(await getCastLogs(120));
      setError('');
    } catch (err: any) {
      setError(err?.message || 'Could not load the casting activity log.');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    load(true);
  }, [load]);

  return (
    <CastCard
      title="Casting activity"
      subtitle="Audit trail: who started or stopped a cast, who changed the timetable, who overrode a clash."
      action={
        <CastButton onClick={() => load()} busy={busy}>
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </CastButton>
      }
    >
      {error && <div className="mb-4"><ErrorNote>{error}</ErrorNote></div>}
      {!rows ? (
        <p className="text-[13px] text-[#645573] py-6 text-center">Loading activity…</p>
      ) : rows.length === 0 ? (
        <EmptyNote>Nothing recorded yet — entries appear as soon as casting or the timetable is used.</EmptyNote>
      ) : (
        <div className="overflow-x-auto -mx-1">
          <table className="w-full text-left border-collapse min-w-[760px]">
            <thead>
              <tr className="text-[12px] uppercase tracking-wide text-[#645573] border-b border-[#E6E0EC]">
                <th className="py-2 pr-3 font-semibold">When</th>
                <th className="py-2 pr-3 font-semibold">What</th>
                <th className="py-2 pr-3 font-semibold">Detail</th>
                <th className="py-2 font-semibold">Who</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${r.createdAt}-${i}`} className="border-b border-[#F0EBF4] align-top hover:bg-[#FAF8FC]">
                  <td className="py-2.5 pr-3 text-[13px] text-[#645573] whitespace-nowrap">{r.createdAt}</td>
                  <td className="py-2.5 pr-3 text-[13px] font-semibold text-[#290044] whitespace-nowrap">
                    {ACTIVITY_LABEL[r.action] || r.action}
                  </td>
                  <td className="py-2.5 pr-3 text-[13px] text-[#290044] leading-snug">{r.detail || '—'}</td>
                  <td className="py-2.5 text-[13px] text-[#645573] whitespace-nowrap">{r.actor || 'system'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </CastCard>
  );
};
