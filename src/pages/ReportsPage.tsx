import React, { useEffect, useMemo, useState } from 'react';
import { Clock, Download, FileText, ScreenShare, Users, Video } from 'lucide-react';
import {
  Campaign,
  MediaAsset,
  PublishJob,
  ScreenDevice,
} from '../types/signage';
import { EMPTY_CAMPAIGN_PERFORMANCE_SERIES } from '../data/defaultState';
import { CampaignPerformanceChart, HorizontalBarChart } from '../components/ui/Charts';
import { StatusBadge } from '../components/ui/StatusBadge';
import { CastClassroom, CastSession, FacultyProfile, getCastSessions, getClassrooms, getFacultyProfiles } from '../api/castingApi';

interface ReportsPageProps {
  campaigns: Campaign[];
  screens: ScreenDevice[];
  mediaAssets: MediaAsset[];
  publishJobs: PublishJob[];
  onExportToast: (msg: string) => void;
}

export const ReportsPage: React.FC<ReportsPageProps> = ({
  campaigns,
  screens,
  mediaAssets,
  publishJobs,
  onExportToast,
}) => {
  const [range, setRange] = useState<'7d' | '14d' | '30d'>('14d');

  // ---- Lecture casting (Smart Cast) history ----
  // Reuses the admin /cast/sessions feed; the range chips filter it by start date.
  const [castSessions, setCastSessions] = useState<CastSession[]>([]);
  const [castClassrooms, setCastClassrooms] = useState<CastClassroom[]>([]);
  const [facultyRoster, setFacultyRoster] = useState<FacultyProfile[]>([]);
  useEffect(() => {
    let on = true;
    getCastSessions(200)
      .then((r) => {
        if (on) setCastSessions(r.sessions || []);
      })
      .catch(() => undefined); // reports must still open when the cast API is down
    // Roster + classroom list make the matrix show everyone, not only those who already cast.
    // A reports-only role without Smart Cast access simply gets empty lists.
    getClassrooms()
      .then((c) => { if (on) setCastClassrooms(c); })
      .catch(() => undefined);
    getFacultyProfiles()
      .then((f) => { if (on) setFacultyRoster(f); })
      .catch(() => undefined);
    return () => {
      on = false;
    };
  }, []);

  const rangeDays = range === '7d' ? 7 : range === '14d' ? 14 : 30;
  const castInRange = useMemo(() => {
    const cutoff = Date.now() - rangeDays * 864e5;
    return castSessions.filter((s) => new Date(s.startedAt).getTime() >= cutoff);
  }, [castSessions, rangeDays]);

  const sessionMinutes = (s: CastSession) => {
    // Failed sessions that never carried picture count 0; a live one counts up to now.
    const end = s.endedAt
      ? new Date(s.endedAt).getTime()
      : s.status === 'Live' || s.status === 'Connecting'
        ? Date.now()
        : null;
    if (end === null) return 0;
    return Math.max(0, (end - new Date(s.startedAt).getTime()) / 60000);
  };

  const fmtDuration = (min: number) => {
    const m = Math.round(min);
    return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
  };

  const castStats = useMemo(() => {
    const totalMin = castInRange.reduce((a, s) => a + sessionMinutes(s), 0);
    const faculty = new Set(castInRange.map((s) => s.facultyUserId)).size;
    const rooms = new Map<string, number>();
    for (const s of castInRange) {
      const room = s.screenName || s.screenId;
      rooms.set(room, (rooms.get(room) || 0) + 1);
    }
    const top = [...rooms.entries()].sort((a, b) => b[1] - a[1])[0];
    return { totalMin, faculty, topRoom: top ? top[0] : '—' };
  }, [castInRange]);

  const castByFaculty = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of castInRange) {
      const name = s.facultyName || 'Faculty';
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([label, value], idx) => ({
        label,
        value,
        tone: (idx % 3 === 0 ? 'primary' : idx % 3 === 1 ? 'secondary' : 'accent') as
          | 'primary'
          | 'secondary'
          | 'accent',
      }));
  }, [castInRange]);

  const castByRoom = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of castInRange) {
      const room = s.screenName || s.screenId;
      counts.set(room, (counts.get(room) || 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([label, value], idx) => ({
        label,
        value,
        tone: (idx % 3 === 0 ? 'secondary' : idx % 3 === 1 ? 'primary' : 'cream') as
          | 'primary'
          | 'secondary'
          | 'cream',
      }));
  }, [castInRange]);

  /* Who taught in which classroom: one row per faculty on the roster (plus anyone who cast but
     is not on it), one column per filed classroom (plus "Unfiled" for screens outside the list).
     Everyone shows even with zero casts — the point of the matrix is the empty cells too. */
  const UNFILED = 'Unfiled';
  const castMatrix = useMemo(() => {
    const roomOfScreen = new Map<string, string>();
    for (const c of castClassrooms) {
      for (const sc of c.screens || []) roomOfScreen.set(sc.id, c.name);
      if (c.screenId && !roomOfScreen.has(c.screenId)) roomOfScreen.set(c.screenId, c.name);
    }
    const cells = new Map<string, Map<string, { count: number; min: number }>>();
    const names = new Map<string, string>(); // facultyUserId → display name
    const roomNames = new Set<string>(castClassrooms.map((c) => c.name));
    for (const s of castInRange) {
      const who = s.facultyUserId || s.facultyName || 'Faculty';
      if (s.facultyName) names.set(who, s.facultyName);
      const room = roomOfScreen.get(s.screenId) || s.screenName || UNFILED;
      roomNames.add(room);
      const row = cells.get(who) || new Map<string, { count: number; min: number }>();
      const cell = row.get(room) || { count: 0, min: 0 };
      cell.count += 1;
      cell.min += sessionMinutes(s);
      row.set(room, cell);
      cells.set(who, row);
    }
    for (const f of facultyRoster) names.set(f.userId, f.name || f.email || f.userId);
    const rowKeys = [...new Set([...facultyRoster.map((f) => f.userId), ...cells.keys()])].map((k) => {
      const row = cells.get(k) || new Map<string, { count: number; min: number }>();
      let count = 0;
      let min = 0;
      for (const c of row.values()) { count += c.count; min += c.min; }
      return { key: k, name: names.get(k) || k, row, count, min };
    });
    rowKeys.sort((a, b) => b.min - a.min || b.count - a.count || a.name.localeCompare(b.name));
    const cols = [...roomNames].sort((a, b) => (a === UNFILED ? 1 : b === UNFILED ? -1 : a.localeCompare(b, undefined, { numeric: true })));
    return { cols, rows: rowKeys };
  }, [castInRange, castClassrooms, facultyRoster]);

  const handleExportMatrixCSV = () => {
    const headers = ['Faculty', ...castMatrix.cols, 'Lectures', 'Time'];
    const rows = castMatrix.rows.map((r) => [
      `"${r.name}"`,
      ...castMatrix.cols.map((c) => {
        const cell = r.row.get(c);
        return cell ? `${cell.count} (${fmtDuration(cell.min)})` : '0';
      }),
      String(r.count),
      `"${fmtDuration(r.min)}"`,
    ]);
    const csvContent = [headers.map((h) => `"${h}"`).join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `nexora-who-taught-where-${range}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleExportCastCSV = () => {
    const headers = ['Date', 'Start', 'Faculty', 'Subject', 'Class', 'Room', 'Screen ID', 'Duration', 'Status', 'End reason'];
    const rows = castInRange.map((s) => {
      const d = new Date(s.startedAt);
      const mins = Math.round(sessionMinutes(s));
      return [
        `"${s.startedAt.slice(0, 10)}"`,
        `"${s.startedAt.slice(11, 16)}"`,
        `"${s.facultyName || ''}"`,
        `"${s.subject || ''}"`,
        `"${s.classLabel || ''}"`,
        `"${s.screenName || ''}"`,
        s.screenId,
        fmtDuration(mins),
        s.status,
        `"${s.endReason || ''}"`,
      ];
    });
    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `nexora-cast-lecture-report-${range}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    onExportToast(`Downloaded lecture cast report (${castInRange.length} sessions).`);
  };

  // Media usage by category
  const categoryCounts = mediaAssets.reduce<Record<string, number>>((acc, item) => {
    acc[item.category] = (acc[item.category] || 0) + 1;
    return acc;
  }, {});

  const mediaUsageBars = Object.entries(categoryCounts).map(([label, value], idx) => ({
    label,
    value,
    tone: (idx % 3 === 0 ? 'primary' : idx % 3 === 1 ? 'secondary' : 'accent') as
      | 'primary'
      | 'secondary'
      | 'accent',
  }));

  // Building uptime summary
  const buildingBars = Array.from(new Set(screens.map((s) => s.building).filter(Boolean))).map((b, idx) => {
    const list = screens.filter((s) => s.building === b);
    const online = list.filter((s) => s.connectionStatus === 'Online').length;
    const pct = list.length > 0 ? Math.round((online / list.length) * 100) : 0;
    return {
      label: `${b} (${online}/${list.length} screens)`,
      value: pct,
      total: 100,
      tone: (idx === 0 ? 'primary' : idx === 1 ? 'secondary' : 'cream') as
        | 'primary'
        | 'secondary'
        | 'cream',
    };
  });

  const handleExportCSV = () => {
    const headers = ['Screen ID', 'Name', 'Building', 'Floor', 'Status', 'Last Heartbeat', 'Cache %'];
    const rows = screens.map((s) => [
      s.id,
      `"${s.name}"`,
      `"${s.building}"`,
      `"${s.floor}"`,
      s.connectionStatus,
      s.lastHeartbeat,
      String(s.storageUsedPct),
    ]);
    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `campuscast-signage-report-${range}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    onExportToast(`Downloaded CSV report (${screens.length} campus displays).`);
  };

  const handleExportPDF = () => {
    onExportToast('Opening browser print dialog for PDF export.');
    window.print();
  };

  return (
    <div className="space-y-6">
      {/* Header & Export Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="type-section-title text-[#290044]">
            Analytics and reports
          </h2>
          <p className="type-support text-[#645573]">
            Lecture casting by faculty, campus screen uptime, campaign playback activity, media distribution, and publishing logs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center p-1 bg-white border border-[#E6E0EC] rounded-lg">
            {(['7d', '14d', '30d'] as const).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setRange(r)}
                className={`px-3 py-1.5 rounded-md text-[13px] font-medium uppercase ${
                  range === r
                    ? 'bg-[#EEE3B0] text-[#290044] font-semibold'
                    : 'text-[#645573] hover:text-[#290044]'
                }`}
              >
                {r}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={handleExportCSV}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-[#500071] text-[#500071] bg-white type-button hover:bg-[#FAF8FC] whitespace-nowrap"
          >
            <Download className="w-4 h-4" />
            Export CSV
          </button>

          <button
            type="button"
            onClick={handleExportPDF}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#500071] text-white type-button hover:bg-[#8A2A78] whitespace-nowrap"
          >
            <FileText className="w-4 h-4" />
            Export PDF
          </button>
        </div>
      </div>

      {/* ---- Lecture casting (Smart Cast) — what faculty actually taught on the TVs ---- */}
      <section className="bg-white border border-[#E6E0EC] rounded-xl p-6 shadow-[0_1px_2px_rgba(41,0,68,0.04)]">
        <div className="mb-4 space-y-1">
          <h3 className="type-card-title text-[#290044] flex items-center gap-2">
            <ScreenShare className="w-4 h-4 text-[#500071]" />
            Lecture casting ({range.toUpperCase()})
          </h3>
          <p className="type-support text-[#645573]">
            Sessions where a faculty pressed START CASTING and taught on a classroom TV or projector.
          </p>
        </div>
        {castInRange.length === 0 ? (
          <p className="text-sm text-[#645573] bg-[#FAF8FC] border border-[#E6E0EC] rounded-lg px-4 py-6 text-center">
            No lectures have been cast in this period. The moment a faculty starts a session, it
            appears here with its room, duration and outcome.
          </p>
        ) : (
          <div className="grid grid-cols-2 xl:grid-cols-4 gap-4">
            <div className="border border-[#E6E0EC] rounded-lg p-4 flex items-start gap-3">
              <Video className="w-5 h-5 text-[#500071] shrink-0 mt-0.5" />
              <div>
                <p className="text-2xl font-bold text-[#290044] font-display tabular-nums leading-none">
                  {castInRange.length}
                </p>
                <p className="text-xs text-[#645573] mt-1">lectures cast</p>
              </div>
            </div>
            <div className="border border-[#E6E0EC] rounded-lg p-4 flex items-start gap-3">
              <Clock className="w-5 h-5 text-[#500071] shrink-0 mt-0.5" />
              <div>
                <p className="text-2xl font-bold text-[#290044] font-display tabular-nums leading-none">
                  {fmtDuration(castStats.totalMin)}
                </p>
                <p className="text-xs text-[#645573] mt-1">teaching on screen</p>
              </div>
            </div>
            <div className="border border-[#E6E0EC] rounded-lg p-4 flex items-start gap-3">
              <Users className="w-5 h-5 text-[#500071] shrink-0 mt-0.5" />
              <div>
                <p className="text-2xl font-bold text-[#290044] font-display tabular-nums leading-none">
                  {castStats.faculty}
                </p>
                <p className="text-xs text-[#645573] mt-1">faculty teaching</p>
              </div>
            </div>
            <div className="border border-[#E6E0EC] rounded-lg p-4 flex items-start gap-3 min-w-0">
              <ScreenShare className="w-5 h-5 text-[#500071] shrink-0 mt-0.5" />
              <div className="min-w-0">
                <p className="text-sm font-bold text-[#290044] font-display leading-tight truncate">
                  {castStats.topRoom}
                </p>
                <p className="text-xs text-[#645573] mt-1">busiest room</p>
              </div>
            </div>
          </div>
        )}
      </section>

      {castInRange.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <section className="bg-white border border-[#E6E0EC] rounded-xl p-6 shadow-[0_1px_2px_rgba(41,0,68,0.04)]">
            <h3 className="type-card-title text-[#290044] mb-4">Most sessions by faculty</h3>
            <HorizontalBarChart items={castByFaculty} unit=" casts" />
          </section>
          <section className="bg-white border border-[#E6E0EC] rounded-xl p-6 shadow-[0_1px_2px_rgba(41,0,68,0.04)]">
            <h3 className="type-card-title text-[#290044] mb-4">Rooms that hosted lectures</h3>
            <HorizontalBarChart items={castByRoom} unit=" casts" />
          </section>
        </div>
      )}

      {/* Who taught in which classroom — the whole roster × whole classroom list, zeros included. */}
      {castMatrix.rows.length > 0 && (
        <section className="bg-white border border-[#E8E2EE] rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-[#E8E2EE] flex items-center justify-between gap-3 flex-wrap">
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-[#290044] font-display">
                Who taught where ({range.toUpperCase()})
              </h3>
              <p className="type-support text-[#645573] mt-0.5">
                Every faculty member and every filed classroom — empty cells mean no lecture was cast there.
              </p>
            </div>
            <button
              type="button"
              onClick={handleExportMatrixCSV}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E6E0EC] text-xs font-semibold text-[#290044] hover:border-[#8A2A78]/60 hover:bg-[#FAF8FC] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78]"
            >
              <Download className="w-3.5 h-3.5" /> Matrix CSV
            </button>
          </div>
          <div className="overflow-x-auto max-h-[420px] overflow-y-auto">
            <table className="w-full text-sm border-collapse">
              <thead className="sticky top-0 bg-[#FAF8FC] z-10">
                <tr className="text-left text-xs text-[#645573]">
                  <th className="px-4 py-2.5 font-semibold border-b border-[#E8E2EE] min-w-[180px]">Faculty</th>
                  {castMatrix.cols.map((c) => (
                    <th key={c} className="px-3 py-2.5 font-semibold border-b border-[#E8E2EE] whitespace-nowrap text-center">{c}</th>
                  ))}
                  <th className="px-3 py-2.5 font-semibold border-b border-[#E8E2EE] text-right whitespace-nowrap">Lectures</th>
                  <th className="px-3 py-2.5 font-semibold border-b border-[#E8E2EE] text-right whitespace-nowrap">Time</th>
                </tr>
              </thead>
              <tbody>
                {castMatrix.rows.map((r) => (
                  <tr key={r.key} className="odd:bg-white even:bg-[#FCFAFD] hover:bg-[#F6F0FA]">
                    <td className="px-4 py-2.5 font-semibold text-[#290044] whitespace-nowrap max-w-[240px] truncate" title={r.name}>
                      {r.name}
                    </td>
                    {castMatrix.cols.map((c) => {
                      const cell = r.row.get(c);
                      return (
                        <td key={c} className="px-3 py-2.5 text-center tabular-nums">
                          {cell ? (
                            <span title={`${cell.count} lecture${cell.count > 1 ? 's' : ''} · ${fmtDuration(cell.min)}`}>
                              <span className="font-semibold text-[#290044]">{cell.count}</span>
                              <span className="block text-[11px] text-[#645573]">{fmtDuration(cell.min)}</span>
                            </span>
                          ) : (
                            <span className="text-[#C7BBD2]">—</span>
                          )}
                        </td>
                      );
                    })}
                    <td className="px-3 py-2.5 text-right tabular-nums font-semibold text-[#290044]">{r.count}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-[#645573] whitespace-nowrap">{fmtDuration(r.min)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Tables Row: Lecture Cast History */}
      {castInRange.length > 0 && (
        <section className="bg-white border border-[#E8E2EE] rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-[#E8E2EE] flex items-center justify-between gap-3">
            <h3 className="text-sm font-bold text-[#290044] font-display">
              Lecture Cast History ({range.toUpperCase()})
            </h3>
            <button
              type="button"
              onClick={handleExportCastCSV}
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-[#500071] text-[#500071] bg-white text-[12px] font-semibold hover:bg-[#FAF8FC] whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              Cast CSV
            </button>
          </div>
          <div className="overflow-x-auto max-h-[420px] overflow-y-auto">
            <table className="w-full text-left border-collapse">
              <thead className="sticky top-0">
                <tr className="border-b border-[#E8E2EE] bg-[#FAF8FC] text-[11px] font-semibold text-[#645573]">
                  <th className="py-2.5 px-4">When</th>
                  <th className="py-2.5 px-4">Faculty</th>
                  <th className="py-2.5 px-4">Lecture</th>
                  <th className="py-2.5 px-4">Room</th>
                  <th className="py-2.5 px-4">Duration</th>
                  <th className="py-2.5 px-4 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F1ECF6] text-xs">
                {castInRange.slice(0, 50).map((s) => {
                  const badge =
                    s.status === 'Live' ? 'Online'
                    : s.status === 'Ended' ? 'Completed'
                    : s.status === 'Failed' ? 'Failed'
                    : 'Pending';
                  return (
                    <tr key={s.id}>
                      <td className="py-3 px-4 font-mono tabular-nums text-[#645573] whitespace-nowrap">
                        {s.startedAt.slice(0, 10)} {s.startedAt.slice(11, 16)}
                      </td>
                      <td className="py-3 px-4 font-medium text-[#290044]">{s.facultyName || '—'}</td>
                      <td className="py-3 px-4 text-[#290044]">
                        {s.subject || 'Ad-hoc cast'}
                        {s.classLabel && (
                          <span className="block text-[11px] text-[#645573]">{s.classLabel}</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-[#290044]">
                        {s.screenName || '—'}
                        <span className="block font-mono text-[11px] text-[#645573]">{s.screenId}</span>
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-[#290044]">
                        {fmtDuration(sessionMinutes(s))}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <StatusBadge status={badge} />
                        {s.endReason && (
                          <span className="block text-[10px] text-[#645573] mt-0.5">{s.endReason}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Charts Grid */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        <section className="xl:col-span-2 bg-white border border-[#E6E0EC] rounded-xl p-6 shadow-[0_1px_2px_rgba(41,0,68,0.04)]">
          <div className="mb-4 space-y-1">
            <h3 className="type-card-title text-[#290044]">
              Campaign activity and impressions ({range.toUpperCase()})
            </h3>
            <p className="type-support text-[#645573]">
              Total playback cycles recorded across active university Smart TVs.
            </p>
          </div>
          <CampaignPerformanceChart data={EMPTY_CAMPAIGN_PERFORMANCE_SERIES} />
        </section>

        <div className="space-y-6">
          <section className="bg-white border border-[#E6E0EC] rounded-xl p-6 shadow-[0_1px_2px_rgba(41,0,68,0.04)]">
            <h3 className="type-card-title text-[#290044] mb-4">
              Screen availability by building
            </h3>
            <HorizontalBarChart items={buildingBars} unit="%" />
          </section>

          <section className="bg-white border border-[#E6E0EC] rounded-xl p-6 shadow-[0_1px_2px_rgba(41,0,68,0.04)]">
            <h3 className="type-card-title text-[#290044] mb-4">
              Media library usage by category
            </h3>
            <HorizontalBarChart items={mediaUsageBars} unit=" assets" />
          </section>
        </div>
      </div>

      {/* Tables Row: Publishing History + Device Performance */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="bg-white border border-[#E8E2EE] rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-[#E8E2EE]">
            <h3 className="text-sm font-bold text-[#290044] font-display">
              Content Publishing History
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E8E2EE] bg-[#FAF8FC] text-[11px] font-semibold text-[#645573]">
                  <th className="py-2.5 px-4">Campaign</th>
                  <th className="py-2.5 px-4">Date</th>
                  <th className="py-2.5 px-4">Delivery</th>
                  <th className="py-2.5 px-4 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F1ECF6] text-xs">
                {publishJobs.map((job) => (
                  <tr key={job.id}>
                    <td className="py-3 px-4 font-medium text-[#290044]">{job.campaignName}</td>
                    <td className="py-3 px-4 font-mono tabular-nums text-[#645573] whitespace-nowrap">
                      {job.publicationDate}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-[#290044]">
                      {job.successCount}/{job.targetScreenIds.length}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <StatusBadge status={job.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="bg-white border border-[#E8E2EE] rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-[#E8E2EE]">
            <h3 className="text-sm font-bold text-[#290044] font-display">
              Device Performance & Cache Health
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E8E2EE] bg-[#FAF8FC] text-[11px] font-semibold text-[#645573]">
                  <th className="py-2.5 px-4">Screen ID</th>
                  <th className="py-2.5 px-4">Building</th>
                  <th className="py-2.5 px-4">Cache Used</th>
                  <th className="py-2.5 px-4 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F1ECF6] text-xs">
                {screens.slice(0, 6).map((scr) => (
                  <tr key={scr.id}>
                    <td className="py-3 px-4 font-mono font-semibold text-[#500071]">
                      {scr.id}
                    </td>
                    <td className="py-3 px-4 text-[#290044]">{scr.building}</td>
                    <td className="py-3 px-4 font-mono tabular-nums text-[#645573]">
                      {scr.storageUsedPct}%
                    </td>
                    <td className="py-3 px-4 text-right">
                      <StatusBadge status={scr.connectionStatus} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
};
