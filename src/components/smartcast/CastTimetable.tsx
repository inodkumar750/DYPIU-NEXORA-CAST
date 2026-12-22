import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Building2, FileUp, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import {
  CastClassroom,
  CastDevice,
  FacultyProfile,
  TimetableEntry,
  TimetableFacet,
  addClassroom,
  createTimetableEntry,
  cancelTimetableEntry,
  getCastDevices,
  getFacultyProfiles,
  getClassrooms,
  getTimetable,
  getTimetableFacets,
  removeClassroom,
  substituteTimetableEntry,
  updateClassroom,
  updateTimetableEntry,
} from '../../api/castingApi';
import { createScreen, deleteScreenApi } from '../../api/signageApi';
import { Modal } from '../ui/Modal';
import { CastCard, CastButton, EmptyNote, ErrorNote, Field, inputClass, DAYS, dayName } from './castUi';
import { CastImport } from './CastImport';
import { floorLabel, floorOfRoom, roomFloorPreview, sortClassrooms, UNNUMBERED_GROUP } from '../../utils/classroomOrder';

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
  /** "Semester 1" as the filters write it, or blank for a lecture that belongs to no semester list. */
  semester: string;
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

/* Slots that name no department or no semester (a sheet that never said, or one imported before tagging
   existed) are still worth finding, so they get their own pick. The server reads this word as "blank". */
const NO_TAG = '__none__';

/** Semesters to choose from in the slot dialog; detection can go to 8, most colleges stop at 6. */
const SEMESTER_CHOICES = Array.from({ length: 8 }, (_, i) => `Semester ${i + 1}`);

/* What a classroom's displays are called on the campus: the projector at the front and the two TVs on
   the sides. These are the tick-boxes shown under every classroom number. */
const ROOM_ROLES = [
  { role: 'Projector', suffix: 'PROJ', deviceType: 'Projector' },
  { role: 'L-TV', suffix: 'LTV', deviceType: 'Smart TV' },
  { role: 'R-TV', suffix: 'RTV', deviceType: 'Smart TV' },
] as const;

/** The registered id a room's role gets, e.g. classroom 575 → "575-LTV" (ids allow A–Z a–z 0–9 - _). */
const roleScreenId = (roomName: string, def: typeof ROOM_ROLES[number]) =>
  `${(roomKey(roomName).toUpperCase().slice(0, 40) || 'ROOM')}-${def.suffix}`;

const roleScreenName = (roomName: string, def: typeof ROOM_ROLES[number]) =>
  `${String(roomName || '').trim()} ${def.role}`;

/* Which part of a room a piece of hardware can stand in for, read only from words the display itself
   carries: a projector says "Projector" in its type or its name. Everything else — Smart TV, Android TV
   (4K), a browser player, a record that has reported nothing yet — is a screen. */
const displayKind = (d: { deviceType?: string; name?: string }) =>
  /projector|podium|ceiling/i.test(`${d.deviceType || ''} ${d.name || ''}`) ? 'projector' : 'screen';

const ROLE_KIND: Record<string, 'projector' | 'screen'> = { PROJ: 'projector', LTV: 'screen', RTV: 'screen' };

type FiledDisplay = { id: string; name: string; deviceType?: string };
const filedLabel = (d: FiledDisplay) => d.name?.trim() || d.id;

/* Gives each of a room's three parts the display that actually stands in for it, out of the displays
   filed under that classroom number. In order of certainty: the name this editor would itself have
   written ("306 L-TV"), then hardware of the kind that part needs, then whatever is still spare in name
   order. So a room whose displays were named by hand and a room whose TVs arrived by pairing (DYPIU-TV-8919
   reporting as "Android TV (4K)") are read by the same rule — which is what was missing: only the
   hand-named room showed its ticks, and a room with three paired TVs showed three empty boxes above
   three ticked rows. Everything filed in the room ends up either playing one of the three parts (that
   box ticked, unticking takes that display out of the room) or listed as extra, and a cast reaches both. */
const claimRoles = (filed: FiledDisplay[], roomName: string, pickOf?: (suffix: string) => string | undefined) => {
  const bySuffix: Record<string, FiledDisplay | null> = {};
  for (const def of ROOM_ROLES) bySuffix[def.suffix] = null;
  const spare = [...filed].sort((a, b) => filedLabel(a).localeCompare(filedLabel(b)));
  const claim = (suffix: string, d: FiledDisplay) => {
    bySuffix[suffix] = d;
    const at = spare.findIndex((s) => s.id === d.id);
    if (at >= 0) spare.splice(at, 1);
  };
  for (const def of ROOM_ROLES) {
    const name = roleScreenName(roomName, def).toLowerCase();
    const d = spare.find((s) => s.id === roleScreenId(roomName, def) || s.name.toLowerCase() === name);
    if (d) claim(def.suffix, d);
  }
  /* A box keeps the display it was standing for until he unticks it. Without this, in a room of three
     paired TVs unticking one box handed the other two televisions a new partner (the next names in line)
     and the tick he had just taken off seemed to move sideways instead of going away. */
  for (const def of ROOM_ROLES) {
    if (bySuffix[def.suffix]) continue;
    const picked = pickOf?.(def.suffix);
    if (!picked) continue;
    const d = spare.find((s) => s.id === picked);
    if (d) claim(def.suffix, d);
  }
  for (const def of ROOM_ROLES) {
    if (bySuffix[def.suffix]) continue;
    const d = spare.find((s) => displayKind(s) === ROLE_KIND[def.suffix]);
    if (d) claim(def.suffix, d);
  }
  for (const def of ROOM_ROLES) {
    if (bySuffix[def.suffix] || !spare.length) continue;
    claim(def.suffix, spare[0]);
  }
  return { bySuffix, extra: spare };
};

/** How a registered display is named in words. A device paired from the Faculty Portal is registered with
    no name, and every one of those is filed under the same "Unassigned building / Ground Floor / Paired
    from the Faculty Portal" position — so as a heading that blob made four rows look like four copies of
    the same screen, and the count itself (4 rows for 3 TVs) read as a phantom being added. The screen id is
    what the TV shows on its own pairing card, so it is both the unique thing and the thing you can match. */
const displayLabel = (d: CastDevice) => d.name?.trim() || d.id;

const blank = (): Draft => ({
  id: '',
  facultyUserId: '',
  roomLabel: '',
  screenId: '',
  department: '',
  semester: '',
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
  /* Department and semester. A college is many departments, each with a sheet per semester, so the
     Weekly board on its own is every sheet in the building mixed together. Kept while the page is
     open, so opening Classrooms and coming back does not lose the pick. */
  const [deptFilter, setDeptFilter] = useState('');
  const [semFilter, setSemFilter] = useState('');
  /* The choices are the values the saved slots actually carry (with how many slots each holds), so a
     filter never offers a pick that shows nothing. */
  const [deptFacets, setDeptFacets] = useState<TimetableFacet[]>([]);
  const [semFacets, setSemFacets] = useState<TimetableFacet[]>([]);
  const [newRoom, setNewRoom] = useState('');
  const [roomBusy, setRoomBusy] = useState(false);
  // "classroom id:role" while its display is being created or removed, so a tick cannot be doubled.
  const [roleBusy, setRoleBusy] = useState('');
  // Classroom names being retyped in the manager: id -> what is in the box right now.
  const [roomEdits, setRoomEdits] = useState<Record<string, string>>({});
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
      const [t, f, d, rooms, facet] = await Promise.all([
        getTimetable({
          day: view === 'day' ? day : undefined,
          facultyUserId: fFilter || undefined,
          classroomId: cFilter || undefined,
          department: deptFilter || undefined,
          semester: semFilter || undefined,
        }),
        getFacultyProfiles(),
        getCastDevices(),
        getClassrooms(),
        // Read with the list so a sheet imported a minute ago adds its department here without a reload.
        getTimetableFacets(),
      ]);
      setEntries(t);
      setFaculty(f);
      setDisplays(d);
      setClassrooms(sortClassrooms(rooms));
      setDeptFacets(facet.departments);
      setSemFacets(facet.semesters);
      setError('');
    } catch (err: any) {
      setError(err?.message || 'Could not load the timetable. Publish a timetable entry to get started.');
    } finally {
      setBusy(false);
    }
  }, [view, day, fFilter, cFilter, deptFilter, semFilter]);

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
    setDraft(
      e
        ? {
            id: e.id,
            facultyUserId: e.facultyUserId,
            roomLabel: e.roomLabel || '',
            screenId: e.screenId || '',
            department: e.department || '',
            semester: e.semester || '',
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
      semester: draft.semester,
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

  /* The room's own displays with the one fact the classroom record does not carry: what the hardware is.
     claimRoles needs it to tell a projector from a TV when the display kept its pairing name. */
  const filedDisplays = (c: CastClassroom): FiledDisplay[] =>
    (c.screens || []).map((s) => ({
      id: s.id,
      name: s.name,
      deviceType: displays.find((d) => d.id === s.id)?.deviceType || '',
    }));
  /* Which television a part box was standing for, remembered between ticks and reloads. A room whose
     displays kept their pairing names has nothing in the data saying "this one is the left TV", so the
     boxes are worked out from what is filed — and without a memory here, taking one box off moved the
     other two onto different televisions. The name rule still wins when a display is named for the room;
     this only holds a box steady while he works through the room. */
  const rolePicks = useRef<Record<string, string>>({});
  const pickOf = (c: CastClassroom) => (suffix: string) => rolePicks.current[`${c.id}:${suffix}`];
  const claimsFor = (c: CastClassroom) => claimRoles(filedDisplays(c), c.name, pickOf(c));
  useEffect(() => {
    const map = rolePicks.current;
    for (const c of classrooms) {
      const claims = claimsFor(c);
      for (const def of ROOM_ROLES) {
        const key = `${c.id}:${def.suffix}`;
        const claimed = claims.bySuffix[def.suffix];
        if (claimed) map[key] = claimed.id;
        else delete map[key];
      }
    }
  });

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
      setClassrooms(sortClassrooms(await getClassrooms()));
      pushToast(out.existed ? `"${out.name}" was already in the classroom list.` : `Classroom "${out.name}" added.`, out.existed ? 'info' : 'success');
      return true;
    } catch (err: any) {
      pushToast(err?.message || 'Could not add that classroom.', 'error');
      return false;
    } finally {
      setRoomBusy(false);
    }
  };

  /* Choosing a classroom in a slot is the only choice a slot makes. It never links a display: the
     displays a cast reaches are the ones ticked under that classroom number in the Classrooms dialog,
     so the slot follows the room even if the hardware in it changes later. */
  const pickRoom = (name: string) => {
    const room = roomNamed(name);
    const count = room ? room.screens?.length || 0 : 0;
    setDraft((d) => ({ ...d, roomLabel: name, screenId: '' }));
    if (!room || !name) return;
    pushToast(
      count
        ? `Classroom “${room.name}” casts to its ${count} ${count === 1 ? 'display' : 'displays'}.`
        : `Classroom “${room.name}” has no displays ticked yet, so this slot only sends reminders.`,
      'info'
    );
  };

  /** What a cast in a slot actually reaches: every display ticked under its classroom number, or the one
      display an older slot linked directly. Zero means the slot can only send reminders. */
  const reachCount = (e: { roomLabel?: string | null; screenId?: string | null }) => {
    if (e.screenId) {
      const holder = classrooms.find((c) => (c.screens || []).some((s) => s.id === e.screenId));
      return holder ? holder.screens?.length || 1 : 1;
    }
    return roomNamed(e.roomLabel || '')?.screens?.length || 0;
  };

  /* Tick the displays that carry this classroom's number (one projector + two TVs all labelled A612).
     The list sent is the whole membership, so unticking one takes only that TV out of the group. */
  const toggleScreen = (c: CastClassroom, screenId: string, on: boolean) => {
    const current = (c.screens || []).map((s) => s.id);
    const next = on ? [...current, screenId] : current.filter((id) => id !== screenId);
    const name = (displays.find((d) => d.id === screenId) || { name: 'that display' }).name;
    patchRoom(
      c,
      { screenIds: next },
      on ? `${name} now belongs to ${c.name} — a cast to ${c.name} reaches it too.` : `${name} is no longer part of ${c.name}.`,
    );
  };

  /* The tick-boxes under each classroom number: the projector and the left/right TV the room actually
     has. Ticking one registers that display for the room (named "575 Projector", "575 L-TV"…) and files
     it under this classroom number, so a cast to 575 reaches exactly the ticked ones. Unticking removes
     it again — but a display that has reported in at least once is real hardware, so it is only taken
     out of the room and left under Screen Management rather than deleted. */
  /* Has this screen ever been a real display? A ticked role box creates a record on paper (registered here,
     never reported in), and it must not be counted or described as a TV that will answer a cast. The screen
     list is the only place that knows, because a classroom's own screens carry no last-seen. */
  const hasReportedIn = (screenId: string) => {
    const live = displays.find((d) => d.id === screenId);
    if (!live) return false;
    return !(live.connectionStatus === 'Offline' && (!live.lastSeen || live.lastSeen === 'Never'));
  };

  const toggleRole = async (c: CastClassroom, def: typeof ROOM_ROLES[number], on: boolean, claimedId?: string) => {
    const id = roleScreenId(c.name, def);
    const key = `${c.id}:${def.suffix}`;
    setRoleBusy(key);
    try {
      if (!on) {
        /* The box stands for a particular display, so unticking lets go of that one — which is not always
           the record named "306 L-TV": in a room whose TVs kept their pairing names, the box was filled by
           hardware called DYPIU-TV-7530, and looking only for the made-up name found nothing and did
           nothing while the tick sat there refusing to come off. */
        const have = (c.screens || []).find((s) =>
          claimedId ? s.id === claimedId : s.id === id || s.name.toLowerCase() === roleScreenName(c.name, def).toLowerCase());
        if (!have) return;
        /* Deleting is only ever done to the room's own paper record — the row this box itself wrote when
           nobody had registered the hardware. Now that a box can also be filled by a television that kept
           its pairing name, unticking that one must only take it out of the room: it is a machine somebody
           mounted on a wall, whatever it says in the last-seen column. */
        const paperRow = have.id === id || have.name.toLowerCase() === roleScreenName(c.name, def).toLowerCase();
        const neverReported = paperRow && !hasReportedIn(have.id);
        /* The other two boxes keep the displays they stand for; if a display is still left in the room
           after this one goes, this box takes that one next, so the tick does not come off on the first
           click. Better to say so than to let it look like the box is broken. */
        const heldByOthers = ROOM_ROLES.filter((o) => o.suffix !== def.suffix && rolePicks.current[`${c.id}:${o.suffix}`]).length;
        const refill = (c.screens || []).length - 1 > heldByOthers;
        const again = refill
          ? ` ${c.name} still holds a display no other box stands for, so the ${def.role} box takes that one — untick it again to take it out of the room too.`
          : '';
        delete rolePicks.current[key];
        if (neverReported) {
          await deleteScreenApi(have.id);
          pushToast(`${have.name} removed — ${c.name} no longer casts to it.${again}`, 'success');
        } else {
          await updateClassroom(c.id, { screenIds: (c.screens || []).map((s) => s.id).filter((s) => s !== have.id) });
          pushToast(`${have.name} is no longer part of ${c.name}. It stays registered under Screen Management.${again}`, 'info');
        }
      } else {
        /* A tick books this part's address — "700-LTV" — and books nothing else. It used to reach into the
           register and pull in any display that happened to be standing unfiled, and when none was free it
           refused and told him to go and pair one. Both moves put a row under this room that he had not
           asked for: a neighbour's television, or a booking he had to go and finish somewhere else. The
           address is all a cast looks for, so booking the address is all a tick needs to do. The display is
           given that address once, on the display itself, by whoever mounts it — the teacher never pairs. */
        const known = displays.find((d) => d.id === id);
        if (known) {
          if (!(c.screens || []).some((s) => s.id === id)) {
            await updateClassroom(c.id, { screenIds: [...(c.screens || []).map((s) => s.id), id] });
          }
          rolePicks.current[key] = id;
          pushToast(`${displayLabel(known)} is the ${def.role} of ${c.name} — a cast to ${c.name} reaches it.`, 'success');
        } else {
          /* Nobody has ever registered this part, so the booking is on paper. It has to exist as a record:
             the display reports in against it (POST /device/:screenId/heartbeat answers "Screen not
             registered" for an id the server does not know), so the booking is the address the display is
             given later — not a pretend television. Unticking the box deletes it again. */
          const building = (c.screens || []).map((s) => displays.find((d) => d.id === s.id)?.building).find(Boolean)
            || displays.find((d) => d.building)?.building
            || 'Unassigned building';
          await createScreen({
            id,
            name: roleScreenName(c.name, def),
            building,
            // No floor is claimed: this record is created from a tick-box, and nobody typed which floor
            // the projector or TV stands on. A blank floor is dropped from every screen list.
            floor: '',
            location: `Classroom ${c.name}`,
            deviceType: def.deviceType,
            // Everything the TV would report itself is left as "not reported" — nothing is invented here.
            resolution: 'Not reported',
            osVersion: 'Not reported',
            playerAppVersion: '',
            connectionStatus: 'Offline',
            lastSeen: 'Never',
            lastHeartbeat: 'Never',
            assignedPlaylistId: null,
            currentMediaId: null,
            ipAddress: '',
            storageUsedPct: 0,
            playbackError: null,
            isActive: true,
            classroom: c.name,
          });
          rolePicks.current[key] = id;
          pushToast(
            `${def.role} of ${c.name} is booked as ${id}. A cast to ${c.name} sends to it now; the display in `
            + `${c.name} takes that Screen ID once and starts answering by itself — no pairing code.`,
            'success',
          );
        }
      }
      await load(true);
    } catch (err: any) {
      pushToast(err?.message || 'That change did not go through.', 'error');
      await load(true);
    } finally {
      setRoleBusy('');
    }
  };

  const patchRoom = async (c: CastClassroom, body: { name?: string; screenId?: string; screenIds?: string[] }, ok: string) => {
    try {
      await updateClassroom(c.id, body);
      setClassrooms(sortClassrooms(await getClassrooms()));
      pushToast(ok, 'success');
    } catch (err: any) {
      pushToast(err?.message || 'That change did not go through.', 'error');
      setClassrooms(sortClassrooms(await getClassrooms()));
    }
  };

  const dropRoom = async (c: CastClassroom) => {
    try {
      await removeClassroom(c.id);
      if (cFilter === c.id) setCFilter('');
      setClassrooms(sortClassrooms(await getClassrooms()));
      pushToast(`Classroom "${c.name}" removed from the list. Slots that name it keep their text.`, 'success');
    } catch (err: any) {
      pushToast(err?.message || 'Could not remove that classroom.', 'error');
    }
  };

  return (
    <div className="space-y-5">
      <CastCard
        title="Timetable management"
        subtitle="Weekly repeating slots, added one by one or imported from a timetable sheet. Lectures for each day are created from them automatically."
        action={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <CastButton onClick={() => load()} busy={busy}>
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </CastButton>
            <CastButton onClick={() => setImportOpen(true)}>
              <FileUp className="w-3.5 h-3.5" /> Import sheet
            </CastButton>
            {/* One door for classrooms: everything about a room — adding, renaming, its display —
                happens in here. Up here with the other card actions, where the board below is only
                a view of what these two buttons fill in. */}
            <CastButton onClick={() => setManageRooms(true)}>
              <Building2 className="w-3.5 h-3.5" /> Add Classroom Assets
              {/* The count stays (it tells how many rooms exist without opening the box), but as a small
                  badge instead of "(4)" in the name, so the name reads as the student wrote it. */}
              <span className="ml-0.5 rounded-full bg-[#F3E8F7] border border-[#E6D5EF] text-[#500071] px-1.5 text-[11px] font-semibold leading-[1.5]">
                {classrooms.length}
              </span>
            </CastButton>
            <CastButton tone="primary" onClick={() => startEdit()}>
              <Plus className="w-3.5 h-3.5" /> Add slot
            </CastButton>
          </div>
        }
      >
        {/* Every filter on one line: each field takes an equal share of the width (flex-1 with a
            small floor so they only wrap on a phone), so no field sits higher or lower than another.
            The explanations live in one note under the row instead of under individual fields — a hint
            on one field only made that field taller and pushed its neighbours out of line. */}
        <div className="flex flex-wrap items-start gap-2">
          {view === 'day' && (
            <Field label="Day" className="flex-1 min-w-[120px]">
              <select className={inputClass} value={day} onChange={(e) => setDay(Number(e.target.value))}>
                {DAYS.map((d, i) => (
                  <option key={d} value={i}>{d}</option>
                ))}
              </select>
            </Field>
          )}
          <Field label="Department" className="flex-1 min-w-[135px]">
            <select className={inputClass} value={deptFilter} onChange={(e) => setDeptFilter(e.target.value)}>
              {facetOptions(deptFacets, 'All departments', 'No department')}
            </select>
          </Field>
          <Field label="Semester" className="flex-1 min-w-[135px]">
            <select className={inputClass} value={semFilter} onChange={(e) => setSemFilter(e.target.value)}>
              {facetOptions(semFacets, 'All semesters', 'No semester')}
            </select>
          </Field>
          <Field label="Faculty" className="flex-1 min-w-[140px]">
            <select className={inputClass} value={fFilter} onChange={(e) => setFFilter(e.target.value)}>
              <option value="">All faculty</option>
              {faculty.map((f) => (
                <option key={f.userId} value={f.userId}>{f.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Classroom" className="flex-1 min-w-[140px]">
            <select className={inputClass} value={cFilter} onChange={(e) => setCFilter(e.target.value)}>
              <option value="">All classrooms</option>
              {classrooms.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </Field>
        </div>
        <p className="mb-3 text-[12px] leading-snug text-[#8A7A98]">
          Department and semester come from every sheet imported so far. The classroom filter only narrows
          the list below — rooms are added and renamed under Classrooms.
        </p>

        {/* The view switch is an action, not a filter, so it has its own line rather than being
            squeezed in beside the dropdowns. The classroom manager moved up to the card's own
            actions — a room is set up once, then every board below shows it. */}
        <div className="mb-4 flex flex-wrap items-center gap-3">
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

  /** The choices for one filter box: what the saved slots actually carry, most-used first, and a
      "No …" entry when some slots name nothing, so those never become unreachable. */
  function facetOptions(facets: TimetableFacet[], all: string, noneLabel: string) {
    const blank = facets.find((f) => !f.value);
    return (
      <>
        <option value="">{all}</option>
        {facets.filter((f) => f.value).map((f) => (
          <option key={f.value} value={f.value}>{`${f.value} (${f.slots})`}</option>
        ))}
        {blank && <option value={NO_TAG}>{`${noneLabel} (${blank.slots})`}</option>}
      </>
    );
  }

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
            {e.semester ? ` · ${e.semester}` : ''}
          </p>
          {/* Says out loud what the slot can do, instead of letting people assume the TV will open. */}
          {reachCount(e) === 0 ? (
            <p className="text-[11px] text-[#8A7A98] mt-0.5">
              {e.roomLabel ? `No displays ticked under ${e.roomLabel} yet` : 'No classroom named'}
              {' · reminders only'}
            </p>
          ) : (
            <p className="text-[11px] text-[#8A7A98] mt-0.5">
              Casts to {reachCount(e)} {reachCount(e) === 1 ? 'display' : 'displays'} in {e.roomLabel || roomNamed(e.roomLabel || '')?.name || 'its classroom'}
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
    // The classroom's own group, for the read-only line under the classroom picker.
    const slotRoom = roomNamed(draft.roomLabel);
    /* It is the DAY, not the time, that decides whether a saved slot shows up in the faculty portal
       today — the portal lists today's classes only. Said here, in the box where the day is picked,
       because a time saved onto another weekday otherwise reads as a save that got lost. */
    const todayIdx = new Date().getDay();
    const pickedIdx = ((Number(draft.dayOfWeek) % 7) + 7) % 7;
    const dayHint = pickedIdx === todayIdx
      ? `Today is ${DAYS[todayIdx]}, so this slot is on today's list and the faculty portal can pick it right away.`
      : `Today is ${DAYS[todayIdx]} — this slot is on ${DAYS[pickedIdx]}, so the faculty portal will offer it on ${DAYS[pickedIdx]}, not today. Pick ${DAYS[todayIdx]} to make it today's class.`;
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
                  {c.screenCount ? ` — ${c.screenCount} ${c.screenCount === 1 ? 'display' : 'displays'}` : ' — no displays ticked yet'}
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
          {/* Not a second choice: the classroom already decided it. Whatever is ticked under this room's
              number in the Classrooms dialog is exactly what a cast in this slot reaches. */}
          <div className="sm:col-span-2 rounded-lg border border-[#E6E0EC] bg-[#FAF8FC] px-3 py-2">
            <span className="block text-[12px] font-semibold text-[#645573] mb-0.5">Displays this slot casts to</span>
            {slotRoom && slotRoom.screens?.length ? (
              <span className="block text-[13px] text-[#290044]">
                {(slotRoom.screens || []).map((s) => s.name).join(', ')}
                <span className="text-[#8A7A98]"> · tick or untick them under “Classrooms”.</span>
              </span>
            ) : String(draft.roomLabel || '').trim() ? (
              <span className="block text-[13px] text-[#645573]">
                No displays ticked under this classroom yet, so the slot only sends reminders. Tick Projector /
                L-TV / R-TV for it under “Classrooms” and this slot starts casting there.
              </span>
            ) : (
              <span className="block text-[13px] text-[#8A7A98]">Pick the classroom first — its ticked displays are what the cast reaches.</span>
            )}
          </div>
          <Field label="Subject"><input className={inputClass} value={draft.subject} onChange={(e) => setDraft({ ...draft, subject: e.target.value })} /></Field>
          <Field label="Class / division"><input className={inputClass} value={draft.classLabel} onChange={(e) => setDraft({ ...draft, classLabel: e.target.value })} /></Field>
          {/* Typing stays allowed on purpose: the department that has never been imported is named here
              first. The suggestions only remind you of the spelling the timetable already uses. */}
          <Field label="Department" hint="Pick one already in use, or type a new one.">
            <input
              className={inputClass}
              list="cast-department-list"
              value={draft.department}
              onChange={(e) => setDraft({ ...draft, department: e.target.value })}
              autoComplete="off"
            />
            <datalist id="cast-department-list">
              {deptFacets.filter((d) => d.value).map((d) => <option key={d.value} value={d.value} />)}
            </datalist>
          </Field>
          <Field label="Semester" hint="This is what the Semester filter above lists.">
            <select className={inputClass} value={draft.semester} onChange={(e) => setDraft({ ...draft, semester: e.target.value })}>
              <option value="">No semester</option>
              {SEMESTER_CHOICES.map((s) => <option key={s} value={s}>{s}</option>)}
              {semFacets
                .filter((f) => f.value && !SEMESTER_CHOICES.includes(f.value))
                .map((f) => <option key={f.value} value={f.value}>{f.value}</option>)}
            </select>
          </Field>
          <Field label="Day" hint={dayHint}>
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
        /* The widest box the dialog framework has. At the default size the row split three narrow columns
           and the display tick-boxes came out about 200px wide — the names truncated to nothing and the
           list looked like a column of empty boxes. */
        size="xl"
        subtitle="The one place classrooms are added. Rooms as they are written on the door; a timetable slot picks from this list and a timetable sheet adds its rooms by themselves. Tick the displays a room has — Projector, L-TV, R-TV — to make it a group: one cast to that classroom number then reaches all of them."
        footer={<CastButton onClick={() => setManageRooms(false)}><X className="w-3.5 h-3.5" /> Close</CastButton>}
      >
        <div className="space-y-4">
          {(deptFilter || semFilter) && (
            <p className="text-[12px] text-[#645573] bg-[#F7F3FA] border border-[#E6E0EC] rounded-lg px-3 py-2">
              Classrooms belong to the campus, not to one department, so this list is the same for everyone.
              The timetable is currently filtered by{' '}
              <span className="font-semibold text-[#290044]">
                {[deptFilter || 'all departments', semFilter || 'all semesters'].join(' · ')}
              </span>{' '}
              — the slot counts below still cover every department. Close this box to see only those slots.
            </p>
          )}
          {/* Add on one line, input and button the same height, so the button is level with the box
              instead of sitting under it. The wording that used to be a hint under the box is now one
              note under the row — a hint on one field only pushed that field out of line with its button. */}
          <div className="flex items-end gap-2">
            <Field label="Add a classroom" className="flex-1">
              <input
                className={inputClass}
                placeholder="e.g. 575, Room 214, Lab B-2"
                value={newRoom}
                onChange={(e) => setNewRoom(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addRoom(newRoom); } }}
              />
            </Field>
            <CastButton tone="primary" busy={roomBusy} onClick={() => addRoom(newRoom)} className="shrink-0">
              <Plus className="w-3.5 h-3.5" /> Add
            </CastButton>
          </div>
          {/* The number itself says which floor the room is on, so say it back before it is filed: 355
              landing under the 4th floor is a typo, and this is the only moment it is cheap to catch. A
              name with no number in it (Lab B-2) gets the plain note, not a complaint. */}
          {roomFloorPreview(newRoom) ? (
            <p className="mt-1.5 mb-3 text-[12px] leading-snug text-[#290044]">
              <span className="font-semibold">{roomFloorPreview(newRoom)}</span>
              {' — the floor is read from the number, so it goes in the list under that floor. Check it against the door before pressing Add.'}
            </p>
          ) : (
            <p className="mt-1.5 mb-3 text-[12px] leading-snug text-[#8A7A98]">
              Type the room number or name exactly as it appears on the door. A number like 355 is placed
              under the floor it carries (3rd Floor); a name with no number in it goes under “Ground Floor”.
            </p>
          )}

          {!classrooms.length ? (
            <EmptyNote>No classrooms yet. Add the rooms you teach in above, or import a timetable sheet — the rooms named in a sheet are added by themselves.</EmptyNote>
          ) : (
            <ul className="rounded-xl border border-[#E6E0EC] divide-y divide-[#F0EBF4] overflow-hidden">
              {classrooms.map((c, i) => {
                const typed = roomEdits[c.id] ?? c.name;
                const dirty = typed.trim() !== c.name;
                /* The floor this room sits on, read from the number on its door, and whether the floor
                   changes at this row — that is where a caption goes, so the list reads as floors with the
                   rooms of each floor under it, from the lowest floor the campus uses upward. */
                const floor = floorOfRoom(c.name);
                const firstOnFloor = i === 0 || floorOfRoom(classrooms[i - 1].name) !== floor;
                /* Which display plays Projector, which plays L-TV, which plays R-TV. That is the whole of
                   what this row needs: the three boxes below are the only control in a classroom, so the
                   register of every other display on the campus is not computed or drawn here at all — it
                   lives in Screen Management, where the person who mounts hardware works. */
                const claims = claimsFor(c);
                return (
                  <React.Fragment key={c.id}>
                  {/* One caption per floor, drawn where the floor changes: the rooms come out grouped
                      3rd Floor / 4th Floor / 5th Floor in number order, because the list was already put in
                      that order when it was loaded. A room whose name carries no number is not dropped — it
                      goes last, under "Other rooms". */}
                  {firstOnFloor && (
                    <li className="px-4 py-1.5 bg-[#F7F3FA] text-[11px] font-semibold uppercase tracking-wide text-[#645573]">
                      {floorLabel(floor) || UNNUMBERED_GROUP}
                    </li>
                  )}
                  {/* Two columns, not three: the classroom name and its Remove button on the top line, the
                     displays underneath across the whole width. With three equal columns the display list
                     was squeezed into a narrow strip, so the names were cut off and the tick-boxes looked
                     empty. items-start keeps each caption on its own line above its control. */}
                  <li className="px-4 py-4 grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-3 items-start bg-white">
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
                    {/* What is mounted in this room, ticked by role. Tick Projector + L-TV + R-TV and
                        the room becomes a 3-screen group under its own number, so faculty picking "A612"
                        put the lesson on all three at once. Untick all and it is reminders only again.
                        The second row, full width, so the tick-boxes have room to be read. */}
                    <div className="sm:col-span-2 sm:row-start-2">
                      <span className="block text-[12px] font-semibold text-[#645573] mb-1">
                        Displays in this classroom
                        {c.screenCount ? (
                          <span className="ml-1 font-normal text-[#8A7A98]">
                            ({c.screenCount} {c.screenCount === 1 ? 'screen' : 'screens'})
                          </span>
                        ) : null}
                      </span>
                      {/* Each role is a whole clickable card, not a bare tick-box in a row of text: the
                          box and the word sit in a bordered pill that shades when ticked, so the state is
                          obvious from across the room and the click target is the card, not 16px. */}
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 rounded-lg border border-[#E6E0EC] bg-[#FAF8FC] p-2">
                        {ROOM_ROLES.map((def) => {
                          /* Which display, if any, plays this part. The address itself is what a tick books,
                             so it is printed on the box: it is the same string the screen in the room is set
                             to once, and the only number anyone has to compare. */
                          const id = roleScreenId(c.name, def);
                          const claim = claims.bySuffix[def.suffix];
                          const ticked = Boolean(claim);
                          return (
                            <label
                              key={def.suffix}
                              className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-[13px] font-semibold cursor-pointer ${ticked ? 'border-[#500071] bg-white text-[#290044]' : 'border-[#E6E0EC] bg-white/60 text-[#645573] hover:border-[#500071]/50'}`}
                            >
                              <input
                                type="checkbox"
                                className="h-4 w-4 accent-[#500071] shrink-0"
                                checked={ticked}
                                disabled={roleBusy === `${c.id}:${def.suffix}`}
                                onChange={() => toggleRole(c, def, !ticked, claim?.id)}
                              />
                              <span className="min-w-0">
                                {def.role}
                                {/* The address first, then whether anything is answering it. A ticked box
                                    whose screen has never reported in is a booking, not an offline television
                                    — the difference between "go check the power" and "one person sets this
                                    screen to that ID once". */}
                                <span className="block text-[11px] font-normal text-[#8A7A98] truncate">
                                  {(() => {
                                    if (!claim) return `Books ${id}`;
                                    if (!hasReportedIn(claim.id)) return `Booked as ${id} · set the screen to it once`;
                                    const live = displays.find((d) => d.id === claim.id);
                                    return `${filedLabel(claim)} · ${live?.connectionStatus === 'Online' ? 'online now' : `seen ${live?.lastSeen || '—'}`}`;
                                  })()}
                                </span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                      {/* A room may hold more than three displays (a lab with six monitors). Those extra
                          ones are not a fault and not a phantom — they take the cast too — but a box above
                          cannot stand for them, so each is named on a line of its own with the one thing
                          that can be done to it from here. Nothing else may be added: there is no list of
                          the campus's displays to reach into, which is what made this dialog feel like it
                          was filing machines he had not asked about. */}
                      {claims.extra.length ? (
                        <div className="mt-1.5 space-y-1">
                          {claims.extra.map((d) => (
                            <p key={d.id} className="flex flex-wrap items-baseline gap-x-2 text-[11px] text-[#8A7A98] leading-snug">
                              <span>Also in this room: {filedLabel(d)} — a cast to {c.name} reaches it too.</span>
                              <button
                                type="button"
                                onClick={() => toggleScreen(c, d.id, false)}
                                className="rounded font-semibold text-[#500071] underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#500071]/40"
                              >
                                Take it out of {c.name}
                              </button>
                            </p>
                          ))}
                        </div>
                      ) : null}
                      {/* What the three boxes do, said once. There is deliberately nothing else to tick: a
                          cast to a classroom number goes to the addresses those boxes booked and nowhere
                          else, so no list of the campus's other machines is drawn here for him to wade
                          through or pick the wrong one from. */}
                      {/* The count has to say how many will actually answer. A ticked role box books an
                          address that has no hardware behind it yet and has never reported in, so "goes to
                          all 3 of these" was promising a cast that nothing displayed. Screens that have
                          reported at least once are the ones that answer; the rest are waiting, and what
                          they wait for is one person at the TV, not another tick in this dialog. */}
                      <p className="text-[11px] text-[#8A7A98] mt-1 leading-snug">
                        {(() => {
                          const listed = (c.screens || []).length;
                          const live = (c.screens || []).filter((s) => hasReportedIn(s.id)).length;
                          if (!listed) return `Tick the parts this room has. A cast to ${c.name} then goes to exactly those addresses and to nothing else.`;
                          if (!live) return `A cast to ${c.name} goes to the ${listed} address${listed === 1 ? '' : 'es'} above. No display is answering them yet: set the screen in ${c.name} to its Screen ID once, and it starts answering by itself — no pairing code, nothing to tick here.`;
                          const waiting = listed - live;
                          return `A cast to ${c.name} reaches ${live} display${live === 1 ? '' : 's'} now${waiting ? `, and ${waiting} booked address${waiting === 1 ? '' : 'es'} still waiting for a screen to be set to that ID` : ''}.`;
                        })()}
                      </p>
                    </div>
                    {/* Same caption height as the classroom column (kept invisible, it is not a field) so the
                        button starts at exactly the same height as the classroom box next to it. Pinned to
                        the top row; the displays take the whole second row. */}
                    <div className="sm:col-start-2 sm:row-start-1">
                      <span aria-hidden="true" className="block text-[12px] font-semibold text-transparent mb-1 select-none">
                        Remove
                      </span>
                      <CastButton tone="danger" onClick={() => dropRoom(c)}>
                        <Trash2 className="w-3.5 h-3.5" /> Remove
                      </CastButton>
                    </div>
                  </li>
                  </React.Fragment>
                );
              })}
            </ul>
          )}
          <p className="text-[12px] text-[#645573]">
            A classroom does not need a TV in it: with no screens ticked the room still holds slots and the
            faculty still get reminders, only casting is not possible there. Every display can be ticked from
            any classroom; a TV that answers one classroom number answers only that one, so ticking a TV that
            stands in another classroom's list moves it here rather than adding a second copy of it. Removing a
            classroom takes it off this list — timetable slots that already name it keep their text.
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
