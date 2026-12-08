/**
 * Is this lecture still a class, or is it history?
 *
 * The server closes a lecture as Completed/Missed on a 30-second tick, and the portal refreshes every
 * 20 seconds, so a lecture's own status is nearly up to date but not always: a class that ended two
 * minutes ago could still be picked in the "Lecture to cast" list and — because the session API only
 * asked "is this lecture yours, today, not cancelled" — could still open a cast on the classroom TV
 * hours after it finished. The fix is one rule, used by the list (to grey the row out) and by the
 * server (to refuse it), so the two never disagree about what "over" means.
 *
 * Everything here compares campus time to campus time: startAt/endAt and `now` all come from the
 * server clock in "YYYY-MM-DD HH:MM". Nothing is read from the laptop's own clock, so a wrong laptop
 * time can neither open a finished class nor close a running one.
 */
import { CastLecture } from '../api/castingApi';

/** A class that overran must still be able to start/keep its cast for this long after its end time.
    Same value as CAST_GRACE_MINUTES in server/routes/castingFaculty.js. */
export const CAST_GRACE_MINUTES = 10;

export type LectureState = 'live' | 'upcoming' | 'over' | 'cancelled';

/** Built from the parts, never parsed as an ISO string: both sides then share one timezone offset
    (the laptop's), which cancels out when two of these are compared. */
function asDate(stamp?: string | null): Date | null {
  if (!stamp) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})/.exec(String(stamp));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0);
}

export function lectureState(
  l: CastLecture,
  now: { date: string; time: string },
): LectureState {
  if (l.status === 'Cancelled') return 'cancelled';
  const day = l.lectureDate || now.date;
  const at = asDate(`${day} ${l.endTime}`);
  const end = asDate(l.endAt) || at;
  const nowAt = asDate(`${now.date} ${now.time}`);
  const grace = CAST_GRACE_MINUTES * 60_000;
  if (l.status === 'Completed' || l.status === 'Missed') return 'over';
  if (end && nowAt && nowAt.getTime() > end.getTime() + grace) return 'over';
  if (l.status === 'Ongoing') return 'live';
  const start = asDate(l.startAt) || asDate(`${day} ${l.startTime}`);
  if (start && nowAt && nowAt.getTime() >= start.getTime()) return 'live';
  return 'upcoming';
}
