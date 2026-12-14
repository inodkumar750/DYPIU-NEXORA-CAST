import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Building2, ChevronDown, ChevronUp, FileUp, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import {
  CastClassroom,
  CastDevice,
  FacultyProfile,
  TimetableEntry,
  TimetableFacet,
  addClassroom,
  adoptClassroomDisplay,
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

/** Small print under a display's name: what it is, where it was registered, whether it has ever reported
    in, and which classroom already owns it. Built from what is known so a row never reads as an empty line.
    The screen id is left out when the row's own name already is that id, and put in when the display has a
    proper name, so every row carries the number printed on the TV exactly once. */
/* True for the records the Faculty Portal's pairing card created: that card filed every TV it adopted
   under one made-up place — "Unassigned building / Ground Floor / Paired from the Faculty Portal" — and
   a classroom with three TVs then read "Ground Floor" four times over for a floor nobody uses. The
   record is still the record; what was wrong was the row claiming a location that does not exist. */
const portalOnly = (d: CastDevice) => /paired from the faculty portal/i.test(d.location || '');

const displayFacts = (d: CastDevice, holderName: string) =>
  [
    d.deviceType || null,
    d.name?.trim()
      ? `Screen id ${d.id}`
      /* No name and paired from the portal: name the id the TV itself shows and say nothing about a
         building or floor, because nothing recorded here says where it stands. */
      : portalOnly(d)
        ? `Screen id ${d.id} · paired from the Faculty Portal`
        : [d.building, d.floor, d.location].filter(Boolean).join(' · ') || null,
    /* Only where it stands today — the row itself carries the instruction ("Tick to move it here"), so the
       small print does not have to repeat it and can stay a plain status line. */
    holderName ? `already filed under ${holderName}` : null,
    d.castingEnabled ? null : 'casting off',
    d.connectionStatus || null,
  ].filter(Boolean).join(' · ');

/* The group a display with no classroom of its own goes into. */
const UNFILED = '';

/** The registered displays split into one group per classroom, so the list under a classroom number reads
    top-down: yours, then the ones nobody has filed yet, then the ones already taken by another room —
    each under a heading that says whose it is, instead of one long flat column to squint at. */
const displaysByClassroom = (
  list: CastDevice[],
  roomName: string,
  holderOf: (d: CastDevice) => string,
) => {
  const groups = new Map<string, CastDevice[]>();
  for (const d of list) {
    const key = holderOf(d).trim() || UNFILED;
    const bucket = groups.get(key);
    if (bucket) bucket.push(d); else groups.set(key, [d]);
  }
  return [...groups.entries()]
    .map(([key, items]) => ({
      key,
      heading: key === UNFILED
        ? 'Not filed under a classroom yet'
        : key === roomName.trim()
          ? 'In this classroom'
          : `Filed under ${key}`,
      rank: key === roomName.trim() ? 0 : key === UNFILED ? 1 : 2,
      items: items.sort((a, b) => displayLabel(a).localeCompare(displayLabel(b))),
    }))
    .sort((a, b) => a.rank - b.rank || a.heading.localeCompare(b.heading));
};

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
  // "classroom id:screen id" while a display is being moved out of another classroom and into this one.
  const [moveBusy, setMoveBusy] = useState('');
  /* Which classroom's list of the REST of the campus's displays is open, by classroom id. A room with
     three TVs showed four rows because every display ever paired on the campus was listed in the open,
     so the picker now leads with this room's own and keeps the others behind one line. */
  const [openOthers, setOpenOthers] = useState('');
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

  /** The rows the picker under a classroom shows: what is already filed under this room number first,
      then every other registered display. Two things this fixes that the old list got wrong —
      it was filtered to displays with casting switched on, so a room's own ticked displays (a role box
      registers hardware that has not reported in yet, so casting is still off) vanished from its own
      list and only the other rooms' TVs were left to look at; and a display whose record was deleted
      under Screen Management while its tick stayed here could not be unticked at all, because it had
      no row. Both are shown, from what the classroom itself remembers, when the register has no record. */
  const pickerDisplays = (c: CastClassroom): CastDevice[] => {
    const own: CastDevice[] = (c.screens || []).map((s): CastDevice => displays.find((d) => d.id === s.id) || {
      id: s.id,
      name: s.name,
      building: '',
      floor: '',
      location: '',
      deviceType: '',
      connectionStatus: s.connectionStatus,
      lastSeen: '',
      castingEnabled: s.castingEnabled,
      report: null,
      wsConnected: false,
    });
    const shown = new Set(own.map((d) => d.id));
    return [...own, ...displays.filter((d) => !shown.has(d.id))];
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

  /* Move a display that another classroom holds into this one. The rule "a TV stands in one room" is
     kept (the server enforces it: setClassroomScreens refuses a screen another room already lists), but
     a grey, untickable row made the admin open two classrooms, hunt for the room that had taken it and
     click twice — which read as the box hiding things. One tick now does the whole move.
     Two writes in that order because the server only ever accepts one room's own list: out of the old
     room first, then into this one. Should the second write fail, the screen is put back where it was so
     it never ends up belonging to nowhere. */
  const moveDisplay = async (to: CastClassroom, d: CastDevice, from: CastClassroom) => {
    setMoveBusy(`${to.id}:${d.id}`);
    const held = (from.screens || []).map((s) => s.id);
    const mine = (to.screens || []).map((s) => s.id);
    try {
      await updateClassroom(from.id, { screenIds: held.filter((s) => s !== d.id) });
      try {
        await updateClassroom(to.id, { screenIds: [...mine, d.id] });
      } catch (err) {
        await updateClassroom(from.id, { screenIds: held }).catch(() => undefined);
        throw err;
      }
      pushToast(
        `${displayLabel(d)} moved from ${from.name} to ${to.name}. A cast to ${to.name} reaches it, a cast to ${from.name} no longer does.`,
        'success',
      );
    } catch (err: any) {
      pushToast(err?.message || 'That change did not go through.', 'error');
    } finally {
      setMoveBusy('');
      setClassrooms(sortClassrooms(await getClassrooms()));
    }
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

  /* Ticking a part box in a room that already stands in front of him with three TVs must not write a row
     for a TV that does not exist. So before anything is created on paper, a real registered display that
     is filed under no classroom at all is put into this room instead — a television that re-paired itself
     after its app data was cleared, or the very one unticked from this room a minute ago. A display that
     another room holds is left alone here: the list below moves those, where he can see whose room it is
     being taken from. A row on paper is written only when nothing at all is spare — that is the one case
     where it is honest, a projector that is mounted but has never been registered. */
  const adoptLooseDisplay = async (c: CastClassroom, def: typeof ROOM_ROLES[number]): Promise<string | null> => {
    const loose = displays.filter((d) => !(c.screens || []).some((s) => s.id === d.id) && !roomHolding(d.id, c.id));
    if (!loose.length) return null;
    const adopt = loose.find((d) => displayKind(d) === ROLE_KIND[def.suffix])
      // The right kind first; a spare display of any kind after that, in an empty room too. Real hardware
      // standing unfiled somewhere on campus always beats a row written on paper for a screen nobody
      // mounted — the toast says which display was taken, by name, so he can put the box on another one.
      || loose[0];
    if (!adopt) return null;
    await updateClassroom(c.id, { screenIds: [...(c.screens || []).map((s) => s.id), adopt.id] });
    pushToast(
      `${displayLabel(adopt)} is now the ${def.role} of ${c.name} — a cast to ${c.name} reaches it. Not the right display? Untick it and tick the one in the list below.`,
      'success',
    );
    return adopt.id;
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
        const adopted = await adoptLooseDisplay(c, def);
        if (adopted) {
          rolePicks.current[key] = adopted;
        } else if ((c.screens || []).length) {
          /* Every display registered on campus is already filed under some classroom, so there is nothing
             to put in this box. Writing a row anyway is what produced a "306 Projector" that had never
             reported in, which looked like the tick had created a television. Say what is missing instead:
             the box stays off, the room keeps the displays it has, and nothing new appears in the list. */
          pushToast(
            `Nothing is free for the ${def.role.toLowerCase()} in ${c.name}: every display registered is already filed under a classroom. `
            + `Pair the display in ${c.name} from the Faculty Portal, or tick it in the list below to bring one in from another room.`,
            'info',
          );
        } else {
          /* A room with no displays at all and nothing spare on campus: this is a projector or TV that is
             mounted but has never been registered, and the only way to book it is a row on paper. It says
             "Never reported in" so nobody reads it as a working screen, and unticking the box deletes it
             again — that is the flow that works in a room whose hardware was named by hand. */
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
            `${roleScreenName(c.name, def)} is booked for ${c.name}. It has never reported in, so it is a booking `
            + 'on paper until the display itself is registered — a cast to ' + c.name + ' still tries it.',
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

  /** A display already filed under another room, in words: one TV answers to one classroom number. */
  const roomHolding = (screenId: string, exceptId: string) =>
    classrooms.find((o) => o.id !== exceptId && (o.screens || []).some((s) => s.id === screenId));

  /* "Not filed under a classroom yet" is not a state he should have to repair by ticking: a television
     that pairs itself again (its app data cleared, the APK reinstalled) gets a brand-new row and lands
     there, while the room keeps showing the old paper row at Offline. So the moment he opens the hidden
     section of a room — the click that used to end in a hand-tick — the server is asked to file the
     loose display there, and it only does so when it can be certain (see adoptClassroomDisplay). Once
     per room, because after the first answer the room has a live display and nothing would move. */
  const askedRoom = useRef<Set<string>>(new Set());

  useEffect(() => {
    const id = openOthers;
    if (!id) return;
    const room = classrooms.find((c) => c.id === id);
    if (!room || askedRoom.current.has(id)) return;
    // A room with a display that has actually answered is already wired up; a loose TV belongs elsewhere.
    if ((room.screens || []).some((s) => hasReportedIn(s.id))) return;
    askedRoom.current.add(id);
    void (async () => {
      try {
        const out = await adoptClassroomDisplay(id);
        setClassrooms(sortClassrooms(await getClassrooms()));
        if (out?.adopted) {
          pushToast(`${out.adopted.name} is filed under ${room.name} automatically — nothing to tick. Its old row was kept and renamed, nothing was deleted.`, 'success');
        } else if (out?.waiting) {
          pushToast(`${out.waiting} display(s) are online and filed under no classroom, so none could be chosen for ${room.name} without guessing. Move one in below.`, 'info');
        }
      } catch {
        // The list is unchanged; the manual tick below still works exactly as it did.
      }
    })();
  }, [openOthers, classrooms, pushToast]);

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
                /* This room's own displays and the rest of the campus's, kept apart. Listing every display
                   ever paired in the open was the complaint: a classroom with three TVs saw four rows and
                   could not tell which three to tick. By default only what is filed under this number shows;
                   the others stay behind one line until someone wants to move one in. */
                const claims = claimsFor(c);
                const groups = displaysByClassroom(pickerDisplays(c), c.name, (d) => {
                  if ((c.screens || []).some((s) => s.id === d.id)) return c.name;
                  const holder = roomHolding(d.id, c.id);
                  return holder ? holder.name : '';
                });
                const own = groups.filter((g) => g.rank === 0);
                const others = groups.filter((g) => g.rank > 0);
                const otherCount = others.reduce((n, g) => n + g.items.length, 0);
                const opened = openOthers === c.id;
                const shown = opened ? [...own, ...others] : own;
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
                          /* Which display, if any, plays this part — the same calculation that fills the
                             ticked rows below, so the two can no longer tell different stories. */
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
                                {/* Said by name, not just "ticked": in a room whose TVs kept their pairing
                                    names, the box is filled by hardware the editor never named, and seeing
                                    which TV it stands for is the difference between a tick he trusts and a
                                    tick he has to go and check at the door. */}
                                <span className="block text-[11px] font-normal text-[#8A7A98] truncate">
                                  {claim ? filedLabel(claim) : `No ${def.role.toLowerCase()} filed here yet`}
                                </span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                      {/* A room may hold more than three displays (a lab with six monitors). Those extra
                          ones are not a fault and not a phantom — they take the cast too — but a box above
                          cannot stand for them, so they are said out loud here instead of leaving a ticked
                          row with nothing to point at. */}
                      {claims.extra.length ? (
                        <p className="mt-1.5 text-[11px] text-[#8A7A98] leading-snug">
                          {claims.extra.length === 1
                            ? `${filedLabel(claims.extra[0])} is also filed under ${c.name}`
                            : `${claims.extra.map(filedLabel).join(', ')} are also filed under ${c.name}`}
                          {' '}— not one of the three parts above, but a cast to {c.name} reaches
                          {' '}{claims.extra.length === 1 ? 'it' : 'them'} as well. Untick {claims.extra.length === 1 ? 'it' : 'them'} in the list below to take {claims.extra.length === 1 ? 'it' : 'them'} out.
                        </p>
                      ) : null}
                      <span className="block text-[12px] font-semibold text-[#645573] mt-3 mb-1">
                        Or pick a display that is already paired
                      </span>
                      {/* What ticking does, said plainly: the two boxes above and here are two ways of doing
                          the same thing, and which one to use is not obvious from the names. */}
                      <span className="block text-[11px] text-[#8A7A98] leading-snug mb-1.5">
                        Tick exactly the displays standing in {c.name} — a cast to {c.name} goes to the ticked
                        ones and nothing else. The three boxes above and the rows here are the same list seen
                        two ways: a box is ticked when a display below is standing in this room for that part,
                        and it says which one by name. If a TV you are standing in front of is not here, open
                        the line below and tick it: it moves to {c.name} and stops answering the other
                        classroom number, because one TV answers one number at a time.
                      </span>
                      {displays.length === 0 && (c.screens || []).length === 0 ? (
                        <p className="text-[12px] text-[#8A7A98] leading-snug">
                          Nothing registered under Screen Management yet. Tick the roles above to give this
                          classroom its own projector / TVs, or register the hardware first and file it here.
                        </p>
                      ) : shown.length === 0 ? (
                        <p className="text-[12px] text-[#8A7A98] leading-snug">
                          Nothing is filed under {c.name} yet, so a cast to {c.name} has nowhere to display.
                          Tick the roles above to give this room its own projector and TVs, or open the line
                          below and tick a TV that is already paired somewhere else on campus.
                        </p>
                      ) : (
                        /* Grouped by the classroom it already belongs to, and one display per row in two
                           wide columns, so the names are read instead of guessed. The box is tall enough to
                           show a dozen at a time and still scrolls when there are more. */
                        <div className="max-h-[320px] overflow-y-auto rounded-xl border border-[#E6E0EC] bg-white">
                          {shown.map((g) => (
                            <div key={g.key} className="border-b border-[#F0EBF4] last:border-b-0">
                              <div className="sticky top-0 z-10 flex items-baseline gap-2 bg-[#F7F3FA] px-3 py-1.5 border-b border-[#F0EBF4]">
                                <span className="text-[11px] font-semibold uppercase tracking-wide text-[#500071]">{g.heading}</span>
                                <span className="text-[11px] text-[#8A7A98]">
                                  {g.items.length} {g.items.length === 1 ? 'display' : 'displays'}
                                </span>
                              </div>
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-2 p-2">
                                {g.items.map((d) => {
                                  const mine = (c.screens || []).some((s) => s.id === d.id);
                                  const holder = mine ? undefined : roomHolding(d.id, c.id);
                                  // A display filed under another classroom is tickable like any other: the
                                  // tick moves it here instead of refusing. Nothing in this list is greyed
                                  // out, because "why is this one hidden from me" was the whole complaint.
                                  const moving = moveBusy === `${c.id}:${d.id}`;
                                  /* A pale border, grey small print and a bare tick mark read as "this one is
                                     switched off for me" — which was the complaint about the hidden list.
                                     Every row now carries its own instruction in purple, in the words the tick
                                     actually performs, so it reads as something to do rather than a status. */
                                  const action = moving
                                    ? 'Moving it here…'
                                    : holder
                                      ? `Tick to move it to ${c.name}`
                                      : mine
                                        ? `Ticked — a cast to ${c.name} reaches it`
                                        : `Tick to add it to ${c.name}`;
                                  return (
                                    <label
                                      key={d.id}
                                      className={`flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-[13px] ${mine
                                        ? 'border-[#500071] bg-[#FAF8FC] text-[#290044]'
                                        : 'border-[#D8CFE2] bg-white text-[#290044] hover:border-[#500071] hover:bg-[#F6F1FA]'} ${moving ? 'opacity-70' : 'cursor-pointer'}`}
                                    >
                                      <input
                                        type="checkbox"
                                        className="mt-0.5 h-[18px] w-[18px] accent-[#500071] shrink-0 cursor-pointer"
                                        checked={mine}
                                        disabled={moving}
                                        onChange={() => (holder ? moveDisplay(c, d, holder) : toggleScreen(c, d.id, !mine))}
                                      />
                                      <span className="min-w-0">
                                        <span className="block font-semibold leading-snug break-words">
                                          {displayLabel(d)}
                                          {d.castingEnabled ? '' : ' (casting off)'}
                                        </span>
                                        <span className="block text-[11px] text-[#6C5B7B] leading-snug mt-0.5 break-words">
                                          {/* "Offline" alone does not say whether this is the TV itself
                                              switched off or an entry nothing ever used. Only the screen list
                                              knows if it ever reported in, so say which of the two it is. */}
                                          {moving
                                            ? 'Moving it here…'
                                            : `${displayFacts(d, holder ? holder.name : '')}${hasReportedIn(d.id) ? '' : ' · never reported in'}`}
                                        </span>
                                        <span className={`block text-[11px] font-semibold leading-snug mt-1 ${mine ? 'text-[#290044]' : 'text-[#500071]'}`}>
                                          {action}
                                        </span>
                                      </span>
                                    </label>
                                  );
                                })}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                      {/* Everything else registered on the campus, on one line instead of in the open. The
                          room's own TVs are the ones to tick day to day; this is only there for the day a TV
                          gets moved between rooms, and it still says what ticking one of them does. */}
                      {otherCount === 0 ? null : (
                        <>
                          <button
                            type="button"
                            onClick={() => setOpenOthers(opened ? '' : c.id)}
                            className="mt-1.5 inline-flex items-center gap-1.5 rounded-lg border border-[#500071]/45 bg-[#F6F1FA] px-3 py-1.5 text-[11px] font-semibold text-[#500071] hover:border-[#500071] hover:bg-[#EFE6F6] active:bg-[#E6DAF0]"
                          >
                            {opened ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                            {opened ? 'Hide' : 'Show'} the {otherCount} other registered {otherCount === 1 ? 'display' : 'displays'}
                          </button>
                          <span className="block text-[11px] text-[#8A7A98] leading-snug mt-1">
                            {opened
                              ? `These ${otherCount === 1 ? 'display answers' : 'displays answer'} another classroom number, or none yet. Ticking one moves it to ${c.name}.`
                              : `Every other display registered on the campus is hidden here, so this list shows only the screens standing in ${c.name}.`}
                          </span>
                        </>
                      )}
                      {/* The count has to say how many will actually answer. A ticked role box creates a
                          screen on paper only — it has no hardware behind it and has never reported in — so
                          "goes to all 3 of these" was promising a cast that nothing displayed. Screens that
                          have reported at least once are the ones that answer. */}
                      <p className="text-[11px] text-[#8A7A98] mt-1 leading-snug">
                        {(() => {
                          const listed = (c.screens || []).length;
                          const real = (c.screens || []).filter((s) => hasReportedIn(s.id)).length;
                          if (!listed) return 'Tick every TV or projector that carries this classroom number.';
                          if (!real) return `${c.name} has ${listed} screen${listed === 1 ? '' : 's'} on paper (from the role boxes above), but no display has reported in yet — a cast here has nothing to show itself on until real hardware is ticked.`;
                          const paper = listed - real;
                          return `A cast to ${c.name} reaches the ${real} display${real === 1 ? '' : 's'} here that ${real === 1 ? 'has' : 'have'} reported in${paper ? `, out of ${listed} ticked in total (${paper} still on paper only).` : '.'}`;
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
