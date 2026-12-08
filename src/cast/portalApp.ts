/**
 * Faculty Portal as an installable app.
 *
 * Only the Faculty Portal calls this. It swaps the page manifest for the portal-only manifest,
 * registers the service worker (which is what makes notifications possible with the window
 * closed), and keeps hold of the browser's install prompt so the portal can show a real
 * "Install" button instead of telling the faculty to hunt for the address-bar icon.
 *
 * Nothing is cached: the worker exists for push and notification clicks only, so a classroom
 * screen can never be served an old schedule by this code.
 */

const MANIFEST_HREF = '/faculty.webmanifest';
const WORKER_URL = '/nexora-sw.js';

export type PortalAppSupport = 'ok' | 'insecure';

export interface PortalAppState {
  /** 'insecure' means the browser refuses install + push on this address (LAN IP over http). */
  support: PortalAppSupport;
  /** The service worker is active for this origin. */
  installed: boolean;
  /** Chrome has offered an install prompt that has not been used yet. */
  installReady: boolean;
  /** The page is already running as an installed app. */
  standalone: boolean;
}

let registration: ServiceWorkerRegistration | null = null;
let deferredPrompt: any = null;
const listeners = new Set<(s: PortalAppState) => void>();

/** Chrome refuses install and push on a plain http://192.168.x.x address — say so, don't fake it. */
export function portalSupport(): PortalAppSupport {
  if (typeof window === 'undefined') return 'insecure';
  return window.isSecureContext ? 'ok' : 'insecure';
}

function standaloneMode(): boolean {
  if (typeof window === 'undefined') return false;
  const mq = window.matchMedia?.('(display-mode: standalone)') as MediaQueryList | undefined;
  return Boolean(mq?.matches) || (navigator as any).standalone === true;
}

/**
 * True when this page is running in a Nexora window of its own rather than in a normal browser tab:
 * an installed app window, or the app-like window the Nexora desktop app opens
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

function snapshot(): PortalAppState {
  return {
    support: portalSupport(),
    installed: Boolean(registration),
    installReady: Boolean(deferredPrompt),
    standalone: standaloneMode(),
  };
}

function emit() {
  const s = snapshot();
  listeners.forEach((fn) => {
    try {
      fn(s);
    } catch {
      /* a listener that throws must not stop the others */
    }
  });
}

export function onPortalAppState(fn: (s: PortalAppState) => void): () => void {
  listeners.add(fn);
  fn(snapshot());
  return () => listeners.delete(fn);
}

/** Point the document at the portal manifest and start the worker. Safe to call more than once. */
export async function enablePortalApp(): Promise<PortalAppState> {
  if (typeof window === 'undefined') return snapshot();

  let link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'manifest';
    document.head.appendChild(link);
  }
  if (link.href !== new URL(MANIFEST_HREF, window.location.origin).href) {
    link.href = MANIFEST_HREF;
  }

  if ('serviceWorker' in navigator && window.isSecureContext) {
    try {
      registration = await navigator.serviceWorker.register(WORKER_URL, { scope: '/' });
    } catch {
      registration = null;
    }
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event;
    emit();
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    emit();
  });

  emit();
  return snapshot();
}

/** Show Chrome's own install dialog. Returns false when the browser has nothing to offer. */
export async function promptInstall(): Promise<boolean> {
  if (!deferredPrompt) return false;
  try {
    deferredPrompt.prompt();
    const choice = await deferredPrompt.userChoice;
    deferredPrompt = null;
    emit();
    return choice?.outcome === 'accepted';
  } catch {
    deferredPrompt = null;
    emit();
    return false;
  }
}

export function portalRegistration(): ServiceWorkerRegistration | null {
  return registration;
}

/**
 * Show a notification through the worker when there is one (that is the only way it survives the
 * tab being closed), otherwise fall back to the page-level Notification constructor.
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
    if (registration) {
      await registration.showNotification(title, options);
      return true;
    }
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification(title, options);
      return true;
    }
  } catch {
    /* permission revoked or the worker went away — the caller keeps its in-app message */
  }
  return false;
}

/**
 * Take a reminder back down. A reminder whose reason has gone — the teacher started casting, the class
 * was cancelled, the period is over — should leave the screen on its own instead of sitting in the
 * notification centre until somebody clicks it. The worker holds every notification shown for this
 * origin, including the ones the server pushed under the same tag, so one call clears both.
 */
export async function closePortalNotification(tag: string): Promise<void> {
  try {
    if (registration?.getNotifications) {
      (await registration.getNotifications({ tag })).forEach((n) => n.close());
    }
  } catch {
    /* the worker went away mid-close — the toast expires by itself anyway */
  }
}
