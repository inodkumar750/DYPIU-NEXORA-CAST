import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import {
  CastDevice,
  FacultyProfile,
  getCastDevices,
  getFacultyAccounts,
  getFacultyProfiles,
  removeFacultyProfile,
  saveFacultyProfile,
} from '../../api/castingApi';
import { Modal } from '../ui/Modal';
import { CastCard, CastButton, EmptyNote, ErrorNote, Field, inputClass } from './castUi';

interface Props {
  pushToast: (text: string, tone?: 'info' | 'success' | 'error') => void;
}

interface Draft {
  userId: string;
  facultyId: string;
  department: string;
  subject: string;
  defaultScreenId: string;
  canCast: boolean;
}

/** Filter value meaning "profile with no department written yet" (matches the timetable tab). */
const NO_TAG = '__none__';

const blank = (): Draft => ({
  userId: '',
  facultyId: '',
  department: '',
  subject: '',
  defaultScreenId: '',
  canCast: true,
});

export const CastFaculty: React.FC<Props> = ({ pushToast }) => {
  const [rows, setRows] = useState<FacultyProfile[] | null>(null);
  const [accounts, setAccounts] = useState<{ userId: string; name: string; email: string; role: string }[]>([]);
  const [displays, setDisplays] = useState<CastDevice[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState('');
  const [draft, setDraft] = useState<Draft>(blank());
  const [deptFilter, setDeptFilter] = useState('');
  const [search, setSearch] = useState('');

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setBusy(true);
    try {
      const [f, a, d] = await Promise.all([getFacultyProfiles(), getFacultyAccounts(), getCastDevices()]);
      setRows(f);
      setAccounts(a);
      setDisplays(d);
      setError('');
    } catch (err: any) {
      setError(err?.message || 'Could not load faculty.');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    load(true);
  }, [load]);

  const edit = (p: FacultyProfile) => {
    setDraft({
      userId: p.userId,
      facultyId: p.facultyId || '',
      department: p.department || '',
      subject: p.subject || '',
      defaultScreenId: p.defaultScreenId || '',
      canCast: Boolean(p.canCast),
    });
    setOpen(true);
  };

  const save = async () => {
    if (!draft.userId) {
      pushToast('Pick the user account this faculty profile belongs to.', 'error');
      return;
    }
    setSaving(true);
    try {
      await saveFacultyProfile({
        userId: draft.userId,
        facultyId: draft.facultyId.trim(),
        department: draft.department.trim(),
        subject: draft.subject.trim(),
        defaultScreenId: draft.defaultScreenId || undefined,
        canCast: draft.canCast,
      });
      pushToast('Faculty profile saved.', 'success');
      setOpen(false);
      await load(true);
    } catch (err: any) {
      pushToast(err?.message || 'Could not save the faculty profile.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (p: FacultyProfile) => {
    setRemoving(p.userId);
    try {
      await removeFacultyProfile(p.userId);
      pushToast(`${p.name}: faculty profile removed.`, 'success');
      await load(true);
    } catch (err: any) {
      pushToast(err?.message || 'Could not remove the faculty profile.', 'error');
    } finally {
      setRemoving('');
    }
  };

  const taken = new Set((rows || []).map((r) => r.userId));
  const castable = displays.filter((d) => d.castingEnabled);

  // Department choices come from what the faculty profiles actually hold, so the list
  // stays in step with the departments arriving from the timetable imports.
  const departmentOptions = useMemo(() => {
    const counts = new Map<string, number>();
    (rows || []).forEach((p) => {
      const key = p.department.trim();
      if (key) counts.set(key, (counts.get(key) || 0) + 1);
    });
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [rows]);

  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (rows || []).filter((p) => {
      if (deptFilter === NO_TAG) {
        if (p.department.trim()) return false;
      } else if (deptFilter && p.department.trim() !== deptFilter) {
        return false;
      }
      if (!needle) return true;
      return [p.name, p.email, p.facultyId, p.subject, p.defaultScreenName]
        .some((field) => String(field || '').toLowerCase().includes(needle));
    });
  }, [rows, deptFilter, search]);

  return (
    <CastCard
      title="Faculty management"
      subtitle="Faculty are existing user accounts — this adds the teaching details casting needs."
      action={
        <div className="flex items-center gap-2">
          <CastButton onClick={() => load()} busy={busy}>
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </CastButton>
          <CastButton
            tone="primary"
            onClick={() => {
              setDraft(blank());
              setOpen(true);
            }}
          >
            <Plus className="w-3.5 h-3.5" /> Add faculty
          </CastButton>
        </div>
      }
    >
      {error && <div className="mb-4"><ErrorNote>{error}</ErrorNote></div>}

      {/* One line, equal shares: the box and the department list grow with the card instead of
          leaving the row ragged, and every control is the same height so the line stays straight. */}
      {rows && rows.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[190px]">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[#645573] pointer-events-none" />
            <input
              className={`${inputClass} pl-9`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, ID, subject…"
              aria-label="Search faculty"
            />
          </div>
          <select
            className={`${inputClass} flex-1 min-w-[170px] max-w-[280px]`}
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
            aria-label="Filter by department"
          >
            <option value="">All departments ({rows.length})</option>
            {departmentOptions.map(([name, count]) => (
              <option key={name} value={name}>
                {name} ({count})
              </option>
            ))}
            <option value={NO_TAG}>No department set ({(rows || []).filter((p) => !p.department.trim()).length})</option>
          </select>
          {(deptFilter || search) && (
            <>
              <span className="text-[12px] text-[#645573]">
                {shown.length} of {rows.length} shown
              </span>
              <CastButton
                onClick={() => {
                  setDeptFilter('');
                  setSearch('');
                }}
              >
                Clear filters
              </CastButton>
            </>
          )}
        </div>
      )}

      {!rows ? (
        <p className="text-[13px] text-[#645573] py-8 text-center">Loading faculty…</p>
      ) : rows.length === 0 ? (
        <EmptyNote>No faculty profiles yet — add one to publish a timetable and allow casting.</EmptyNote>
      ) : shown.length === 0 ? (
        <EmptyNote>No faculty match this filter — clear it to see all {rows.length} profiles.</EmptyNote>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[820px]">
            <thead>
              <tr className="text-[12px] uppercase tracking-wide text-[#645573] border-b border-[#E6E0EC]">
                <th className="py-2 pr-3 font-semibold">Faculty</th>
                <th className="py-2 pr-3 font-semibold">Faculty ID</th>
                <th className="py-2 pr-3 font-semibold">Department</th>
                <th className="py-2 pr-3 font-semibold">Subject</th>
                <th className="py-2 pr-3 font-semibold">Usual classroom</th>
                <th className="py-2 pr-3 font-semibold">Can cast</th>
                <th className="py-2 font-semibold">Actions</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((p) => (
                <tr key={p.userId} className="border-b border-[#F0EBF4] hover:bg-[#FAF8FC]">
                  <td className="py-3 pr-3">
                    <p className="text-[14px] font-semibold text-[#290044]">{p.name}</p>
                    <p className="text-[12px] text-[#645573]">{p.email}</p>
                  </td>
                  <td className="py-3 pr-3 text-[13px] text-[#290044]">{p.facultyId || '—'}</td>
                  <td className="py-3 pr-3 text-[13px] text-[#290044]">{p.department || '—'}</td>
                  <td className="py-3 pr-3 text-[13px] text-[#290044]">{p.subject || '—'}</td>
                  <td className="py-3 pr-3 text-[13px] text-[#290044]">{p.defaultScreenName || '—'}</td>
                  <td className="py-3 pr-3">
                    <span className={`text-[13px] font-semibold ${p.canCast ? 'text-emerald-700' : 'text-[#645573]'}`}>
                      {p.canCast ? 'Yes' : 'No'}
                    </span>
                  </td>
                  <td className="py-3">
                    <div className="flex items-center gap-2">
                      <CastButton onClick={() => edit(p)}>Edit</CastButton>
                      <CastButton tone="danger" busy={removing === p.userId} onClick={() => remove(p)}>
                        <Trash2 className="w-3.5 h-3.5" /> Remove
                      </CastButton>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        isOpen={open}
        onClose={() => setOpen(false)}
        title={rows?.some((r) => r.userId === draft.userId) ? 'Edit faculty profile' : 'Add faculty profile'}
        subtitle="Nothing here is fixed — every value comes from what you type or pick."
        footer={
          <>
            <CastButton onClick={() => setOpen(false)}>Cancel</CastButton>
            <CastButton tone="primary" busy={saving} onClick={save}>
              Save profile
            </CastButton>
          </>
        }
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="User account" className="sm:col-span-2" hint="Accounts without a profile yet, or this faculty's current account.">
            <select
              className={inputClass}
              value={draft.userId}
              onChange={(e) => setDraft({ ...draft, userId: e.target.value })}
            >
              <option value="">Select an account…</option>
              {accounts
                .filter((a) => !taken.has(a.userId) || a.userId === draft.userId)
                .map((a) => (
                  <option key={a.userId} value={a.userId}>
                    {a.name} — {a.email} ({a.role})
                  </option>
                ))}
            </select>
          </Field>
          <Field label="Faculty ID" hint="Shown on session records and logs.">
            <input className={inputClass} value={draft.facultyId} onChange={(e) => setDraft({ ...draft, facultyId: e.target.value })} placeholder="e.g. FY-2024-017" />
          </Field>
          <Field label="Department">
            <input className={inputClass} value={draft.department} onChange={(e) => setDraft({ ...draft, department: e.target.value })} placeholder="e.g. Computer Engineering" />
          </Field>
          <Field label="Default subject" hint="Pre-filled when you publish a timetable entry.">
            <input className={inputClass} value={draft.subject} onChange={(e) => setDraft({ ...draft, subject: e.target.value })} placeholder="e.g. Computer Networks" />
          </Field>
          <Field label="Usual classroom" hint="Only displays with casting switched on appear here.">
            <select
              className={inputClass}
              value={draft.defaultScreenId}
              onChange={(e) => setDraft({ ...draft, defaultScreenId: e.target.value })}
            >
              <option value="">No default</option>
              {(castable.length ? castable : displays).map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                  {d.castingEnabled ? '' : ' (casting off)'}
                </option>
              ))}
            </select>
          </Field>
          <label className="flex items-start gap-2.5 sm:col-span-2 text-[13px] text-[#290044]">
            <input
              type="checkbox"
              className="mt-0.5 w-4 h-4 accent-[#500071]"
              checked={draft.canCast}
              onChange={(e) => setDraft({ ...draft, canCast: e.target.checked })}
            />
            <span>
              Allowed to start casting
              <span className="block text-[12px] text-[#645573] leading-snug">
                The account also needs the Faculty Portal menu ticked under User Management, otherwise it cannot
                open the portal at all.
              </span>
            </span>
          </label>
        </div>
      </Modal>
    </CastCard>
  );
};
