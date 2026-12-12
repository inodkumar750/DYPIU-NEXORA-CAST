/**
 * Making the player page cover the whole glass.
 *
 * A web page can only paint inside its browser window. When a display is driven by a small PC or a
 * browser started in a window instead of kiosk mode, the page is a rectangle smaller than the TV -
 * the desktop and the browser's own bar show around it, and a cast that is measured perfectly
 * against the page still leaves black across the top and down the right of the screen. No amount of
 * CSS fixes that, because the missing strip is outside the page: the page has to be put into
 * full screen, which is the browser's own request and needs a real press of a button.
 *
 * Every browser spells that request slightly differently, and the older TV engines (webOS, Tizen,
 * Android TV WebView, anything webkit-prefixed) answer only to the old names, so all of the
 * spellings are tried in one place and the callers just ask.
 */

type FullscreenElementWithPrefixes = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
  msRequestFullscreen?: () => Promise<void> | void;
};

type DocumentWithPrefixes = Document & {
  webkitFullscreenElement?: Element | null;
  msFullscreenElement?: Element | null;
};

/** The element that is currently full screen, or null. Understands the prefixed forms too. */
export function fullScreenTarget(): Element | null {
  const d = document as DocumentWithPrefixes;
  return document.fullscreenElement || d.webkitFullscreenElement || d.msFullscreenElement || null;
}

export function isFullSurface(): boolean {
  return fullScreenTarget() !== null;
}

/** True when this browser has any fullscreen API at all - a kiosk app with none gets no button. */
export function fullSurfaceAvailable(): boolean {
  const root = document.documentElement as FullscreenElementWithPrefixes | null;
  if (!root) return false;
  return Boolean(
    root.requestFullscreen || root.webkitRequestFullscreen || root.msRequestFullscreen,
  );
}

/**
 * Ask the browser to give the page the whole screen. Resolves true when it actually happened.
 * Only a press or a key from a person can make this succeed; a call from a timer or from a message
 * that arrived over the network is refused by the browser, which is why callers hook it to a button.
 */
export async function enterFullSurface(): Promise<boolean> {
  const root = document.documentElement as FullscreenElementWithPrefixes | null;
  if (!root) return false;
  if (isFullSurface()) return true;
  const attempts: Array<() => Promise<void> | void | undefined> = [
    () => root.requestFullscreen?.({ navigationUI: 'hide' }),
    () => root.webkitRequestFullscreen?.(),
    () => root.msRequestFullscreen?.(),
  ];
  for (const attempt of attempts) {
    try {
      await attempt();
    } catch {
      continue;
    }
    if (isFullSurface()) return true;
  }
  return isFullSurface();
}

export async function exitFullSurface(): Promise<boolean> {
  const d = document as DocumentWithPrefixes & {
    webkitExitFullscreen?: () => Promise<void> | void;
    msExitFullscreen?: () => Promise<void> | void;
  };
  if (!isFullSurface()) return true;
  const exits = [
    () => document.exitFullscreen?.(),
    () => d.webkitExitFullscreen?.(),
    () => d.msExitFullscreen?.(),
  ];
  for (const exit of exits) {
    try {
      await exit();
    } catch {
      continue;
    }
    if (!isFullSurface()) return true;
  }
  return !isFullSurface();
}

/**
 * Calls `onChange` whenever the browser itself changes the full-screen state - F11, the remote's
 * back button, or an exit the person did through the browser menu all move the button's label.
 * Returns the function to stop listening.
 */
export function watchFullSurface(onChange: (full: boolean) => void): () => void {
  const handler = () => onChange(isFullSurface());
  const events = ['fullscreenchange', 'webkitfullscreenchange', 'msfullscreenchange'];
  for (const name of events) document.addEventListener(name, handler);
  onChange(isFullSurface());
  return () => {
    for (const name of events) document.removeEventListener(name, handler);
  };
}
