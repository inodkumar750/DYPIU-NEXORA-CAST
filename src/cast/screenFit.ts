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
 * viewport - which is exactly the region the browser is able to paint, because the browser's own
 * window is what the TV turns into pictures. So the layout viewport is the honest answer, and using
 * anything smaller leaves the glass uncovered: the wall stops short of the top and the right, the
 * slide is cut off at the bottom-left, and no amount of letterbox maths can fill a band outside the
 * box it is drawing in.
 *
 * The earlier version trusted `visualViewport` instead, and that is what the black bands came from.
 * A TV WebView regularly reports a visual viewport smaller than, and shifted inside, its layout
 * viewport while nobody has zoomed anything - the Android WebView reserves room for a software
 * keyboard, an on-screen remote, or a system strip it never actually shows over the page. Shrinking
 * and translating the wall by those numbers moved it down and right and left the two bands the
 * teacher sees. `window.innerWidth/innerHeight` are what a fixed layer really gets, so they win.
 *
 * The one case the visual viewport is still right for is a real pinch zoom: at scale > 1 the visible
 * part genuinely is smaller than the layout viewport and does move, so its size and offsets are used
 * there. A tolerance keeps a WebView that reports 1.0000001 for what is no zoom at all.
 */
const ZOOM_TOLERANCE = 1.01;

export function measureScreen(): ScreenBox {
  const vv = window.visualViewport;
  if (!vv || vv.scale <= ZOOM_TOLERANCE) {
    return { width: window.innerWidth, height: window.innerHeight, left: 0, top: 0 };
  }
  const width = Math.round(Math.min(vv.width, window.innerWidth));
  const height = Math.round(Math.min(vv.height, window.innerHeight));
  return {
    width: width > 0 ? width : window.innerWidth,
    height: height > 0 ? height : window.innerHeight,
    left: Math.max(0, Math.round(vv.offsetLeft)),
    top: Math.max(0, Math.round(vv.offsetTop)),
  };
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
