/**
 * Bulk timetable import — a second way in, next to the manual "Add slot" form.
 *
 * The sheet is uploaded twice on purpose: once to be checked (nothing is written, every row comes
 * back with a plain-English reason), once to be saved. The second upload is analysed again on the
 * server, so the ids that go into the database are the ones the server itself resolved seconds
 * before — the browser never gets to name a faculty or a classroom.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, FileSpreadsheet, Upload } from 'lucide-react';
import {
  ImportMode,
  ImportPreview,
  ImportResult,
  ImportRow,
  StaleSlot,
  TimetableFacet,
  commitTimetableImport,
  downloadTimetableTemplate,
  getTimetableFacets,
  previewTimetableImport,
} from '../../api/castingApi';
import { Modal } from '../ui/Modal';
import { CastButton, ErrorNote, Field, inputClass, shortTime } from './castUi';

interface Props {
  open: boolean;
  onClose: () => void;
  pushToast: (text: string, tone?: 'info' | 'success' | 'error') => void;
  /** Called after a successful commit so the timetable list reloads. */
  onImported: () => void;
}

const ACCEPT = '.csv,.tsv,.txt,.xls,.xlsx,.xlsm,.ods';

/** A college runs several departments, each with its own sheet per semester — one list per pick. */
const SEMESTER_CHOICES = Array.from({ length: 8 }, (_, i) => `Semester ${i + 1}`);

/** Marks the "write it yourself" entry in a list that is otherwise the departments already in use. */
const TYPE_NEW = '__new__';

/** What the server calls each field of the sheet, in words the admin recognises. */
const HEADINGS: Record<string, string> = {
  day: 'Day',
  subject: 'Subject',
  classLabel: 'Class',
  facultyName: 'Faculty',
  facultyEmail: 'E-mail',
  facultyId: 'Faculty ID',
  department: 'Department',
  room: 'Classroom',
  startTime: 'Start',
  endTime: 'End',
  notes: 'Notes',
};

const TONE: Record<ImportRow['status'], { label: string; cls: string }> = {
  ok: { label: 'Ready', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200' },
  newfaculty: { label: 'New faculty', cls: 'bg-[#F0E6F5] text-[#500071] border-[#E0D8E6]' },
  clash: { label: 'Clash', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  duplicate: { label: 'Already there', cls: 'bg-[#F4F1F6] text-[#645573] border-[#E0D8E6]' },
  /* A row that matches a slot the timetable already holds but says something different: in replace mode
     it rewrites that slot where it stands, in "add only what is new" it is left as is. */
  update: { label: 'Would update', cls: 'bg-[#F7EDF6] text-[#8A2A78] border-[#E7D3E4]' },
  skipped: { label: 'Left as is', cls: 'bg-[#F4F1F6] text-[#645573] border-[#E0D8E6]' },
  error: { label: 'Cannot use', cls: 'bg-rose-50 text-rose-800 border-rose-200' },
};

export const CastImport: React.FC<Props> = ({ open, onClose, pushToast, onImported }) => {
  const [file, setFile] = useState<File | null>(null);
  const [createFaculty, setCreateFaculty] = useState(true);
  const [facultyDomain, setFacultyDomain] = useState('');
  /** What the admin says this sheet is for. Both empty = "work it out from the sheet itself", which is
      what a sheet already headed BBA / SEM-1 needs, and what the old sheets used before these boxes. */
  const [department, setDepartment] = useState('');
  const [deptTyping, setDeptTyping] = useState(false);
  const [semester, setSemester] = useState('');
  /** The department and semester lists come from the timetable already saved, so the admin picks
      "CSE" instead of typing it and the next sheet lands in the same bucket as the last one. */
  const [facets, setFacets] = useState<{ departments: TimetableFacet[]; semesters: TimetableFacet[] }>({
    departments: [],
    semesters: [],
  });
  const [force, setForce] = useState(false);
  /* What to do when the sheet is a re-upload of classes the timetable already holds. It starts on
     "add only what is new" — the safe half — and the dialog only asks once the check finds matches. */
  const [mode, setMode] = useState<ImportMode>('append');
  /** The second, deliberately not-ticked half of replace: also drop the slots this sheet left out. */
  const [removeStale, setRemoveStale] = useState(false);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const picker = useRef<HTMLInputElement | null>(null);

  /* Read once each time the dialog opens: a department added by the sheet imported a minute ago should
     be a choice for the next one, and the list is cheap (two GROUP BYs over the timetable). */
  useEffect(() => {
    if (!open) return;
    let live = true;
    getTimetableFacets()
      .then((f) => { if (live) setFacets(f); })
      .catch(() => { /* an empty list only means the boxes start with the typed option */ });
    return () => { live = false; };
  }, [open]);

  const pick = (f: File | null) => {
    setFile(f);
    setPreview(null);
    setResult(null);
    setError('');
    /* Every sheet starts on the safe answer again: a replace chosen for last week's file must not
       carry over silently onto a different file chosen next. */
    setMode('append');
    setRemoveStale(false);
  };

  /** `withAccounts`/`domain` let a button change one of them and re-check in the same click —
      without them the state update would not have reached this closure yet. */
  const check = useCallback(async (withAccounts = createFaculty, domain = facultyDomain) => {
    if (!file) return;
    setBusy('preview');
    setError('');
    try {
      setPreview(await previewTimetableImport(file, { createFaculty: withAccounts, facultyDomain: domain, department, semester }));
    } catch (err: any) {
      setPreview(null);
      setError(err?.message || 'The sheet could not be read.');
    } finally {
      setBusy('');
    }
  }, [file, createFaculty, facultyDomain, department, semester]);

  const save = async () => {
    if (!file) return;
    setBusy('commit');
    setError('');
    try {
      const r = await commitTimetableImport(file, {
        createFaculty,
        force,
        facultyDomain,
        department,
        semester,
        mode,
        removeStale,
      });
      setResult(r);
      setPreview(null);
      onImported();
      /* Says what actually happened, in the same words as the buttons that chose it. */
      const done = [
        r.created ? `${r.created} added` : '',
        r.updated ? `${r.updated} updated` : '',
        r.cancelled ? `${r.cancelled} cancelled` : '',
      ].filter(Boolean);
      pushToast(
        done.length
          ? `${file.name}: ${done.join(', ')}.`
          : 'Nothing new to import from that sheet.',
        done.length ? 'success' : 'info'
      );
    } catch (err: any) {
      setError(err?.message || 'The import did not go through.');
    } finally {
      setBusy('');
    }
  };

  const close = () => {
    if (busy) return;
    setFile(null);
    setPreview(null);
    setResult(null);
    setError('');
    onClose();
  };

  const ready = preview ? preview.summary.ok + preview.summary.newfaculty : 0;
  const clashes = preview ? preview.summary.clash : 0;
  const total = preview ? preview.summary.total : 0;
  /* Rows the timetable already holds, however they match. `already` is what makes the dialog ask about
     replacing; `wouldUpdate` are the ones among them that say something different, so replace has work
     to do; the rest are exact repeats that replace leaves exactly as they are. */
  const already = preview ? preview.summary.already ?? 0 : 0;
  const wouldUpdate = preview ? preview.summary.update ?? 0 : 0;
  /** Slots this department+semester still holds that this sheet does not mention — replace's opt-in half. */
  const staleSlots: StaleSlot[] = preview?.stale ?? [];
  const scoped = Boolean(preview?.summary.scoped);
  const reimported = already > 0;
  /** The button says what stopped it, so "Nothing to import" is never left standing on its own. */
  const nothingLabel = !total ? 'No readable rows in that sheet' : 'Nothing usable in those rows';
  /** Rows refused only because the CMS has no account for that name yet — nothing wrong with the sheet,
      one tick (plus the college's own e-mail domain) and the same rows import. */
  const missingAccounts = preview
    ? preview.rows.filter((r) => r.status === 'error' && /no (faculty )?account (named|for)/i.test(r.reason || '')).length
    : 0;
  const onlyMissingAccounts = !!preview && missingAccounts > 0 && missingAccounts === preview.summary.error;
  /** True when the sheet itself carries addresses, so no domain has to be typed before the accounts exist. */
  const sheetHasEmails = !!preview && preview.rows.some((r) => (r.sheetEmail || '').includes('@'));
  /* Accounts this sheet corrects (its name or Faculty ID spelled differently from the portal), once each.
     Renaming a person is bigger news than adding a lecture, so the preview says it before anything is
     written; the per-row note in the table below is the same information row by row. */
  const corrections: {
    id: string; what: 'name' | 'id' | 'name+id'; name: string; fromName: string;
    facultyId: string; fromFacultyId: string;
  }[] = [];
  {
    const seen = new Set<string>();
    for (const r of preview?.rows ?? []) {
      const change = r.accountWillChange;
      const what = r.facultyChange;
      if (!change || !what || !r.facultyUserId || seen.has(r.facultyUserId)) continue;
      seen.add(r.facultyUserId);
      corrections.push({
        id: r.facultyUserId,
        what,
        name: change.name || r.accountName || '',
        fromName: change.fromName,
        facultyId: change.facultyId,
        fromFacultyId: change.fromFacultyId,
      });
    }
  }
  const correctionText = (c: (typeof corrections)[number]) =>
    [
      c.what === 'name' || c.what === 'name+id' ? `name ${c.fromName || '(blank)'} → ${c.name}` : '',
      c.what === 'id' || c.what === 'name+id' ? `Faculty ID ${c.fromFacultyId || '(none)'} → ${c.facultyId}` : '',
    ].filter(Boolean).join(' and ');

  const allowAccounts = () => {
    setCreateFaculty(true);
    void check(true);
  };

  return (
    <Modal
      isOpen={open}
      onClose={close}
      size="2xl"
      title="Import a timetable sheet"
      subtitle="Subjects, faculty, classroom and times for a whole term in one file. Adding slots by hand still works exactly as before."
      footer={
        result ? (
          <CastButton tone="primary" onClick={close}>Done</CastButton>
        ) : (
          <>
            <CastButton onClick={close}>Close</CastButton>
            {preview ? (
              <CastButton
                tone="primary"
                busy={busy === 'commit'}
                /* "Replace with this sheet" is a thing to do even when the sheet adds nothing new — the whole
                   point of it is the slots that are already in there. */
                disabled={!(ready || (force && clashes)) && !(mode === 'replace' && reimported)}
                onClick={save}
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                {mode === 'replace' && reimported
                  ? `Replace with this sheet${ready ? ` + add ${ready} new` : ''}`
                  : ready || (force && clashes)
                    ? `Import ${ready || clashes} slot${ready === 1 ? '' : 's'}`
                    : onlyMissingAccounts && !createFaculty
                      ? 'Tick “Create accounts”, then check'
                      : reimported
                        ? 'Choose “Replace with this sheet”'
                        : nothingLabel}
              </CastButton>
            ) : (
              <CastButton tone="primary" busy={busy === 'preview'} disabled={!file} onClick={() => check()}>
                <Upload className="w-3.5 h-3.5" /> Check the sheet
              </CastButton>
            )}
          </>
        )
      }
    >
      {error && <div className="mb-4"><ErrorNote>{error}</ErrorNote></div>}

      {result ? (
        resultReport()
      ) : (
        <>
          {/* Hints sit under the row, not inside a field: a hint inside one field makes that field
              taller than its neighbours, and the labels in the row stop lining up. */}
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Timetable sheet" className="min-w-[240px] flex-1">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => picker.current?.click()}
                  className="flex-1 inline-flex items-center gap-2 px-3 py-2 rounded-lg border border-dashed border-[#C9B8D4] bg-white text-[13.5px] text-[#290044] hover:border-[#8A2A78] hover:bg-[#FAF8FC] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78]"
                >
                  <FileSpreadsheet className="w-4 h-4 text-[#500071]" />
                  <span className="truncate">{file ? file.name : 'Choose a sheet…'}</span>
                </button>
                <input
                  ref={picker}
                  type="file"
                  accept={ACCEPT}
                  className="sr-only"
                  onChange={(e) => pick(e.target.files?.[0] || null)}
                />
              </div>
            </Field>
            <CastButton onClick={() => downloadTimetableTemplate().catch((err: any) => setError(err?.message || 'Could not get the template.'))}>
              <Download className="w-3.5 h-3.5" /> Blank template
            </CastButton>
          </div>
          <p className="mt-1.5 text-[12px] leading-snug text-[#8A7A98]">
            Excel (.xlsx, .xls), CSV or TSV — one row per class.
          </p>

          {/* One department keeps a sheet per semester, so a upload has to say which pile it belongs to.
              Both boxes start on "the sheet says", because a sheet already headed BBA / SEM-1 needs
              nothing typed; picking here wins over the sheet when the two disagree. */}
          <div className="mt-4 flex flex-wrap items-end gap-3">
            <Field
              label="Department"
              className="min-w-[220px] flex-1"
            >
              {deptTyping ? (
                <input
                  className={inputClass}
                  value={department}
                  onChange={(e) => { setDepartment(e.target.value); setPreview(null); setResult(null); }}
                  placeholder="e.g. CSE"
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                />
              ) : (
                <select
                  className={inputClass}
                  value={department}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === TYPE_NEW) { setDeptTyping(true); setDepartment(''); }
                    else { setDepartment(v); setDeptTyping(false); }
                    setPreview(null); setResult(null);
                  }}
                >
                  <option value="">From the sheet</option>
                  {facets.departments
                    .filter((d) => d.value && d.value !== department)
                    .map((d) => (
                      <option key={d.value} value={d.value}>
                        {d.value} ({d.slots} slot{d.slots === 1 ? '' : 's'})
                      </option>
                    ))}
                  {/* A department typed for this upload stays selectable after a re-check. */}
                  {department && !facets.departments.some((d) => d.value === department) && (
                    <option value={department}>{department}</option>
                  )}
                  <option value={TYPE_NEW}>+ Type a new department…</option>
                </select>
              )}
            </Field>

            <Field
              label="Semester"
              className="min-w-[200px] flex-1"
            >
              <select
                className={inputClass}
                value={semester}
                onChange={(e) => { setSemester(e.target.value); setPreview(null); setResult(null); }}
              >
                <option value="">Detect from the sheet</option>
                {SEMESTER_CHOICES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                    {facets.semesters.find((f) => f.value === s) ? ` (${facets.semesters.find((f) => f.value === s)!.slots})` : ''}
                  </option>
                ))}
                {facets.semesters
                  .filter((f) => f.value && !SEMESTER_CHOICES.includes(f.value))
                  .map((f) => (
                    <option key={f.value} value={f.value}>{`${f.value} (${f.slots})`}</option>
                  ))}
              </select>
            </Field>
          </div>
          <p className="mt-1.5 text-[12px] leading-snug text-[#8A7A98]">
            Left on “From the sheet” / “Detect from the sheet”, the sheet’s own Department column and its own
            wording (“BBA SEM-1”, “I”, “Semester 2” — read from class, notes, subject or tab name, whichever the
            sheet mentions most) are used. What you pick here is written on every row from this sheet and wins
            over the sheet. This is what the Department and Semester filters on the Timetable and Faculty tabs list.
          </p>

          <label className="mt-4 flex items-start gap-2.5 text-[13px] text-[#290044]">
            <input
              type="checkbox"
              className="mt-0.5 w-4 h-4 accent-[#500071]"
              checked={createFaculty}
              onChange={(e) => { setCreateFaculty(e.target.checked); setPreview(null); }}
            />
            <span>
              <span className="font-semibold">Create accounts for faculty that are not registered yet.</span>
              <span className="block text-[12px] leading-snug text-[#645573]">
                They get a Faculty account that opens only the Faculty Portal, with a temporary password, shown
                once after the import. Unchecked, a row with an unknown e-mail is reported instead of imported.
                A sheet that names no e-mail column needs the domain below to make an address from the name.
              </span>
            </span>
          </label>

          {createFaculty && (
            <Field
              label="Faculty e-mail domain (optional)"
              className="mt-3 ml-[26px] max-w-[440px]"
              hint="For a sheet that gives names only. The address is built from the name in the sheet itself — Dr. R.  Patell becomes r.patell@this-domain — so the name has to be written as it is in the college e-mail. Check every row marked “built from name” in the preview: an address that already belongs to somebody else, or that two different names would share, is reported and not imported. Used for this upload only, never saved."
            >
              <input
                className={inputClass}
                value={facultyDomain}
                onChange={(e) => { setFacultyDomain(e.target.value); setPreview(null); }}
                placeholder="your-college.edu"
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
          )}

          {!preview && !file && (
            <p className="mt-4 text-[12.5px] leading-relaxed text-[#645573]">
              Expected columns (names may be written in any way close to these): Day · Subject · Class/Section ·
              Faculty Name · Faculty Email · Faculty ID · Department · Classroom · Start Time · End Time · Notes.
              Times accept 9.30, 09:30, 9:30 AM and 1630; days accept Mon, Monday or 2.
              <span className="font-semibold text-[#290044]"> Classroom is typed text and optional</span> — write the
              room number as it is on the door; you do not have to register that room as a display first.
            </p>
          )}

          {preview && previewBody()}
        </>
      )}
    </Modal>
  );

  function previewBody() {
    const p = preview!;
    const s = p.summary;
    /** Rows whose account address the server will build from the name, because the sheet names no e-mail. */
    const built = p.rows.filter((r) => r.emailBuilt && (r.status === 'ok' || r.status === 'newfaculty')).length;
    const counts: [string, number, string][] = [
      ['ready to import', s.ok, 'text-emerald-700'],
      ['new faculty', s.newfaculty, 'text-[#500071]'],
      ['clashes', s.clash, s.clash ? 'text-amber-700' : 'text-[#8A7A98]'],
      // Exact repeats: the timetable already holds this very class at this very time in this very room.
      ['already in timetable', s.duplicate, 'text-[#8A7A98]'],
      ...(s.update ? [['would update a saved slot', s.update, 'text-[#8A2A78]'] as [string, number, string]] : []),
      ['cannot be used', s.error, s.error ? 'text-rose-700' : 'text-[#8A7A98]'],
      // Rows that landed in a classroom the admin already set up: these reach every display in the room.
      ...(s.classroomSlots ? [['in classrooms with displays', s.classroomSlots, 'text-emerald-700'] as [string, number, string]] : []),
      // A typed classroom is not a problem, so it is said only when there are any.
      ...(s.typedRooms ? [['typed classroom (no display)', s.typedRooms, 'text-[#500071]'] as [string, number, string]] : []),
      // The rooms the sheet names become Smart Cast classroom entries on import, so say how many.
      ...(s.classrooms ? [['classrooms in this sheet', s.classrooms, 'text-[#500071]'] as [string, number, string]] : []),
      ...(built ? [['addresses built from names', built, 'text-[#8A2A78]'] as [string, number, string]] : []),
    ];
    return (
      <div className="mt-5">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[13px]">
          <span className="font-semibold text-[#290044]">
            {p.sheetName || 'Sheet'} · {s.total} row{s.total === 1 ? '' : 's'}
          </span>
          {counts.map(([label, n, tone]) => (
            <span key={label} className={`font-semibold ${tone}`}>{n} {label}</span>
          ))}
        </div>

        {/* Says out loud what the rows will be filed under — the same words the Timetable filters use, so
            the admin can see the sheet landed in the right pile before pressing Import. */}
        <p className="mt-1.5 text-[12.5px] leading-snug">
          {s.department || s.semester ? (
            <span className="font-semibold text-[#8A2A78]">
              Tagged as: {[s.department || 'No department', s.semester || 'No semester'].join(' · ')}
            </span>
          ) : (
            <span className="text-[#8A7A98]">
              Nothing in this sheet names a department or a semester, so these slots will appear under
              &ldquo;No department&rdquo; and &ldquo;No semester&rdquo; in the filters. Pick them above if you want
              them filed properly.
            </span>
          )}
          {(s.department || s.semester) && (department || semester) && (
            <span className="text-[#645573]">
              {` — ${[department && 'department', semester && 'semester'].filter(Boolean).join(' and ')} from your pick above`}
            </span>
          )}
        </p>

        {/* The answer to "I am uploading the same sheet again". It appears only when the check really found
            classes the timetable already holds, so a first upload of a new sheet never sees this panel.
            Both choices are safe against doubling: the server will not insert a second copy either way. */}
        {reimported && (
          <div className="mt-2.5 rounded-lg border border-[#E7D3E4] bg-[#F7EDF6] px-3 py-2.5">
            <p className="text-[12.5px] font-semibold leading-snug text-[#8A2A78]">
              {already} of {s.total} row{already === 1 ? ' is' : 's are'} already in the timetable
            </p>
            <p className="mt-1 text-[12px] leading-snug text-[#645573]">
              {wouldUpdate
                ? <>Save it either way and no class is added twice. {wouldUpdate} of those rows say something
                    different from the slot already saved &mdash; a room, a time, a subject or a class &mdash; so
                    choose what happens to them:</>
                : 'They are the same class, at the same time, in the same room, so there is nothing to add twice. Choose what the sheet may still touch:'}
            </p>
            <div className="mt-2 grid gap-2">
              <label className={`flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-2 text-[12.5px] leading-snug ${mode === 'append' ? 'border-[#500071] bg-white text-[#290044]' : 'border-[#E0D8E6] bg-white/60 text-[#645573]'}`}>
                <input
                  type="radio"
                  name="import-mode"
                  className="mt-0.5 shrink-0 accent-[#500071]"
                  checked={mode === 'append'}
                  onChange={() => setMode('append')}
                />
                <span>
                  <span className="font-semibold">Add only what is new</span>
                  <span className="block text-[11.5px] text-[#645573]">
                    Slots already in the timetable are left exactly as they are
                    {wouldUpdate ? `; the ${wouldUpdate} row${wouldUpdate === 1 ? '' : 's'} that would change one are skipped and listed below.` : '.'}
                    {ready ? ` Adds the ${ready} new row${ready === 1 ? '' : 's'}.` : ' Adds nothing new in this sheet.'}
                  </span>
                </span>
              </label>
              <label className={`flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-2 text-[12.5px] leading-snug ${mode === 'replace' ? 'border-[#500071] bg-white text-[#290044]' : 'border-[#E0D8E6] bg-white/60 text-[#645573]'}`}>
                <input
                  type="radio"
                  name="import-mode"
                  className="mt-0.5 shrink-0 accent-[#500071]"
                  checked={mode === 'replace'}
                  onChange={() => setMode('replace')}
                />
                <span>
                  <span className="font-semibold">Replace with this sheet</span>
                  <span className="block text-[11.5px] text-[#645573]">
                    The sheet wins for its own classes: each match updates the slot it matched where it stands
                    &mdash; never a second copy of the same class &mdash; and the new rows are added beside them.
                    Slots belonging to another department or semester are not touched.
                  </span>
                </span>
              </label>
            </div>

            {/* The half nobody should get by accident: dropping the slots the sheet left out. Off by default
                and offered only for one exact department+semester pair, so it can never clear a pile the
                sheet was never about. */}
            {mode === 'replace' && (
              <div className="mt-2.5 border-t border-[#E7D3E4] pt-2">
                <label className={`flex items-start gap-2 text-[12.5px] leading-snug ${scoped ? 'cursor-pointer text-[#290044]' : 'text-[#8A7A98]'}`}>
                  <input
                    type="checkbox"
                    className="mt-0.5 shrink-0 accent-[#500071]"
                    checked={removeStale}
                    disabled={!scoped}
                    onChange={(e) => setRemoveStale(e.target.checked)}
                  />
                  <span>
                    <span className="font-semibold">
                      Also cancel {scoped && staleSlots.length ? `the ${staleSlots.length} slot${staleSlots.length === 1 ? '' : 's'}` : 'the slots'} this sheet does not mention
                    </span>
                    <span className="block text-[11.5px] text-[#645573]">
                      Cancelled, not deleted &mdash; what has already been cast and the reminders already sent stay.
                      Nothing is cancelled unless you tick this.
                    </span>
                  </span>
                </label>
                {!scoped ? (
                  <p className="mt-1 text-[11.5px] leading-snug text-[#8A7A98]">
                    This needs both the department and the semester known above, so the sheet is compared only
                    against its own timetable and can never touch another department&rsquo;s slots.
                  </p>
                ) : staleSlots.length ? (
                  <ul className="mt-1.5 max-h-[160px] space-y-1 overflow-y-auto rounded-lg border border-[#E0D8E6] bg-white px-2.5 py-1.5 text-[11.5px] leading-snug text-[#645573]">
                    {staleSlots.map((slot) => (
                      <li key={slot.id}>
                        <span className="font-semibold text-[#290044]">{slot.dayName} {slot.start}&ndash;{slot.end}</span>
                        {' '}&middot; {slot.subject || 'No subject'} &middot; {slot.classroom || 'no classroom'} &middot; {slot.faculty || 'no faculty'}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-1 text-[11.5px] leading-snug text-[#645573]">
                    Nothing to remove &mdash; every slot for {[s.department, s.semester].filter(Boolean).join(' · ')} is also in this sheet.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        <p className="mt-1.5 text-[11.5px] leading-snug text-[#8A7A98]">
          {p.layout === 'grid'
            ? `Grid timetable: days down the side, periods across the top. ${s.total} lecture cells read${p.sheetName ? ` from the "${p.sheetName}" tab` : ''} — check each row below before saving.`
            : `Read from row ${p.headerRow}: ${Object.entries(p.columns).map(([k, v]) => `${HEADINGS[k] || k} ← "${v}"`).join(' · ')}`}
        </p>

        {!ready && !clashes && total > 0 && onlyMissingAccounts && (
          <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-[12.5px] leading-snug text-amber-900">
            <span className="font-semibold">
              The sheet is fine &mdash; all {total} row{total === 1 ? '' : 's'} were read.
            </span>{' '}
            Nothing imported because{createFaculty
              ? ' the sheet gives no e-mail addresses and the domain box above is still empty, so no address could be made for these people.'
              : ' the faculty named here have no account in the CMS yet, and “Create accounts for faculty that are not registered yet” is unticked, so every row was reported instead of imported.'}
            {' '}Nothing is written and no account is made until you press the import button, so a check costs
            nothing.
            {createFaculty ? (
              !sheetHasEmails && (
                <span className="mt-1.5 block">
                  Next: type your college&rsquo;s staff e-mail domain in the domain box above &mdash; the part after
                  the <span className="font-semibold">@</span> in your own login address &mdash; then press
                  &ldquo;Check the sheet&rdquo; again. Each name then becomes
                  <span className="font-semibold"> name@that-domain</span>, which is where the class reminders will
                  be sent, so the domain has to be the real one.
                </span>
              )
            ) : (
              <span className="mt-2 block">
                <CastButton busy={busy === 'preview'} onClick={allowAccounts}>
                  Create those accounts, then check again
                </CastButton>
                {!sheetHasEmails && (
                  <span className="ml-2 text-[12px] text-amber-800">
                    Tick it and the domain box appears &mdash; fill in the domain as well, or the rows will still
                    have no address.
                  </span>
                )}
              </span>
            )}
          </div>
        )}

        {/* Suppressed when the sheet is a re-upload: the rows are not unusable, the timetable already holds
            them, and the choice panel above is the right thing to say about that. */}
        {!ready && !clashes && total > 0 && !onlyMissingAccounts && !reimported && (
          <p className="mt-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[12.5px] leading-snug text-rose-800">
            Nothing in this sheet can be imported as it stands: {total === 1 ? 'the one row read' : `all ${total} rows`}
            {total === 1 ? ' is marked below with the reason next to it' : ' are marked below with the reason next to them'}
            (mostly &ldquo;Cannot use&rdquo; for a missing day, time or subject,
            or &ldquo;Already there&rdquo; for a lecture the timetable already holds). If the file is a grid
            timetable (days down the side, periods across the top), check the tab named above &mdash; the tab with
            the lectures must be the one being read. Correct that in the file and
            choose it again &mdash; nothing is written to the timetable until you press the import button.
          </p>
        )}

        {built > 0 && (
          <p className="mt-2 text-[12.5px] leading-snug text-[#645573]">
            {built} row{built === 1 ? '' : 's'} name no e-mail, so a new account takes the name as written in the
            sheet with the domain you typed{facultyDomain.trim() ? ` (@${facultyDomain.trim()})` : ''}. Read those
            addresses before importing: the reminders go to the address on the account, so it must be the one the
            faculty member really uses.
          </p>
        )}

        {corrections.length > 0 && (
          <p className="mt-2 rounded-lg border border-violet-200 bg-violet-50 px-3 py-2 text-[12.5px] leading-snug text-[#3c1d5c]">
            <span className="font-semibold">
              {corrections.length} faculty account{corrections.length === 1 ? '' : 's'} on the portal{' '}
              {corrections.length === 1 ? 'is' : 'are'} spelt differently in this sheet
            </span>{' '}
            &mdash; importing {corrections.length === 1 ? 'updates it' : 'updates them'}:
            {' '}{corrections.slice(0, 4).map(correctionText).join('; ')}
            {corrections.length > 4 ? `; and ${corrections.length - 4} more` : ''}.
            {' '}Only the name and the Faculty ID change &mdash; the login address, password and role stay as
            they are, and this happens only to accounts with the Faculty role. Keep either the Faculty ID or
            the name the same on the sheet (or keep the e-mail column), or the row cannot be recognised and a
            second account is made for the same person instead.
          </p>
        )}

        {s.error > 0 && (
          <p className="mt-2 text-[12.5px] leading-snug text-[#645573]">
            Fix the rows marked "cannot use" in your sheet and upload it again — the rest still imports, and
            nothing is written until you press Import.
          </p>
        )}

        {s.classroomSlots ? (
          <p className="mt-2 text-[12.5px] leading-snug text-[#645573]">
            {s.classroomSlots} row{s.classroomSlots === 1 ? '' : 's'} name a classroom already on the Smart Cast
            classroom list, so each of those lectures goes to every display ticked for that room (projector and
            the left and right TVs) — the slot only carries the classroom number, and it follows the room if you
            change its displays later.
          </p>
        ) : null}

        {(s.typedRooms || s.roomless) ? (
          <p className="mt-2 text-[12.5px] leading-snug text-[#645573]">
            {s.typedRooms ? `${s.typedRooms} row${s.typedRooms === 1 ? '' : 's'} name a classroom that is not a registered display` : 'Some rows name no classroom'}
            {s.typedRooms && s.roomless ? ', and some name none' : ''}
            {' '}— they are imported as planned lectures, so the faculty still get their e-mail and desktop
            reminders. The classroom TV opens by itself only for slots linked to a registered display; link one
            later from the timetable editor when that room gets a TV.
          </p>
        ) : null}

        {s.clash > 0 && (
          <label className="mt-3 flex items-start gap-2.5 text-[13px] text-[#290044]">
            <input
              type="checkbox"
              className="mt-0.5 w-4 h-4 accent-[#500071]"
              checked={force}
              onChange={(e) => setForce(e.target.checked)}
            />
            <span>
              <span className="font-semibold">Save the {s.clash} clashing row{s.clash === 1 ? '' : 's'} anyway.</span>
              <span className="block text-[12px] leading-snug text-[#645573]">
                Only a Super Administrator or IT Administrator may override a clash; the server re-checks your role
                and records every override in the casting log.
              </span>
            </span>
          </label>
        )}

        <div className="mt-4 overflow-x-auto border border-[#F0EBF4] rounded-xl">
          <table className="w-full text-left border-collapse min-w-[1000px]">
            <thead>
              <tr className="text-[11.5px] uppercase tracking-wide text-[#645573] bg-[#FAF8FC] border-b border-[#F0EBF4]">
                <th className="px-3 py-2 font-semibold">Row</th>
                <th className="px-3 py-2 font-semibold">Day</th>
                <th className="px-3 py-2 font-semibold">Time</th>
                <th className="px-3 py-2 font-semibold">Subject</th>
                <th className="px-3 py-2 font-semibold">Class / Sem</th>
                <th className="px-3 py-2 font-semibold">Faculty</th>
                <th className="px-3 py-2 font-semibold">Classroom</th>
                <th className="px-3 py-2 font-semibold">Result</th>
              </tr>
            </thead>
            <tbody>
              {p.rows.map((r) => (
                <tr key={r.row} className="border-b border-[#F7F3FA] align-top hover:bg-[#FAF8FC]">
                  <td className="px-3 py-2 text-[12px] text-[#8A7A98]">{r.row}</td>
                  <td className="px-3 py-2 text-[12.5px] text-[#645573]">{r.dayName || '—'}</td>
                  <td className="px-3 py-2 text-[12.5px] text-[#290044] whitespace-nowrap">
                    {r.start ? `${shortTime(r.start)}–${shortTime(r.end)}` : '—'}
                  </td>
                  <td className="px-3 py-2 text-[13px] text-[#290044]">{r.subject || '—'}</td>
                  <td className="px-3 py-2 text-[12.5px] text-[#290044]">
                    {r.classLabel || '—'}
                    {/* The tag this row will be filtered by later; blank means nothing anywhere said it. */}
                    <span className={`block text-[11px] ${r.semester ? 'text-[#8A2A78] font-semibold' : 'text-[#A697B4]'}`}>
                      {r.semester || 'no semester'}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-[12.5px] text-[#290044]">
                    {r.faculty || '—'}
                    {(r.facultyEmail || r.sheetEmail) && (
                      <span className="block text-[11.5px] text-[#8A7A98] truncate max-w-[220px]">{r.facultyEmail || r.sheetEmail}</span>
                    )}
                    {/* The sheet named no e-mail for this one: it came from the name and the domain above. */}
                    {r.emailBuilt && (
                      <span className="block text-[11px] font-semibold text-[#8A2A78]">built from name</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-[12.5px] text-[#290044]">
                    {r.screenLabel || r.roomLabel || r.sheetRoom || '—'}
                    {/* Says which kind of classroom it is, so an unlinked room is not mistaken for a castable one. */}
                    {!r.screenId && (r.roomLabel || r.sheetRoom) && (
                      <span className="block text-[11px] text-[#8A7A98]">typed · no display</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <span className={`inline-block px-2 py-0.5 rounded-full border text-[11.5px] font-semibold whitespace-nowrap ${TONE[r.status].cls}`}>
                      {TONE[r.status].label}
                    </span>
                    {r.reason && <span className="block mt-1 text-[11.5px] leading-snug text-[#645573] max-w-[280px]">{r.reason}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  function resultReport() {
    const r = result!;
    const replacing = r.mode === 'replace';
    /** Accounts the sheet corrected while it was being applied (renamed and/or given a new Faculty ID). */
    const correctedAccounts = r.renamed ?? [];
    const accountProblems = r.accountErrors ?? [];
    /** What the run did, in the order that matters: new slots, then the ones it rewrote, then the ones it dropped. */
    const headline = [
      r.updated ? `${r.updated} timetable slot${r.updated === 1 ? '' : 's'} updated in place` : '',
      r.created ? `${r.created} new` : '',
      r.cancelled ? `${r.cancelled} cancelled` : '',
      // Named here too, so a run that only corrected an account never reads as "nothing happened".
      correctedAccounts.length ? `${correctedAccounts.length} faculty account${correctedAccounts.length === 1 ? '' : 's'} updated` : '',
    ].filter(Boolean).join(' · ');
    return (
      <div className="space-y-4">
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3.5">
          <p className="text-[14px] font-semibold text-emerald-900">
            {replacing
              ? headline
                ? `${headline}.`
                : 'Nothing needed changing — the timetable already matches this sheet.'
              : `${r.created} timetable slot${r.created === 1 ? '' : 's'} imported${correctedAccounts.length
                ? `, and ${correctedAccounts.length} faculty account${correctedAccounts.length === 1 ? '' : 's'} updated from the sheet`
                : ''}.`}
          </p>
          <p className="mt-1 text-[12.5px] leading-snug text-emerald-900/80">
            Today's lectures were built from them straight away, so the reminders for classes that are already due
            today go out on the normal schedule — classroom display, desktop notification and e-mail.
          </p>
        </div>

        {r.accounts.length > 0 && (
          <div>
            <p className="text-[13px] font-semibold text-[#290044]">New faculty accounts ({r.accounts.length})</p>
            <p className="mt-0.5 text-[12px] leading-snug text-[#645573]">
              These passwords are shown only here. Send each faculty member theirs and tell them to change it at the
              first login to the Faculty Portal. Those marked “built from name” got an address made from the name in
              your sheet — check it is the address they really use, and fix it under Users if not.
            </p>
            <ul className="mt-2 divide-y divide-[#F0EBF4] border border-[#F0EBF4] rounded-xl overflow-hidden">
              {r.accounts.map((a) => (
                <li key={a.id} className="px-4 py-2.5 flex flex-wrap items-baseline justify-between gap-2 bg-white">
                  <span className="text-[13px] font-semibold text-[#290044]">{a.name}</span>
                  <span className="text-[12.5px] text-[#645573]">
                    {a.email}
                    {a.builtFromName && (
                      <span className="ml-1.5 text-[11px] font-semibold text-[#8A2A78]">built from name</span>
                    )}
                  </span>
                  <code className="text-[12.5px] font-semibold text-[#500071] bg-[#F0E6F5] px-2 py-0.5 rounded">{a.password}</code>
                </li>
              ))}
            </ul>
          </div>
        )}

        {correctedAccounts.length > 0 && (
          <div>
            <p className="text-[13px] font-semibold text-[#290044]">
              Faculty accounts updated from the sheet ({correctedAccounts.length})
            </p>
            <p className="mt-0.5 text-[12px] leading-snug text-[#645573]">
              The sheet named these people, or numbered them, differently from the portal, so the portal now says
              what the sheet says. Only the name and the Faculty ID moved &mdash; the login address, password and
              role are untouched, and their lectures, reminders and screens follow the same account as before. The
              old values are in the Smart Cast activity log.
            </p>
            <ul className="mt-2 divide-y divide-[#F0EBF4] border border-[#F0EBF4] rounded-xl overflow-hidden">
              {correctedAccounts.map((a) => (
                <li key={a.id} className="px-4 py-2.5 flex flex-wrap items-baseline justify-between gap-2 bg-white">
                  <span className="text-[13px] font-semibold text-[#290044]">
                    {a.fromName ? `${a.fromName} → ${a.name}` : a.name}
                  </span>
                  <span className="text-[12.5px] text-[#645573]">
                    {a.email}
                    {a.fromFacultyId && (
                      <span className="ml-1.5 text-[11.5px] font-semibold text-[#8A2A78]">
                        Faculty ID {a.fromFacultyId || '(none)'} → {a.facultyId}
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {accountProblems.length > 0 && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12.5px] leading-snug text-amber-900">
            <span className="font-semibold">
              {accountProblems.length} account update{accountProblems.length === 1 ? '' : 's'} did not go through
            </span>{' '}
            ({accountProblems.join('; ')}). The lectures from those rows were still imported under the name the
              portal already holds, so no timetable was lost &mdash; correct the name or Faculty ID under Users, or
              fix the sheet and upload it again.
          </p>
        )}

        <p className="text-[12.5px] leading-relaxed text-[#645573]">
          {replacing ? (
            <>
              Left exactly as it was: {r.duplicates} row{r.duplicates === 1 ? '' : 's'} already in the timetable
              {r.refreshed ? ` (${r.refreshed} of them relabelled with this sheet&rsquo;s department and semester)` : ''},{' '}
              and {Math.max(0, r.skipped - r.duplicates)} not usable.
            </>
          ) : (
            <>
              Skipped this time: {r.duplicates} already in the timetable, {Math.max(0, r.skipped - r.duplicates)} not
              usable.
            </>
          )}
          {r.overridden ? ` ${r.overridden} clash${r.overridden === 1 ? '' : 'es'} saved on your override.` : ''}{' '}
          Every import is in the casting log on the Smart Cast dashboard.
        </p>

        {r.cancelled ? (
          <p className="text-[12.5px] leading-snug text-[#645573]">
            The {r.cancelled} cancelled slot{r.cancelled === 1 ? ' is' : 's are'} marked Cancelled in the timetable, not
            deleted: what they already cast and the reminders already sent stay where they are, and an admin can add the
            class again from the same sheet or by hand.
          </p>
        ) : null}

        {r.classroomSlots ? (
          <p className="text-[12.5px] leading-snug text-[#645573]">
            {r.classroomSlots} slot{r.classroomSlots === 1 ? '' : 's'} sit in classrooms already on the classroom
            list: each faculty member gets their own reminders, and when they press Start Casting the lecture
            reaches every display ticked for that classroom. Today&apos;s lectures were prepared straight away.
          </p>
        ) : null}

        {r.typedRooms ? (
          <p className="text-[12.5px] leading-snug text-[#645573]">
            {r.typedRooms} slot{r.typedRooms === 1 ? '' : 's'} kept the classroom exactly as your sheet wrote it, with
            no display linked: the faculty get their reminders, and the classroom TV will open itself once that room
            has a registered display (edit the slot in the timetable and pick it under Classroom display).
          </p>
        ) : null}

        {r.classroomsAdded ? (
          <p className="text-[12.5px] leading-snug text-[#645573]">
            {r.classroomsAdded} classroom{r.classroomsAdded === 1 ? '' : 's'} from your sheet went into the Smart Cast
            classroom list, so next time you pick the room instead of typing it — check them under Classrooms.
          </p>
        ) : null}
      </div>
    );
  }
};
