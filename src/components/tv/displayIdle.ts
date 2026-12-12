import { useEffect, useState } from 'react';

/**
 * Whether the player currently has anything of its own to show.
 *
 * A display with no playlist, or a playlist whose slides are all empty, spends its life on a purple
 * "No Playlist Assigned" notice. That screen is the one a teacher standing in front of the TV is
 * actually looking at, and it is where a pairing code belongs — big enough to read from the back of
 * the room, with the steps under it. While a campaign is playing or a lecture is on air, the same
 * code has to get out of the way, because the glass is being used.
 *
 * The player is the only thing that knows which of its screens it is on, so the player publishes the
 * answer here and the code chip listens. It is a plain module value rather than React state passed
 * down through App: the two components are siblings rendered by App, and state lifted that far would
 * re-render the whole CMS every time a playlist finished.
 */

let idle = false;
const listeners = new Set<(value: boolean) => void>();

/** Called by the player whenever it starts or stops showing a screen that has nothing on it. */
export function markDisplayIdle(next: boolean): void {
  if (idle === next) return;
  idle = next;
  listeners.forEach((notify) => notify(next));
}

export function readDisplayIdle(): boolean {
  return idle;
}

/** True while the glass is free — nothing playing, nothing being cast onto it. */
export function useDisplayIdle(): boolean {
  const [value, setValue] = useState(idle);
  useEffect(() => {
    /* Re-read on mount: the player may have settled on an idle screen before this component mounted,
       and a listener that only waits for changes would never hear about it. */
    setValue(idle);
    listeners.add(setValue);
    return () => {
      listeners.delete(setValue);
    };
  }, []);
  return value;
}
