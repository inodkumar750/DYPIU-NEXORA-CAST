import {
  Campaign,
  CampaignStatus,
  MediaAsset,
  Playlist,
  PublishJob,
  ScreenDevice,
  ScreenGroup,
  UniversitySettings,
  UserAccount,
} from '../types/signage';

/* ───────────────────────── Base URL ───────────────────────── */

const TOKEN_KEY = 'campuscast_auth_token';

function resolveApiOrigin(): string {
  const fromEnv = (import.meta as any).env?.VITE_API_BASE as string | undefined;
  if (fromEnv) return fromEnv.replace(/\/api\/v1\/?$/, '').replace(/\/+$/, '');
  if (typeof window === 'undefined') return 'http://localhost:5000';
  const { protocol, hostname, port, origin } = window.location;
  // Vite dev / preview servers → API on the same host, port 5000. Anything else (the API itself on any port,
  // a reverse proxy, https) serves the CMS and the API from the same origin.
  if (['3000', '5173', '4173'].includes(port) && protocol !== 'https:') return `${protocol}//${hostname}:5000`;
  return origin;
}

export const API_ORIGIN = resolveApiOrigin();
export const API_BASE = `${API_ORIGIN}/api/v1`;

export function getAuthToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

/** Device key used by kiosk/TV players (passed once as ?key=… and remembered). */
export function getDeviceKey(): string {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('key');
    if (fromUrl) {
      window.localStorage.setItem('nexora_device_key', fromUrl);
      return fromUrl;
    }
    return window.localStorage.getItem('nexora_device_key') || '';
  } catch {
    return '';
  }
}

/* ───────────────────────── Request core ───────────────────────── */

export class ApiError extends Error {
  status: number;
  /** The server's machine-readable reason, when it sent one (e.g. 'no_account' on /auth/login).
      The text alone is not something to branch on — it is written for a person and can be reworded. */
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    if (code) this.code = code;
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  form?: FormData;
  /** Dispatch a global "campuscast:api-error" event so the UI can toast + resync (for fire-and-forget callers). */
  notify?: boolean;
  headers?: Record<string, string>;
}

async function request<T = any>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  const token = getAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  let body: BodyInit | undefined;
  if (opts.form) {
    body = opts.form;
  } else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { method: opts.method || 'GET', headers, body });
  } catch {
    // "Network error" alone sent people hunting for a dead server that was running fine two streets
    // away: a laptop that changed WiFi/IP keeps its old page open, and that page still calls the
    // address it was loaded from. Say which address could not be answered — that is the whole clue.
    const err = new ApiError(
      `Cannot reach the Nexora server at ${API_ORIGIN}. The address in your browser no longer matches this computer (a new IP from the college network is the usual cause), or the server is not running.`,
      0
    );
    if (opts.notify) window.dispatchEvent(new CustomEvent('campuscast:api-error', { detail: err.message }));
    throw err;
  }

  let json: any = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON body */
  }

  if (!res.ok || (json && json.success === false)) {
    const message = json?.error || json?.message || res.statusText || `Request failed (${res.status})`;
    if (res.status === 401 && token) {
      window.dispatchEvent(new CustomEvent('campuscast:unauthorized', { detail: message }));
    } else if (opts.notify) {
      window.dispatchEvent(new CustomEvent('campuscast:api-error', { detail: message }));
    }
    throw new ApiError(message, res.status, typeof json?.code === 'string' ? json.code : undefined);
  }
  return json as T;
}

const NOTIFY = { notify: true } as const;

/* ───────────────────────── Media URLs ───────────────────────── */

export function formatMediaUrl(url?: string | null): string {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (/^(https?:|blob:|data:)/.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/uploads/')) return `${API_ORIGIN}${trimmed}`;
  return trimmed;
}

/* ───────────────────── KIOSK / TV DEVICE FEED ───────────────────── */

/** Everything one display needs to play, in a single call addressed by its pairing. */
export interface DeviceFeed {
  unchanged: boolean;
  version: string;
  serverNowMs: number;
  screens?: ScreenDevice[];
  playlists?: Playlist[];
  media?: MediaAsset[];
  campaigns?: Campaign[];
  groups?: ScreenGroup[];
  settings?: UniversitySettings | null;
}

/**
 * `GET /device/:id/feed` using the pairing the TV already holds (screen id + device key), so a
 * classroom display needs no login. The version is echoed back as `?v=`, which turns an unchanged
 * schedule into a few bytes instead of a full copy of the library.
 *
 * The HTTP status travels on the thrown error on purpose: only a 404 ("this display is not
 * registered") is allowed to send a TV back to a pairing code. A dead network or a restarting
 * server must never do that, or every Wi-Fi blip would un-pair a working screen.
 */
/**
 * A code for a display that is already registered, asked for with the pairing the TV already holds.
 *
 * A first-launch TV gets an anonymous code and waits to be adopted. A display that has been adopted
 * needs a number on its screen too — otherwise the app has to be reinstalled to cast again — so it
 * asks for one that carries its own id. Typing it in the Faculty Portal selects this display instead
 * of registering a second screen for the same television.
 */
export async function startScreenPairingApi(
  screenId: string
): Promise<{ code: string; expiresInSeconds: number }> {
  const json = await request('/device/pair/start', {
    method: 'POST',
    headers: { 'X-Screen-Id': screenId, 'X-Device-Key': getDeviceKey() },
  });
  return { code: String(json?.code || ''), expiresInSeconds: Number(json?.expiresInSeconds) || 600 };
}

export async function getDeviceFeed(screenId: string, version = ''): Promise<DeviceFeed> {
  const query = version ? `?v=${encodeURIComponent(version)}` : '';
  const json = await request(`/device/${encodeURIComponent(screenId)}/feed${query}`, {
    headers: { 'X-Screen-Id': screenId, 'X-Device-Key': getDeviceKey() },
  });
  return {
    unchanged: Boolean(json?.unchanged),
    version: String(json?.version || ''),
    serverNowMs: Number(json?.serverNowMs) || 0,
    screens: json?.data?.screens,
    playlists: json?.data?.playlists,
    media: json?.data?.media,
    campaigns: json?.data?.campaigns,
    groups: json?.data?.groups,
    settings: json?.data?.settings ?? null,
  };
}

/* ───────────────────────── SCREENS ───────────────────────── */

export async function getScreens(): Promise<ScreenDevice[]> {
  return (await request('/screens')).data || [];
}

export async function createScreen(screen: ScreenDevice): Promise<void> {
  await request('/screens', { method: 'POST', body: screen });
}

export async function updateScreenApi(screen: ScreenDevice): Promise<void> {
  await request(`/screens/${encodeURIComponent(screen.id)}`, { method: 'PUT', body: screen });
}

/** Classroom numbers known to Smart Cast, with how many displays already sit in each room. */
export interface ClassroomOption {
  id: string;
  name: string;
  screenCount: number;
}

export async function getClassroomOptions(): Promise<ClassroomOption[]> {
  return (await request('/screens/classrooms')).data || [];
}

export async function assignScreenPlaylistApi(screenId: string, assignedPlaylistId: string | null): Promise<void> {
  await request(`/screens/${encodeURIComponent(screenId)}/assign-playlist`, {
    method: 'PATCH',
    body: { assignedPlaylistId },
  });
}

export async function deleteScreenApi(id: string): Promise<void> {
  await request(`/screens/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function toggleScreenActiveApi(id: string): Promise<void> {
  await request(`/screens/${encodeURIComponent(id)}/toggle-active`, { method: 'PATCH', ...NOTIFY });
}

export async function reconnectScreenApi(id: string): Promise<void> {
  await request(`/screens/${encodeURIComponent(id)}/reconnect`, { method: 'PATCH', ...NOTIFY });
}

/* ───────────────────────── CONTROL CENTER ───────────────────────── */

export type RemoteCommand = 'reload' | 'identify' | 'message' | 'clear_message' | 'standby' | 'resume';

export interface CommandRecord {
  id: number;
  screenId: string;
  screenName: string;
  command: RemoteCommand;
  text: string;
  status: 'pending' | 'sent' | 'done' | 'expired';
  createdBy: string;
  createdAt: string;
}

export interface PendingPairing {
  code: string;
  ipAddress: string;
  userAgent: string;
  secondsLeft: number;
}

export async function sendCommandApi(
  screenIds: string[],
  command: RemoteCommand,
  extra: { text?: string; durationSec?: number; style?: 'info' | 'urgent' } = {}
): Promise<{ queued: number; unknown: string[]; message: string }> {
  return request('/control/commands', { method: 'POST', body: { screenIds, command, ...extra } });
}

export async function getCommandHistory(): Promise<CommandRecord[]> {
  return (await request('/control/commands')).data || [];
}

export async function getPendingPairings(): Promise<PendingPairing[]> {
  return (await request('/control/pending-pairings')).data || [];
}

export async function adoptPairingApi(
  pairingCode: string,
  details: { screenName: string; building: string; floor: string; location: string }
): Promise<{ screenId: string; boundToTv: boolean }> {
  return request('/screens/pair-verify', { method: 'POST', body: { pairingCode, ...details } });
}

/* ───────────────────────── MEDIA ───────────────────────── */

export async function getMedia(): Promise<MediaAsset[]> {
  return (await request('/media')).data || [];
}

export async function uploadMediaFile(asset: MediaAsset, file?: File | null): Promise<MediaAsset> {
  const form = new FormData();
  if (file) form.append('file', file);
  form.append('title', asset.title);
  form.append('category', asset.category);
  form.append('type', asset.type);
  if (asset.durationSeconds) form.append('durationSeconds', String(asset.durationSeconds));
  if (asset.description) form.append('description', asset.description);
  if (asset.aspectRatio) form.append('aspectRatio', asset.aspectRatio);
  if (asset.dimensions) form.append('dimensions', asset.dimensions);
  // Metadata-only sample assets (no file) reference a built-in path.
  if (!file && asset.fileUrl) form.append('fileUrl', asset.fileUrl);
  const json = await request('/media/upload', { method: 'POST', form });
  return json.data || asset;
}

export async function updateMediaApi(asset: Pick<MediaAsset, 'id' | 'title' | 'category' | 'description'>): Promise<void> {
  await request(`/media/${encodeURIComponent(asset.id)}`, {
    method: 'PUT',
    body: { title: asset.title, category: asset.category, description: asset.description || '' },
    ...NOTIFY,
  });
}

export async function deleteMediaApi(id: string, force = false): Promise<void> {
  await request(`/media/${encodeURIComponent(id)}${force ? '?force=1' : ''}`, { method: 'DELETE', ...NOTIFY });
}

/* ───────────────────────── PLAYLISTS ───────────────────────── */

export async function getPlaylists(): Promise<Playlist[]> {
  return (await request('/playlists')).data || [];
}

export async function savePlaylistApi(playlist: Playlist): Promise<void> {
  await request('/playlists', { method: 'POST', body: playlist, ...NOTIFY });
}

export async function deletePlaylistApi(id: string): Promise<void> {
  await request(`/playlists/${encodeURIComponent(id)}`, { method: 'DELETE', ...NOTIFY });
}

export async function addMediaToPlaylistApi(playlistId: string, mediaId: string, displayDurationSeconds?: number): Promise<void> {
  await request(`/playlists/${encodeURIComponent(playlistId)}/add-media`, {
    method: 'POST',
    body: { mediaId, displayDurationSeconds },
    ...NOTIFY,
  });
}

/* ───────────────────────── CAMPAIGNS ───────────────────────── */

export async function getCampaigns(): Promise<Campaign[]> {
  return (await request('/campaigns')).data || [];
}

export async function saveCampaignApi(campaign: Campaign): Promise<void> {
  await request('/campaigns', { method: 'POST', body: campaign, ...NOTIFY });
}

export async function updateCampaignStatusApi(id: string, status: CampaignStatus): Promise<void> {
  await request(`/campaigns/${encodeURIComponent(id)}/status`, { method: 'PATCH', body: { status }, ...NOTIFY });
}

export async function deleteCampaignApi(id: string): Promise<void> {
  await request(`/campaigns/${encodeURIComponent(id)}`, { method: 'DELETE', ...NOTIFY });
}

/* ───────────────────────── GROUPS ───────────────────────── */

export async function getGroups(): Promise<ScreenGroup[]> {
  return (await request('/groups')).data || [];
}

export async function saveGroupApi(group: ScreenGroup): Promise<void> {
  await request('/groups', { method: 'POST', body: group, ...NOTIFY });
}

export async function deleteGroupApi(id: string): Promise<void> {
  await request(`/groups/${encodeURIComponent(id)}`, { method: 'DELETE', ...NOTIFY });
}

/* ───────────────────────── TV NOTIFICATIONS (tape on the DYPIU OS home screen) ───────────────────────── */

export type NoticeLevel = 'info' | 'important' | 'urgent';

export interface TvNotice {
  id: string;
  message: string;
  level: NoticeLevel;
  isActive: boolean;
  /** ISO timestamps (UTC) or null for "no limit". */
  startsAt: string | null;
  endsAt: string | null;
  createdBy: string;
  createdAt: string;
}

export type TvNoticeInput = Pick<TvNotice, 'message' | 'level' | 'isActive' | 'startsAt' | 'endsAt'>;

export async function getNotices(): Promise<TvNotice[]> {
  return (await request('/notices')).data || [];
}

export async function createNoticeApi(n: TvNoticeInput): Promise<void> {
  await request('/notices', { method: 'POST', body: n });
}

export async function updateNoticeApi(id: string, n: TvNoticeInput): Promise<void> {
  await request(`/notices/${encodeURIComponent(id)}`, { method: 'PUT', body: n });
}

export async function deleteNoticeApi(id: string): Promise<void> {
  await request(`/notices/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/* ───────────────────────── DYPIU OS (home screen on the TVs) ───────────────────────── */

export interface OsSettings {
  staffPin: string;
  bootSeconds: number;
  idleSeconds: number;
}

export async function getOsSettings(): Promise<OsSettings> {
  const d = (await request('/control/os-config')).data || {};
  return { staffPin: String(d.staffPin ?? ''), bootSeconds: Number(d.bootSeconds ?? 10), idleSeconds: Number(d.idleSeconds ?? 120) };
}

/** Only the fields given are changed; the server keeps the rest (apps, branding, theme). */
export async function saveOsSettings(s: Partial<OsSettings>): Promise<OsSettings> {
  const d = (await request('/control/os-config', { method: 'PUT', body: s })).data || {};
  return { staffPin: String(d.staffPin ?? ''), bootSeconds: Number(d.bootSeconds ?? 10), idleSeconds: Number(d.idleSeconds ?? 120) };
}

/* ───────────────────────── PUBLISHING ───────────────────────── */

export async function getPublishJobs(): Promise<PublishJob[]> {
  return (await request('/publishing/jobs')).data || [];
}

export interface DispatchResult {
  jobId: string;
  status: string;
  onlineCount: number;
  offlineCount: number;
  message: string;
}

/**
 * Real dispatch. The server validates the campaign/playlist/targets against the database,
 * activates the campaign, sets the playlist on the target screens and writes the publish job.
 * Throws ApiError when the dispatch fails — the caller decides what the user sees.
 */
export async function dispatchPublishApi(
  campaignId: string,
  targetScreenIds?: string[]
): Promise<DispatchResult> {
  const r = await request('/publishing/dispatch', {
    method: 'POST',
    body: targetScreenIds ? { campaignId, targetScreenIds } : { campaignId },
  });
  return {
    jobId: String(r.jobId || ''),
    status: String(r.status || 'Published'),
    onlineCount: Number(r.onlineCount || 0),
    offlineCount: Number(r.offlineCount || 0),
    message: String(r.message || 'Content dispatched.'),
  };
}

/* ───────────────────────── USERS & AUTH ───────────────────────── */

export async function getUsers(): Promise<UserAccount[]> {
  return (await request('/users')).data || [];
}

export async function saveUserApi(
  user: UserAccount
): Promise<{ success: boolean; error?: string; data?: UserAccount }> {
  try {
    return await request('/users', { method: 'POST', body: user });
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not save user.' };
  }
}

export async function toggleUserStatusApi(id: string): Promise<void> {
  await request(`/users/${encodeURIComponent(id)}/toggle-status`, { method: 'PATCH', ...NOTIFY });
}

export async function deleteUserApi(id: string): Promise<void> {
  await request(`/users/${encodeURIComponent(id)}`, { method: 'DELETE', ...NOTIFY });
}

export async function uploadUserAvatarApi(
  id: string,
  file: File
): Promise<{ success: boolean; data?: UserAccount; error?: string }> {
  try {
    const form = new FormData();
    form.append('avatar', file);
    return await request(`/users/${encodeURIComponent(id)}/avatar`, { method: 'POST', form });
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not upload the profile photo.' };
  }
}

export async function removeUserAvatarApi(
  id: string
): Promise<{ success: boolean; data?: UserAccount; error?: string }> {
  try {
    return await request(`/users/${encodeURIComponent(id)}/avatar`, { method: 'DELETE' });
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not remove the profile photo.' };
  }
}

export async function loginApi(
  email: string,
  password: string
): Promise<{
  success: boolean;
  token?: string;
  user?: UserAccount;
  error?: string;
  /** True when the server says this address has no account yet and self-registration is open, so
      the login card can offer "Create it first" instead of a dead end. */
  noAccount?: boolean;
}> {
  try {
    return await request('/auth/login', { method: 'POST', body: { email, password } });
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Sign-in failed.',
      noAccount: err instanceof ApiError && err.code === 'no_account',
    };
  }
}

/* ───────────── FACULTY SET UP THEIR OWN ACCOUNT (before signing in) ─────────────
   IT does not always have a teacher's e-mail address, so the accounts a timetable import makes
   cannot always be handed over. The admin opens setup from User Management, and the teacher claims
   the account that carries their own name: their own address, their own password. A short code in
   front of it is the admin's choice; with none saved, any address on the allowed domain gets in.
   Nothing here can create an account or reach anyone else's. */

/** What the login screen is allowed to know before a teacher types anything. */
export interface SetupStatus {
  enabled: boolean;
  requiresCode: boolean;
  domain: string;
  /** Open when a person who has never had an account may create one (SPEC.md §5h). Absent on an
      older server, and absent means the login screen offers nothing it cannot finish. */
  registration?: boolean;
  /** The address a new account has to end in — shown in the form so nobody guesses. */
  registrationDomain?: string;
}

export async function getSetupStatusApi(): Promise<SetupStatus | null> {
  try {
    return (await request('/auth/setup/status')).data || null;
  } catch {
    return null;
  }
}

export interface SetupAccount {
  ref: string;
  name: string;
  department: string;
  /** The address the sheet built for this name — usually not a real one, shown as a hint. */
  suggestedEmail: string;
}

export async function setupLookupApi(
  code: string
): Promise<{ success: boolean; domain?: string; accounts?: SetupAccount[]; error?: string }> {
  try {
    return await request('/auth/setup/lookup', { method: 'POST', body: { code } });
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not open account setup.' };
  }
}

/* ───────────── A NEW PERSON CREATES THEIR OWN ACCOUNT ─────────────
   The teacher has never been in the system, so there is no waiting name to claim: they set their own
   college address and their own password, and the server hands back a session — the same shape as a
   sign-in, so the portal opens straight away. The role (Faculty, portal only) is fixed on the server
   and cannot be sent from here. */

export async function registerApi(payload: {
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
}): Promise<{ success: boolean; token?: string; user?: UserAccount; error?: string }> {
  try {
    return await request('/auth/register', { method: 'POST', body: payload });
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not create the account.' };
  }
}

export async function setupClaimApi(payload: {
  ref: string;
  code: string;
  name: string;
  email: string;
  password: string;
}): Promise<{ success: boolean; token?: string; user?: UserAccount; error?: string }> {
  try {
    return await request('/auth/setup/claim', { method: 'POST', body: payload });
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not set up the account.' };
  }
}

export interface SetupAdminState {
  enabled: boolean;
  domain: string;
  /** A code is already saved (it is stored hashed, so it cannot be shown again). */
  configured: boolean;
  /** Faculty accounts that have never signed in. */
  waiting: number;
  /** …of those, the ones a teacher can claim on the login screen right now. */
  ready: number;
  /** Whether a person with no account at all may create their own (SPEC.md §5h). Absent on an older
      server, and absent means leave it as the server has it. */
  openRegistration?: boolean;
  /** The address a new account has to end in, once the built-in default is taken into account. */
  registrationDomain?: string;
}

export async function getSetupAdminApi(): Promise<SetupAdminState | null> {
  try {
    return (await request('/auth/setup/admin')).data || null;
  } catch {
    return null;
  }
}

export async function saveSetupAdminApi(payload: {
  enabled: boolean;
  /** A new code. Leave it out to keep the code already saved. */
  code?: string;
  domain?: string;
  /** Take the saved code away, so setup needs nothing but an address on the allowed domain. */
  clearCode?: boolean;
  /** Let a person with no account at all create their own. Leave it out to leave the switch as it is. */
  openRegistration?: boolean;
}): Promise<{
  success: boolean;
  data?: { enabled: boolean; domain?: string; requiresCode?: boolean; openRegistration?: boolean };
  error?: string;
}> {
  try {
    return await request('/auth/setup/admin', { method: 'PUT', body: payload });
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not save the setup code.' };
  }
}

export async function enrollSetupAccountsApi(): Promise<{ success: boolean; count?: number; error?: string }> {
  try {
    return await request('/auth/setup/enroll', { method: 'POST', body: {} });
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not prepare those accounts.' };
  }
}

export async function verifySessionApi(
  token: string
): Promise<{ success: boolean; user?: UserAccount; error?: string; status?: number }> {
  try {
    const res = await fetch(`${API_BASE}/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
    const json = await res.json().catch(() => ({}));
    return { ...json, success: res.ok && json.success !== false, status: res.status };
  } catch {
    throw new Error('Server unreachable');
  }
}

/* ───────────────────────── SETTINGS ───────────────────────── */

export async function getSettings(): Promise<UniversitySettings | null> {
  try {
    return (await request('/settings')).data || null;
  } catch {
    return null;
  }
}

export async function saveSettingsApi(settings: UniversitySettings): Promise<void> {
  await request('/settings', { method: 'PUT', body: settings, ...NOTIFY });
}

/* ───────────────────────── Audit / reports ───────────────────────── */

export interface AuditEntry {
  id: string;
  actionType: string;
  title: string;
  detail: string;
  actor: string;
  timestamp: string;
}

export async function getAuditLog(limit = 100): Promise<AuditEntry[]> {
  return (await request(`/audit?limit=${limit}`)).data || [];
}
