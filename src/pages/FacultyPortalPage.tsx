import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BellRing,
  CalendarClock,
  History,
  KeyRound,
  MonitorCheck,
  MonitorOff,
  ScreenShare,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react';
import {
  ClassroomOption,
  CastLecture,
  CastSession,
  DisplayState,
  FacultyPortal,
  getCastSecurePort,
  getFacultyPortal,
  getMyCastHistory,
  getMyDisplay,
  pairDisplayByCode,
  PairedDisplay,
} from '../api/castingApi';
import { CastState, createFacultyCast, FacultyCast } from '../cast/facultyCast';
import { useFacultyAlerts } from '../cast/facultyAlerts';
import { lectureState } from '../cast/lectureTiming';
import { CastControls } from '../components/smartcast/CastControls';
import { CastButton, CastCard, CastPill, EmptyNote, ErrorNote, StepBlock, shortTime } from '../components/smartcast/castUi';
import { ReminderSetup } from '../components/smartcast/ReminderSetup';
import { inAppWindow } from '../cast/portalApp';
import { sortClassrooms } from '../utils/classroomOrder';

interface Props {
  pushToast: (text: string, tone?: 'info' | 'success' | 'error') => void;
}

const IDLE: CastState = {
  phase: 'idle', detail: '', sessionId: '', screenId: '', seconds: 0,
  // No displays yet — filled with one row per screen of the room once START CASTING opens sessions.
  targets: [],
  hasVideo: false, hasAudio: false, receiver: '', ice: '',
  // The sound switch belongs to the room, not to one lecture: it starts where the teacher wants it.
  soundOn: true,
  soundLevel: 1,
};

/** "Sunday" for a server-date 'YYYY-MM-DD' — used to say plainly why today's list is empty. */
const weekdayOf = (date: string) => {
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? 'today' : d.toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'UTC' });
};

/** "Tue" for a server-date 'YYYY-MM-DD' — the label on a day chip in the week strip. */
const shortDayOf = (date: string) => {
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'UTC' });
};

/** "10" for a server-date 'YYYY-MM-DD' — the day number under that label. */
const dayNumOf = (date: string) => {
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? '' : String(d.getUTCDate());
};

/** A campus clock reading as the server sends it: 'YYYY-MM-DD' and 'HH:MM' in the campus timezone. */
type Zoned = { date: string; time: string };

/**
 * The greeting, by the part of the day the campus is in.
 *
 * It reads the hour, not a saved string, so it changes on its own: morning before 12, afternoon till
 * 5, evening till 9, and "Good night" for the early-morning and late-night hours (a teacher who opens
 * the portal at 6 AM should not be told it is afternoon).
 */
const greeting = (time: string) => {
  if (!/^\d{2}:\d{2}$/.test(time || '')) return 'Welcome';
  const h = Number(time.slice(0, 2));
  if (h > 23) return 'Welcome';
  if (h < 5) return 'Good night';
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  if (h < 21) return 'Good evening';
  return 'Good night';
};

/**
 * A wall-clock reading as a plain count of milliseconds (built as if it were UTC). What matters is the
 * difference between two such numbers: it is a duration, so a laptop set to the wrong timezone, the wrong
 * date, or not set to the campus zone at all cannot distort it.
 */
const zonedToMs = (z: Zoned) => {
  const [y, mo, d] = (z.date || '').split('-').map(Number);
  const [hh, mm] = (z.time || '').split(':').map(Number);
  if (![y, mo, d, hh, mm].every((n) => Number.isFinite(n))) return null;
  return Date.UTC(y, mo - 1, d, hh, mm);
};

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * The campus clock carried forward between two portal polls.
 *
 * Until now the greeting and the clock line read straight off the last /me/portal response, which is
 * fetched every 20 seconds — and Chrome freezes a tab that has been in the background for a few minutes,
 * timers included. So a portal window left open over the morning (or the Nexora desktop window, which is
 * just that page) kept displaying the hour it last managed to fetch: "Good afternoon" at 8 AM, "Good
 * afternoon" at 7 PM. Every successful poll anchors the server's clock to this machine's clock; in between
 * only elapsed time is added, so the greeting and the clock roll over on their own — and they roll past
 * midnight and into the next day correctly, because it is arithmetic on a real date, not string slicing.
 */
const advanceZoned = (anchor: { campus: number; local: number } | null, fresh: Zoned): Zoned => {
  if (!anchor) return fresh;
  const ms = new Date(anchor.campus + Math.max(0, Date.now() - anchor.local));
  return {
    date: `${ms.getUTCFullYear()}-${pad2(ms.getUTCMonth() + 1)}-${pad2(ms.getUTCDate())}`,
    time: `${pad2(ms.getUTCHours())}:${pad2(ms.getUTCMinutes())}`,
  };
};

/**
 * True when this page sits on an address the browser will not share a screen from. Screen capture
 * exists only on https or on http://localhost, so the plain-http LAN address — the one everyone
 * types out of habit, and the one the desktop shortcut opens — can never cast. localhost on any port
 * is already secure, so it is left alone; everything else gets an offer to move.
 */
const needsSecureAddress = () => {
  if (window.isSecureContext) return false;
  const host = window.location.hostname.toLowerCase();
  return !['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
};

/** How a room reads in the dropdown: the number on the door first (that is what the teacher looks
    for), then how many displays it holds and how many of them could take the cast right now. */
/* The pairing box wants one code per display, but a room usually has several screens in it and walking
   between the laptop and each television is nobody's job. So the box takes as many codes as it is given —
   six characters per display, run together or separated by anything at all, because the TV paints its code
   in two groups of three and a space inside one code is not a break between two of them. */
const PAIR_CODE_LEN = 6;
const PAIR_MAX_CODES = 8;
const pairChars = (raw: string) =>
  raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, PAIR_CODE_LEN * PAIR_MAX_CODES);
const pairCodesOf = (chars: string) =>
  (chars.match(/.{1,6}/g) || []).filter((c) => c.length === PAIR_CODE_LEN);
/** Shown in six-character groups so it is visible where one display's code ends and the next begins. */
const pairCharsShown = (chars: string) => chars.replace(/(.{6})(?=.)/g, '$1 ');

function roomChoiceLabel(c: ClassroomOption) {
  if (c.screens.length === 0) return `${c.name} — no display linked yet`;
  const plural = c.screens.length === 1 ? '' : 's';
  return (
    `${c.name} — ${c.screens.length} screen${plural}` +
    `${c.screens.length > 1 ? ` (${c.readyCount} ready)` : ''}` +
    `${c.readyCount === 0 ? ' (not ready)' : ''}`
  );
}

export const FacultyPortalPage: React.FC<Props> = ({ pushToast }) => {
  const [portal, setPortal] = useState<FacultyPortal | null>(null);
  const [error, setError] = useState('');
  const [history, setHistory] = useState<CastSession[]>([]);
  const [screenId, setScreenId] = useState('');
  /* A classroom is one choice ("A612 — 3 screens") and the cast goes to every display filed under
     it; a display the admin has not filed under any classroom is still picked by itself. Exactly one
     of these two is set at a time. */
  const [classroomId, setClassroomId] = useState('');
  /* The displays from the last PAIR press, kept as a group. A room number is the normal way to say
     "all of them", but it only exists once the classroom list knows that room and these screens are
     filed under it — and a teacher who has just paired a projector and two TVs in a room the list has
     never heard of has no such option. Rather than fall back to the last code alone (which is what
     left two of his three screens dark), the batch is held here and a cast goes to every one of them
     in the same press. Cleared when he picks a room or a single display himself. */
  const [castGroup, setCastGroup] = useState<{ screenId: string; name: string }[]>([]);
  const [lectureId, setLectureId] = useState('');
  /* "This class is not on today's list" — the deliberate second way to start a cast (a substitute
     period, a lecture moved to another day). Off by default, turned off again by picking a real
     lecture, and written into the cast history by the server. */
  const [unscheduled, setUnscheduled] = useState(false);
  /* Which day of the week strip is opened for reading ('' = none). Only today can be cast from; the
     other days are there so a class on another day reads as "it is on Tuesday", not as a lost save. */
  const [viewDay, setViewDay] = useState('');
  const [audio, setAudio] = useState(false);
  const [busy, setBusy] = useState(false);
  const [castState, setCastState] = useState<CastState>(IDLE);
  /* Empty = nothing to offer. Otherwise: the same page on the server's secure port. */
  const [secureHref, setSecureHref] = useState('');
  /* Only a nudge to redraw the clock/greeting between polls; the hour itself comes from the anchor. */
  const [, setClockNow] = useState(0);
  /* In the Nexora window the reminder setup starts folded away (the app already delivers reminders);
     this is flipped by the two buttons on the one-line strip below. */
  const [remindersOpen, setRemindersOpen] = useState(false);
  /* Pairing by the code on the TV's screen. `paired` holds the display that was just adopted so its
     card appears immediately — the portal list is only refreshed by the next poll, and a TV needs a
     few seconds to notice it has been paired, so `paired` is re-read on its own until it is ready. */
  const [pairCode, setPairCode] = useState('');
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState('');
  const [pairNote, setPairNote] = useState('');
  const [paired, setPaired] = useState<DisplayState | null>(null);
  const [pairWatching, setPairWatching] = useState(false);
  const pairWatch = useRef<number | null>(null);
  /* Server clock ↔ this machine's clock, re-anchored by every successful portal poll. */
  const clockAnchor = useRef<{ campus: number; local: number } | null>(null);
  /* True after the portal has suggested a classroom/display for the first time this visit. */
  const autoPicked = useRef(false);
  /* The campus clock at this instant: the last server reading carried forward by elapsed time, so the
     greeting, the clock line and the class list all roll over by themselves, polls or no polls. */
  const campusNow = portal ? advanceZoned(clockAnchor.current, portal.now) : null;

  /* The Nexora window of its own — the desktop app's "Open Faculty Portal", or an installed portal app —
     has no address bar and no browser around it, so all the "your browser cannot do this yet" setup
     instructions are noise there. A normal tab keeps them. */
  const appWindow = inAppWindow();

  useEffect(() => {
    if (!needsSecureAddress()) return;
    let alive = true;
    getCastSecurePort().then((port) => {
      if (!alive || !port || port === Number(window.location.port)) return;
      setSecureHref(`https://${window.location.hostname}:${port}${window.location.pathname}${window.location.search}`);
    });
    return () => {
      alive = false;
    };
  }, []);

  const engineRef = useRef<FacultyCast | null>(null);
  if (!engineRef.current) {
    engineRef.current = createFacultyCast({ onState: setCastState, onNotice: pushToast });
  }
  const engine = engineRef.current;

  const onNewAlert = useCallback(
    (a: { id: string; text: string }) => pushToast(a.text, 'info'),
    [pushToast]
  );
  const alerts = useFacultyAlerts(onNewAlert);

  const load = useCallback(async () => {
    try {
      const p = await getFacultyPortal();
      const campus = zonedToMs(p.now);
      if (campus !== null) clockAnchor.current = { campus, local: Date.now() };
      setPortal(p);
      setError('');
      return p;
    } catch (err: any) {
      setError(err?.message || 'Could not load your casting portal.');
      return null;
    }
  }, []);

  useEffect(() => {
    const run = async () => {
      const p = await load();
      if (p) {
        setHistory(await getMyCastHistory().catch(() => []));
        /* Suggest a starting point once — the admin's default display, or the room of the class that
           is running (or next). If that display lives inside a classroom, the classroom is what gets
           suggested: the teacher casts the room, not one of its TVs. Never re-suggested afterwards,
           so a manual choice is not quietly changed by the next poll. */
        if (!autoPicked.current) {
          /* The room of the class that is running (or next) comes first: it is the teacher's own
             timetable, so it answers "which classroom?" better than any admin default. A room with no
             display filed under it yet is picked as well — it is listed on purpose, and the card under
             the picker says exactly what is missing, instead of leaving the box empty. */
          const lecture = p.current || p.next;
          const ownRoom = lecture?.classroomId
            ? (p.classrooms || []).find((c) => c.classroomId === lecture.classroomId)
            : null;
          const wanted = ownRoom
            ? ''
            : p.profile?.defaultScreenId || p.current?.screenId || p.next?.screenId || p.displays[0]?.screenId || '';
          if (ownRoom) {
            setClassroomId(ownRoom.classroomId);
            setScreenId('');
            autoPicked.current = true;
          } else if (wanted) {
            const room = (p.classrooms || []).find((c) => c.screens.some((s) => s.screenId === wanted));
            if (room) {
              setClassroomId(room.classroomId);
              setScreenId('');
            } else {
              setScreenId(wanted);
            }
            autoPicked.current = true;
          }
        }
      }
    };
    run();
    const timer = setInterval(run, 20_000);
    return () => clearInterval(timer);
  }, [load]);

  /* Two small things so the greeting cannot stay stuck: a redraw every minute from the carried-forward
     clock (no request needed — the anchor above already knows what hour it is now), and an immediate
     re-poll the moment the teacher comes back to a window Chrome had frozen in the background. */
  useEffect(() => {
    const tick = setInterval(() => setClockNow(Date.now()), 60_000);
    const wake = () => {
      if (document.visibilityState === 'visible') {
        setClockNow(Date.now());
        load();
      }
    };
    document.addEventListener('visibilitychange', wake);
    return () => {
      clearInterval(tick);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [load]);

  /* A class can finish while the portal is open, or while the teacher is still choosing. The picker
     greys such a row out, and a lecture picked before it ended is dropped here — said out loud, because
     the pick was made when it was still a class and the cast would otherwise quietly be tied to a
     period the room has already forgotten. */
  useEffect(() => {
    if (!portal || !lectureId) return;
    const l = portal.todayLectures.find((x) => x.id === lectureId);
    if (!l) return;
    const state = lectureState(l, campusNow ?? portal.now);
    if (state !== 'over' && state !== 'cancelled') return;
    setLectureId('');
    pushToast(
      state === 'cancelled'
        ? `${l.subject} was cancelled, so it is no longer the lecture for this cast.`
        : `${l.subject} ended at ${shortTime(l.endTime)} — that class is over and cannot be cast. Pick a class that is running now.`,
      'info',
    );
  }, [portal, lectureId, pushToast]);

  useEffect(() => () => engine.dispose(), [engine]);

  const casting = castState.phase !== 'idle';

  /* Stop watching a just-paired display when the page goes away. */
  useEffect(
    () => () => {
      if (pairWatch.current) window.clearInterval(pairWatch.current);
    },
    []
  );

  /**
   * Re-read a display that was just paired until it says it is ready.
   * The TV asks about its code every three seconds, so the wait is normally one or two rounds; twelve
   * rounds is long enough to cover a slow network, after which the card simply shows what the display
   * really reports (offline, or no WebRTC) instead of hanging on "waiting".
   */
  const watchPaired = useCallback((id: string) => {
    if (pairWatch.current) window.clearInterval(pairWatch.current);
    setPairWatching(true);
    let tries = 0;
    const stop = () => {
      if (pairWatch.current) window.clearInterval(pairWatch.current);
      pairWatch.current = null;
      setPairWatching(false);
    };
    pairWatch.current = window.setInterval(async () => {
      tries += 1;
      let d: DisplayState | null = null;
      try {
        d = await getMyDisplay(id);
      } catch {
        /* the display cannot answer yet: keep the card as it is and try again */
      }
      if (d) setPaired(d);
      if ((d && d.ready) || tries >= 12) stop();
    }, 3000);
  }, []);

  /** Any typing is reduced to code characters — spaces, commas and line breaks are all welcome. */
  const setPairChars = (raw: string) => {
    setPairCode(pairChars(raw));
    setPairError('');
  };

  /**
   * Pair every whole code in the box, one after another, in one press.
   *
   * Three televisions in one classroom is the normal case, not the exception, and the old box held exactly
   * six characters: pair one, clear, walk to the next TV, read its number, pair it, walk again — while the
   * first code is running out. So the box now holds up to eight codes and PAIR works through them in order.
   * One at a time is still what happens on the server (a code stands for one display), but the teacher only
   * has to act once, and a code that fails is named with its reason while the others still go through.
   */
  const pairByCode = async () => {
    const codes = pairCodesOf(pairCode);
    if (!codes.length) {
      setPairError('Each code on a TV is six characters long.');
      return;
    }
    setPairBusy(true);
    setPairError('');
    setPairNote('');
    /* The room he has already chosen (or the room today's lecture names) travels with each code, so the
       server files the display there instead of guessing from the timetable and often filing nothing.
       A room only exists to the server by its name on the classroom list; a lecture's typed room name is
       offered too — the server ignores a name it does not know rather than mis-filing the display. */
    const roomName =
      (portal?.classrooms || []).find((c) => c.classroomId === classroomId)?.name ||
      (portal?.todayLectures || []).find((l) => l.id === lectureId)?.roomName ||
      '';
    const ok: PairedDisplay[] = [];
    const failed: string[] = [];
    for (const code of codes) {
      try {
        ok.push(await pairDisplayByCode(code, roomName || undefined));
      } catch (err: any) {
        failed.push(`${code} — ${err?.message || 'that code did not pair'}`);
      }
    }
    setPairBusy(false);
    if (!ok.length) {
      setPairError(failed.join(' · ') || 'Those codes did not pair. Check the characters each TV is showing.');
      return;
    }
    const last = ok[ok.length - 1];
    /* Picking what the server just created also stops the portal from suggesting a different room on
       the next poll. The refreshed list decides how it is picked: displays the server filed under a
       classroom are chosen as that classroom (the teacher casts a room, not one of its TVs), displays it
       left unfiled are kept as the batch he just paired, so one START CASTING still reaches all of them. */
    autoPicked.current = true;
    setPaired(last.display);
    setPairCode('');
    watchPaired(last.screenId);
    const fresh = await load();
    const mine = new Set(ok.map((r) => r.screenId));
    const filed =
      (fresh?.classrooms || []).sort(
        (a, b) =>
          b.screens.filter((s) => mine.has(s.screenId)).length - a.screens.filter((s) => mine.has(s.screenId)).length,
      ).find((c) => c.screens.some((s) => mine.has(s.screenId))) || null;
    /* Which of the batch the chosen target actually covers. A room reaches only the screens filed under
       it, so anything the pairing left outside that room is named in the note instead of silently
       staying dark during the lesson. */
    /* The pairing answer carries the display's own state, but a code that had already been adopted can
       come back without it, so a name is taken from whatever the server did send. */
    const nameOf = (r: PairedDisplay) => r.display?.name || r.screenId;
    const covered = new Set(filed ? filed.screens.map((s) => s.screenId) : []);
    const outside = ok.filter((r) => !covered.has(r.screenId));
    if (filed && !outside.length) {
      /* The room holds every display he just paired: cast the room, which is the normal thing and also
         reaches any other screen in that room he did not have to pair himself. */
      setClassroomId(filed.classroomId);
      setScreenId('');
      setCastGroup([]);
    } else if (ok.length > 1) {
      /* The room misses at least one of them (or there is no room at all yet). Then the batch itself is
         the target: one press reaches every screen he gave a code for, which is what he asked for, and
         the note says why the room number was not used. */
      setClassroomId('');
      setScreenId('');
      setCastGroup(ok.map((r) => ({ screenId: r.screenId, name: nameOf(r) })));
    } else {
      setClassroomId(filed ? filed.classroomId : '');
      setScreenId(filed ? '' : last.screenId);
      setCastGroup([]);
    }
    const groupNote =
      !filed && ok.length > 1
        ? ` — a cast now goes to all ${ok.length} of them together${roomName ? ` (they are not filed under ${roomName} on the classroom list yet)` : ''}. If it says you are not scheduled there, tick “This class is not on today’s list” and press START CASTING again`
        : filed && outside.length
        ? ` — ${outside.map(nameOf).join(', ')} ${outside.length === 1 ? 'is' : 'are'} not on ${filed.name}'s display list yet, so the cast goes to all ${ok.length} you paired; the admin can add ${outside.length === 1 ? 'it' : 'them'} under Smart Cast → Timetable → Classrooms`
        : filed
        ? ` — they are filed under ${filed.name}, so a cast to this room reaches all of them at once`
        : '';
    const summary = ok.length === 1 ? last.message : `${ok.length} displays paired${groupNote}.`;
    setPairNote(failed.length ? `${summary} Not paired: ${failed.join('; ')}.` : summary);
    pushToast(summary, 'success');
  };

  /* Whole codes sitting in the box right now: one per display he means to add with this press. */
  const pairQueue = pairCodesOf(pairCode);

  /* A named group only speaks when no room was chosen: a room is the wider instruction and the server
     takes one instruction per press. Fewer than two screens is not a group, it is a single display. */
  const groupScreens = classroomId || castGroup.length < 2 ? [] : castGroup.map((g) => g.screenId);

  const begin = async () => {
    if (!screenId && !classroomId && !groupScreens.length) {
      pushToast('Choose the classroom first.', 'error');
      return;
    }
    setBusy(true);
    try {
      /* One press, every display in the room: the server answers with one session per screen, and
         any screen that could not take it (TV off, another cast running) is reported separately.
         With no room number to speak of, the same thing happens to the displays he named by code. */
      await engine.start({
        classroomId: classroomId || undefined,
        screenId: classroomId || groupScreens.length ? undefined : screenId,
        screenIds: groupScreens.length ? groupScreens : undefined,
        lectureId: lectureId || undefined,
        audio,
        /* Only meaningful when no lecture is tied to the cast — the server treats it as the faculty
           member's own statement that this class is genuinely off today's timetable. */
        unscheduled: unscheduled && !lectureId,
      });
      pushToast('Casting started — your screen is on its way to the classroom.', 'success');
      /* The engine remembers the claim for its own re-opens; the form goes back to the honest default
         so the next cast has to be stated as off-timetable again. */
      setUnscheduled(false);
      await load();
    } catch (err: any) {
      pushToast(err?.message || 'Could not start casting.', 'error');
      setCastState(IDLE);
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      await engine.stop();
      pushToast('Cast stopped — the display went back to its normal content.', 'success');
    } finally {
      setBusy(false);
      await load();
      setHistory(await getMyCastHistory().catch(() => history));
    }
  };

  const reconnect = async () => {
    setBusy(true);
    try {
      await engine.reconnect();
    } finally {
      setBusy(false);
    }
  };

  const pickLecture = (l: CastLecture) => {
    setLectureId(l.id);
    setUnscheduled(false);   // this one *is* on today's list, so the off-timetable claim is off
    setCastGroup([]);        // a new class is a new target; the last pairing batch is not carried into it
    // A lecture whose classroom is only typed text has no display to switch to: the current pick is
    // kept and the reason is said out loud, instead of silently blanking the display box.
    const room =
      (l.classroomId ? (portal?.classrooms || []).find((c) => c.classroomId === l.classroomId) : null) ||
      (portal?.classrooms || []).find((c) => c.screens.some((s) => s.screenId === l.screenId));
    if (room) {
      setClassroomId(room.classroomId);
      setScreenId('');
    } else if (l.screenId) {
      setScreenId(l.screenId);
      setClassroomId('');
    } else {
      pushToast(
        `${l.roomName || 'That classroom'} has no classroom display linked yet — your reminders work, but casting needs a registered display.`,
        'info'
      );
    }
  };

  /* A display paired by its code is not in the polled list yet (the portal refreshes every 20 s and the
     TV itself needs a few seconds), so the freshly-read state stands in until the list catches up. */
  const display = useMemo(
    () =>
      (portal?.displays || []).find((d) => d.screenId === screenId)
      || (screenId && paired && paired.screenId === screenId ? paired : null),
    [portal, screenId, paired]
  );

  /** The chosen room, with its displays. */
  const room = useMemo(
    () => (portal?.classrooms || []).find((c) => c.classroomId === classroomId) || null,
    [portal, classroomId]
  );

  /** Displays the classroom list does not cover — a projector never filed under a room number. */
  const looseScreens = useMemo(() => {
    const filed = new Set((portal?.classrooms || []).flatMap((c) => c.screens.map((s) => s.screenId)));
    const list = (portal?.displays || []).filter((d) => !filed.has(d.screenId));
    /* A display paired by its code a moment ago is not in the polled list yet — the portal refreshes
       every 20 s — and on a day with no lecture it is not filed under a classroom either, so it had no
       option at all. The pairing had already chosen it (and START CASTING was enabled), but the box
       fell back to "Choose a classroom…": the right television selected, and nothing to show it. Its
       own entry stands in until the poll catches up. */
    if (screenId && !classroomId && paired && paired.screenId === screenId && !filed.has(screenId)
        && !list.some((d) => d.screenId === screenId)) {
      list.push(paired);
    }
    return list;
  }, [portal, screenId, classroomId, paired]);

  /* Floors in the same order every other classroom list uses (1st, then 7th down to 2nd, unnumbered rooms
     under Ground Floor), so a teacher hunting for room 700 looks in the same place here as in the console. */
  const roomOptions = sortClassrooms(portal?.classrooms || []);
  /* Rooms come in two kinds now. "Today" are the ones this teacher's timetable names for today; the
     others are every classroom on the classroom list that has a display filed under it, which the
     server used to leave out — so a teacher standing in front of a paired TV could see a dropdown with
     no room numbers in it at all. They are kept apart by heading so an exam invigilation or a swapped
     room is clearly not one of today's own classes (the "not on today's list" switch below covers it). */
  const myRooms = roomOptions.filter((c) => c.scheduledToday !== false);
  const otherRooms = roomOptions.filter((c) => c.scheduledToday === false);
  const pickedLabel = room
    ? room.name
    : castGroup.length > 1
    ? `All ${castGroup.length} displays just paired`
    : display?.name || '';

  // Today's rooms that are only a name so far: their lectures show on the left, but there is no
  // screen to pick. Listed once each, in timetable order.
  const roomsWithoutDisplay = useMemo(() => {
    const seen = new Set<string>();
    const rooms: string[] = [];
    for (const l of portal?.todayLectures || []) {
      if (l.screenId) continue;
      /* A room that is on the classroom list is in the picker now (marked "no display linked"), so it
         is not repeated here; this note is for a room the timetable only knows as typed text. */
      if (l.classroomId) continue;
      const name = (l.roomName || '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      rooms.push(name);
    }
    return rooms;
  }, [portal]);

  if (error && !portal) return <ErrorNote>{error}</ErrorNote>;
  if (!portal) return <p className="text-[13px] text-[#645573] py-8 text-center">Loading your portal…</p>;

  /* The campus clock at this very minute (see advanceZoned). Every time-dependent thing on this page
     reads this instead of the raw poll, so nothing on screen can sit on an hour that has gone by. */
  const now = campusNow ?? portal.now;

  /* The whole teaching week from the server's `week`, Monday first. Today is the only day a cast can
     start from — the rest exist so that a class scheduled for another day reads as "it is on Tuesday"
     instead of looking like a save that was lost. */
  const weekDays = (portal.week || [])
    .map((d) => ({
      date: d.date,
      isToday: d.date === now.date,
      lectures: [...d.lectures].sort((a, b) => a.startTime.localeCompare(b.startTime)),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const shownDay = weekDays.find((d) => d.date === viewDay) || null;

  // Say which of the two admin switches is missing: no Smart Cast profile at all, or a profile
  // whose casting toggle is off. The teacher cannot tell them apart otherwise, and the admin
  // sees a different screen in each case.
  const blocked = !portal.canCast
    ? portal.profile
      ? 'Casting is not switched on for your account. Ask the Smart Cast admin to enable it (Smart Cast → Faculty → your name).'
      : 'Smart Cast has no faculty profile for you yet, so casting is off. Ask the admin to add you under Smart Cast → Faculty.'
    : room && room.screens.length === 0
      ? `${room.name} has no display filed under it yet — the reminders for this class work, but casting needs the IT desk to register a screen in that room.`
      : room && room.readyCount === 0
      /* One dead display of three does not stop the lecture; a room where none of them can receive it does,
         and the teacher is told which screen to go switch on. */
      ? `${room.name}: none of its ${room.screens.length} display${room.screens.length === 1 ? ' is' : 's are'} ready — ${room.screens
          .map((s) => `${s.name} (${s.blocker || 'not ready'})`)
          .join('; ')}.`
      : display && display.blocker
        ? display.blocker
        : '';

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h2 className="type-section-title text-[#290044]">
          {greeting(now.time)}, {portal.user.name.split(' ')[0]}
        </h2>
        <p className="type-support text-[#645573]">
          {portal.profile
            ? [portal.profile.department, portal.profile.subject, portal.profile.facultyId && `ID ${portal.profile.facultyId}`]
                .filter(Boolean)
                .join(' · ')
            : 'No faculty profile yet — your timetable is managed by the admin.'}
          {' · '}campus time {now.time} on {now.date}
        </p>
      </div>

      {alerts.alerts.length > 0 && (
        <div className="rounded-xl border border-[#EEE3B0] bg-[#FDF9E9] p-4 space-y-2">
          <p className="flex items-center gap-2 text-[13px] font-semibold text-[#290044]">
            <BellRing className="w-4 h-4" /> Lecture reminders
          </p>
          <ul className="space-y-1">
            {alerts.alerts.map((a) => (
              <li key={`${a.lectureId}-${a.kind}`} className="text-[13px] text-[#1A1025] leading-snug">
                {a.text}
                {/* Only blame a receiver when there is a display to blame; a typed classroom has none. */}
                <span className="text-[#645573]">
                  {a.screenId
                    ? ` — ${a.screenName} ${a.receiverReady ? '(receiver ready)' : '(receiver not ready)'}`
                    : ' — no classroom display linked for this room'}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {appWindow && !remindersOpen ? (
        /* One line instead of the whole setup list: in this window the Nexora app itself is what
           delivers the reminders, so the browser-by-browser instructions are not what the faculty
           came here for. Nothing is taken away — "Settings" opens the same list, and "Hide" folds it
           back down. */
        <section className="bg-white border border-[#E6E0EC] rounded-xl shadow-[0_1px_2px_rgba(41,0,68,0.04)] px-5 py-3 flex items-center justify-between gap-3">
          <p className="flex min-w-0 items-center gap-2 text-[13px] leading-snug text-[#645573]">
            <BellRing className="w-4 h-4 shrink-0 text-[#8A2A78]" />
            Class reminders are taken care of by the Nexora app on this laptop.
          </p>
          <CastButton onClick={() => setRemindersOpen(true)}>
            <BellRing className="w-3.5 h-3.5" /> Settings
          </CastButton>
        </section>
      ) : (
        <ReminderSetup
          permission={alerts.permission}
          onAskPermission={alerts.askPermission}
          pushToast={pushToast}
          onCollapse={appWindow ? () => setRemindersOpen(false) : undefined}
        />
      )}

      {needsSecureAddress() && (
        <div className="rounded-xl border border-[#E7C9A5] bg-[#FDF6EC] p-4 space-y-2">
          <p className="flex items-center gap-2 text-[13px] font-semibold text-[#290044]">
            <ShieldCheck className="w-4 h-4" /> This window cannot share the screen — one click fixes it
          </p>
          <p className="text-[13px] text-[#1A1025] leading-snug max-w-2xl">
            A browser hands out screen sharing only on an <span className="font-semibold">https</span> address
            (or on <span className="font-semibold">http://localhost</span>). This window is plain http on{' '}
            <span className="font-semibold">{window.location.host}</span>, so the share box never opens here.
            It is not Chrome, and nothing has to be downloaded or installed — the same Nexora page on the
            secure address can cast.
          </p>
          {secureHref ? (
            <>
              <a
                href={secureHref}
                className="inline-flex items-center gap-2 rounded-lg bg-[#500071] px-4 py-2 text-[13px] font-semibold text-white hover:bg-[#3D0056] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78]"
              >
                Open the secure address and cast from there
              </a>
              <p className="text-[12px] text-[#645573] leading-snug">
                The browser will warn once about the local certificate — choose <span className="font-semibold">Advanced</span>{' '}
                → <span className="font-semibold">Proceed</span>, then sign in again (a new address keeps its own
                sign-in). The classroom display keeps its own address, so the TV does not change.
              </p>
            </>
          ) : (
            <p className="text-[12px] text-[#645573] leading-snug">
              No secure address answered on this server. On the server machine run{' '}
              <code className="text-[12px]">node server/scripts/makeDevCert.js</code> once and restart the
              server — or open this portal as{' '}
              <code className="text-[12px]">http://localhost:{window.location.port || '5000'}</code> on the
              laptop you are presenting from.
            </p>
          )}
        </div>
      )}

      {casting ? (
        <CastControls
          state={castState}
          engine={engine}
          busy={busy}
          onStop={stop}
          onReconnect={reconnect}
          displayLabel={pickedLabel}
        />
      ) : (
        <CastCard size="lg" title="Start casting" subtitle="Pick your lecture and the classroom display, then share your screen.">
          <div className="space-y-4">
            <StepBlock n={1} title="Lecture to cast">
              {portal.todayLectures.length === 0 ? (
                <p className="text-[15px] text-[#645573] leading-relaxed">
                  Nothing on your timetable for {weekdayOf(now.date)} (today) — so there is nothing to
                  pick here. This list is <span className="font-semibold">today only</span>: a class you
                  saved for another day is under “Your week” below, and it becomes pickable here on the
                  day it is due. Below this box there is a way to cast a class that is genuinely not on
                  today’s list.
                </p>
              ) : (
                <ul className="space-y-2.5 max-h-[320px] overflow-y-auto pr-1">
                  {portal.todayLectures.map((l) => {
                    const on = lectureId === l.id;
                    /* A lecture whose end time has gone by is a finished class, not a thing you can cast:
                       the display went back to normal content when it closed. It stays in the list so the
                       day still reads as it really was, but greyed out and not clickable — the old list
                       offered it exactly like a live class, and picking it at 6:38 PM for a 4:30 lecture
                       opened a cast on a TV in an empty room. */
                    const state = lectureState(l, now);
                    const closed = state === 'over' || state === 'cancelled';
                    return (
                      <li key={l.id}>
                        <button
                          type="button"
                          disabled={closed}
                          /* Picked the wrong class, or picked one that was fine a minute ago: press it
                             again to let go of it instead of being stuck with it. */
                          onClick={() => (on ? setLectureId('') : pickLecture(l))}
                          aria-pressed={on}
                          className={`w-full text-left rounded-lg border p-4 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78] ${
                            closed
                              ? 'border-[#F0EBF4] bg-[#FAF8FC] opacity-70 cursor-not-allowed'
                              : on
                                ? 'border-[#500071] bg-[#FAF8FC] ring-1 ring-[#500071]'
                                : 'border-[#D8CEDF] bg-white hover:bg-[#FAF8FC] hover:border-[#8A2A78]/60'
                          }`}
                        >
                          <p className={`text-[16px] font-semibold ${closed ? 'text-[#8A7A98]' : 'text-[#290044]'}`}>
                            {shortTime(l.startTime)}–{shortTime(l.endTime)} · {l.subject}{' '}
                            {l.classLabel && <span className="font-normal text-[#645573]">({l.classLabel})</span>}
                          </p>
                          <p className="mt-0.5 text-[14px] text-[#645573]">
                            {l.roomName || 'Classroom not named'}
                            {/* Honest about what this lecture can do, before anyone presses the button. */}
                            {!closed && !l.screenId && (
                              <span className="text-[#8A7A98]"> · no display linked, cannot cast yet</span>
                            )}
                          </p>
                          {closed ? (
                            <p className="mt-1.5 flex items-center gap-1.5 text-[14px] font-medium text-[#8A7A98]">
                              <History className="w-4 h-4 shrink-0" aria-hidden="true" />
                              {state === 'cancelled' ? 'Cancelled — nothing to cast' : `Ended ${shortTime(l.endTime)} · class over`}
                            </p>
                          ) : state === 'live' ? (
                            <p className="mt-1 flex items-center gap-1.5 text-[12px] font-medium text-emerald-700">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-600 shrink-0" aria-hidden="true" />
                              Happening now
                            </p>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {portal.todayLectures.length > 0 && (
                <p className="text-[14px] leading-snug text-[#645573]">
                  A class whose end time has gone by is finished and listed for reference only — it cannot be
                  cast. Click the highlighted class again to let go of it.
                </p>
              )}
              {/* The honest second way to cast: a class that is genuinely not on today's timetable (a
                  substitute period, a cancelled period taken later, a lab that moved room and day). The
                  old way needed an admin account, which is exactly who is not standing in the room. Now
                  anyone can say so, and the server writes that statement into the cast history. */}
              {!lectureId && (
                <label className="flex items-start gap-3 rounded-lg border border-[#D8CEDF] bg-white p-4 cursor-pointer hover:bg-[#FAF8FC] hover:border-[#8A2A78]/60">
                  <input
                    type="checkbox"
                    checked={unscheduled}
                    onChange={(e) => setUnscheduled(e.target.checked)}
                    className="mt-1 w-5 h-5 shrink-0 accent-[#500071] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78]"
                  />
                  <span className="text-[14px] leading-relaxed text-[#645573]">
                    <span className="block text-[16px] font-semibold text-[#290044]">
                      This class is not on today’s list
                    </span>
                    Tick this to cast a class you are actually taking right now that the timetable does
                    not show today. The room and display you pick are used as usual, and the cast history
                    records that the class was off-timetable, so the session is not counted against your
                    schedule.
                  </span>
                </label>
              )}
            </StepBlock>

            <StepBlock n={2} title="Classroom" note="Pick the room the class is in. The lesson goes to every display filed under that room number.">
              {/* Two ways to say where the lesson goes, one under the other because they are the same
                  decision: pick a room the timetable already knows, or hand over the code a TV that
                  nobody has registered yet is showing. */}
              <div className="space-y-2">
              <select
                value={classroomId ? `room:${classroomId}` : castGroup.length > 1 ? 'group:' : screenId ? `scr:${screenId}` : ''}
                onChange={(e) => {
                  const v = e.target.value;
                  setPairNote('');
                  setPairError('');
                  if (v === 'group:') {
                    /* He went back to the batch he paired after looking at the room list: the group is
                       still what he means, so only the room/single pick is cleared. */
                    setClassroomId('');
                    setScreenId('');
                    return;
                  }
                  /* Any other choice is him naming the target himself, which retires the batch. */
                  setCastGroup([]);
                  if (v.startsWith('room:')) {
                    setClassroomId(v.slice(5));
                    setScreenId('');
                  } else if (v.startsWith('scr:')) {
                    setScreenId(v.slice(4));
                    setClassroomId('');
                  } else {
                    setClassroomId('');
                    setScreenId('');
                  }
                }}
                aria-label="Classroom"
                className="w-full px-4 py-3 rounded-lg border border-[#D8CEDF] bg-white text-[16px] text-[#1A1025] focus:outline-none focus:ring-2 focus:ring-[#8A2A78] focus:border-[#8A2A78]"
              >
                <option value="">Choose a classroom…</option>
                {/* The batch he paired a moment ago, offered as one target: the room number that would
                    say the same thing does not exist yet, and picking them one at a time would mean a
                    cast per screen. Naming them in the label keeps it clear what one press reaches. */}
                {castGroup.length > 1 && (
                  <option value="group:">
                    {`All ${castGroup.length} displays just paired (${castGroup.map((g) => g.name).join(', ')})`}
                  </option>
                )}
                {/* The number on the door is the whole choice: a room with a projector and two TVs is
                    one option and the lesson goes to all three. Below it, the rare display that no
                    room number covers yet. */}
                {myRooms.length > 0 && (
                  <optgroup label="My classrooms today">
                    {myRooms.map((c) => (
                      <option key={c.classroomId} value={`room:${c.classroomId}`}>
                        {roomChoiceLabel(c)}
                      </option>
                    ))}
                  </optgroup>
                )}
                {otherRooms.length > 0 && (
                  <optgroup label="Other classrooms with a display">
                    {otherRooms.map((c) => (
                      <option key={c.classroomId} value={`room:${c.classroomId}`}>
                        {roomChoiceLabel(c)}
                      </option>
                    ))}
                  </optgroup>
                )}
                {looseScreens.length > 0 && (
                  <optgroup label="Displays not filed under a classroom">
                    {looseScreens.map((d) => (
                      <option key={d.screenId} value={`scr:${d.screenId}`}>
                        {d.classroom
                          ? `${d.classroom} — ${d.name}`
                          : [d.name, d.building].filter(Boolean).join(' — ')}
                        {d.ready ? '' : ' (not ready)'}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
              {roomOptions.length === 0 && looseScreens.length === 0 && (
                <p className="text-[14px] text-[#645573] leading-snug">
                  Nothing to choose yet: a room appears here as soon as a display is registered for it, and
                  today&apos;s classrooms appear on a day you are scheduled to teach in them.
                </p>
              )}
              {/* Rooms on today's timetable that no display is filed under: said out loud, with the
                  admin step that fixes it, instead of the teacher hunting for the room in a list. */}
              {roomsWithoutDisplay.length > 0 && (
                <p className="text-[14px] text-[#645573] leading-snug">
                  {roomsWithoutDisplay.join(', ')}{" "}
                  {roomsWithoutDisplay.length === 1 ? 'has' : 'have'} no classroom display yet — reminders
                  work, casting needs the admin to register a screen in that room and link it under Smart
                  Cast → Timetable → Classrooms.
                </p>
              )}
                </div>

                {/* The TV-side half of the same choice: a freshly installed player sits on its code
                    screen with nowhere to type the code, because the page that used to take it is an
                    admin page. The server registers the screen, switches casting on for it and files it
                    under the room this teacher is teaching in today. */}
                <div className="mx-auto w-full max-w-2xl rounded-xl border-2 border-[#500071]/25 bg-[#FAF7FC] p-5 sm:p-6 space-y-3.5">
                  <span className="flex items-center justify-center gap-2.5 text-[19px] font-bold text-[#290044]">
                    <KeyRound className="w-5 h-5 shrink-0" /> Pair this room&apos;s displays
                  </span>
                  <input
                    value={pairCharsShown(pairCode)}
                    onChange={(e) => setPairChars(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      if (!pairBusy) pairByCode();
                    }}
                    placeholder="Codes from the TVs, one after another"
                    aria-label="Pairing codes shown on the TVs, six characters each"
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    maxLength={PAIR_CODE_LEN * PAIR_MAX_CODES + PAIR_MAX_CODES}
                    className="mx-auto block w-full max-w-md px-4 py-3.5 rounded-lg border-2 border-[#D8CEDF] bg-white text-center text-[26px] font-bold uppercase tracking-[0.35em] text-[#1A1025] placeholder:font-normal placeholder:normal-case placeholder:tracking-normal placeholder:text-[15px] placeholder:text-[#A99BB5] focus:outline-none focus:ring-2 focus:ring-[#8A2A78] focus:border-[#8A2A78]"
                  />
                  <button
                    type="button"
                    onClick={pairByCode}
                    disabled={pairBusy || pairQueue.length === 0}
                    className="mx-auto flex w-full max-w-md items-center justify-center gap-2 px-6 py-3 rounded-lg bg-[#500071] hover:bg-[#8A2A78] active:bg-[#290044] text-white text-[16px] font-bold tracking-wide focus:outline-none focus-visible:ring-2 focus-visible:ring-[#EEE3B0] disabled:opacity-50 transition-colors"
                  >
                    {pairBusy
                      ? 'Pairing…'
                      : pairQueue.length > 1
                        ? `PAIR ALL ${pairQueue.length}`
                        : 'PAIR'}
                  </button>
                  {pairError && (
                    <p className="flex items-start gap-1.5 text-[14px] text-red-700 leading-snug">
                      <TriangleAlert className="w-4 h-4 mt-0.5 shrink-0" /> {pairError}
                    </p>
                  )}
                </div>

              {/* The same three steps the TV itself lists, from this end: a teacher reading either one
                  gets the same answer. Shown while nothing is chosen yet. */}
              {!room && !display && !pairNote && (
                <ol className="mx-auto max-w-2xl list-decimal list-inside space-y-1 text-[14px] text-[#645573] leading-relaxed">
                  <li>Switch the TV on and open the Nexora player — it shows a six-character code.</li>
                  <li>Put this laptop on the same Wi-Fi network as the TV.</li>
                  <li>
                    Type those six characters in the box above and press PAIR. More than one screen in
                    the room? Read all of their codes into the same box and press PAIR once.
                  </li>
                </ol>
              )}
              {pairNote && (
                <p className="flex items-start gap-2 text-[15px] text-emerald-700 leading-snug">
                  <MonitorCheck className="w-5 h-5 mt-0.5 shrink-0" /> {pairNote}
                </p>
              )}
              {/* A room usually has more than one screen in it, and the card is singular ("Pair a
                  display"), so after the first one a teacher with three TVs reasonably concludes the
                  other two belong somewhere else. The box now takes every code at once, so say that
                  here — and say the part that is actually on his mind: after this there is no code to
                  type at cast time, only the room. */}
              {pairNote && (
                <p className="text-[14px] text-[#645573] leading-snug">
                  More displays in this room? Their codes go in the same box, one after another, and one
                  press of PAIR pairs all of them — each display is paired once, ever. After that there
                  is nothing to type while casting: pick this classroom and the lecture reaches every
                  screen filed under it together. A code is good for ten minutes, so use the ones the
                  TVs are showing right now.
                </p>
              )}
              {pairWatching && (
                <p className="text-[14px] text-[#645573] leading-snug">
                  Waiting for the display to come online — this line updates by itself.
                </p>
              )}

              {/* The room the teacher picked, screen by screen: a class of thirty finds out fast that
                  one of the three TVs is dark, so say it here, before the lecture starts. */}
              {room && (
                <div className="rounded-xl border border-[#D8CEDF] bg-white p-4 space-y-2">
                  <p className="flex flex-wrap items-center gap-2 text-[17px] font-bold text-[#290044]">
                    {room.readyCount > 0 ? <MonitorCheck className="w-5 h-5" /> : <MonitorOff className="w-5 h-5" />}
                    {room.name}
                    <CastPill
                      status={room.screens.length === 0 ? 'Unlinked' : room.readyCount === room.screens.length ? 'Live' : room.readyCount ? 'Waiting' : 'Offline'}
                      dot={room.readyCount > 0}
                    />
                  </p>
                  <p className="text-[14px] text-[#645573] leading-relaxed">
                    {room.screens.length === 0
                      ? 'No display is filed under this classroom yet, so it cannot take your screen. Your reminders for this class work as they are; the IT desk has to register a screen in the room and file it under this room number (Smart Cast → Timetable → Classrooms), and it appears here by itself.'
                      : `Casting to this classroom sends your screen to all ${room.screens.length} of its displays at once.`}
                  </p>
                  <ul className="space-y-1">
                    {room.screens.map((s) => (
                      <li key={s.screenId} className="flex items-start justify-between gap-2 text-[14px] leading-snug">
                        <span className="text-[#1A1025] truncate">{s.name}</span>
                        <span className={s.ready ? 'text-emerald-700' : 'text-amber-800'}>
                          {s.ready ? 'ready' : s.blocker || 'not ready'}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {display && (
                <div className="rounded-xl border border-[#D8CEDF] bg-white p-4 space-y-2">
                  <p className="flex flex-wrap items-center gap-2 text-[17px] font-bold text-[#290044]">
                    {display.ready ? <MonitorCheck className="w-5 h-5" /> : <MonitorOff className="w-5 h-5" />}
                    {display.classroom ? `${display.classroom} — ${display.name}` : display.name}
                    <CastPill status={display.online ? (display.wsConnected ? 'Live' : 'Waiting') : 'Offline'} dot={display.ready} />
                  </p>
                  <p className="text-[14px] text-[#645573] leading-relaxed">
                    {display.webrtcCapable === true
                      ? 'The player on this display confirmed it can receive a WebRTC stream.'
                      : display.webrtcCapable === false
                        ? 'The player on this display reported it cannot receive a WebRTC stream.'
                        : 'The player has never reported its capability — the admin sees the same unknown.'}
                  </p>
                  {display.blocker && (
                    <p className="flex items-start gap-2 text-[14px] text-amber-800 leading-snug">
                      <TriangleAlert className="w-4 h-4 mt-0.5 shrink-0" /> {display.blocker}
                    </p>
                  )}
                </div>
              )}
              <label className="flex items-center gap-3 text-[16px] font-semibold text-[#290044] cursor-pointer">
                <input
                  type="checkbox"
                  checked={audio}
                  onChange={(e) => setAudio(e.target.checked)}
                  className="w-5 h-5 shrink-0 accent-[#500071] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78]"
                />
                Share tab audio as well
              </label>
              <p className="text-[14px] text-[#645573] leading-relaxed">
                The sound is taken from this laptop: the browser copies whatever the laptop plays, so the
                laptop has to keep playing it for the displays to hear anything. Once the cast is running,
                the <em>Sound</em> switch on the cast card decides who actually plays it — on the displays,
                or here on the laptop with the room quiet — and the slider under it sets how loud those
                displays are. Displays that join later, or whose player restarts during the class, pick up
                wherever those two controls stand.
              </p>
            </StepBlock>
          </div>

          <div className="mt-5 flex flex-wrap items-center gap-4">
            <button
              type="button"
              onClick={begin}
              disabled={busy || !portal.canCast || (!screenId && !classroomId && !groupScreens.length)}
              className="inline-flex items-center gap-2.5 px-8 py-4 rounded-xl bg-[#500071] text-white text-[17px] font-bold tracking-wide hover:bg-[#8A2A78] active:bg-[#290044] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EEE3B0] disabled:opacity-50"
            >
              <ScreenShare className="w-6 h-6" />
              {busy ? 'Starting…' : 'START CASTING'}
            </button>
            {blocked && <p className="text-[14px] text-amber-800 leading-snug max-w-md">{blocked}</p>}
          </div>

          {/* The picker asks three things (Entire screen / Window / Chrome tab) and the wrong answer looks
              like a broken cast: minimise a shared window and the class stares at a frozen frame. Said once
              here, before the click, is cheaper than debugging it from the classroom. */}
          <p className="mt-4 text-[14px] text-[#645573] leading-relaxed max-w-3xl">
            When Chrome asks what to share, choose <span className="font-semibold">Your Entire Screen</span> for a
            lecture. “Window” sends only that one window — the moment you minimise it or put it behind another
            program the classroom is left with a frozen picture; “Chrome tab” sends only that tab. You will be told
            on screen if the shared picture stops moving.
          </p>
        </CastCard>
      )}

      {/* The rest of the week, in the teacher's own words: "I saved a class, where is it?" Without this
          an edit made on Thursday to a Tuesday slot looks like a lost save, because the picker above is
          today only — and that is deliberate, it is what keeps a lecture tied to its real day. */}
      {weekDays.length > 0 && (
        <CastCard
          title="Your week"
          subtitle="Monday to Sunday. Today is the day you can cast from; the other days are here so nothing you saved looks missing."
        >
          <div className="flex flex-wrap gap-2">
            {weekDays.map((d) => {
              const open = d.isToday || viewDay === d.date;
              return (
                <button
                  key={d.date}
                  type="button"
                  onClick={() => setViewDay(d.isToday ? '' : d.date)}
                  aria-pressed={open}
                  aria-label={`${weekdayOf(d.date)} ${dayNumOf(d.date)}: ${d.lectures.length} class${d.lectures.length === 1 ? '' : 'es'}${d.isToday ? ' (today)' : ''}`}
                  className={`min-w-[76px] rounded-lg border px-3 py-2 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78] ${
                    open ? 'border-[#500071] bg-[#FAF8FC]' : 'border-[#E6E0EC] bg-white hover:bg-[#FAF8FC]'
                  }`}
                >
                  <span className="block text-[11px] font-semibold uppercase tracking-wide text-[#645573]">
                    {shortDayOf(d.date)}
                  </span>
                  <span className="block text-[16px] font-bold leading-tight text-[#290044]">{dayNumOf(d.date)}</span>
                  <span className={`block text-[11px] ${d.isToday ? 'font-semibold text-[#8A2A78]' : 'text-[#8A7A98]'}`}>
                    {d.isToday ? 'today' : d.lectures.length ? `${d.lectures.length} class${d.lectures.length === 1 ? '' : 'es'}` : 'free'}
                  </span>
                </button>
              );
            })}
          </div>

          {shownDay ? (
            <div className="mt-3 rounded-lg border border-[#E6E0EC] bg-white p-3 space-y-1.5">
              <p className="text-[13px] font-semibold text-[#290044]">
                {weekdayOf(shownDay.date)} {dayNumOf(shownDay.date)}
                <span className="ml-1 font-normal text-[#645573]">
                  — {shownDay.lectures.length ? `${shownDay.lectures.length} class${shownDay.lectures.length === 1 ? '' : 'es'}` : 'no classes for you'}
                </span>
              </p>
              {shownDay.lectures.length === 0 ? (
                <p className="text-[12px] text-[#645573] leading-snug">Nothing is scheduled for you that day.</p>
              ) : (
                <ul className="space-y-1">
                  {shownDay.lectures.map((l, i) => (
                    <li key={`${shownDay.date}-${i}`} className="text-[12px] leading-snug">
                      <span className="font-semibold text-[#290044]">
                        {shortTime(l.startTime)}–{shortTime(l.endTime)}
                      </span>{' '}
                      <span className="text-[#1A1025]">{l.subject}</span>{' '}
                      {l.classLabel && <span className="text-[#645573]">({l.classLabel})</span>}
                      <span className="text-[#8A7A98]"> · {l.roomName || 'classroom not named'}</span>
                      {/cancel/i.test(l.status) && <span className="text-[#8A7A98]"> · cancelled</span>}
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-[11px] text-[#8A7A98] leading-snug">
                {weekdayOf(shownDay.date)} is not today, so these are listed for reading only — a class
                appears under “Lecture to cast” on the day it is due. Saving a slot does not move a day
                that has already gone by, and it does not pull a future day into today.
              </p>
            </div>
          ) : (
            <p className="mt-3 text-[12px] text-[#645573] leading-snug">
              Tap another day to see the classes saved for it. If the class you edited is not on today’s
              date, that is why it is not in the list above — it is due on its own day, and that is when
              it becomes castable.
            </p>
          )}
        </CastCard>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
        <CastCard title="Today's timetable" subtitle="Materialised from the timetable published by the admin."
          action={portal.current ? <CastPill status="Live" dot /> : portal.next ? <CastPill status="Scheduled" /> : undefined}
        >
          {portal.todayLectures.length === 0 ? (
            <EmptyNote>Nothing scheduled for today.</EmptyNote>
          ) : (
            <ul className="divide-y divide-[#F0EBF4]">
              {portal.todayLectures.map((l) => (
                <li key={l.id} className="py-2.5 first:pt-0 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[14px] font-semibold text-[#290044] truncate">
                      {shortTime(l.startTime)}–{shortTime(l.endTime)} · {l.subject}
                    </p>
                    <p className="text-[12px] text-[#645573] truncate">
                      {[l.classLabel, l.roomName, l.department].filter(Boolean).join(' · ')}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <CastPill status={l.id === portal.current?.id ? 'Live' : l.status} />
                    {portal.next?.id === l.id && (
                      <p className="flex items-center gap-1 justify-end text-[11px] text-[#8A7A98] mt-1">
                        <CalendarClock className="w-3 h-3" /> next
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CastCard>

        <CastCard title="My cast history" subtitle="Your own sessions only, newest first.">
          {history.length === 0 ? (
            <EmptyNote>You have not cast in a classroom yet.</EmptyNote>
          ) : (
            <ul className="divide-y divide-[#F0EBF4] max-h-[300px] overflow-y-auto">
              {history.map((s) => (
                <li key={s.id} className="py-2.5 first:pt-0 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[13px] font-semibold text-[#290044] truncate">{s.screenName || s.screenId}</p>
                    <p className="text-[12px] text-[#645573] truncate">
                      {(s.startedAt || '').slice(0, 16)} · {s.subject || 'Lecture'}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <CastPill status={s.status} />
                    {s.endReason && <p className="text-[11px] text-[#8A7A98] mt-1">{s.endReason}</p>}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CastCard>
      </div>
    </div>
  );
};
