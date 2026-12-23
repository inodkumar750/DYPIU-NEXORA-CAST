/**
 * A faculty member's own teaching report: day / week / month counts and a month calendar
 * where every class is a colour-filled block showing time, room and how long it ran.
 * Fed by GET /me/calendar — lectures (timetable) merged with the casts actually made,
 * so the teacher sees where they taught without asking anyone.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { CastCard, EmptyNote, shortTime } from '../smartcast/castUi';
import { getMyCalendar, type CalendarLecture, type CalendarSession, type MyCalendar } from '../../api/castingApi';

type Tone = 'cast' | 'live' | 'fail' | 'missed' | 'planned';

const CHIP: Record<Tone, string> = {
  cast: 'bg-emerald-100 text-emerald-900 border-emerald-300',
  live: 'bg-violet-100 text-violet-900 border-violet-300',
  fail: 'bg-rose-100 text-rose-800 border-rose-300',
  missed: 'bg-amber-100 text-amber-900 border-amber-300',
  planned: 'bg-white text-[#645573] border border-dashed border-[#CBBBD6]',
};

const LEGEND: { tone: Tone; label: string }[] = [
  { tone: 'cast', label: 'Cast' },
  { tone: 'live', label: 'On air' },
  { tone: 'planned', label: 'Planned' },
  { tone: 'missed', label: 'Missed' },
  { tone: 'fail', label: 'Failed' },
];

interface Chip {
  time: string;
  text: string;
  tone: Tone;
  minutes: number;
  room: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const nowHM = () => { const d = new Date(); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

/** Monday-first week grid maths. */
function mondayOf(date: Date) {
  const d = new Date(date);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}

function monthLabel(month: string) {
  const [y, m] = month.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleString(undefined, { month: 'long', year: 'numeric' });
}

function shiftMonth(month: string, delta: number) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

/** Merge the timetable with the casts: one block per class, coloured by what happened. */
function buildChips(data: MyCalendar): Map<string, Chip[]> {
  const byLecture = new Map<string, CalendarSession>();
  for (const s of data.sessions) if (s.lectureId) byLecture.set(s.lectureId, s);
  const lectureIds = new Set(data.lectures.map((l) => l.id));
  const today = ymd(new Date());
  const chips = new Map<string, Chip[]>();
  const push = (day: string, c: Chip) => {
    const list = chips.get(day) || [];
    list.push(c);
    chips.set(day, list);
  };

  for (const l of data.lectures) {
    const s = byLecture.get(l.id);
    const day = String(l.lectureDate || '').slice(0, 10);
    const room = l.roomName || s?.screenName || 'room TBA';
    let tone: Tone;
    let minutes = l.plannedMin || 0;
    if (s) {
      minutes = Math.max(0, s.minutes || 0);
      tone = s.status === 'Failed' ? 'fail' : s.status === 'Ended' ? 'cast' : 'live';
    } else if (l.status === 'Missed') tone = 'missed';
    else if (l.status === 'Completed') tone = 'cast';
    else if (day > today || (day === today && (l.startTime || '99:99') > nowHM())) tone = 'planned';
    else tone = 'missed';
    const dur = tone === 'planned' ? '' : ` · ${minutes >= 60 ? `${Math.floor(minutes / 60)}h${minutes % 60}` : minutes}m`;
    push(day, {
      time: (s && s.status !== 'Failed' && s.status !== 'Ended' ? s.startTime : l.startTime) || '',
      text: `${l.subject}${l.classLabel ? ` (${l.classLabel})` : ''} · ${room}${dur}`,
      tone,
      minutes: s ? minutes : 0,
      room,
    });
  }
  for (const s of data.sessions) {
    if (s.lectureId && lectureIds.has(s.lectureId)) continue; // already merged above
    const tone: Tone = s.status === 'Failed' ? 'fail' : s.status === 'Ended' ? 'cast' : 'live';
    const m = Math.max(0, s.minutes || 0);
    push(s.day, {
      time: s.startTime,
      text: `${s.subject || 'Cast'} · ${s.screenName || 'screen'} · ${m >= 60 ? `${Math.floor(m / 60)}h${m % 60}` : m}m`,
      tone,
      minutes: m,
      room: s.screenName || '',
    });
  }
  for (const list of chips.values()) list.sort((a, b) => a.time.localeCompare(b.time));
  return chips;
}

export const TeachingCalendar: React.FC = () => {
  const [month, setMonth] = useState(() => ymd(new Date()).slice(0, 7));
  const [data, setData] = useState<MyCalendar | null>(null);
  const [error, setError] = useState('');
  const [range, setRange] = useState<'day' | 'week' | 'month'>('week');

  useEffect(() => {
    let on = true;
    getMyCalendar(month)
      .then((r) => { if (on) { setData(r); setError(''); } })
      .catch((e) => { if (on) setError(e?.message || 'Could not load your calendar.'); });
    return () => { on = false; };
  }, [month]);

  const chips = useMemo(() => (data ? buildChips(data) : new Map<string, Chip[]>()), [data]);

  /* The stats follow the selected range: today / this week (Mon–Sun) / the shown month. */
  const [from, to] = useMemo(() => {
    const today = new Date();
    if (range === 'day') return [ymd(today), ymd(today)];
    if (range === 'week') {
      const mon = mondayOf(today);
      const sun = new Date(mon);
      sun.setDate(mon.getDate() + 6);
      return [ymd(mon), ymd(sun)];
    }
    const [y, m] = month.split('-').map(Number);
    return [`${month}-01`, `${month}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`];
  }, [range, month]);

  const stats = useMemo(() => {
    let classes = 0, minutes = 0, slots = 0;
    const rooms = new Set<string>();
    for (const [day, list] of chips) {
      if (day < from || day > to) continue;
      slots += list.length;
      for (const c of list) {
        if (c.tone === 'cast' || c.tone === 'live') {
          classes += 1;
          minutes += c.minutes;
          if (c.room) rooms.add(c.room);
        }
      }
    }
    return { classes, minutes, slots, rooms: rooms.size };
  }, [chips, from, to]);

  /* Month grid: leading days of the previous month are shown faded so weeks stay whole. */
  const [year, mon] = month.split('-').map(Number);
  const first = new Date(year, mon - 1, 1);
  const lead = (first.getDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const cells: { day: string; num: number; faded: boolean }[] = [];
  for (let i = 0; i < lead; i += 1) {
    const d = new Date(year, mon - 1, i - lead + 1);
    cells.push({ day: ymd(d), num: d.getDate(), faded: true });
  }
  for (let d = 1; d <= daysInMonth; d += 1) cells.push({ day: `${month}-${pad(d)}`, num: d, faded: false });
  while (cells.length % 7 !== 0) {
    const d = new Date(year, mon, cells.length - (lead + daysInMonth) + 1);
    cells.push({ day: ymd(d), num: d.getDate(), faded: true });
  }

  const today = ymd(new Date());
  const fmtMin = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.round(m)}m`);

  return (
    <CastCard
      title="My teaching report"
      subtitle="Your classes by day and week, and a calendar of where you taught, when, and for how long."
      action={
        <div className="flex rounded-lg border border-[#E6E0EC] overflow-hidden" role="group" aria-label="Report range">
          {([['day', 'Today'], ['week', 'This week'], ['month', monthLabel(month)]] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => { setRange(key); if (key === 'month') setMonth(ymd(new Date()).slice(0, 7)); }}
              className={`px-3 py-1.5 text-[12px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#8A2A78] ${
                range === key ? 'bg-[#500071] text-white' : 'bg-white text-[#645573] hover:bg-[#FAF8FC]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      }
    >
      {error && <p className="mb-3 text-[13px] text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">{error}</p>}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
        {[
          { k: 'Classes cast', v: String(stats.classes) },
          { k: 'Time on screen', v: fmtMin(stats.minutes) },
          { k: 'Classrooms used', v: String(stats.rooms) },
          { k: 'Slots in timetable', v: String(stats.slots) },
        ].map((t) => (
          <div key={t.k} className="rounded-lg border border-[#F0EBF4] bg-[#FAF8FC] px-3 py-2.5">
            <p className="text-[18px] font-bold text-[#290044] leading-tight tabular-nums">{t.v}</p>
            <p className="text-[11px] text-[#645573] mt-0.5">{t.k}</p>
          </div>
        ))}
      </div>

      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-1">
          <button type="button" aria-label="Previous month" onClick={() => setMonth(shiftMonth(month, -1))}
            className="p-1.5 rounded-lg border border-[#E6E0EC] text-[#645573] hover:bg-[#FAF8FC] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78]">
            <ChevronLeft className="w-4 h-4" />
          </button>
          <button type="button" aria-label="Next month" onClick={() => setMonth(shiftMonth(month, 1))}
            className="p-1.5 rounded-lg border border-[#E6E0EC] text-[#645573] hover:bg-[#FAF8FC] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78]">
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
        <p className="text-[14px] font-bold text-[#290044]">{monthLabel(month)}</p>
      </div>

      <div className="grid grid-cols-7 gap-1 text-center text-[11px] font-semibold text-[#8A7A98] mb-1">
        {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => <div key={d}>{d}</div>)}
      </div>
      <div className="grid grid-cols-7 gap-1">
        {cells.map((c) => {
          const list = chips.get(c.day) || [];
          const shown = list.slice(0, 3);
          return (
            <div
              key={c.day}
              className={`min-h-[84px] rounded-lg border p-1 ${
                c.day === today ? 'border-[#8A2A78] ring-1 ring-[#8A2A78]' : 'border-[#F0EBF4]'
              } ${c.faded ? 'bg-[#FAF8FC] opacity-50' : 'bg-white'}`}
            >
              <p className={`text-[11px] font-semibold mb-1 ${c.day === today ? 'text-[#8A2A78]' : 'text-[#8A7A98]'}`}>{c.num}</p>
              <div className="space-y-1">
                {shown.map((ch, i) => (
                  <div key={i} title={`${shortTime(ch.time)} ${ch.text}`}
                    className={`rounded px-1 py-0.5 text-[10px] leading-[1.3] border truncate ${CHIP[ch.tone]}`}>
                    {shortTime(ch.time)} {ch.text}
                  </div>
                ))}
                {list.length > 3 && <p className="text-[10px] text-[#8A7A98] pl-0.5">+{list.length - 3} more</p>}
              </div>
            </div>
          );
        })}
      </div>

      {data && chips.size === 0 && (
        <EmptyNote>Nothing in {monthLabel(month)} yet — lectures appear here once the timetable is published.</EmptyNote>
      )}

      <div className="flex flex-wrap gap-x-4 gap-y-1 mt-3">
        {LEGEND.map((l) => (
          <span key={l.tone} className="inline-flex items-center gap-1.5 text-[11px] text-[#645573]">
            <span className={`w-2.5 h-2.5 rounded border ${CHIP[l.tone]}`} /> {l.label}
          </span>
        ))}
      </div>
    </CastCard>
  );
};
