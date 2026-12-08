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
  current: CastLecture | null;
  next: CastLecture | null;
  displays: DisplayState[];
  activeSession: CastSession | null;
  canCast: boolean;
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
  subject?: string;
  classLabel?: string;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  notes?: string;
  force?: boolean;
}

export const getTimetable = (query?: { day?: number; facultyUserId?: string; screenId?: string; classroomId?: string }) =>
  call<{ entries: TimetableEntry[] }>('/timetable', { query }).then((r) => r.entries || []);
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
}

export const getClassrooms = () => call<{ classrooms: CastClassroom[] }>('/classrooms').then((r) => r.classrooms || []);
/** Type a classroom and add it. Adding a room that is already listed is not an error. */
export const addClassroom = (name: string) =>
  call<{ id: string; name: string; existed: boolean }>('/classrooms', { method: 'POST', body: { name } });
export const updateClassroom = (id: string, body: { name?: string; screenId?: string }) =>
  call<{ name: string }>(`/classrooms/${encodeURIComponent(id)}`, { method: 'PATCH', body });
export const removeClassroom = (id: string) =>
  call<{ removed: true }>(`/classrooms/${encodeURIComponent(id)}`, { method: 'DELETE' });

/* ─────────────── Admin: bulk timetable import (manual form above unchanged) ─────────────── */

/** One sheet row as the server read it. `status` decides the colour, `reason` says why. */
export interface ImportRow {
  row: number;
  day: number | null;
  dayName: string;
  subject: string;
  classLabel: string;
  department: string;
  notes: string;
  sheetFaculty: string;
  sheetEmail: string;
  sheetRoom: string;
  faculty: string;
  facultyEmail: string;
  screenId: string | null;
  screenLabel: string;
  /** The classroom as typed on the sheet when no registered display matched it. */
  roomLabel?: string;
  start: string;
  end: string;
  status: 'ok' | 'newfaculty' | 'clash' | 'duplicate' | 'error';
  reason: string;
  facultyUserId: string | null;
}

export interface ImportSummary {
  total: number;
  ok: number;
  newfaculty: number;
  clash: number;
  duplicate: number;
  error: number;
  /** Rows whose classroom is typed text (kept, but nothing to cast to until a display is registered). */
  typedRooms?: number;
  /** Rows that named no classroom at all (kept, remind only). */
  roomless?: number;
  /** Distinct classrooms this sheet names; they join the classroom list when the sheet is saved. */
  classrooms?: number;
}

export interface ImportPreview {
  sheetName: string;
  headerRow: number;
  /** Which column of their sheet the server matched to each field, e.g. { facultyEmail: "Email" }. */
  columns: Record<string, string>;
  rows: ImportRow[];
  summary: ImportSummary;
}

export interface CreatedAccount {
  id: string;
  name: string;
  email: string;
  password: string;
}

export interface ImportResult {
  created: number;
  overridden: number;
  accounts: CreatedAccount[];
  duplicates: number;
  skipped: number;
  /** How many saved slots carry a typed classroom instead of a registered display. */
  typedRooms?: number;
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

/** Check the whole sheet and report every row, without writing anything. */
export const previewTimetableImport = (file: File, opts: { createFaculty?: boolean } = {}) =>
  callForm<ImportPreview>('/timetable/import/preview',
    sheetForm(file, opts.createFaculty ? { createFaculty: 'true' } : {}));

/** Save the usable rows. `force` is honoured by the server only for Super/IT Administrators. */
export const commitTimetableImport = (file: File, opts: { createFaculty?: boolean; force?: boolean } = {}) =>
  callForm<ImportResult>('/timetable/import/commit',
    sheetForm(file, {
      createFaculty: opts.createFaculty ? 'true' : undefined,
      force: opts.force ? 'true' : undefined,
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

export interface StartCastResult {
  session: { id: string; screenId: string; facultyUserId: string; lectureId: string | null; status: string };
  iceServers: IceServer[];
  notified: boolean;
}
export const startCastSession = (body: { screenId?: string; lectureId?: string; force?: boolean }) =>
  call<StartCastResult>('/sessions', { method: 'POST', body });
export const stopCastSession = (id: string) =>
  call<{ success: true }>(`/sessions/${encodeURIComponent(id)}/stop`, { method: 'POST' });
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
