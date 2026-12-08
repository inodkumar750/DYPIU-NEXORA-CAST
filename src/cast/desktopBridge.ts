/**
 * Hand a lecture reminder to the installed Nexora desktop app, if there is one on this laptop.
 *
 * Why this exists: on a plain campus address like http://10.74.44.246:5000 the browser treats the
 * site as insecure, so Web Push (the only reminder that can arrive with the window closed) is not
 * available there. The installed app is a normal program, so it can show a real Windows / macOS
 * notification at any time. The portal is the only thing that knows who is signed in and what is
 * due, so the portal posts the already-decided reminder to 127.0.0.1 and the app draws it.
 *
 * Everything here is fire-and-forget: no app installed means the request never resolves and the
 * portal carries on exactly as it did before. Nothing in the cast depends on it.
 */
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

let checked: boolean | null = null;

/** True when the Nexora desktop app answers on this laptop (checked once per page load). */
export async function desktopConnected(): Promise<boolean> {
  if (checked !== null) return checked;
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
