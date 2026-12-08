import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BellRing,
  CalendarClock,
  History,
  MonitorCheck,
  MonitorOff,
  ScreenShare,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react';
import {
  CastLecture,
  CastSession,
  FacultyPortal,
  getCastSecurePort,
  getFacultyPortal,
  getMyCastHistory,
} from '../api/castingApi';
import { CastState, createFacultyCast, FacultyCast } from '../cast/facultyCast';
import { useFacultyAlerts } from '../cast/facultyAlerts';
import { lectureState } from '../cast/lectureTiming';
import { CastControls } from '../components/smartcast/CastControls';
import { CastButton, CastCard, CastPill, EmptyNote, ErrorNote, shortTime } from '../components/smartcast/castUi';
import { ReminderSetup } from '../components/smartcast/ReminderSetup';
import { enablePortalApp, inAppWindow } from '../cast/portalApp';

interface Props {
  pushToast: (text: string, tone?: 'info' | 'success' | 'error') => void;
}

const IDLE: CastState = {
  phase: 'idle', detail: '', sessionId: '', screenId: '', seconds: 0,
  hasVideo: false, hasAudio: false, receiver: '', ice: '',
};

/** "Sunday" for a server-date 'YYYY-MM-DD' — used to say plainly why today's list is empty. */
const weekdayOf = (date: string) => {
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? 'today' : d.toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'UTC' });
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

export const FacultyPortalPage: React.FC<Props> = ({ pushToast }) => {
  const [portal, setPortal] = useState<FacultyPortal | null>(null);
  const [error, setError] = useState('');
  const [history, setHistory] = useState<CastSession[]>([]);
  const [screenId, setScreenId] = useState('');
  const [lectureId, setLectureId] = useState('');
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
  /* Server clock ↔ this machine's clock, re-anchored by every successful portal poll. */
  const clockAnchor = useRef<{ campus: number; local: number } | null>(null);
  /* The campus clock at this instant: the last server reading carried forward by elapsed time, so the
     greeting, the clock line and the class list all roll over by themselves, polls or no polls. */
  const campusNow = portal ? advanceZoned(clockAnchor.current, portal.now) : null;

  /* The Nexora window of its own — the desktop app's "Open Faculty Portal", or an installed portal app —
     has no address bar and no browser around it, so all the "your browser cannot do this yet" setup
     instructions are noise there. A normal tab keeps them. */
  const appWindow = inAppWindow();

  /* Folded away, ReminderSetup is not mounted, and it is the component that normally registers the
     portal manifest and the service worker. Do that here too, so reminders still reach a closed
     window whether or not the faculty ever opens the setup. (Harmless if it runs twice.) */
  useEffect(() => {
    if (appWindow && !remindersOpen) void enablePortalApp();
  }, [appWindow, remindersOpen]);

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
        setScreenId((cur) => cur || p.profile?.defaultScreenId || p.current?.screenId || p.next?.screenId || p.displays[0]?.screenId || '');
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

  const begin = async () => {
    if (!screenId) {
      pushToast('Choose the classroom display first.', 'error');
      return;
    }
    setBusy(true);
    try {
      await engine.start({ screenId, lectureId: lectureId || undefined, audio });
      pushToast('Casting started — your screen is on its way to the classroom display.', 'success');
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
    // A lecture whose classroom is only typed text has no display to switch to: the current pick is
    // kept and the reason is said out loud, instead of silently blanking the display box.
    if (l.screenId) {
      setScreenId(l.screenId);
    } else {
      pushToast(
        `${l.roomName || 'That classroom'} has no classroom display linked yet — your reminders work, but casting needs a registered display.`,
        'info'
      );
    }
  };

  const display = useMemo(
    () => (portal?.displays || []).find((d) => d.screenId === screenId) || null,
    [portal, screenId]
  );

  // Today's rooms that are only a name so far: their lectures show on the left, but there is no
  // screen to pick. Listed once each, in timetable order.
  const roomsWithoutDisplay = useMemo(() => {
    const seen = new Set<string>();
    const rooms: string[] = [];
    for (const l of portal?.todayLectures || []) {
      if (l.screenId) continue;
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

  // Say which of the two admin switches is missing: no Smart Cast profile at all, or a profile
  // whose casting toggle is off. The teacher cannot tell them apart otherwise, and the admin
  // sees a different screen in each case.
  const blocked = !portal.canCast
    ? portal.profile
      ? 'Casting is not switched on for your account. Ask the Smart Cast admin to enable it (Smart Cast → Faculty → your name).'
      : 'Smart Cast has no faculty profile for you yet, so casting is off. Ask the admin to add you under Smart Cast → Faculty.'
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
          displayLabel={display?.name || ''}
        />
      ) : (
        <CastCard title="Start casting" subtitle="Pick your lecture and the classroom display, then share your screen.">
          <div className="grid grid-cols-1 lg:grid-cols-[1fr_1fr] gap-4">
            <div className="space-y-2">
              <span className="block text-[13px] font-semibold text-[#290044]">Lecture to cast</span>
              {portal.todayLectures.length === 0 ? (
                <p className="text-[13px] text-[#645573] leading-snug">
                  Nothing on your timetable for {weekdayOf(now.date)} (today). Your classroom is
                  listed here only for a day you have a lecture: the Smart Cast admin adds it under
                  Smart Cast → Timetable, or imports the college timetable sheet.
                </p>
              ) : (
                <ul className="space-y-2 max-h-[220px] overflow-y-auto pr-1">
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
                          className={`w-full text-left rounded-lg border p-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78] ${
                            closed
                              ? 'border-[#F0EBF4] bg-[#FAF8FC] opacity-70 cursor-not-allowed'
                              : on
                                ? 'border-[#500071] bg-[#FAF8FC]'
                                : 'border-[#E6E0EC] bg-white hover:bg-[#FAF8FC]'
                          }`}
                        >
                          <p className={`text-[14px] font-semibold ${closed ? 'text-[#8A7A98]' : 'text-[#290044]'}`}>
                            {shortTime(l.startTime)}–{shortTime(l.endTime)} · {l.subject}{' '}
                            {l.classLabel && <span className="font-normal text-[#645573]">({l.classLabel})</span>}
                          </p>
                          <p className="text-[12px] text-[#645573]">
                            {l.roomName || 'Classroom not named'}
                            {/* Honest about what this lecture can do, before anyone presses the button. */}
                            {!closed && !l.screenId && (
                              <span className="text-[#8A7A98]"> · no display linked, cannot cast yet</span>
                            )}
                          </p>
                          {closed ? (
                            <p className="mt-1 flex items-center gap-1.5 text-[12px] font-medium text-[#8A7A98]">
                              <History className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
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
                <p className="text-[12px] leading-snug text-[#8A7A98]">
                  A class whose end time has gone by is finished and listed for reference only — it cannot be
                  cast. Click the highlighted class again to cast without tying it to a lecture (admins only).
                </p>
              )}
            </div>

            <div className="space-y-2">
              <span className="block text-[13px] font-semibold text-[#290044]">Classroom display</span>
              <select
                value={screenId}
                onChange={(e) => setScreenId(e.target.value)}
                aria-label="Classroom display"
                className="w-full px-3 py-2 rounded-lg border border-[#E6E0EC] bg-white text-[14px] text-[#1A1025] focus:outline-none focus:ring-2 focus:ring-[#8A2A78]"
              >
                <option value="">Choose a display…</option>
                {portal.displays.map((d) => (
                  <option key={d.screenId} value={d.screenId}>
                    {/* The room name on the door comes first: that is what the teacher looks for. A
                        classroom knows its own TV, so the display name is enough after it; the building
                        only helps for a display the classroom list does not know yet. */}
                    {d.classroom
                      ? `${d.classroom} — ${d.name}`
                      : [d.name, d.building].filter(Boolean).join(' — ')}
                    {d.ready ? '' : ' (not ready)'}
                  </option>
                ))}
              </select>
              {portal.displays.length === 0 && (
                <p className="text-[12px] text-[#8A7A98] leading-snug">
                  Nothing to choose yet: a classroom appears here on a day you are scheduled to teach in it.
                </p>
              )}
              {/* Rooms on today's timetable that no display is filed under: said out loud, with the
                  admin step that fixes it, instead of the teacher hunting for the room in a list. */}
              {roomsWithoutDisplay.length > 0 && (
                <p className="text-[12px] text-[#8A7A98] leading-snug">
                  {roomsWithoutDisplay.join(', ')}{" "}
                  {roomsWithoutDisplay.length === 1 ? 'has' : 'have'} no classroom display yet — reminders
                  work, casting needs the admin to register a screen in that room and link it under Smart
                  Cast → Timetable → Classrooms.
                </p>
              )}
              {display && (
                <div className="rounded-lg border border-[#E6E0EC] bg-white p-3 space-y-1.5">
                  <p className="flex items-center gap-2 text-[13px] font-semibold text-[#290044]">
                    {display.ready ? <MonitorCheck className="w-4 h-4" /> : <MonitorOff className="w-4 h-4" />}
                    {display.classroom ? `${display.classroom} — ${display.name}` : display.name}
                    <CastPill status={display.online ? (display.wsConnected ? 'Live' : 'Waiting') : 'Offline'} dot={display.ready} />
                  </p>
                  <p className="text-[12px] text-[#645573] leading-snug">
                    {display.webrtcCapable === true
                      ? 'The player on this display confirmed it can receive a WebRTC stream.'
                      : display.webrtcCapable === false
                        ? 'The player on this display reported it cannot receive a WebRTC stream.'
                        : 'The player has never reported its capability — the admin sees the same unknown.'}
                  </p>
                  {display.blocker && (
                    <p className="flex items-start gap-1.5 text-[12px] text-amber-800 leading-snug">
                      <TriangleAlert className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {display.blocker}
                    </p>
                  )}
                </div>
              )}
              <label className="flex items-center gap-2 text-[13px] text-[#290044]">
                <input
                  type="checkbox"
                  checked={audio}
                  onChange={(e) => setAudio(e.target.checked)}
                  className="w-4 h-4 accent-[#500071]"
                />
                Share tab audio as well
              </label>
              <p className="text-[12px] text-[#645573] leading-snug">
                Sound comes from the laptop <em>and</em> the display: the browser copies whatever the
                laptop plays, so the laptop has to keep playing it for the display to hear it. There is
                no setting that sends the sound to the display only — turning the laptop down or muting
                it also silences the display. A separate audio driver would be needed to split them, and
                nothing is installed on a faculty laptop.
              </p>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={begin}
              disabled={busy || !portal.canCast || !screenId}
              className="inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-[#500071] text-white text-[15px] font-bold hover:bg-[#8A2A78] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EEE3B0] disabled:opacity-50"
            >
              <ScreenShare className="w-5 h-5" />
              {busy ? 'Starting…' : 'START CASTING'}
            </button>
            {blocked && <p className="text-[13px] text-amber-800 leading-snug max-w-md">{blocked}</p>}
          </div>

          {/* The picker asks three things (Entire screen / Window / Chrome tab) and the wrong answer looks
              like a broken cast: minimise a shared window and the class stares at a frozen frame. Said once
              here, before the click, is cheaper than debugging it from the classroom. */}
          <p className="mt-3 text-[12px] text-[#645573] leading-snug max-w-2xl">
            When Chrome asks what to share, choose <span className="font-semibold">Your Entire Screen</span> for a
            lecture. “Window” sends only that one window — the moment you minimise it or put it behind another
            program the classroom is left with a frozen picture; “Chrome tab” sends only that tab. You will be told
            on screen if the shared picture stops moving.
          </p>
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
