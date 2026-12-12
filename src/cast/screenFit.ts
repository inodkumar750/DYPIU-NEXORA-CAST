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
 * `100vh` and `position: fixed` are both measured against the layout viewport, which on a TV
 * WebView is not always the visible glass: a system strip or a page zoom leaves a band that the
 * signage background shows through - the purple strip under the picture. The visual viewport is the
 * part a person can see, so the letterbox is built from that, with the window numbers as the
 * fallback for engines that have no visualViewport at all.
 *
 * The position matters as much as the size. A layer pinned with `fixed inset-0` sits at the top left
 * of the LAYOUT viewport, so when the visible part is smaller than that - zoomed page, a panel that
 * reports a strip - anything centred inside the layout viewport is off centre on the glass, and
 * stops short of the far edge while hanging over the near one. That is a black band down one side
 * with the slide cut off on the other, which no amount of letterbox maths can undo, because the
 * box itself is in the wrong place. `offsetLeft`/`offsetTop` say how far the visible part has moved,
 * so the layer can be moved by the same amount and centred where a person is actually looking.
 */
export function measureScreen(): ScreenBox {
  const vv = window.visualViewport;
  const width = Math.round(Math.min(vv?.width ?? window.innerWidth, window.innerWidth));
  const height = Math.round(Math.min(vv?.height ?? window.innerHeight, window.innerHeight));
  return {
    width: width > 0 ? width : window.innerWidth,
    height: height > 0 ? height : window.innerHeight,
    left: Math.max(0, Math.round(vv?.offsetLeft ?? 0)),
    top: Math.max(0, Math.round(vv?.offsetTop ?? 0)),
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
