/**
 * Hand a lecture reminder to the installed Nexora desktop app, if there is one on this laptop.
 *
 * Why this exists: on a plain campus address like http://10.74.44.246:5000 the browser treats the
 * site as insecure, so Web Push (the only reminder that can arrive with the window closed) is not
 * available there. The installed app is a normal program, so it can show a real Windows / macOS
 * notification at any time. The portal hands the app its own session (registerWithDesktop) so the
 * app can work out what is due with every window closed, and it also posts a reminder the page has
 * already decided on (notifyDesktop) so the reminder still arrives when both are open.
 *
 * Everything here is fire-and-forget: no app installed means the request never resolves and the
 * portal carries on exactly as it did before. Nothing in the cast depends on it.
 */
import { getAuthToken } from '../api/signageApi';

const PORT = 47811;
const BASE = `http://127.0.0.1:${PORT}`;

/** Ask the desktop app to show a notification. Safe to call when nothing is installed. */
export function notifyDesktop(title: string, body: string): void {
  try {
    void fetch(`${BASE}/alert`, {
      method: 'POST',
      // text/plain avoids a CORS preflight; no-cors means the page never waits on the answer.
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({ title: String(title || '').slice(0, 120), body: String(body || '').slice(0, 600) }),
      mode: 'no-cors',
      keepalive: true,
      cache: 'no-store',
    }).catch(() => {});
  } catch {
    /* no desktop app on this machine */
  }
}

/**
 * Give the desktop app the signed-in session once, so it can work out its own reminders.
 *
 * Until now the app could only draw a reminder this page had already decided on, which meant the
 * page had to stay open all day. Handed the bearer token and the address of this server, the app
 * asks /api/v1/casting/me/alerts on its own every half minute, so a class reminder arrives on the
 * desktop ten minutes before the lecture whether or not a browser window is open. The token is the
 * faculty's own session: it is posted only to 127.0.0.1 (never to the network), stored in that
 * user's own %APPDATA% file, and cleared again the moment the server says it has expired.
 */
export async function registerWithDesktop(force = false): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const token = getAuthToken() || '';
  if (!token) {
    handedToken = '';
    return false;
  }
  if (!force && handedToken === token) return true;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetch(`${BASE}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, serverUrl: window.location.origin }),
      mode: 'cors',
      cache: 'no-store',
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return false;
    handedToken = token;
    return true;
  } catch {
    return false;
  }
}

/** Keeps the handoff fresh: checks once a minute for a sign-in (or a re-login) this page did the app not know about. */
export function startDesktopHandoff(): void {
  if (typeof window === 'undefined' || handoffStarted) return;
  handoffStarted = true;
  const tick = () => {
    void registerWithDesktop();
  };
  tick();
  window.setInterval(tick, 60_000);
}

/**
 * Tell the desktop app "this portal window is open, so I am still able to check for reminders".
 *
 * The portal page is what works out what is due, so a reminder can only arrive while one of its
 * windows is alive. A faculty who closes the window stops reminding themselves, and a minimised
 * window's timers slow down. The app therefore watches these beats: when they stop for a few
 * minutes it quietly opens the portal again (see desktop/win, "Keep reminders on").
 */
export function startDesktopPresence(): void {
  if (typeof window === 'undefined' || presenceStarted) return;
  presenceStarted = true;
  const beat = () => {
    try {
      void fetch(`${BASE}/beat`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: '{}',
        mode: 'no-cors',
        keepalive: true,
        cache: 'no-store',
      }).catch(() => {});
    } catch {
      /* no desktop app on this machine */
    }
  };
  beat();
  // 20 s while the window is in front; Chrome/Edge slow a hidden page's timers to about one a
  // minute, so the app's patience is set well above that rather than to this number.
  window.setInterval(beat, 20_000);
  // Coming back from another window or a resume is worth an immediate beat.
  window.addEventListener('visibilitychange', () => {
    if (!document.hidden) beat();
  });
}

let checked: boolean | null = null;
let presenceStarted = false;
let handoffStarted = false;
let handedToken = '';

/**
 * True when the Nexora desktop app answers on this laptop (remembered per page load; pass `true`
 * to look again, used by the slow retry below while an app is being installed).
 */
export async function desktopConnected(force = false): Promise<boolean> {
  if (checked !== null && !force) return checked;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1200);
    const res = await fetch(`${BASE}/health`, { mode: 'cors', cache: 'no-store', signal: ctrl.signal });
    clearTimeout(timer);
    checked = res.ok && (await res.text()).startsWith('nexora');
  } catch {
    checked = false;
  }
  return checked;
}
