/**
 * The old "install the Faculty Portal as an app" path, taken down.
 *
 * That path did three things: pointed the page at a portal-only manifest, registered a service
 * worker (the browser's way of staying alive with the window closed) and held on to the browser's
 * install prompt. It is retired, for two reasons. It only worked on a secure address, and the
 * campus address is plain http, so on the machines that actually need reminders it never offered
 * anything. And where it did work it put a second Nexora icon on the desktop that opened this same
 * web page — the installed desktop app does the same job with a real Windows notification, so the
 * portal icon was only ever a source of confusion about which one to use.
 *
 * What is left here: whether the page is running in a Nexora window of its own (the desktop app
 * opens one), and the notifications this page shows while it is open. retirePortalApp() removes a
 * portal install that an earlier visit left behind — the worker is unregistered and its push
 * subscription dropped, so a browser that used to be subscribed goes quiet and the desktop app is
 * the only thing reminding anyone of anything.
 */

const WORKER_URL = '/nexora-sw.js';

function standaloneMode(): boolean {
  if (typeof window === 'undefined') return false;
  const mq = window.matchMedia?.('(display-mode: standalone)') as MediaQueryList | undefined;
  return Boolean(mq?.matches) || (navigator as any).standalone === true;
}

/**
 * True when this page is running in a Nexora window of its own rather than in a normal browser tab:
 * an old installed-app window, or the app-like window the Nexora desktop app opens
 * (msedge/chrome --app=..., which is what the tray icon's "Open Faculty Portal" does).
 *
 * Two signals, because Edge and Chrome do not agree on which one they report for a --app window:
 *  - display-mode: standalone (measured true for --app on this campus Edge build);
 *  - the browser's own toolbar height, outerHeight - innerHeight, measured 37px in an --app window
 *    against 91px in a normal tab of the same Edge (server/scripts/windowprobe.cjs prints both).
 * A full-screen tab (F11) also has no toolbar, which is fine: it is an app-like window too.
 * A normal tab keeps its address bar, so the setup instructions still show where they are needed.
 */
export function inAppWindow(): boolean {
  if (typeof window === 'undefined') return false;
  if (standaloneMode()) return true;
  const chromeHeight = window.outerHeight - window.innerHeight;
  return (chromeHeight >= 0 && chromeHeight < 60) || window.outerHeight === 0;
}

/**
 * Undo a portal install from an earlier visit. Safe to call on every load, and does nothing at all
 * on a machine that never installed anything: no worker, no subscription, no manifest swap to undo.
 */
const KIOSK_MANIFEST = '/manifest.webmanifest';

/**
 * Which addresses may offer "install this site as an app" at all, decided per page.
 *
 * Only the classroom display: its manifest (public/manifest.webmanifest) is what makes a kiosk
 * browser open Nexora full screen with no address bar, which is how a TV or a mini-PC in a room is
 * meant to run. On every other page — the portal, the CMS, a laptop — no manifest is linked, so the
 * browser has nothing to offer. That is deliberate: a second Nexora icon on a teacher's desktop was
 * the thing that made people think the website and the desktop app were two ways to do the same job.
 */
function syncInstallOffer(): void {
  const where = String(window.location.search || '') + String(window.location.pathname || '');
  const display = /player|kiosk/i.test(where);
  const links = document.querySelectorAll<HTMLLinkElement>('link[rel="manifest"]');

  if (!display) {
    links.forEach((link) => link.remove());
    return;
  }
  for (const link of Array.from(links)) {
    if (link.href.endsWith(KIOSK_MANIFEST)) return;   // already offered
  }
  const link = document.createElement('link');
  link.rel = 'manifest';
  link.href = KIOSK_MANIFEST;
  document.head.appendChild(link);
}

export async function retirePortalApp(): Promise<void> {
  if (typeof window === 'undefined') return;

  syncInstallOffer();

  if (!('serviceWorker' in navigator)) return;
  try {
    const registrations = await navigator.serviceWorker.getRegistrations();
    for (const reg of registrations) {
      const active = reg.active || reg.installing || reg.waiting;
      if (!active || !active.scriptURL.includes(WORKER_URL)) continue;
      // Give up browser push before going away, otherwise the server keeps queueing to a dead endpoint.
      try {
        const sub = await reg.pushManager.getSubscription();
        if (sub) await sub.unsubscribe();
      } catch {
        /* insecure context or the browser refused — the unregister below still stands */
      }
      try {
        (await reg.getNotifications()).forEach((n) => n.close());
      } catch {
        /* nothing to take down */
      }
      await reg.unregister();
    }
  } catch {
    /* no worker API on this address (plain http from a LAN IP): there was never an install here */
  }
}

/** Notifications this page put up, by tag, so a later alert can take the same one down. */
const shown = new Map<string, Notification>();

/**
 * Show a reminder for as long as this window is open. With the window closed the desktop app is the
 * one that reminds (see desktopBridge and desktop/win), so there is no worker to hand this to now.
 */
export async function showPortalNotification(
  title: string,
  body: string,
  tag: string,
  sticky = false,
): Promise<boolean> {
  /* sticky = "stay on the screen until somebody deals with it": used for a class that has already
     started with nothing on the wall. It is taken back down by closePortalNotification the moment the
     cast opens, so a sticky reminder cannot outlive the reason it existed for. */
  const options: NotificationOptions & { tag?: string; requireInteraction?: boolean } = {
    body,
    tag,
    icon: '/nexora-appicon-192.png',
    requireInteraction: sticky,
  };
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false;
    const note = new Notification(title, options);
    // An older reminder with this tag is already in the map: closing it here keeps the list honest.
    const previous = shown.get(tag);
    if (previous && previous !== note) {
      try {
        previous.close();
      } catch {
        /* already gone */
      }
    }
    shown.set(tag, note);
    note.addEventListener('close', () => {
      if (shown.get(tag) === note) shown.delete(tag);
    });
    return true;
  } catch {
    /* permission revoked — the caller keeps its in-app message */
    return false;
  }
}

/**
 * Take a reminder back down. A reminder whose reason has gone — the teacher started casting, the class
 * was cancelled, the period is over — should leave the screen on its own instead of sitting in the
 * notification centre until somebody clicks it.
 */
export async function closePortalNotification(tag: string): Promise<void> {
  try {
    const note = shown.get(tag);
    if (note) {
      shown.delete(tag);
      note.close();
    }
  } catch {
    /* already closed by the user — the toast expires by itself anyway */
  }
}
