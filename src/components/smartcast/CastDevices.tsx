import React, { useCallback, useEffect, useState } from 'react';
import { MonitorUp, RefreshCw, Wifi, WifiOff } from 'lucide-react';
import {
  CastDevice,
  DeviceTestResult,
  getAutoOpenTv,
  getCastDevices,
  setCastingEnabled,
  setAutoOpenTv,
  testCastDevice,
} from '../../api/castingApi';
import { CastCard, CastButton, EmptyNote, ErrorNote } from './castUi';

interface Props {
  pushToast: (text: string, tone?: 'info' | 'success' | 'error') => void;
}

const verdictTone = (v: string) =>
  /can receive|ready/i.test(v) ? 'text-emerald-700' : /cannot|not|unavailable|no /i.test(v) ? 'text-rose-700' : 'text-[#645573]';

export const CastDevices: React.FC<Props> = ({ pushToast }) => {
  const [devices, setDevices] = useState<CastDevice[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [toggling, setToggling] = useState('');
  const [testing, setTesting] = useState('');
  const [results, setResults] = useState<Record<string, DeviceTestResult>>({});
  // Classroom auto-open is one campus-wide choice, kept in the university settings on the server.
  const [autoOpen, setAutoOpen] = useState(false);
  const [autoBusy, setAutoBusy] = useState(false);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setBusy(true);
    try {
      setDevices(await getCastDevices());
      setError('');
    } catch (err: any) {
      setError(err?.message || 'Could not load classroom displays.');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    load(true);
    // The setting belongs to the campus, not to one display, so it is read once with the list.
    getAutoOpenTv().then(setAutoOpen).catch(() => undefined);
  }, [load]);

  const toggleAutoOpen = async () => {
    setAutoBusy(true);
    try {
      const r = await setAutoOpenTv(!autoOpen);
      setAutoOpen(r.castAutoOpenTv);
      pushToast(r.castAutoOpenTv ? 'Classroom displays will open themselves at class start.' : 'Classroom displays keep the corner reminder only.', 'success');
    } catch (err: any) {
      pushToast(err?.message || 'Could not change the auto-open setting.', 'error');
    } finally {
      setAutoBusy(false);
    }
  };

  const toggle = async (d: CastDevice) => {
    setToggling(d.id);
    try {
      const r = await setCastingEnabled(d.id, !d.castingEnabled);
      setDevices((list) => (list || []).map((x) => (x.id === d.id ? { ...x, castingEnabled: r.castingEnabled } : x)));
      pushToast(`${d.name}: casting ${r.castingEnabled ? 'enabled' : 'disabled'}.`, 'success');
    } catch (err: any) {
      pushToast(err?.message || 'Could not change casting for this display.', 'error');
    } finally {
      setToggling('');
    }
  };

  const test = async (d: CastDevice) => {
    setTesting(d.id);
    try {
      const result = await testCastDevice(d.id);
      setResults((r) => ({ ...r, [d.id]: result }));
    } catch (err: any) {
      pushToast(err?.message || 'Connectivity test failed.', 'error');
    } finally {
      setTesting('');
    }
  };

  if (!devices)
    return <p className="text-[13px] text-[#645573] py-8 text-center">Loading classroom displays…</p>;

  return (
    <CastCard
      title="Classroom device management"
      subtitle="Uses the screens registered under Screen Management. Casting stays off until you switch it on for a display. To cast by classroom number, file each display under a classroom — in Register/Edit Screen's Classroom
      field, or on the Classrooms tab."
      action={
        <CastButton onClick={() => load()} busy={busy}>
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </CastButton>
      }
    >
      {error && <div className="mb-4"><ErrorNote>{error}</ErrorNote></div>}
      {devices.length === 0 ? (
        <EmptyNote>No displays registered yet — add them under Screen Management first.</EmptyNote>
      ) : (
        <div className="overflow-x-auto -mx-1">
          <table className="w-full text-left border-collapse min-w-[960px]">
            <thead>
              <tr className="text-[12px] uppercase tracking-wide text-[#645573] border-b border-[#E6E0EC]">
                <th className="py-2 pr-3 font-semibold">Display</th>
                <th className="py-2 pr-3 font-semibold">Room</th>
                <th className="py-2 pr-3 font-semibold">Classroom group</th>
                <th className="py-2 pr-3 font-semibold">Player</th>
                <th className="py-2 pr-3 font-semibold">Reception</th>
                <th className="py-2 pr-3 font-semibold">Casting</th>
                <th className="py-2 font-semibold">Actions</th>
              </tr>
            </thead>
            <tbody>
              {devices.map((d) => {
                const r = results[d.id];
                const reach = d.connectionStatus === 'Online' && d.wsConnected;
                return (
                  <tr key={d.id} className="border-b border-[#F0EBF4] align-top hover:bg-[#FAF8FC]">
                    <td className="py-3 pr-3">
                      <p className="text-[14px] font-semibold text-[#290044]">{d.name}</p>
                      <p className="text-[12px] text-[#645573]">{d.id}</p>
                    </td>
                    <td className="py-3 pr-3 text-[13px] text-[#645573]">
                      {[d.building, d.floor, d.location].filter(Boolean).join(' · ') || '—'}
                    </td>
                    {/* One classroom number can hold several displays (a projector plus two TVs). A display
                        that belongs to one is what makes "cast to the classroom number" reach it. */}
                    <td className="py-3 pr-3 text-[13px]">
                      {d.classroom ? (
                        <span className="inline-flex px-2 py-0.5 rounded-full bg-[#F0E6F5] text-[#500071] text-[12px] font-semibold">
                          {d.classroom}
                        </span>
                      ) : (
                        <span className="text-[12px] text-[#8A7A98]">not grouped</span>
                      )}
                    </td>
                    <td className="py-3 pr-3">
                      <span className={`inline-flex items-center gap-1.5 text-[13px] ${reach ? 'text-emerald-700' : 'text-[#645573]'}`}>
                        {reach ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
                        {d.connectionStatus}
                      </span>
                      <p className="text-[12px] text-[#8A7A98]">seen {d.lastSeen} · {d.deviceType}</p>
                    </td>
                    <td className="py-3 pr-3">
                      <span className="text-[13px] text-[#290044]">
                        {d.report?.webrtc
                          ? 'WebRTC reported'
                          : d.report
                            ? 'WebRTC not supported'
                            : 'Never reported'}
                      </span>
                      <p className="text-[12px] text-[#8A7A98]">
                        {d.report ? `${d.report.receiver} · ${d.report.at}` : 'open the TV player once to register'}
                      </p>
                    </td>
                    <td className="py-3 pr-3">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={d.castingEnabled}
                        aria-label={`Casting for ${d.name}`}
                        onClick={() => toggle(d)}
                        disabled={Boolean(toggling)}
                        className={`px-2.5 py-1 rounded-full border text-[12px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78] disabled:opacity-60 ${
                          d.castingEnabled
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                            : 'bg-[#F4F1F6] text-[#645573] border-[#E0D8E6]'
                        }`}
                      >
                        {toggling === d.id ? 'Saving…' : d.castingEnabled ? 'On' : 'Off'}
                      </button>
                    </td>
                    <td className="py-3">
                      <CastButton onClick={() => test(d)} busy={testing === d.id}>
                        Test connectivity
                      </CastButton>
                      {r && (
                        <div className="mt-2 space-y-0.5">
                          <p className={`text-[12px] font-semibold leading-snug ${verdictTone(r.verdict)}`}>{r.verdict}</p>
                          <p className="text-[12px] text-[#645573] leading-snug">
                            HTTP {r.httpOnline ? 'ok' : 'no'} · signaling {r.signalingConnected ? 'ok' : 'no'} ·{' '}
                            {r.webrtcCapable === null ? 'no capability report' : r.webrtcCapable ? 'WebRTC ok' : 'no WebRTC'} ·{' '}
                            casting {r.castingEnabled ? 'on' : 'off'}
                          </p>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {/* Campus-wide choice, so it sits under the list rather than on a single row. */}
      <div className="mt-5 rounded-xl border border-[#E6E0EC] bg-[#FAF8FC] px-4 py-3.5 flex flex-wrap items-start gap-4">
        <span className="mt-0.5 w-9 h-9 shrink-0 rounded-lg bg-[#F0E6F5] text-[#500071] flex items-center justify-center">
          <MonitorUp className="w-[18px] h-[18px]" />
        </span>
        <div className="flex-1 min-w-[240px]">
          <p className="text-[14px] font-semibold text-[#290044]">Open the classroom screen by itself</p>
          <p className="mt-1 text-[12.5px] leading-snug text-[#645573]">
            When a class is due to start, the display in that classroom opens full-screen on its own and shows
            the faculty's name and the subject, instead of a small reminder in the corner.
          </p>
          <p className="mt-1.5 text-[12px] leading-snug text-[#8A7A98]">
            What it cannot do is press the share button for you: a browser only lets a person pick which screen
            to send, so the faculty still taps START CASTING on their own laptop. Until then the classroom shows
            the class name and "waiting for …".
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={autoOpen}
          aria-label="Open the classroom screen by itself at class start"
          onClick={toggleAutoOpen}
          disabled={autoBusy}
          className={`px-3 py-1.5 rounded-full border text-[12.5px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78] disabled:opacity-60 ${
            autoOpen
              ? 'bg-[#500071] text-white border-[#500071]'
              : 'bg-white text-[#645573] border-[#E0D8E6] hover:border-[#C9B8D4]'
          }`}
        >
          {autoBusy ? 'Saving…' : autoOpen ? 'On — screen opens itself' : 'Off — corner reminder only'}
        </button>
      </div>

      <p className="mt-4 text-[12px] leading-snug text-[#645573]">
        "Never reported" means the TV player has not opened on that display since Smart Cast was added — the
        server has no evidence it can receive a WebRTC stream, so a cast to it is refused rather than guessed at.
      </p>
    </CastCard>
  );
};
