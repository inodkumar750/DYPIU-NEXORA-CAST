/**
 * How the received cast picture is placed on the display.
 *
 * Every TV cuts the picture in its own way. A 4:3 PowerPoint window is not 16:9, a cheap panel
 * overscans and eats a centimetre of the edges, and a Google TV box sometimes scales the stream a
 * hair too big. One fixed rule cannot serve all three, so the display itself decides, remembers the
 * choice, and the person standing at the TV can change it in one press.
 *
 * fit    the whole picture is on the screen, black bars where the shape differs (never crops)
 * fill   edge to edge, the shape is forced - a wrong shape loses a strip of the slide
 * shrink the whole picture again, but 6% smaller, so a panel that eats its edges still shows everything
 */
export type CastFit = 'fit' | 'fill' | 'shrink';

export const FIT_ORDER: CastFit[] = ['fit', 'fill', 'shrink'];

export const FIT_LABEL: Record<CastFit, string> = {
  fit: 'Fit — whole picture',
  fill: 'Fill — edge to edge',
  shrink: 'Shrink — for TVs that cut the edges',
};

const STORAGE_KEY = 'nexora.castFit';

/** Fires when the choice changes, from this tab (the remote) or another one. */
export const CAST_FIT_EVENT = 'nexora:cast-fit';

export function readCastFit(): CastFit {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return FIT_ORDER.includes(stored as CastFit) ? (stored as CastFit) : 'fit';
  } catch {
    // A player with storage turned off still gets the safe default.
    return 'fit';
  }
}

export function writeCastFit(mode: CastFit): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    /* not fatal: the mode still applies for this session */
  }
  window.dispatchEvent(new CustomEvent<CastFit>(CAST_FIT_EVENT, { detail: mode }));
}

/** The next mode in Fit → Fill → Shrink, what one press of the button or of F does. */
export function cycleCastFit(): CastFit {
  const next = FIT_ORDER[(FIT_ORDER.indexOf(readCastFit()) + 1) % FIT_ORDER.length];
  writeCastFit(next);
  return next;
}

/** The visible glass, and where it sits inside the page the browser lays out. */
export type ScreenBox = { width: number; height: number; left: number; top: number };

/**
 * The part of the screen the player can actually paint on, and where that part sits.
 *
 * A cast layer is pinned with `position: fixed`, and a fixed layer is laid out against the LAYOUT
 * viewport - the whole region the browser is able to paint, because the browser's own window is what
 * the TV turns into pictures. So that is the only answer here, and the box is never shifted:
 * `visualViewport` is not consulted at all.
 *
 * It used to be, for a pinch zoom nobody performs on a classroom display, and that is where the black
 * bands came from. A TV engine regularly reports a visible area smaller than, and offset inside, the
 * area it is really able to paint - it reserves room for a keyboard, an on-screen remote or a system
 * strip it never draws over the page - and a box cut down to that and moved by its offsets shows as
 * black on two sides with the slide jammed against the other two. A box cut down to
 * `screen.width/height` did the same thing on a browser running in a window rather than full screen.
 * Nothing in this box can reach the strip outside the page; only full screen can, and that is a
 * separate request (see `cast/fullscreen.ts`), not something the geometry can pretend its way out of.
 */
export function measureScreen(): ScreenBox {
  return { width: window.innerWidth, height: window.innerHeight, left: 0, top: 0 };
}

/**
 * Whether the page really owns the screen it is drawing on.
 *
 * `screen` is the glass; `window` is what the browser is willing to let the page paint on. When a
 * display runs the player in a browser window instead of full screen the second is smaller than the
 * first, and the difference is a black band outside the page - the desktop and the browser's own bar
 * showing through - which no amount of letterbox maths can cover. This is the check that says so, so
 * the player can name the real fix (full screen, or kiosk) instead of showing a black edge and
 * looking as though the picture itself were broken. The 2% tolerance keeps a window that sits a few
 * pixels inside the reported screen, or a TV whose panel overscans, from nagging about nothing.
 */
export function surfaceShortfall(): { full: boolean; windowW: number; windowH: number; screenW: number; screenH: number } {
  const windowW = window.innerWidth;
  const windowH = window.innerHeight;
  const screenW = Math.max(screen.width, windowW);
  const screenH = Math.max(screen.height, windowH);
  const full = windowW >= screenW * 0.98 && windowH >= screenH * 0.98;
  return { full, windowW, windowH, screenW, screenH };
}

/** Rectangle of the picture inside a box, keeping the source shape (contain) or filling it. */
export function fitRect(
  boxW: number,
  boxH: number,
  sourceW: number,
  sourceH: number,
  mode: CastFit,
): { width: number; height: number } {
  if (mode === 'fill' || !sourceW || !sourceH) return { width: boxW, height: boxH };
  const source = sourceW / sourceH;
  return source > boxW / boxH
    ? { width: boxW, height: Math.round(boxW / source) }
    : { width: Math.round(boxH * source), height: boxH };
}
