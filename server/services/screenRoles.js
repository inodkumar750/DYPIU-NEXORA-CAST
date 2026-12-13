/**
 * Which display in the room a screen is.
 *
 * A classroom usually holds more than one screen — a projector at the front and two televisions at the
 * sides — and a teacher standing in it needs to know which is which: "put the diagram on the left
 * television" has to mean something. The room editor has had three cards for this since the beginning
 * (Projector, L-TV, R-TV), but the choice never left the browser: ticking a card drew a paper screen
 * called "700 L-TV", and the television that paired for real answered to DYPIU-TV-9201 and could never
 * light the card. The role is a column on the screen now (migration 019), so pairing, the room editor,
 * Screen Management and the television itself can all be told the same thing.
 */

export const SCREEN_ROLES = [
  { role: 'Projector', deviceType: 'Projector', words: ['projector', 'proj', 'projectors'] },
  { role: 'L-TV', deviceType: 'Smart TV', words: ['l-tv', 'ltv', 'left tv', 'left television', 'left', 'tv left'] },
  { role: 'R-TV', deviceType: 'Smart TV', words: ['r-tv', 'rtv', 'right tv', 'right television', 'right', 'tv right'] },
];

const BY_ROLE = new Map(SCREEN_ROLES.map((def) => [def.role, def]));

/** The role as we store it, or '' for "this display has no role in its room yet". */
export function normaliseRole(value) {
  const text = String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!text) return '';
  for (const def of SCREEN_ROLES) {
    if (def.role.toLowerCase() === text) return def.role;
    if (def.words.includes(text)) return def.role;
  }
  return '';
}

/** How a display of this role is described in the screen list. */
export function roleDeviceType(role) {
  return BY_ROLE.get(normaliseRole(role))?.deviceType || 'Android TV 4K';
}

/** The name a display carrying this role wears: "700 Projector", "700 L-TV". */
export function roleScreenName(roomName, role) {
  const def = BY_ROLE.get(normaliseRole(role));
  const room = String(roomName || '').trim();
  if (!def || !room) return '';
  return `${room} ${def.role}`;
}

/**
 * The role a display's own name or spot states: "700 R-TV", "Left TV", "Room 575 Projector".
 * Used when a display is adopted or filed into a room without anyone choosing a role, so a
 * television that arrived already labelled "700 L-TV" is given that role by itself instead of
 * leaving the card in the room editor empty for the teacher to fill in by hand.
 */
export function roleFromText(...texts) {
  for (const raw of texts) {
    const text = String(raw || '').toLowerCase().replace(/[^a-z0-9+\s-]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    /* Whole words only: "elevator" contains "left", and a spot called "Lab B" is nobody's B-TV. */
    const tokens = text.split(/[\s-]+/).filter(Boolean);
    if (tokens.some((t) => t === 'projector' || t === 'proj')) return 'Projector';
    if (tokens.some((t) => t === 'l-tv' || t === 'ltv' || t === 'left')) return 'L-TV';
    if (tokens.some((t) => t === 'r-tv' || t === 'rtv' || t === 'right')) return 'R-TV';
  }
  return '';
}
