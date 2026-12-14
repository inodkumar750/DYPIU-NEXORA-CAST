/**
 * Smart Cast client. Talks to /api/v1/casting on the same API as the rest of the CMS,
 * and builds the /ws/cast signaling URL. WebRTC media never goes through the server.
 */
import { API_ORIGIN, API_BASE, ApiError, getAuthToken, getDeviceKey } from './signageApi';

export { API_ORIGIN, ApiError };

export interface CastReport {
  webrtc: boolean;
  receiver: string;
  at: string;
}

export interface CastDevice {
  id: string;
  name: string;
  building: string;
  floor: string;
  location: string;
  deviceType: string;
  connectionStatus: 'Online' | 'Offline' | string;
  lastSeen: string;
  castingEnabled: boolean;
  report: CastReport | null;
  wsConnected: boolean;
  /** The classroom this display is filed under ("A612"), empty when it stands on its own. */
  classroom?: string;
}

export interface CastSession {
  id: string;
  screenId: string;
  facultyUserId: string;
  lectureId: string | null;
  status: 'Waiting' | 'Connecting' | 'Live' | 'Ended' | 'Failed';
  endReason: string;
  startedAt: string;
  endedAt: string | null;
  facultyName?: string;
  screenName?: string;
  subject?: string;
  classLabel?: string;
  building?: string;
  floor?: string;
  alive?: boolean;
}

export interface CastLecture {
  id: string;
  facultyUserId: string;
  facultyName?: string;
  /* A lecture's classroom may be typed text from a timetable sheet with no registered display yet,
     so screenId can be empty; roomName is whichever of the two the campus actually knows. */
  screenId: string | null;
  screenName?: string | null;
  roomLabel?: string | null;
  roomName?: string | null;
  /** The Smart Cast classroom this room text matches, when the room is on the classroom list — even
      when nothing is filed under it yet, which is what lets the portal pick the room by itself. */
  classroomId?: string | null;
  subject: string;
  classLabel: string;
  department: string;
  status: string;
  startTime: string;
  endTime: string;
  lectureDate?: string;
  /** "YYYY-MM-DD HH:MM" in campus time, straight from the server clock. */
  startAt?: string;
  endAt?: string;
}

export interface CastLogRow {
  id?: string;
  action: string;
  detail: string;
  screenId: string | null;
  facultyUserId: string | null;
  actor: string;
  createdAt: string;
}

export interface CastOverview {
  now: { date: string; time: string };
  stats: { devicesOnline: number; devicesOffline: number; castingEnabled: number; liveSessions: number };
  devices: CastDevice[];
  activeSessions: CastSession[];
  todayLectures: CastLecture[];
  recentActivity: CastLogRow[];
}

export interface TimetableEntry {
  id: string;
  facultyUserId: string;
  facultyName: string;
  /* Either kind of classroom is allowed: a registered display, or typed text from a sheet. */
  screenId: string | null;
  screenName: string | null;
  roomLabel: string | null;
  roomName: string | null;
  building: string;
  floor: string;
  department: string;
  /* Which year of study this slot belongs to ("Semester 1"), the other half of how the college files
     its timetables: one sheet per department per semester. Empty on slots from a sheet that never
     said either, which the filters show as "No semester". */
  semester: string;
  subject: string;
  classLabel: string;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  status: string;
  notes: string;
}

export interface FacultyProfile {
  userId: string;
  name: string;
  email: string;
  role: string;
  facultyId: string;
  department: string;
  subject: string;
  defaultScreenId: string | null;
  defaultScreenName: string | null;
  canCast: number | boolean;
}

export interface DisplayState {
  screenId: string;
  name: string;
  /* The classroom this display is filed under in the Smart Cast classroom list ("344"), empty when
     the admin has not linked it to a classroom; it is how a teacher recognises the room. */
  classroom?: string;
  building: string;
  floor: string;
  online: boolean;
  wsConnected: boolean;
  castingEnabled: boolean;
  webrtcCapable: boolean | null;
  lastSeen: string;
  ready: boolean;
  blocker: string;
}

export interface CastAlert {
  id: string;
  lectureId: string;
  kind: 'lecture-soon' | 'lecture-start';
  subject: string;
  classLabel: string;
  screenName: string;
  roomLabel: string;
  /* The classroom as the campus knows it: the display name, or the typed room from the sheet. */
  roomName: string;
  screenId: string | null;
  startTime: string;
  /** Stamp of the reminder that produced this alert. It changes every reminderRepeatMinutes while the
      class has not been cast, which is how the portal knows this is a new reminder and not the same
      one it already notified about. */
  nudge: string;
  receiverReady: boolean;
  text: string;
}

export interface FacultyPortal {
  now: { date: string; time: string };
  user: { id: string; name: string; email: string };
  profile: {
    userId: string;
    facultyId: string;
    department: string;
    subject: string;
    defaultScreenId: string | null;
    defaultScreenName: string | null;
    canCast: number | boolean;
  } | null;
  todayLectures: CastLecture[];
  /** This teacher's own timetable for Monday to Sunday of the current week, in date order. Today's
      entry is the same list as todayLectures; the other days exist so an empty day can say where the
      classes actually are instead of looking like the schedule vanished. Reference only - a class can
      be cast on its own day, not on another day. */
  week: { date: string; lectures: WeekLecture[] }[];
  current: CastLecture | null;
  next: CastLecture | null;
  displays: DisplayState[];
  /** Rooms on the teacher's timetable, with every display filed under them. The portal offers the
      classroom number as ONE choice ("A612 — 3 screens"); starting it casts all of them at once. */
  classrooms: ClassroomOption[];
  activeSession: CastSession | null;
  canCast: boolean;
}

/** One class on the week strip: enough to read, not enough to cast from (see FacultyPortal.week). */
export interface WeekLecture {
  date: string;
  startTime: string;
  endTime: string;
  subject: string;
  classLabel: string;
  status: string;
  roomName: string | null;
}

/** A classroom offered to the faculty: the room number plus the state of each screen in it. */
export interface ClassroomOption {
  classroomId: string;
  name: string;
  screens: DisplayState[];
  /** How many of those screens could take the cast right now. */
  readyCount: number;
  /** True for a room on the teacher's timetable that no display is filed under yet: it is listed so
      the picker is not empty, but it cannot take a cast until the admin registers a screen for it. */
  noDisplay?: boolean;
  /** False for a room the teacher is NOT scheduled in today but which has a working display filed
      under it, so it is offered under its own heading: an exam, an invigilation, a room swapped at the
      last minute. The cast from such a room needs "this class is not on today's list". */
  scheduledToday?: boolean;
}

export type IceServer = { urls: string };

interface Options {
  method?: string;
  body?: unknown;
  query?: Record<string, string | number | undefined>;
}

async function call<T>(path: string, opts: Options = {}): Promise<T> {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.query || {})) {
    if (v !== undefined && v !== '') params.set(k, String(v));
  }
  const qs = params.toString();
  const token = getAuthToken();
  const res = await fetch(`${API_BASE}/casting${path}${qs ? `?${qs}` : ''}`, {
    method: opts.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON response */
  }
  if (!res.ok || json?.success === false) {
    if (res.status === 401 && token) {
      window.dispatchEvent(new CustomEvent('campuscast:unauthorized'));
    }
    throw new ApiError(json?.error || `Request failed (${res.status})`, res.status);
  }
  return json as T;
}

/**
 * Multipart variant of `call` for the timetable sheet upload. FormData must not carry a
 * Content-Type header (the browser adds the boundary itself), so this cannot reuse `call`.
 */
async function callForm<T>(path: string, form: FormData): Promise<T> {
  const token = getAuthToken();
  const res = await fetch(`${API_BASE}/casting${path}`, {
    method: 'POST',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: form,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.success === false) {
    if (res.status === 401 && token) window.dispatchEvent(new CustomEvent('campuscast:unauthorized'));
    throw new ApiError(json?.error || `Upload failed (${res.status})`, res.status);
  }
  return json as T;
}

/* ─────────────────── Admin: dashboard & devices ─────────────────── */

export const getCastOverview = () => call<CastOverview>('/overview');
export const getCastDevices = () => call<{ devices: CastDevice[] }>('/devices').then((r) => r.devices || []);
export const setCastingEnabled = (screenId: string, castingEnabled: boolean) =>
  call<{ castingEnabled: boolean }>(`/devices/${encodeURIComponent(screenId)}`, { method: 'PATCH', body: { castingEnabled } });

export interface DeviceTestResult {
  httpOnline: boolean;
  signalingConnected: boolean;
  webrtcCapable: boolean | null;
  castingEnabled: boolean;
  lastSeen: string;
  verdict: string;
}
export const testCastDevice = (screenId: string) =>
  call<DeviceTestResult>(`/devices/${encodeURIComponent(screenId)}/test`, { method: 'POST' });

export const getCastSessions = (limit = 50) =>
  call<{ sessions: CastSession[]; now?: { date: string; time: string } }>('/sessions', { query: { limit } });
export const terminateCastSession = (id: string) =>
  call<{ success: true }>(`/sessions/${encodeURIComponent(id)}/terminate`, { method: 'POST' });
export const getCastLogs = (limit = 80) =>
  call<{ logs: CastLogRow[] }>('/logs', { query: { limit } }).then((r) => r.logs || []);
export const getIceServers = () => call<{ iceServers: IceServer[] }>('/ice').then((r) => r.iceServers || []);

/**
 * "Open the classroom screen by itself" — the admin's choice, stored in the university settings
 * alongside the rest of the campus options. The display can open itself at class time; the
 * faculty's laptop still needs a person to press START CASTING (the browser demands it).
 */
export const getAutoOpenTv = () =>
  call<{ castAutoOpenTv: boolean }>('/settings/auto-open').then((r) => Boolean(r.castAutoOpenTv));
export const setAutoOpenTv = (castAutoOpenTv: boolean) =>
  call<{ castAutoOpenTv: boolean }>('/settings/auto-open', { method: 'PATCH', body: { castAutoOpenTv } });

/* ─────────────────── Admin: timetable ─────────────────── */

export interface TimetableBody {
  facultyUserId: string;
  /** Pick a registered display, and/or type the classroom as it is written on the door. Both optional. */
  screenId?: string;
  roomLabel?: string;
  department?: string;
  /** Written as "Semester N" by the server whatever is typed here ("sem 2", "II" all land the same). */
  semester?: string;
  subject?: string;
  classLabel?: string;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  notes?: string;
  force?: boolean;
}

/** One department × semester value the saved timetable actually contains, with its slot count. */
export interface TimetableFacet {
  value: string;
  slots: number;
}

/* Filters for the Timetable tab, taken from what is on file rather than a fixed list — so a college
   that runs "BCA" and "BBA" up to semester 8 sees exactly those, nothing to type. A "" value means
   slots whose sheet never named a department or semester. */
export const getTimetableFacets = () =>
  call<{ departments: TimetableFacet[]; semesters: TimetableFacet[] }>('/timetable/facets')
    .then((r) => ({ departments: r.departments || [], semesters: r.semesters || [] }));

export const getTimetable = (query?: {
  day?: number;
  facultyUserId?: string;
  screenId?: string;
  classroomId?: string;
  department?: string;
  semester?: string;
}) => call<{ entries: TimetableEntry[] }>('/timetable', { query }).then((r) => r.entries || []);
export const createTimetableEntry = (body: TimetableBody) =>
  call<{ id: string }>('/timetable', { method: 'POST', body });
export const updateTimetableEntry = (id: string, body: Partial<TimetableBody>) =>
  call<{ success: true }>(`/timetable/${encodeURIComponent(id)}`, { method: 'PATCH', body });
export const cancelTimetableEntry = (id: string, reason?: string) =>
  call<{ success: true }>(`/timetable/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: { reason } });
export const substituteTimetableEntry = (id: string, facultyUserId: string, force?: boolean) =>
  call<{ success: true }>(`/timetable/${encodeURIComponent(id)}/substitute`, { method: 'POST', body: { facultyUserId, force } });
export const cancelLecture = (id: string, reason?: string) =>
  call<{ success: true }>(`/lectures/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: { reason } });
export const rescheduleLecture = (id: string, body: { date: string; startTime: string; endTime: string; force?: boolean }) =>
  call<{ success: true }>(`/lectures/${encodeURIComponent(id)}/reschedule`, { method: 'POST', body });

/* ─────────────── Admin: classroom list (typed, not the display list) ─────────────── */

/**
 * A classroom as the campus writes it on the door. This is its own list — a room exists here whether
 * or not a TV has been registered in it; `screenId` is only the optional link to one.
 */
/** One display filed under a classroom ("A612 TV-1", "A612 Projector"). */
export interface CastClassroomScreen {
  id: string;
  name: string;
  connectionStatus: string;
  castingEnabled: boolean;
}

export interface CastClassroom {
  id: string;
  name: string;
  /** How it got here: typed by an admin, from a sheet, or saved with a timetable slot. */
  source: 'manual' | 'sheet' | 'slot' | string;
  screenId: string | null;
  screenName: string | null;
  screenStatus: string | null;
  addedOn: string;
  /** Active timetable slots that name this room. */
  slots: number;
  /** Every display filed under this room number — the group a cast fans out to. */
  screens: CastClassroomScreen[];
  screenCount: number;
}

export const getClassrooms = () => call<{ classrooms: CastClassroom[] }>('/classrooms').then((r) => r.classrooms || []);
/** Type a classroom and add it. Adding a room that is already listed is not an error. */
export const addClassroom = (name: string) =>
  call<{ id: string; name: string; existed: boolean }>('/classrooms', { method: 'POST', body: { name } });
export const updateClassroom = (id: string, body: { name?: string; screenId?: string; screenIds?: string[] }) =>
  call<{ name: string }>(`/classrooms/${encodeURIComponent(id)}`, { method: 'PATCH', body });
export const removeClassroom = (id: string) =>
  call<{ removed: true }>(`/classrooms/${encodeURIComponent(id)}`, { method: 'DELETE' });

/**
 * Ask the server to file the loose television in this room, instead of the admin ticking it in.
 *
 * The room whose card he has opened is the room he is standing in, which is the one fact the periodic
 * repair cannot know and refuses to guess. So the server only moves a display when it can be certain:
 * the room has no display that has ever answered, and exactly one online, casting-ready display belongs
 * to no room (or exactly one whose own name carries this room's number). Otherwise nothing moves and
 * `adopted` comes back null — which is an honest "not yet", not a failure.
 */
export const adoptClassroomDisplay = (id: string) =>
  call<{ adopted: { id: string; name: string } | null; waiting: number }>(
    `/classrooms/${encodeURIComponent(id)}/adopt`, { method: 'POST' });

/* ─────────────── Admin: bulk timetable import (manual form above unchanged) ─────────────── */

/** One sheet row as the server read it. `status` decides the colour, `reason` says why. */
export interface ImportRow {
  row: number;
  day: number | null;
  dayName: string;
  subject: string;
  classLabel: string;
  department: string;
  /** Which year of study this row was filed under ("Semester 1") — from the sheet or from the dialog. */
  semester?: string;
  notes: string;
  sheetFaculty: string;
  sheetEmail: string;
  sheetRoom: string;
  faculty: string;
  facultyEmail: string;
  /** True when the sheet named no e-mail and `facultyEmail` was built from the name at the domain you typed. */
  emailBuilt?: boolean;
  screenId: string | null;
  screenLabel: string;
  /** The classroom as typed on the sheet when no registered display matched it. */
  roomLabel?: string;
  start: string;
  end: string;
  /** `update` = this row matches a slot already in the timetable and would change it; `duplicate` = it
   *  matches one and would change nothing; `skipped` = left as it is because "add only what is new" was
   *  chosen for a row that would have changed an existing slot. */
  status: 'ok' | 'newfaculty' | 'clash' | 'duplicate' | 'update' | 'skipped' | 'error';
  reason: string;
  /** The Faculty ID exactly as this row writes it — kept apart from `sheetFaculty` because correcting a
   *  name and correcting a Faculty ID are two different changes to the account. */
  sheetFacultyId?: string;
  /** What this row would correct on the account it matched: `'name'`, `'id'`, `'name+id'`, or absent
   *  when the account already says exactly what the sheet says. Only a Faculty account can be corrected. */
  facultyChange?: 'name' | 'id' | 'name+id';
  /** The old and new spelling behind `facultyChange`, so the preview can show "Vinod → Abhinav". */
  accountWillChange?: { name: string; facultyId: string; fromName: string; fromFacultyId: string };
  /** The account's name and Faculty ID as the portal holds them now. */
  accountName?: string;
  accountFacultyId?: string;
  facultyUserId: string | null;
  /** The slot in the timetable this row matched, when it matched one. */
  existingId?: string;
}

/** A slot this department+semester still holds that the uploaded sheet no longer mentions. */
export interface StaleSlot {
  id: string;
  faculty: string;
  subject: string;
  classroom: string;
  dayName: string;
  day: number;
  start: string;
  end: string;
}

/** How the sheet is applied: new classes only, or the sheet winning its whole timetable. */
export type ImportMode = 'append' | 'replace';

export interface ImportSummary {
  total: number;
  ok: number;
  newfaculty: number;
  clash: number;
  duplicate: number;
  error: number;
  /** Rows whose classroom is typed text (kept, but nothing to cast to until a display is registered). */
  typedRooms?: number;
  /** Rows whose classroom is already in the Smart Cast classroom list, so they reach its displays. */
  classroomSlots?: number;
  /** Rows that named no classroom at all (kept, remind only). */
  roomless?: number;
  /** Distinct classrooms this sheet names; they join the classroom list when the sheet is saved. */
  classrooms?: number;
  /** What the whole sheet is filed under, from the dialog or worked out of the sheet itself. */
  department?: string;
  semester?: string;
  /** Rows that would change a slot already in the timetable (they become updates in replace mode). */
  update?: number;
  /** All rows matching a slot already in the timetable — updates and exact repeats together. */
  already?: number;
  /** True when both department and semester are known, i.e. this sheet speaks for a whole timetable. */
  scoped?: boolean;
  /** Slots in that department+semester the sheet no longer mentions. */
  staleCount?: number;
  /** Accounts this sheet corrects (a name or Faculty ID spelt differently), counted once each. */
  corrected?: number;
}

/** A faculty account the timetable sheet corrects: its name, its Faculty ID, or both. Nothing else on
 *  the account is touched, and only an account whose role is Faculty can be corrected this way. */
export interface CorrectedAccount {
  id: string;
  /** The name and Faculty ID after the correction. */
  name: string;
  facultyId: string;
  email: string;
  /** The old values, empty when that one did not change. */
  fromName?: string;
  fromFacultyId?: string;
}

export interface ImportPreview {
  sheetName: string;
  /** "grid" = a timetable drawn as days down / periods across, converted by the server before reading. */
  layout?: 'grid' | 'columns';
  headerRow: number;
  /** Which column of their sheet the server matched to each field, e.g. { facultyEmail: "Email" }. */
  columns: Record<string, string>;
  rows: ImportRow[];
  /** Only when the sheet is filed under both a department and a semester — see ImportSummary.scoped. */
  stale?: StaleSlot[];
  summary: ImportSummary;
}

export interface CreatedAccount {
  id: string;
  name: string;
  email: string;
  password: string;
  /** True when the sheet had no e-mail column and this address was built from the name. */
  builtFromName?: boolean;
}

export interface ImportResult {
  /** Which choice was actually applied. */
  mode?: ImportMode;
  created: number;
  /** Slots the sheet rewrote where they stood (replace mode only). */
  updated?: number;
  /** Exact repeats whose department/semester labels were brought up to date (replace mode only). */
  refreshed?: number;
  /** Slots cancelled because this sheet no longer lists them (only when that was ticked). */
  cancelled?: number;
  overridden: number;
  accounts: CreatedAccount[];
  /** Accounts this sheet corrected — renamed, re-tagged with a new Faculty ID, or both. */
  renamed?: CorrectedAccount[];
  /** Corrections that could not be written (the lectures were still imported). Shown as a notice. */
  accountErrors?: string[];
  duplicates: number;
  skipped: number;
  /** How many saved slots carry a typed classroom instead of a registered display. */
  typedRooms?: number;
  /** How many saved slots sit in a classroom already on the classroom list (they reach its displays). */
  classroomSlots?: number;
  /** How many classrooms this sheet put into the Smart Cast classroom list. */
  classroomsAdded?: number;
  rows: ImportRow[];
  summary: ImportSummary;
}

function sheetForm(file: File, extra: Record<string, string | undefined> = {}) {
  const form = new FormData();
  form.append('file', file, file.name);
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) form.append(k, v);
  return form;
}

/**
 * Check the whole sheet and report every row, without writing anything.
 * `facultyDomain` is the college e-mail domain used to build an address from a name when the sheet
 * names no e-mail (for example `dypiu.ac.in`).
 */
/* What the admin picked in the upload dialog. Both are optional: left on "From the sheet" nothing is
   sent and the server works the tag out of the rows, the sheet tab and its title rows. */
export interface SheetTags {
  department?: string;
  semester?: string;
}

const tagFields = (opts: SheetTags) => ({
  department: opts.department?.trim() || undefined,
  semester: opts.semester?.trim() || undefined,
});

export const previewTimetableImport = (
  file: File,
  opts: { createFaculty?: boolean; facultyDomain?: string } & SheetTags = {}
) =>
  callForm<ImportPreview>('/timetable/import/preview',
    sheetForm(file, {
      createFaculty: opts.createFaculty ? 'true' : undefined,
      facultyDomain: opts.facultyDomain?.trim() || undefined,
      ...tagFields(opts),
    }));

/**
 * Save the usable rows. `force` is honoured by the server only for Super/IT Administrators.
 * `mode` is the answer to "this is already in the timetable": 'append' adds only what is new and leaves
 * the matching slots alone, 'replace' lets the sheet win its own classes — each match rewrites the slot
 * it matched instead of being inserted again. `removeStale` (replace only) also cancels the slots this
 * department+semester still holds that the sheet no longer mentions.
 */
export const commitTimetableImport = (
  file: File,
  opts: {
    createFaculty?: boolean;
    force?: boolean;
    facultyDomain?: string;
    mode?: ImportMode;
    removeStale?: boolean;
  } & SheetTags = {}
) =>
  callForm<ImportResult>('/timetable/import/commit',
    sheetForm(file, {
      createFaculty: opts.createFaculty ? 'true' : undefined,
      force: opts.force ? 'true' : undefined,
      facultyDomain: opts.facultyDomain?.trim() || undefined,
      mode: opts.mode === 'replace' ? 'replace' : undefined,
      removeStale: opts.removeStale && opts.mode === 'replace' ? 'true' : undefined,
      ...tagFields(opts),
    }));

/**
 * The blank sheet to fill in. Fetched with the session token and handed over as a local download,
 * because a plain link could not carry the Authorization header.
 */
export async function downloadTimetableTemplate(): Promise<void> {
  const token = getAuthToken();
  const res = await fetch(`${API_BASE}/casting/timetable/import/template`, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (!res.ok) throw new ApiError(`Could not get the template (${res.status})`, res.status);
  const text = await res.text();
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'nexora-timetable-template.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/* ─────────────────── Admin: faculty management ─────────────────── */

export const getFacultyProfiles = () =>
  call<{ faculty: FacultyProfile[] }>('/faculty').then((r) => r.faculty || []);
export const getFacultyAccounts = () =>
  call<{ accounts: { userId: string; name: string; email: string; role: string }[] }>('/faculty/accounts').then((r) => r.accounts || []);
export interface FacultyProfileBody {
  userId: string;
  facultyId?: string;
  department?: string;
  subject?: string;
  defaultScreenId?: string;
  canCast?: boolean;
}
export const saveFacultyProfile = (body: FacultyProfileBody) =>
  call<{ success: true }>('/faculty', { method: 'POST', body });
export const removeFacultyProfile = (userId: string) =>
  call<{ success: true }>(`/faculty/${encodeURIComponent(userId)}`, { method: 'DELETE' });

/* ─────────────────── Faculty portal & sessions ─────────────────── */

export const getFacultyPortal = () => call<FacultyPortal>('/me/portal');
export const getFacultyAlerts = () => call<{ alerts: CastAlert[] }>('/me/alerts').then((r) => r.alerts || []);
export const getMyDisplay = (screenId: string) =>
  call<{ display: DisplayState }>(`/me/display/${encodeURIComponent(screenId)}`).then((r) => r.display);
export const getMyLectures = () => call<{ lectures: CastLecture[] }>('/me/lectures').then((r) => r.lectures || []);

/**
 * Pair the display showing this six-character code, from the cast card.
 *
 * The server registers the screen, switches casting on for it and files it under the classroom this
 * teacher is teaching in today, so the answer is the display exactly as `/me/display/:id` reports it —
 * usually still "offline", because the TV needs a few seconds to notice it has been adopted. Callers
 * watch it with `getMyDisplay` until it says ready.
 *
 * A wrong or expired code rejects with the server's own sentence (`ApiError`), which is the wording the
 * card shows: it names what to look at on the TV rather than "invalid input".
 */
export interface PairedDisplay {
  screenId: string;
  display: DisplayState | null;
  classroom: string;
  /* False when the code had already been adopted (IT paired this TV a minute ago): the existing
     display comes back instead of a second registration for the same TV. */
  created: boolean;
  message: string;
}

/**
 * `classroom` is the room the teacher is standing in, when the portal knows it — the room he picked, or
 * the room of the class he has selected. It is worth sending: the server files the display under that
 * room, and a cast to the room then reaches it. Left out, the server has to work the room out from
 * today's timetable, and a teacher with no class booked at that hour pairs three televisions that
 * belong to no group — after which a cast can only go to one of them.
 */
export const pairDisplayByCode = (code: string, classroom?: string) =>
  call<PairedDisplay>('/me/pair', { method: 'POST', body: classroom ? { code, classroom } : { code } });
export const getMyCastHistory = () => call<{ sessions: CastSession[] }>('/me/history').then((r) => r.sessions || []);

/* ─────────────────── Faculty portal: real Web Push ─────────────────── */

/**
 * The server's VAPID identity. `publicKey` is null until the API has generated (or been given)
 * one, and `reason` then says why — the portal shows that text instead of pretending push works.
 */
export interface PushIdentity {
  publicKey: string | null;
  reason: string | null;
}
export const getPushIdentity = () => call<PushIdentity>('/me/push-key');

export const savePushSubscription = (body: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
  call<{ success: true }>('/me/push-subscription', { method: 'POST', body });

export const forgetPushSubscription = (endpoint: string) =>
  call<{ success: true }>('/me/push-subscription', { method: 'DELETE', body: { endpoint } });

/** VAPID keys arrive base64url; PushManager wants raw bytes. */
export function urlBase64ToBytes(base64url: string): Uint8Array {
  const padded = base64url.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/** Browsers registered for this account — what the portal reports as "armed" devices. */
export interface PushDevice {
  id: string;
  userAgent: string;
  fails: number;
  updatedAt: string;
}
export const getPushDevices = () =>
  call<{ devices: PushDevice[] }>('/me/push-devices').then((r) => r.devices || []);

/**
 * Whether this server can send lecture reminders by mail, and the address they would go to. The
 * portal shows the truth instead of a promise: mail needs the college mail server set on the
 * server (SMTP_HOST and friends), which only IT can do.
 */
export interface MailStatus {
  ready: boolean;
  to: string;
}
export const getMailStatus = () => call<MailStatus>('/me/mail-status');

/**
 * Ask the server to send one reminder to this browser through the push service — the same path a
 * class reminder takes, so a green result means a closed Chrome will really be notified.
 */
export const sendPushTest = () =>
  call<{ delivered: number; total: number; reason: string | null }>('/me/push-test', { method: 'POST' });

/**
 * Ask this browser for a push subscription and register it with the account.
 * Returns 'ok', 'unsupported' (no worker / no push API / not a secure origin),
 * 'denied' (the faculty dismissed the permission) or 'unavailable' with the server's reason.
 */
export async function armBrowserPush(): Promise<{ ok: boolean; status: string; reason?: string }> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !window.isSecureContext) {
    return { ok: false, status: 'unsupported' };
  }
  const identity = await getPushIdentity();
  if (!identity.publicKey) return { ok: false, status: 'unavailable', reason: identity.reason || 'the server has no push key' };

  const registration = (await navigator.serviceWorker.ready) as ServiceWorkerRegistration;
  const existing = await registration.pushManager.getSubscription();
  if (existing && existing.expirationTime !== null) {
    // Refresh what the server holds; the endpoint can change after a browser update.
    await savePushSubscription({ endpoint: existing.endpoint, keys: keyPairOf(existing) }).catch(() => undefined);
    return { ok: true, status: 'ok' };
  }
  const permission = await navigator.permissions
    .query({ name: 'notifications' as PermissionName })
    .then((r) => r.state)
    .catch(() => Notification?.permission || 'denied');
  if (permission === 'denied') return { ok: false, status: 'denied' };

  try {
    const sub = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToBytes(identity.publicKey) as BufferSource,
    });
    const json = sub.toJSON();
    await savePushSubscription({
      endpoint: sub.endpoint,
      keys: { p256dh: json.keys?.p256dh || '', auth: json.keys?.auth || '' },
    });
    return { ok: true, status: 'ok' };
  } catch (err: any) {
    return { ok: false, status: 'failed', reason: err?.message || 'this browser refused the push subscription' };
  }
}

function keyPairOf(sub: PushSubscription) {
  const json = sub.toJSON();
  return { p256dh: json.keys?.p256dh || '', auth: json.keys?.auth || '' };
}

export async function disarmBrowserPush(): Promise<boolean> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return false;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    const sub = await registration?.pushManager.getSubscription();
    if (!sub) return true;
    await forgetPushSubscription(sub.endpoint).catch(() => undefined);
    return sub.unsubscribe();
  } catch {
    return false;
  }
}

export interface StartedSession {
  id: string;
  screenId: string;
  facultyUserId: string;
  lectureId: string | null;
  status: string;
  /** Which display in the classroom this session belongs to ("A612 TV-2"). */
  screenName?: string;
  notified?: boolean;
}

/** A display in the chosen classroom that could not take the cast, and why. */
export interface SkippedScreen {
  screenId: string;
  name: string;
  reason: string;
}

export interface StartCastResult {
  /** First session — kept for old callers; a classroom cast has one session per screen. */
  session: StartedSession;
  /** Every session opened by this press (one per display in the classroom). */
  sessions?: StartedSession[];
  /** Screens in the classroom that were not ready or were busy. */
  skipped?: SkippedScreen[];
  iceServers: IceServer[];
  notified: boolean;
}
/**
 * `unscheduled` says "this class is genuinely not on today's timetable" (a substitute lecture, a
 * cancelled period taken later, a lab that moved). Without it a non-admin can only start a cast tied
 * to one of today's lectures, which is what keeps the timetable meaningful; with it the server opens
 * the session anyway and writes that reason into the cast history.
 */
export const startCastSession = (body: { screenId?: string; classroomId?: string; screenIds?: string[]; lectureId?: string; force?: boolean; unscheduled?: boolean }) =>
  call<StartCastResult>('/sessions', { method: 'POST', body });
/** `reason` is why the presenter stopped (kept for the session log; the server words its own entry). */
export const stopCastSession = (id: string, reason?: string) =>
  call<{ success: true }>(`/sessions/${encodeURIComponent(id)}/stop`, { method: 'POST', body: { reason } });
export const updateCastSession = (id: string, body: { status: string; reason?: string }) =>
  call<{ success: true }>(`/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body });

/** HTTP fallback for a receiver that has no WebSocket (device routes accept the device key). */
export async function reportSessionStatusAsDevice(screenId: string, sessionId: string, status: string, reason = '') {
  const res = await fetch(`${API_BASE}/device/${encodeURIComponent(screenId)}/casting-session/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-Screen-Id': screenId, 'X-Device-Key': getDeviceKey() },
    body: JSON.stringify({ status, reason }),
  });
  return res.ok;
}

/** Report what this browser can receive, so the admin never has to guess about the hardware. */
export async function reportCastingCapabilityAsDevice(screenId: string, webrtc: boolean, receiver: string) {
  const res = await fetch(`${API_BASE}/device/${encodeURIComponent(screenId)}/casting-report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Screen-Id': screenId, 'X-Device-Key': getDeviceKey() },
    body: JSON.stringify({ webrtc, receiver }),
  });
  return res.ok;
}

/** What the TV itself is allowed to do: the admin's opt-in switch plus its own last report. */
export interface CastingConfig {
  castingEnabled: boolean;
  report: { webrtc: boolean; receiver: string; at: string } | null;
}

export async function getCastingConfigAsDevice(screenId: string): Promise<CastingConfig> {
  const res = await fetch(`${API_BASE}/device/${encodeURIComponent(screenId)}/casting-config`, {
    headers: { 'X-Screen-Id': screenId, 'X-Device-Key': getDeviceKey() },
  });
  if (!res.ok) return { castingEnabled: false, report: null };
  const json: any = await res.json().catch(() => null);
  return { castingEnabled: Boolean(json?.castingEnabled), report: json?.report || null };
}

/* ─────────────────── Where the screen-share (secure) address is ─────────────────── */

/**
 * The port the server's https listener actually bound in this run (0 = none / unknown).
 * Screen capture is a secure-context-only API, so a portal opened on the plain http LAN address
 * cannot share the screen however the page is written. Rather than hardcode a port here (the
 * operator can change it, and it can also fail to bind), the page asks the server where its own
 * secure door is and offers to move there with one click.
 */
export async function getCastSecurePort(): Promise<number> {
  try {
    const res = await fetch(`${API_ORIGIN.replace(/\/+$/, '')}/api/health`);
    const data = await res.json();
    const port = Number(data?.castSecurePort);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0;
  } catch {
    return 0;
  }
}

/* ─────────────────── Signaling socket ─────────────────── */

/**
 * ws(s) URL for the cast signaling channel. Faculty authenticate with the CMS token,
 * a TV receiver with its screen id + device key. `API_ORIGIN` already points at the API
 * host, so a phone/tablet CMS on the LAN reaches the same socket.
 */
export function castSignalingUrl(kind: 'faculty' | 'receiver', screenId?: string): string {
  const u = new URL(API_ORIGIN);
  const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams();
  if (kind === 'faculty') {
    const token = getAuthToken();
    if (token) params.set('token', token);
  } else {
    params.set('screen', screenId || '');
    const key = getDeviceKey();
    if (key) params.set('key', key);
  }
  return `${wsProto}//${u.host}/ws/cast?${params.toString()}`;
}

/* ─────────────────── The Nexora laptop app (downloads) ─────────────────── */

export interface CastAppInfo {
  available: boolean;
  label: string;
  size?: number;
  updated?: string;
}

export type CastAppPlatform = 'windows' | 'mac';

/** Which installers this server has. A platform is unavailable until IT has built it and put it in desktop/installs/. */
export const getCastAppInstallers = () =>
  call<{ installers: Record<CastAppPlatform, CastAppInfo> }>('/app/installers').then((r) => r.installers);

/**
 * Fetch the installer with the session token and hand it over as a local download, the same way the
 * timetable template is fetched - a plain link could not carry the Authorization header.
 */
export async function downloadDesktopApp(platform: CastAppPlatform): Promise<void> {
  const token = getAuthToken();
  const res = await fetch(`${API_BASE}/casting/app/installer?platform=${platform}`, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (!res.ok) {
    const json = await res.json().catch(() => null);
    throw new ApiError(json?.error || `Could not get the ${platform} installer (${res.status})`, res.status);
  }
  const blob = await res.blob();
  const name = platform === 'mac' ? 'NexoraSmartCast.dmg' : 'NexoraSmartCastSetup.exe';
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
