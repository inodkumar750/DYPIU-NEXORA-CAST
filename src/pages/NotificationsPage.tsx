import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, Building2, ImagePlus, MonitorPlay, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { CastClassroom, getClassrooms } from '../api/castingApi';
import {
  createNoticeApi,
  deleteNoticeApi,
  getNotices,
  getSettings,
  NoticeLevel,
  saveSettingsApi,
  TvNotice,
  updateNoticeApi,
} from '../api/signageApi';

interface NotificationsPageProps {
  pushToast: (text: string, tone?: 'info' | 'success' | 'error') => void;
}

const LEVELS: { id: NoticeLevel; label: string; hint: string; chip: string }[] = [
  { id: 'info', label: 'Info', hint: 'Normal campus news', chip: 'bg-blue-50 text-blue-700' },
  { id: 'important', label: 'Important', hint: 'Highlighted in gold', chip: 'bg-amber-50 text-amber-700' },
  { id: 'urgent', label: 'Urgent', hint: 'Red, shown first', chip: 'bg-red-50 text-red-700' },
];

/** ISO (UTC) -> value for <input type="datetime-local"> in the viewer's own time zone. */
function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromLocalInput(value: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function whenText(n: TvNotice): { label: string; live: boolean } {
  const now = Date.now();
  const start = n.startsAt ? new Date(n.startsAt).getTime() : null;
  const end = n.endsAt ? new Date(n.endsAt).getTime() : null;
  if (!n.isActive) return { label: 'Switched off', live: false };
  if (start && start > now) return { label: `Starts ${new Date(start).toLocaleString()}`, live: false };
  if (end && end < now) return { label: 'Expired', live: false };
  return { label: end ? `On TVs until ${new Date(end).toLocaleString()}` : 'On TVs now', live: true };
}

interface FormState {
  id: string | null;
  message: string;
  level: NoticeLevel;
  startsAt: string;
  endsAt: string;
  /** Classroom ids this notice is aimed at; empty = all classrooms. */
  rooms: string[];
}

const EMPTY: FormState = { id: null, message: '', level: 'info', startsAt: '', endsAt: '', rooms: [] };

export const NotificationsPage: React.FC<NotificationsPageProps> = ({ pushToast }) => {
  const [items, setItems] = useState<TvNotice[]>([]);
  const [form, setForm] = useState<FormState>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  // The Smart Cast classroom list, so a notice can be aimed at particular rooms.
  const [classrooms, setClassrooms] = useState<CastClassroom[]>([]);
  const [roomMode, setRoomMode] = useState<'all' | 'rooms'>('all');

  useEffect(() => {
    getClassrooms()
      .then((list) => setClassrooms([...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))))
      .catch(() => {
        /* the global handler already reports connectivity / auth problems */
      });
  }, []);

  const roomName = useCallback(
    (id: string) => classrooms.find((c) => c.id === id)?.name || id,
    [classrooms]
  );

  const roomsLabel = useCallback(
    (rooms: string[]) => {
      if (!rooms?.length) return 'All classrooms';
      const names = rooms.map(roomName);
      return names.length <= 2 ? names.join(', ') : `${names.slice(0, 2).join(', ')} +${names.length - 2} more`;
    },
    [roomName]
  );

  const refresh = useCallback(async () => {
    try {
      setItems(await getNotices());
    } catch {
      /* the global handler already reports connectivity / auth problems */
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const save = async () => {
    const message = form.message.trim();
    if (!message) {
      pushToast('Type the notification text first.', 'error');
      return;
    }
    if (roomMode === 'rooms' && form.rooms.length === 0) {
      pushToast('Tick at least one classroom, or choose “All classrooms”.', 'error');
      return;
    }
    const targetRooms = roomMode === 'rooms' ? form.rooms : [];
    setBusy(true);
    try {
      const existing = form.id ? items.find((i) => i.id === form.id) : null;
      const body = {
        message,
        level: form.level,
        isActive: existing ? existing.isActive : true,
        startsAt: fromLocalInput(form.startsAt),
        endsAt: fromLocalInput(form.endsAt),
        rooms: targetRooms,
      };
      if (form.id) await updateNoticeApi(form.id, body);
      else await createNoticeApi(body);
      pushToast(
        form.id
          ? 'Notification updated.'
          : targetRooms.length
            ? `Notification pushed to ${targetRooms.length} classroom${targetRooms.length > 1 ? 's' : ''}. It appears within a minute.`
            : 'Notification pushed to all classrooms. It appears within a minute.',
        'success'
      );
      setForm(EMPTY);
      setRoomMode('all');
      await refresh();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not save the notification.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const toggleActive = async (n: TvNotice) => {
    try {
      await updateNoticeApi(n.id, { message: n.message, level: n.level, isActive: !n.isActive, startsAt: n.startsAt, endsAt: n.endsAt, rooms: n.rooms || [] });
      await refresh();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not change the notification.', 'error');
    }
  };

  const remove = async (n: TvNotice) => {
    if (!window.confirm('Delete this notification? It will disappear from the TVs.')) return;
    try {
      await deleteNoticeApi(n.id);
      if (form.id === n.id) setForm(EMPTY);
      await refresh();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not delete the notification.', 'error');
    }
  };

  const edit = (n: TvNotice) => {
    setForm({ id: n.id, message: n.message, level: n.level, startsAt: toLocalInput(n.startsAt), endsAt: toLocalInput(n.endsAt), rooms: n.rooms || [] });
    setRoomMode(n.rooms?.length ? 'rooms' : 'all');
  };

  const liveCount = items.filter((n) => whenText(n).live).length;

  /* ── TV Bar Notification Setting (bottom bar on every TV) ── */
  const [tvBar, setTvBar] = useState({ text: '', bold: false, showTime: true, logoDataUrl: '' });
  const [tvBusy, setTvBusy] = useState(false);
  const [logoBusy, setLogoBusy] = useState(false);
  const logoInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let alive = true;
    getSettings()
      .then((s) => {
        if (!alive) return;
        const t = s?.tvBar || {};
        setTvBar({ text: t.text || '', bold: !!t.bold, showTime: t.showTime !== false, logoDataUrl: t.logoDataUrl || '' });
      })
      .catch(() => {
        /* the global handler already reports connectivity / auth problems */
      });
    return () => {
      alive = false;
    };
  }, []);

  /** Resize + compress the logo so the settings JSON stays under the server's 50 KB limit. */
  const downscaleLogo = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        for (const w of [320, 240, 160]) {
          const scale = Math.min(1, w / Math.max(1, img.naturalWidth));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
          canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
          const ctx = canvas.getContext('2d');
          if (!ctx) break;
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          let data = canvas.toDataURL('image/webp', 0.88);
          if (!data.startsWith('data:image/webp')) data = canvas.toDataURL('image/jpeg', 0.88);
          if (data.length < 38000) return resolve(data);
        }
        reject(new Error('That image stays too big even after shrinking. Try a simpler or smaller logo.'));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Could not read that image file.'));
      };
      img.src = url;
    });

  const onLogoFile = async (file: File | undefined) => {
    if (!file) return;
    setLogoBusy(true);
    try {
      const dataUrl = await downscaleLogo(file);
      setTvBar((t) => ({ ...t, logoDataUrl: dataUrl }));
      pushToast('Logo ready. Press Save to send it to the TVs.', 'info');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not use that logo.', 'error');
    } finally {
      setLogoBusy(false);
      if (logoInputRef.current) logoInputRef.current.value = '';
    }
  };

  const saveTvBar = async () => {
    setTvBusy(true);
    try {
      // The server replaces the whole settings blob, so refuse to save when we could not read the current one.
      const fresh = await getSettings();
      if (!fresh) throw new Error('Could not load the current settings. Nothing was changed — try again.');
      await saveSettingsApi({
        ...fresh,
        tvBar: {
          text: tvBar.text.trim(),
          bold: tvBar.bold,
          showTime: tvBar.showTime,
          logoDataUrl: tvBar.logoDataUrl || undefined,
        },
      });
      pushToast('TV bar settings saved. The TVs update within a minute.', 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not save the TV bar settings.', 'error');
    } finally {
      setTvBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-[#290044] flex items-center gap-2">
            <Bell className="w-6 h-6 text-[#8A2A78]" /> Notifications
          </h1>
          <p className="text-sm text-[#645573] mt-1">
            What is going on in campus. Notifications scroll as a tape along the bottom of every TV — campus-wide,
            or aimed at the classrooms you tick.
          </p>
        </div>
        <div className="flex items-center gap-3 text-sm text-[#645573]">
          <span>
            <span className="font-semibold text-emerald-600">{liveCount}</span> showing on TVs
          </span>
          <button
            type="button"
            onClick={refresh}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E8E2EE] bg-white text-xs font-medium hover:border-[#8A2A78]/50"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>
      </div>

      <section className="bg-white border border-[#E8E2EE] rounded-xl p-4 space-y-4">
        <div>
          <h2 className="text-sm font-bold text-[#290044] flex items-center gap-2">
            <MonitorPlay className="w-4 h-4 text-[#8A2A78]" /> TV Bar Notification Setting
          </h2>
          <p className="text-[11px] text-[#645573] mt-0.5">
            Controls the white bar at the bottom of every TV: the scrolling text, its weight, the logo and the clock.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <label className="block space-y-1 lg:col-span-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-[#645573]">Bar text</span>
            <input
              type="text"
              value={tvBar.text}
              onChange={(e) => setTvBar({ ...tvBar, text: e.target.value })}
              maxLength={200}
              placeholder="Leave empty to show the automatic playlist / slide text"
              className="w-full px-3 py-2 text-sm bg-[#FAF8FC] border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78]"
            />
            <span className="block text-[10px] text-[#645573]">
              {tvBar.text.trim() ? 'This text scrolls on all TVs.' : 'Empty = the TVs keep showing the current playlist and slide text.'}
            </span>
          </label>

          <div className="flex flex-wrap items-center gap-5 lg:justify-end">
            <label className="flex items-center gap-2 text-xs font-medium text-[#290044] cursor-pointer" title="Scroll the bar text in bold">
              <input
                type="checkbox"
                checked={tvBar.bold}
                onChange={(e) => setTvBar({ ...tvBar, bold: e.target.checked })}
                className="accent-[#500071] w-4 h-4"
              />
              <span className="font-bold">Bold text</span>
            </label>
            <label className="flex items-center gap-2 text-xs font-medium text-[#290044] cursor-pointer" title="Show or hide the clock on the bar">
              <input
                type="checkbox"
                checked={tvBar.showTime}
                onChange={(e) => setTvBar({ ...tvBar, showTime: e.target.checked })}
                className="accent-[#500071] w-4 h-4"
              />
              Show time
            </label>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-1 border-t border-[#F1ECF6]">
          <div className="w-24 h-12 rounded-lg border border-[#E8E2EE] bg-white flex items-center justify-center overflow-hidden shrink-0">
            {tvBar.logoDataUrl ? (
              <img src={tvBar.logoDataUrl} alt="TV bar logo preview" className="max-h-11 max-w-[88px] object-contain" />
            ) : (
              <img src="/dypiu-logo-full.png" alt="Default university logo" className="max-h-11 max-w-[88px] object-contain" />
            )}
          </div>
          <div className="flex flex-col gap-1.5 min-w-0">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-[#645573]">Bar logo</span>
            <div className="flex flex-wrap items-center gap-2">
              <input ref={logoInputRef} type="file" accept="image/*" onChange={(e) => onLogoFile(e.target.files?.[0])} className="text-xs text-[#645573] max-w-[220px]" disabled={logoBusy} />
              <button
                type="button"
                onClick={() => setTvBar({ ...tvBar, logoDataUrl: '' })}
                disabled={logoBusy || !tvBar.logoDataUrl}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E8E2EE] bg-white text-xs font-medium text-[#645573] hover:border-[#8A2A78]/50 disabled:opacity-50"
                title="Go back to the built-in university logo"
              >
                <ImagePlus className="w-3.5 h-3.5" /> Use default logo
              </button>
            </div>
            <span className="text-[10px] text-[#645573]">Any image works — it is shrunk automatically so every TV loads it fast.</span>
          </div>
          <button
            type="button"
            disabled={tvBusy || logoBusy}
            onClick={saveTvBar}
            className="ml-auto inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg bg-[#500071] text-white text-sm font-semibold hover:bg-[#8A2A78] disabled:opacity-60"
          >
            <Plus className="w-4 h-4" /> {tvBusy ? 'Saving…' : 'Save TV bar settings'}
          </button>
        </div>
      </section>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        <section className="bg-white border border-[#E8E2EE] rounded-xl p-4 space-y-4 xl:order-2">
          <h2 className="text-sm font-bold text-[#290044]">{form.id ? 'Edit notification' : 'New notification'}</h2>
          <label className="block space-y-1">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-[#645573]">Text</span>
            <textarea
              value={form.message}
              onChange={(e) => setForm({ ...form, message: e.target.value })}
              maxLength={500}
              rows={3}
              placeholder="e.g. Hackathon finals today at 4 PM in the Auditorium"
              className="w-full px-3 py-2 text-sm bg-[#FAF8FC] border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78]"
            />
            <span className="block text-right text-[10px] text-[#645573]">{form.message.length}/500</span>
          </label>

          <div className="space-y-1">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-[#645573]">Level</span>
            <div className="grid grid-cols-3 gap-1.5">
              {LEVELS.map((l) => (
                <button
                  key={l.id}
                  type="button"
                  onClick={() => setForm({ ...form, level: l.id })}
                  title={l.hint}
                  className={`px-2 py-2 rounded-lg text-xs font-semibold border transition-colors ${
                    form.level === l.id ? 'bg-[#EEE3B0] border-[#EEE3B0] text-[#290044]' : 'bg-white border-[#E8E2EE] text-[#645573] hover:border-[#8A2A78]/50'
                  }`}
                >
                  {l.label}
                </button>
              ))}
            </div>
            <span className="block text-[11px] text-[#645573]">{LEVELS.find((l) => l.id === form.level)?.hint}</span>
          </div>

          <div className="space-y-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-[#645573]">Show on</span>
            <div className="grid grid-cols-2 gap-1.5">
              {[
                { all: true, label: 'All classrooms', hint: 'Every TV in campus' },
                { all: false, label: 'Only these classrooms', hint: 'Pick the room numbers' },
              ].map((o) => (
                <button
                  key={String(o.all)}
                  type="button"
                  title={o.hint}
                  onClick={() => setRoomMode(o.all ? 'all' : 'rooms')}
                  className={`px-2 py-2 rounded-lg text-xs font-semibold border transition-colors ${
                    (o.all ? roomMode === 'all' : roomMode === 'rooms')
                      ? 'bg-[#EEE3B0] border-[#EEE3B0] text-[#290044]'
                      : 'bg-white border-[#E8E2EE] text-[#645573] hover:border-[#8A2A78]/50'
                  }`}
                >
                  {o.label}
                </button>
              ))}
            </div>
            <div
              className={`rounded-lg border border-[#E8E2EE] bg-[#FAF8FC] p-2 max-h-44 overflow-y-auto ${
                roomMode === 'all' ? 'opacity-50 pointer-events-none' : ''
              }`}
            >
                {classrooms.length === 0 ? (
                  <p className="text-[11px] text-[#645573] p-1">
                    No classrooms in the list yet. Add them under Smart Cast → Timetable → Classrooms first.
                  </p>
                ) : (
                  <div className="grid grid-cols-2 gap-x-2 gap-y-0.5">
                    {classrooms.map((c) => (
                      <label
                        key={c.id}
                        className="flex items-center gap-1.5 px-1.5 py-1 rounded-md text-xs text-[#290044] cursor-pointer hover:bg-white"
                        title={c.screenId ? `${c.name} · display ${c.screenId}` : `${c.name} · no display linked yet`}
                      >
                        <input
                          type="checkbox"
                          checked={form.rooms.includes(c.id)}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              rooms: e.target.checked ? [...form.rooms, c.id] : form.rooms.filter((r) => r !== c.id),
                            })
                          }
                          className="accent-[#500071]"
                        />
                        <span className="truncate">{c.name}</span>
                        {!c.screenCount && <span className="text-[10px] text-[#645573] shrink-0">(no TV)</span>}
                      </label>
                    ))}
                  </div>
                )}
            </div>
            <span className="block text-[11px] text-[#645573]">
              {roomMode === 'rooms'
                ? form.rooms.length
                  ? `Scrolls only on the ${form.rooms.length} ticked classroom${form.rooms.length > 1 ? 's’ TVs' : '’s TV'}.`
                  : 'Tick the classrooms this notice should scroll on.'
                : 'Scrolls on every TV in campus.'}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-1 gap-3">
            <label className="block space-y-1">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-[#645573]">Show from (optional)</span>
              <input
                type="datetime-local"
                value={form.startsAt}
                onChange={(e) => setForm({ ...form, startsAt: e.target.value })}
                className="w-full px-3 py-2 text-xs bg-[#FAF8FC] border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78]"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-[#645573]">Remove automatically at (optional)</span>
              <input
                type="datetime-local"
                value={form.endsAt}
                onChange={(e) => setForm({ ...form, endsAt: e.target.value })}
                className="w-full px-3 py-2 text-xs bg-[#FAF8FC] border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78]"
              />
            </label>
          </div>

          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={save}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg bg-[#500071] text-white text-sm font-semibold hover:bg-[#8A2A78] disabled:opacity-60"
            >
              <Plus className="w-4 h-4" /> {form.id ? 'Save changes' : 'Push to TVs'}
            </button>
            {form.id && (
              <button
                type="button"
                onClick={() => setForm(EMPTY)}
                className="px-4 py-2.5 rounded-lg border border-[#E8E2EE] text-sm text-[#645573] hover:bg-[#FAF8FC]"
              >
                Cancel
              </button>
            )}
          </div>
        </section>

        <section className="xl:col-span-2 xl:order-1 bg-white border border-[#E8E2EE] rounded-xl overflow-hidden">
          <div className="divide-y divide-[#F1ECF6]">
            {loaded && items.length === 0 && (
              <div className="p-10 text-center text-sm text-[#645573]">No notifications yet. Write one on the right and push it to the TVs.</div>
            )}
            {items.map((n) => {
              const when = whenText(n);
              const level = LEVELS.find((l) => l.id === n.level) || LEVELS[0];
              return (
                <div key={n.id} className="flex items-start gap-3 p-4">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm text-[#290044] break-words">{n.message}</p>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-[#645573]">
                      <span className={`px-2 py-0.5 rounded-full font-semibold ${level.chip}`}>{level.label}</span>
                      <span className={when.live ? 'text-emerald-600 font-semibold' : ''}>{when.label}</span>
                      {n.rooms?.length > 0 && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#EEE3B0]/60 text-[#290044] font-medium" title="Classroom-only notice">
                          <Building2 className="w-3 h-3" /> {roomsLabel(n.rooms)}
                        </span>
                      )}
                      {n.createdBy && <span>· by {n.createdBy}</span>}
                    </div>
                  </div>
                  <label className="flex items-center gap-1.5 text-[11px] text-[#645573] cursor-pointer shrink-0" title="Show on the TVs">
                    <input type="checkbox" checked={n.isActive} onChange={() => toggleActive(n)} className="accent-[#500071]" />
                    On
                  </label>
                  <button type="button" onClick={() => edit(n)} className="p-2 rounded-lg text-[#645573] hover:bg-[#FAF8FC]" title="Edit">
                    <Pencil className="w-4 h-4" />
                  </button>
                  <button type="button" onClick={() => remove(n)} className="p-2 rounded-lg text-red-600 hover:bg-red-50" title="Delete">
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
};
