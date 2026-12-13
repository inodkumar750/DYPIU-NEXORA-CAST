/**
 * Which floor a classroom sits on, read from the number on its door.
 *
 * The building writes the floor into the room number: 300–399 are on the 3rd floor, 400–499 on the 4th,
 * A612 on the 6th. So the floor is derived, never typed and never stored — `cast_classrooms` has no
 * floor column and needs none, and a stored copy would start disagreeing with the number the moment a
 * room is renamed. Everything that lists classrooms (the Classrooms box, the timetable slot's room
 * picker, the Weekly board's filter, Screen Management's dropdown, the portal's cast picker) reads the
 * floor from here, so a room cannot be on one floor in one list and another floor in the next.
 */

/** The number inside a room's name: `700` → 700, `A612` → 612, `Room 214` → 214, `Lab B-2` → 2.
 *  The longest run of digits wins, so `Block C Room 12` reads 12 rather than the block's single digit. */
export function roomNumber(name: string): number | null {
  const runs = String(name || '').match(/\d+/g);
  if (!runs || !runs.length) return null;
  let best = runs[0];
  for (const run of runs) if (run.length > best.length) best = run;
  const n = Number(best);
  return Number.isFinite(n) ? n : null;
}

/** The floor a room number sits on, or null when the number does not carry one. A room below 100 has no
 *  hundreds part to read, so no floor is invented for it; those rooms are listed under the ground-floor
 *  caption (UNNUMBERED_GROUP) rather than guessed onto a numbered floor. */
export function floorOfRoom(name: string): number | null {
  const n = roomNumber(name);
  if (n === null || n < 100) return null;
  return Math.floor(n / 100);
}

const ordinal = (n: number) => {
  const teens = n % 100;
  if (teens >= 11 && teens <= 13) return `${n}th`;
  if (n % 10 === 1) return `${n}st`;
  if (n % 10 === 2) return `${n}nd`;
  if (n % 10 === 3) return `${n}rd`;
  return `${n}th`;
};

/** `3` → '3rd Floor', in the same words the campus floor list uses (src/data/floors.ts), so a room and
 *  the screen standing in it name the floor the same way. */
export function floorLabel(floor: number | null): string {
  return floor === null ? '' : `${ordinal(floor)} Floor`;
}

/** What the add box shows while a number is still being typed: '355' → '355 → 3rd Floor'. Empty when
 *  there is nothing to read, so a plain name is not nagged. */
export function roomFloorPreview(name: string): string {
  const label = floorLabel(floorOfRoom(name));
  return label ? `${String(name || '').trim()} → ${label}` : '';
}

/** Where a floor sits in the list. 1st Floor is held at the top on purpose (it is the floor people look
 *  for first when a list is long), and every other floor runs from the top of the building down: 7th, 6th,
 *  5th, 4th, 3rd, then 2nd last. Lower returned = nearer the top. */
const floorRank = (floor: number) => (floor === 1 ? -1000 : -floor);

/**
 * Floors in that order, the room numbers in order inside a floor, and names with no readable number last.
 * Numbered rooms are compared as numbers, so 355 comes after 350 — a plain text sort put '1006' first and
 * mixed 'Lab B-2' in among the floors.
 */
export function compareClassrooms(a: { name: string }, b: { name: string }): number {
  const fa = floorOfRoom(a.name);
  const fb = floorOfRoom(b.name);
  if (fa === null && fb !== null) return 1;
  if (fb === null && fa !== null) return -1;
  if (fa !== null && fb !== null && fa !== fb) return floorRank(fa) - floorRank(fb);
  const na = roomNumber(a.name);
  const nb = roomNumber(b.name);
  if (na !== null && nb !== null && na !== nb) return na - nb;
  return String(a.name).localeCompare(String(b.name), undefined, { numeric: true, sensitivity: 'base' });
}

/** A sorted copy, so a list the component still holds a reference to is never rearranged under it. */
export function sortClassrooms<T extends { name: string }>(list: T[]): T[] {
  return [...(list || [])].sort(compareClassrooms);
}

/** The caption for the last group: a room whose name carries no number to read is treated as standing on
 *  the ground floor, which is where the unnumbered rooms of this building are. It is a list caption only —
 *  nothing here claims a ground floor for a room that does carry a number (a 1006 is on the 10th, not on
 *  the ground). */
export const UNNUMBERED_GROUP = 'Ground Floor';
