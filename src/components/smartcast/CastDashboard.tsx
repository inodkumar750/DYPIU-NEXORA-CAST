import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  MonitorCheck,
  MonitorOff,
  RefreshCw,
  ScreenShare,
  ToggleRight,
} from 'lucide-react';
import { CastOverview, getCastOverview, terminateCastSession } from '../../api/castingApi';
import { StatCard } from '../ui/StatCard';
import { ACTIVITY_LABEL, CastCard, CastPill, CastButton, EmptyNote, ErrorNote, shortTime } from './castUi';

interface Props {
  pushToast: (text: string, tone?: 'info' | 'success' | 'error') => void;
  onTab?: (tab: string) => void;
}

export const CastDashboard: React.FC<Props> = ({ pushToast, onTab }) => {
  const [data, setData] = useState<CastOverview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [ending, setEnding] = useState('');

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setBusy(true);
      try {
        setData(await getCastOverview());
        setError('');
      } catch (err: any) {
        setError(err?.message || 'Could not load the Smart Cast dashboard.');
      } finally {
        setBusy(false);
      }
    },
    []
  );

  useEffect(() => {
    load(true);
    const timer = setInterval(() => load(true), 20_000);
    return () => clearInterval(timer);
  }, [load]);

  const end = async (id: string) => {
    setEnding(id);
    try {
      await terminateCastSession(id);
      pushToast('Cast session terminated.', 'success');
      await load(true);
    } catch (err: any) {
      pushToast(err?.message || 'Could not terminate the session.', 'error');
    } finally {
      setEnding('');
    }
  };

  if (error && !data) return <ErrorNote>{error}</ErrorNote>;
  if (!data)
    return <p className="text-[13px] text-[#645573] py-8 text-center">Loading Smart Cast status…</p>;

  const s = data.stats;
  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <p className="type-support text-[#645573]">
          Live classroom casting status · server time {data.now.time} on {data.now.date}
        </p>
        <CastButton onClick={() => load()} busy={busy}>
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </CastButton>
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <StatCard label="Displays online" value={s.devicesOnline} description="Player connected." icon={MonitorCheck} tone="online" />
        <StatCard label="Displays offline" value={s.devicesOffline} description="No recent signal." icon={MonitorOff} tone="offline" />
        <StatCard label="Casting enabled" value={s.castingEnabled} description="Opt-in classroom displays." icon={ToggleRight} tone="cream" onClick={() => onTab?.('devices')} />
        <StatCard label="Live sessions" value={s.liveSessions} description="Presenting right now." icon={ScreenShare} tone="highlight" onClick={() => onTab?.('sessions')} />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
        <CastCard title="Active cast sessions" subtitle="Who is presenting, in which room, for how long.">
          {data.activeSessions.length === 0 ? (
            <EmptyNote>No lecture is casting right now.</EmptyNote>
          ) : (
            <ul className="divide-y divide-[#F0EBF4]">
              {data.activeSessions.map((x) => (
                <li key={x.id} className="py-3 first:pt-0 last:pb-0 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[14px] font-semibold text-[#290044] truncate">
                      {x.facultyName || 'Faculty'} — {x.subject || 'Lecture'}
                    </p>
                    <p className="text-[13px] text-[#645573] truncate">
                      {[x.classLabel, x.screenName, `${x.building}${x.floor ? ` · ${x.floor}` : ''}`]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                    <p className="text-[12px] text-[#8A7A98] mt-0.5">
                      started {shortTime(x.startedAt?.slice(11) || x.startedAt)}
                      {x.alive === false ? ' · no signal in the last 45 s' : ''}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <CastPill status={x.status} dot />
                    <CastButton tone="danger" busy={ending === x.id} onClick={() => end(x.id)}>
                      Terminate
                    </CastButton>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CastCard>

        <CastCard title="Receiving displays" subtitle="Only displays whose player reported WebRTC support are usable.">
          {data.devices.length === 0 ? (
            <EmptyNote>No displays registered yet — register them under Screen Management.</EmptyNote>
          ) : (
            <ul className="divide-y divide-[#F0EBF4] max-h-[290px] overflow-y-auto">
              {data.devices.map((d) => (
                <li key={d.id} className="py-2.5 first:pt-0 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[14px] font-semibold text-[#290044] truncate">{d.name}</p>
                    <p className="text-[12px] text-[#645573] truncate">
                      {[d.building, d.floor, d.location].filter(Boolean).join(' · ') || d.id} · seen {d.lastSeen}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-[12px] text-[#645573]">
                      {d.report?.webrtc ? 'WebRTC ok' : d.report ? 'no WebRTC' : 'not reported'}
                    </span>
                    <CastPill status={d.connectionStatus === 'Online' && d.wsConnected ? 'Live' : d.connectionStatus === 'Online' ? 'Waiting' : 'Offline'} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CastCard>

        <CastCard title="Today's lectures" subtitle="Materialised from the timetable for today.">
          {data.todayLectures.length === 0 ? (
            <EmptyNote>Nothing scheduled for today.</EmptyNote>
          ) : (
            <ul className="divide-y divide-[#F0EBF4] max-h-[290px] overflow-y-auto">
              {data.todayLectures.map((l) => (
                <li key={l.id} className="py-2.5 first:pt-0 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[14px] font-semibold text-[#290044] truncate">
                      {l.subject} {l.classLabel && <span className="font-normal text-[#645573]">({l.classLabel})</span>}
                    </p>
                    <p className="text-[12px] text-[#645573] truncate">
                      {/* roomName covers both kinds of classroom: a registered display or typed sheet text. */}
                      {shortTime(l.startTime)}–{shortTime(l.endTime)} · {l.roomName || 'no classroom named'} · {l.facultyName || '—'}
                      {!l.screenId && <span className="text-[#8A7A98]"> · no display</span>}
                    </p>
                  </div>
                  <CastPill status={l.status} />
                </li>
              ))}
            </ul>
          )}
        </CastCard>

        <CastCard title="Recent casting activity" subtitle="Every start, stop, override and timetable change.">
          {data.recentActivity.length === 0 ? (
            <EmptyNote>No casting activity recorded yet.</EmptyNote>
          ) : (
            <ul className="divide-y divide-[#F0EBF4] max-h-[290px] overflow-y-auto">
              {data.recentActivity.map((a, i) => (
                <li key={`${a.createdAt}-${i}`} className="py-2.5 first:pt-0">
                  <p className="text-[13px] font-semibold text-[#290044]">
                    {ACTIVITY_LABEL[a.action] || a.action}
                  </p>
                  <p className="text-[12px] text-[#645573] leading-snug">{a.detail}</p>
                  <p className="text-[12px] text-[#8A7A98] mt-0.5">
                    {a.actor} · {a.createdAt}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </CastCard>
      </div>

      <p className="flex items-center gap-2 text-[12px] text-[#645573]">
        <Activity className="w-3.5 h-3.5" />
        Sessions disappear here when the TV player stops reporting; check the display connection under
        Devices if a cast looks stuck.
      </p>
    </div>
  );
};
