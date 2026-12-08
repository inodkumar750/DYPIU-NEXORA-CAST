import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Building2, FileUp, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import {
  CastClassroom,
  CastDevice,
  FacultyProfile,
  TimetableEntry,
  addClassroom,
  createTimetableEntry,
  cancelTimetableEntry,
  getCastDevices,
  getFacultyProfiles,
  getClassrooms,
  getTimetable,
  removeClassroom,
  substituteTimetableEntry,
  updateClassroom,
  updateTimetableEntry,
} from '../../api/castingApi';
import { Modal } from '../ui/Modal';
import { CastCard, CastButton, EmptyNote, ErrorNote, Field, inputClass, DAYS, dayName } from './castUi';
import { CastImport } from './CastImport';

interface Props {
  pushToast: (text: string, tone?: 'info' | 'success' | 'error') => void;
}

interface Draft {
  id: string;
  facultyUserId: string;
  /* Typed classroom (what is written on the door) and an optional linked display: a slot is complete
     with either, so a classroom you have not registered as a display yet can still be planned. */
  roomLabel: string;
  screenId: string;
  department: string;
  subject: string;
  classLabel: string;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  notes: string;
}

/** Where a classroom in the list came from, in words an admin can trust. */
const ROOM_SOURCE: Record<string, string> = {
  manual: 'typed by you',
  sheet: 'from a timetable sheet',
  slot: 'saved with a slot',
};

const roomKey = (v: string) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const blank = (): Draft => ({
  id: '',
  facultyUserId: '',
  roomLabel: '',
  screenId: '',
  department: '',
  subject: '',
  classLabel: '',
  dayOfWeek: 1,
  startTime: '09:00',
  endTime: '10:00',
  notes: '',
});

export const CastTimetable: React.FC<Props> = ({ pushToast }) => {
  const [entries, setEntries] = useState<TimetableEntry[] | null>(null);
  const [faculty, setFaculty] = useState<FacultyProfile[]>([]);
  const [displays, setDisplays] = useState<CastDevice[]>([]);
  /* The classroom list the admin builds by typing (plus what sheets and saved slots brought in).
     Deliberately not the registered-display list: a classroom exists whether or not a TV is in it. */
  const [classrooms, setClassrooms] = useState<CastClassroom[]>([]);
  const [manageRooms, setManageRooms] = useState(false);
  const [view, setView] = useState<'weekly' | 'day' | 'faculty'>('weekly');
  const [day, setDay] = useState(new Date().getDay());
  const [fFilter, setFFilter] = useState('');
  const [cFilter, setCFilter] = useState('');
  const [newRoom, setNewRoom] = useState('');
  const [roomBusy, setRoomBusy] = useState(false);
  // Classroom names being retyped in the manager: id -> what is in the box right now.
  const [roomEdits, setRoomEdits] = useState<Record<string, string>>({});
  // Which room's display was already pulled in for the slot being edited, so it happens once.
  const linkedFor = useRef('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [clash, setClash] = useState('');
  const [draft, setDraft] = useState<Draft>(blank());
  const [substFor, setSubstFor] = useState<TimetableEntry | null>(null);
  const [substWith, setSubstWith] = useState('');
  // Bulk sheet import sits beside the manual form; the manual form below is untouched.
  const [importOpen, setImportOpen] = useState(false);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setBusy(true);
    try {
      const [t, f, d, rooms] = await Promise.all([
        getTimetable({ day: view === 'day' ? day : undefined, facultyUserId: fFilter || undefined, classroomId: cFilter || undefined }),
        getFacultyProfiles(),
        getCastDevices(),
        getClassrooms(),
      ]);
      setEntries(t);
      setFaculty(f);
      setDisplays(d);
      setClassrooms(rooms);
      setError('');
    } catch (err: any) {
      setError(err?.message || 'Could not load the timetable. Publish a timetable entry to get started.');
    } finally {
      setBusy(false);
    }
  }, [view, day, fFilter, cFilter]);

  useEffect(() => {
    load(true);
  }, [load]);

  const byDay = useMemo(() => {
    const map: Record<number, TimetableEntry[]> = {};
    for (const e of entries || []) (map[e.dayOfWeek] = map[e.dayOfWeek] || []).push(e);
    for (const k of Object.keys(map)) map[Number(k)].sort((a, b) => a.startTime.localeCompare(b.startTime));
    return map;
  }, [entries]);

  const startEdit = (e?: TimetableEntry) => {
    setClash('');
    linkedFor.current = '';
    setDraft(
      e
        ? {
            id: e.id,
            facultyUserId: e.facultyUserId,
            roomLabel: e.roomLabel || '',
            screenId: e.screenId || '',
            department: e.department || '',
            subject: e.subject || '',
            classLabel: e.classLabel || '',
            dayOfWeek: e.dayOfWeek,
            startTime: (e.startTime || '').slice(0, 5),
            endTime: (e.endTime || '').slice(0, 5),
            notes: e.notes || '',
          }
        : blank()
    );
    setOpen(true);
  };

  const save = async (force = false) => {
    if (!draft.facultyUserId) {
      pushToast('Pick the faculty for this slot.', 'error');
      return;
    }
    setSaving(true);
    setClash('');
    const body = {
      facultyUserId: draft.facultyUserId,
      roomLabel: draft.roomLabel.trim(),
      screenId: draft.screenId,
      department: draft.department.trim(),
      subject: draft.subject.trim(),
      classLabel: draft.classLabel.trim(),
      dayOfWeek: Number(draft.dayOfWeek),
      startTime: draft.startTime,
      endTime: draft.endTime,
      notes: draft.notes.trim(),
      force,
    };
    try {
      if (draft.id) await updateTimetableEntry(draft.id, body);
      else await createTimetableEntry(body);
      pushToast(draft.id ? 'Timetable entry updated.' : 'Timetable entry added.', 'success');
      setOpen(false);
      await load(true);
    } catch (err: any) {
      if (err?.status === 409 && !force) {
        setClash(err.message || 'That slot clashes with another lecture.');
      } else {
        pushToast(err?.message || 'Could not save the timetable entry.', 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      pushToast(ok, 'success');
      setOpen(false);
      setSubstFor(null);
      await load(true);
    } catch (err: any) {
      pushToast(err?.message || 'That action did not go through.', 'error');
    }
  };

  const castable = displays.filter((d) => d.castingEnabled);
  const list = entries || [];

  /** Only the rooms the server has, matched the same way the server matches them. */
  const roomNamed = (text: string) => {
    const key = roomKey(text);
    return key ? classrooms.find((c) => roomKey(c.name) === key) : undefined;
  };

  /* Rooms that slots already name but the classroom list does not have (a sheet import can do that,
     and a removed classroom leaves its slots behind). Offered in the slot dialog so an existing slot
     can be edited without changing its room; the Add button in the dialog files them properly. */
  const unlinkedRooms = useMemo(() => {
    const seen = new Set<string>();
    const rooms: string[] = [];
    for (const e of entries || []) {
      const name = String(e.roomLabel || '').trim();
      const key = roomKey(name);
      if (!key || seen.has(key) || classrooms.some((c) => roomKey(c.name) === key)) continue;
      seen.add(key);
      rooms.push(name);
    }
    return rooms;
  }, [entries, classrooms]);

  /* Type a room, press Add: that is how a classroom enters this list. The registered displays are not
     a choice of classroom — a room you teach in may never have had a TV registered in it. */
  const addRoom = async (raw: string) => {
    const name = String(raw || '').trim();
    if (!name) {
      pushToast('Type the classroom name first.', 'error');
      return false;
    }
    setRoomBusy(true);
    try {
      const out = await addClassroom(name);
      setNewRoom('');
      setClassrooms(await getClassrooms());
      pushToast(out.existed ? `"${out.name}" was already in the classroom list.` : `Classroom "${out.name}" added.`, out.existed ? 'info' : 'success');
      return true;
    } catch (err: any) {
      pushToast(err?.message || 'Could not add that classroom.', 'error');
      return false;
    } finally {
      setRoomBusy(false);
    }
  };

  /* Choosing a classroom in a slot. The room comes from the classroom list, and if that room already
     knows which display is in it, the display is filled in once — never over what the admin set by hand. */
  const pickRoom = (name: string) => {
    const room = roomNamed(name);
    setDraft((d) => ({ ...d, roomLabel: name }));
    if (!room || !room.screenId || draft.screenId || linkedFor.current === roomKey(room.name)) return;
    linkedFor.current = roomKey(room.name);
    setDraft((d) => ({ ...d, screenId: room.screenId || d.screenId }));
    pushToast(`Classroom “${room.name}” uses display ${room.screenName}.`, 'info');
  };

  const patchRoom = async (c: CastClassroom, body: { name?: string; screenId?: string }, ok: string) => {
    try {
      await updateClassroom(c.id, body);
      setClassrooms(await getClassrooms());
      pushToast(ok, 'success');
    } catch (err: any) {
      pushToast(err?.message || 'That change did not go through.', 'error');
      setClassrooms(await getClassrooms());
    }
  };

  const dropRoom = async (c: CastClassroom) => {
    try {
      await removeClassroom(c.id);
      if (cFilter === c.id) setCFilter('');
      setClassrooms(await getClassrooms());
      pushToast(`Classroom "${c.name}" removed from the list. Slots that name it keep their text.`, 'success');
    } catch (err: any) {
      pushToast(err?.message || 'Could not remove that classroom.', 'error');
    }
  };

  /** Plain words on what linking a display buys, so nobody links one by accident. */
  function displayHint() {
    if (!displays.length) return 'No classroom display is registered yet. Save the slot anyway; link a display later.';
    if (!castable.length) return 'No display has casting enabled yet. You can still save the slot.';
    return 'Only needed for casting: the TV shows the class card and receives the screen. Without it the faculty still gets e-mail and desktop reminders.';
  }

  return (
    <div className="space-y-5">
      <CastCard
        title="Timetable management"
        subtitle="Weekly repeating slots, added one by one or imported from a timetable sheet. Lectures for each day are created from them automatically."
        action={
          <div className="flex items-center gap-2">
            <CastButton onClick={() => load()} busy={busy}>
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </CastButton>
            <CastButton onClick={() => setImportOpen(true)}>
              <FileUp className="w-3.5 h-3.5" /> Import sheet
            </CastButton>
            <CastButton tone="primary" onClick={() => startEdit()}>
              <Plus className="w-3.5 h-3.5" /> Add slot
            </CastButton>
          </div>
        }
      >
        <div className="flex flex-wrap items-end gap-3 mb-4">
          <div className="inline-flex rounded-lg border border-[#E6E0EC] overflow-hidden">
            {(['weekly', 'day', 'faculty'] as const).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setView(v)}
                className={`px-3 py-1.5 text-[13px] font-semibold capitalize transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78] ${
                  view === v ? 'bg-[#500071] text-white' : 'bg-white text-[#290044] hover:bg-[#FAF8FC]'
                }`}
              >
                {v === 'day' ? 'By day' : v === 'faculty' ? 'By faculty' : 'Weekly'}
              </button>
            ))}
          </div>
          {view === 'day' && (
            <Field label="Day">
              <select className={`${inputClass} w-[170px]`} value={day} onChange={(e) => setDay(Number(e.target.value))}>
                {DAYS.map((d, i) => (
                  <option key={d} value={i}>{d}</option>
                ))}
              </select>
            </Field>
          )}
          <Field label="Faculty">
            <select className={`${inputClass} w-[220px]`} value={fFilter} onChange={(e) => setFFilter(e.target.value)}>
              <option value="">All faculty</option>
              {faculty.map((f) => (
                <option key={f.userId} value={f.userId}>{f.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Filter by classroom" hint="Only narrows the list below. Rooms are added and renamed under Classrooms.">
            <select className={`${inputClass} w-[220px]`} value={cFilter} onChange={(e) => setCFilter(e.target.value)}>
              <option value="">All classrooms</option>
              {classrooms.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </Field>
          {/* One door for classrooms: everything about a room — adding, renaming, its display — happens in here. */}
          <CastButton tone="primary" onClick={() => setManageRooms(true)}>
            <Building2 className="w-3.5 h-3.5" /> Classrooms ({classrooms.length})
          </CastButton>
        </div>

        {error && <div className="mb-4"><ErrorNote>{error}</ErrorNote></div>}
        {!list.length ? (
          <EmptyNote>No timetable slots yet — add one to plan which lecture uses which classroom.</EmptyNote>
        ) : view === 'weekly' ? (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {DAYS.map((d, i) => (
              <div key={d} className="border border-[#F0EBF4] rounded-xl overflow-hidden">
                <p className="px-4 py-2 bg-[#FAF8FC] text-[13px] font-semibold text-[#290044] border-b border-[#F0EBF4]">{d}</p>
                {(byDay[i] || []).length === 0 ? (
                  <p className="px-4 py-3 text-[12px] text-[#8A7A98]">Nothing scheduled</p>
                ) : (
                  <ul className="divide-y divide-[#F0EBF4]">
                    {(byDay[i] || []).map((e) => (
                      <Row key={e.id} e={e} onEdit={() => startEdit(e)} onSub={() => { setSubstFor(e); setSubstWith(''); }} onCancel={() => act(() => cancelTimetableEntry(e.id, 'Cancelled from timetable'), `${e.subject} cancelled.`)} />
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        ) : (
          <ul className="divide-y divide-[#F0EBF4]">
            {(view === 'day' ? byDay[day] || [] : list).map((e) => (
              <li key={e.id}>
                <Row
                  e={e}
                  showDay={view !== 'day'}
                  onEdit={() => startEdit(e)}
                  onSub={() => { setSubstFor(e); setSubstWith(''); }}
                  onCancel={() => act(() => cancelTimetableEntry(e.id, 'Cancelled from timetable'), `${e.subject} cancelled.`)}
                />
              </li>
            ))}
          </ul>
        )}
      </CastCard>
      {open && editor()}
      {substFor && substitutor()}
      {manageRooms && classroomManager()}
      <CastImport
        open={importOpen}
        onClose={() => setImportOpen(false)}
        pushToast={pushToast}
        onImported={() => load(true)}
      />
    </div>
  );

  function Row(props: { e: TimetableEntry; showDay?: boolean; onEdit: () => void; onSub: () => void; onCancel: () => void }) {
    const { e, showDay, onEdit, onSub, onCancel } = props;
    return (
      <li className="px-4 py-3 flex items-start justify-between gap-3 hover:bg-[#FAF8FC]">
        <div className="min-w-0">
          <p className="text-[14px] font-semibold text-[#290044] truncate">
            {e.startTime?.slice(0, 5)}–{e.endTime?.slice(0, 5)} · {e.subject || 'Lecture'}
            {e.classLabel && <span className="font-normal text-[#645573]"> ({e.classLabel})</span>}
          </p>
          <p className="text-[12px] text-[#645573] truncate">
            {e.facultyName} · {e.roomName || 'Classroom not named'}
            {showDay ? ` · ${dayName(e.dayOfWeek)}` : ''}
            {e.department ? ` · ${e.department}` : ''}
          </p>
          {/* Says out loud what the slot can do, instead of letting people assume the TV will open. */}
          {!e.screenId && (
            <p className="text-[11px] text-[#8A7A98] mt-0.5">
              {e.roomLabel ? `Typed classroom — no display linked yet, so no TV card` : 'No classroom named'}
              {' · reminders only'}
            </p>
          )}
          {e.status !== 'Active' && <p className="text-[12px] font-semibold text-rose-700 mt-0.5">{e.status}</p>}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <CastButton onClick={onEdit}>Edit</CastButton>
          <CastButton onClick={onSub}>Substitute</CastButton>
          <CastButton tone="danger" onClick={onCancel}>Cancel</CastButton>
        </div>
      </li>
    );
  }

  function editor() {
    return (
      <Modal
        isOpen={open}
        onClose={() => setOpen(false)}
        title={draft.id ? 'Edit timetable slot' : 'Add timetable slot'}
        subtitle="A slot repeats every week on the day you pick."
        footer={
          <>
            <CastButton onClick={() => setOpen(false)}>Cancel</CastButton>
            {clash ? (
              <CastButton tone="danger" busy={saving} onClick={() => save(true)}>Save anyway</CastButton>
            ) : (
              <CastButton tone="primary" busy={saving} onClick={() => save(false)}>Save slot</CastButton>
            )}
          </>
        }
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {clash && (
            <div className="sm:col-span-2">
              <ErrorNote>{clash} Saving anyway overrides the check and records it in the casting log.</ErrorNote>
            </div>
          )}
          <Field label="Faculty">
            <select className={inputClass} value={draft.facultyUserId} onChange={(e) => setDraft({ ...draft, facultyUserId: e.target.value })}>
              <option value="">Select faculty…</option>
              {faculty.map((f) => (
                <option key={f.userId} value={f.userId}>{f.name}{f.subject ? ` — ${f.subject}` : ''}</option>
              ))}
            </select>
          </Field>
          <Field
            label="Classroom"
            hint={
              classrooms.length
                ? 'A real drop-down of the rooms in the classroom list. Add or rename a room under “Classrooms” at the top of this page.'
                : 'No classrooms in the list yet — press “Classrooms” at the top of this page and add the room there first.'
            }
          >
            <select
              className={inputClass}
              value={roomNamed(draft.roomLabel)?.name || String(draft.roomLabel || '').trim()}
              onChange={(e) => pickRoom(e.target.value)}
            >
              <option value="">Select classroom…</option>
              {classrooms.map((c) => (
                <option key={c.id} value={c.name}>
                  {c.name}
                  {c.screenName ? ` — ${c.screenName}` : ' — no display linked'}
                </option>
              ))}
              {/* Rooms named by slots but never added to the list, plus the room this very slot has now. */}
              {[...unlinkedRooms, String(draft.roomLabel || '').trim()]
                .filter((r) => r && !roomNamed(r))
                .filter((r, i, all) => all.indexOf(r) === i)
                .map((r) => (
                  <option key={r} value={r}>{r} — not in the classroom list</option>
                ))}
            </select>
          </Field>
          <Field
            label="Classroom display (optional)"
            hint={displayHint()}
            className="sm:col-span-2"
          >
            <select className={inputClass} value={draft.screenId} onChange={(e) => setDraft({ ...draft, screenId: e.target.value })}>
              <option value="">No display linked — reminders only</option>
              {(castable.length ? castable : displays).map((d) => (
                <option key={d.id} value={d.id}>{d.name}{d.castingEnabled ? '' : ' (casting off)'}</option>
              ))}
            </select>
          </Field>
          <Field label="Subject"><input className={inputClass} value={draft.subject} onChange={(e) => setDraft({ ...draft, subject: e.target.value })} /></Field>
          <Field label="Class / division"><input className={inputClass} value={draft.classLabel} onChange={(e) => setDraft({ ...draft, classLabel: e.target.value })} /></Field>
          <Field label="Department"><input className={inputClass} value={draft.department} onChange={(e) => setDraft({ ...draft, department: e.target.value })} /></Field>
          <Field label="Day">
            <select className={inputClass} value={draft.dayOfWeek} onChange={(e) => setDraft({ ...draft, dayOfWeek: Number(e.target.value) })}>
              {DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
            </select>
          </Field>
          <Field label="Start time"><input type="time" className={inputClass} value={draft.startTime} onChange={(e) => setDraft({ ...draft, startTime: e.target.value })} /></Field>
          <Field label="End time"><input type="time" className={inputClass} value={draft.endTime} onChange={(e) => setDraft({ ...draft, endTime: e.target.value })} /></Field>
          <Field label="Notes" className="sm:col-span-2"><input className={inputClass} value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} /></Field>
        </div>
      </Modal>
    );
  }

  /* The classroom list itself: type a room and add it, rename it, say which display is in it, or drop
     it. Nothing here comes from the registered-display list — a room is a room whether or not a TV in
     it has been registered, which is why a classroom can be added before any hardware exists. */
  function classroomManager() {
    return (
      <Modal
        isOpen={manageRooms}
        onClose={() => setManageRooms(false)}
        title="Classrooms"
        subtitle="The one place classrooms are added. Rooms as they are written on the door; a timetable slot picks from this list and a timetable sheet adds its rooms by themselves."
        footer={<CastButton onClick={() => setManageRooms(false)}><X className="w-3.5 h-3.5" /> Close</CastButton>}
      >
        <div className="space-y-4">
          <div className="flex items-end gap-2">
            <div className="flex-1">
              <Field label="Add a classroom" hint="Type the room number or name exactly as it appears on the door.">
                <input
                  className={inputClass}
                  placeholder="e.g. 575, Room 214, Lab B-2"
                  value={newRoom}
                  onChange={(e) => setNewRoom(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addRoom(newRoom); } }}
                />
              </Field>
            </div>
            <CastButton tone="primary" busy={roomBusy} onClick={() => addRoom(newRoom)} className="mb-6 shrink-0">
              <Plus className="w-3.5 h-3.5" /> Add
            </CastButton>
          </div>

          {!classrooms.length ? (
            <EmptyNote>No classrooms yet. Add the rooms you teach in above, or import a timetable sheet — the rooms named in a sheet are added by themselves.</EmptyNote>
          ) : (
            <ul className="rounded-xl border border-[#E6E0EC] divide-y divide-[#F0EBF4] overflow-hidden">
              {classrooms.map((c) => {
                const typed = roomEdits[c.id] ?? c.name;
                const dirty = typed.trim() !== c.name;
                return (
                  <li key={c.id} className="px-4 py-3 grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-3 items-end bg-white">
                    <div>
                      <span className="block text-[12px] font-semibold text-[#645573] mb-1">Classroom</span>
                      <div className="flex items-center gap-2">
                        <input
                          className={inputClass}
                          value={typed}
                          onChange={(e) => setRoomEdits({ ...roomEdits, [c.id]: e.target.value })}
                          onKeyDown={(e) => { if (e.key === 'Enter' && dirty) patchRoom(c, { name: typed.trim() }, `Renamed to "${typed.trim()}".`); }}
                        />
                        {dirty && (
                          <CastButton
                            tone="primary"
                            className="shrink-0"
                            onClick={() => patchRoom(c, { name: typed.trim() }, `Renamed to "${typed.trim()}".`)}
                          >
                            Save
                          </CastButton>
                        )}
                      </div>
                      <p className="text-[11px] text-[#8A7A98] mt-1">
                        {ROOM_SOURCE[c.source] || c.source} · added {c.addedOn} · {c.slots === 1 ? '1 slot' : `${c.slots} slots`} use{c.slots ? '' : 's'} it
                      </p>
                    </div>
                    <div>
                      <span className="block text-[12px] font-semibold text-[#645573] mb-1">Display in this room</span>
                      <select
                        className={inputClass}
                        value={c.screenId || ''}
                        onChange={(e) => patchRoom(
                          c,
                          { screenId: e.target.value },
                          e.target.value ? `${c.name} now uses ${(displays.find((d) => d.id === e.target.value) || { name: 'that display' }).name}.` : `${c.name} has no display linked.`,
                        )}
                      >
                        <option value="">No display — reminders only</option>
                        {(castable.length ? castable : displays).map((d) => (
                          <option key={d.id} value={d.id}>{d.name}{d.castingEnabled ? '' : ' (casting off)'}</option>
                        ))}
                      </select>
                      {c.screenName && (
                        <p className="text-[11px] text-[#8A7A98] mt-1">
                          {c.screenName} · {c.screenStatus === 'online' ? 'online' : 'not online right now'}
                        </p>
                      )}
                    </div>
                    <CastButton tone="danger" className="sm:mb-0.5" onClick={() => dropRoom(c)}>
                      <Trash2 className="w-3.5 h-3.5" /> Remove
                    </CastButton>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="text-[12px] text-[#645573]">
            A classroom does not need a TV in it: without a linked display the room still holds slots and the
            faculty still get reminders, only casting is not possible there. Removing a classroom takes it off
            this list — timetable slots that already name it keep their text.
          </p>
        </div>
      </Modal>
    );
  }

  function substitutor() {
    return (
      <Modal
        isOpen={Boolean(substFor)}
        onClose={() => setSubstFor(null)}
        title="Substitute faculty"
        size="sm"
        subtitle={substFor ? `${substFor.subject || 'Lecture'} · ${dayName(substFor.dayOfWeek)} ${substFor.startTime?.slice(0, 5)} · ${substFor.roomName || 'Classroom not named'}` : ''}
        footer={
          <>
            <CastButton onClick={() => setSubstFor(null)}>Cancel</CastButton>
            <CastButton
              tone="primary"
              disabled={!substWith}
              onClick={() => act(() => substituteTimetableEntry(substFor!.id, substWith, true), 'Faculty substituted for this slot.')}
            >
              Substitute
            </CastButton>
          </>
        }
      >
        <Field label="New faculty" hint="The new faculty must have a faculty profile; clashes are checked and logged.">
          <select className={inputClass} value={substWith} onChange={(e) => setSubstWith(e.target.value)}>
            <option value="">Select faculty…</option>
            {faculty.filter((f) => f.userId !== substFor?.facultyUserId).map((f) => (
              <option key={f.userId} value={f.userId}>{f.name}</option>
            ))}
          </select>
        </Field>
      </Modal>
    );
  }
};
