import React, { useState } from 'react';
import { CastDashboard } from '../components/smartcast/CastDashboard';
import { CastDevices } from '../components/smartcast/CastDevices';
import { CastFaculty } from '../components/smartcast/CastFaculty';
import { CastTimetable } from '../components/smartcast/CastTimetable';
import { CastSessions } from '../components/smartcast/CastSessions';
import { CastActivity } from '../components/smartcast/CastActivity';

interface Props {
  pushToast: (text: string, tone?: 'info' | 'success' | 'error') => void;
}

type Tab = 'dashboard' | 'devices' | 'faculty' | 'timetable' | 'sessions' | 'activity';

const TABS: { id: Tab; label: string }[] = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'devices', label: 'Classroom devices' },
  { id: 'faculty', label: 'Faculty' },
  { id: 'timetable', label: 'Timetable' },
  { id: 'sessions', label: 'Sessions' },
  { id: 'activity', label: 'Activity' },
];

export const SmartCastPage: React.FC<Props> = ({ pushToast }) => {
  const [tab, setTab] = useState<Tab>('dashboard');

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="type-section-title text-[#290044]">Smart Cast</h2>
          <p className="type-support text-[#645573]">
            LAN screen casting from a faculty laptop straight onto the classroom display — no extra hardware,
            nothing routed through this server.
          </p>
        </div>
      </div>

      <div className="flex flex-wrap gap-2 border-b border-[#E6E0EC] pb-3">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            aria-current={tab === t.id ? 'page' : undefined}
            className={`px-3.5 py-2 rounded-lg text-[13px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78] ${
              tab === t.id
                ? 'bg-[#500071] text-white'
                : 'bg-white border border-[#E6E0EC] text-[#290044] hover:bg-[#FAF8FC]'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'dashboard' && <CastDashboard pushToast={pushToast} onTab={(t) => setTab(t as Tab)} />}
      {tab === 'devices' && <CastDevices pushToast={pushToast} />}
      {tab === 'faculty' && <CastFaculty pushToast={pushToast} />}
      {tab === 'timetable' && <CastTimetable pushToast={pushToast} />}
      {tab === 'sessions' && <CastSessions pushToast={pushToast} />}
      {tab === 'activity' && <CastActivity />}
    </div>
  );
};
