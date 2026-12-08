/**
 * Bulk timetable import — a second way in, next to the manual "Add slot" form.
 *
 * The sheet is uploaded twice on purpose: once to be checked (nothing is written, every row comes
 * back with a plain-English reason), once to be saved. The second upload is analysed again on the
 * server, so the ids that go into the database are the ones the server itself resolved seconds
 * before — the browser never gets to name a faculty or a classroom.
 */
import React, { useCallback, useRef, useState } from 'react';
import { CheckCircle2, Download, FileSpreadsheet, Upload } from 'lucide-react';
import {
  ImportPreview,
  ImportResult,
  ImportRow,
  commitTimetableImport,
  downloadTimetableTemplate,
  previewTimetableImport,
} from '../../api/castingApi';
import { Modal } from '../ui/Modal';
import { CastButton, ErrorNote, Field, shortTime } from './castUi';

interface Props {
  open: boolean;
  onClose: () => void;
  pushToast: (text: string, tone?: 'info' | 'success' | 'error') => void;
  /** Called after a successful commit so the timetable list reloads. */
  onImported: () => void;
}

const ACCEPT = '.csv,.tsv,.txt,.xls,.xlsx,.xlsm,.ods';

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
  error: { label: 'Cannot use', cls: 'bg-rose-50 text-rose-800 border-rose-200' },
};

export const CastImport: React.FC<Props> = ({ open, onClose, pushToast, onImported }) => {
  const [file, setFile] = useState<File | null>(null);
  const [createFaculty, setCreateFaculty] = useState(true);
  const [force, setForce] = useState(false);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const picker = useRef<HTMLInputElement | null>(null);

  const pick = (f: File | null) => {
    setFile(f);
    setPreview(null);
    setResult(null);
    setError('');
  };

  const check = useCallback(async () => {
    if (!file) return;
    setBusy('preview');
    setError('');
    try {
      setPreview(await previewTimetableImport(file, { createFaculty }));
    } catch (err: any) {
      setPreview(null);
      setError(err?.message || 'The sheet could not be read.');
    } finally {
      setBusy('');
    }
  }, [file, createFaculty]);

  const save = async () => {
    if (!file) return;
    setBusy('commit');
    setError('');
    try {
      const r = await commitTimetableImport(file, { createFaculty, force });
      setResult(r);
      setPreview(null);
      onImported();
      pushToast(
        r.created
          ? `Imported ${r.created} slot${r.created === 1 ? '' : 's'} from ${file.name}.`
          : 'Nothing new to import from that sheet.',
        r.created ? 'success' : 'info'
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
                disabled={!ready && !(force && clashes)}
                onClick={save}
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                {ready || (force && clashes) ? `Import ${ready || clashes} slot${ready === 1 ? '' : 's'}` : 'Nothing to import'}
              </CastButton>
            ) : (
              <CastButton tone="primary" busy={busy === 'preview'} disabled={!file} onClick={check}>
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
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Timetable sheet" className="min-w-[240px] flex-1" hint="Excel (.xlsx, .xls), CSV or TSV. One row per class.">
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
              </span>
            </span>
          </label>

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
    const counts: [string, number, string][] = [
      ['ready to import', s.ok, 'text-emerald-700'],
      ['new faculty', s.newfaculty, 'text-[#500071]'],
      ['clashes', s.clash, s.clash ? 'text-amber-700' : 'text-[#8A7A98]'],
      ['already in timetable', s.duplicate, 'text-[#8A7A98]'],
      ['cannot be used', s.error, s.error ? 'text-rose-700' : 'text-[#8A7A98]'],
      // A typed classroom is not a problem, so it is said only when there are any.
      ...(s.typedRooms ? [['typed classroom (no display)', s.typedRooms, 'text-[#500071]'] as [string, number, string]] : []),
      // The rooms the sheet names become Smart Cast classroom entries on import, so say how many.
      ...(s.classrooms ? [['classrooms in this sheet', s.classrooms, 'text-[#500071]'] as [string, number, string]] : []),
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

        <p className="mt-1.5 text-[11.5px] leading-snug text-[#8A7A98]">
          Read from row {p.headerRow}: {Object.entries(p.columns).map(([k, v]) => `${HEADINGS[k] || k} ← "${v}"`).join(' · ')}
        </p>

        {s.error > 0 && (
          <p className="mt-2 text-[12.5px] leading-snug text-[#645573]">
            Fix the rows marked "cannot use" in your sheet and upload it again — the rest still imports, and
            nothing is written until you press Import.
          </p>
        )}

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
          <table className="w-full text-left border-collapse min-w-[900px]">
            <thead>
              <tr className="text-[11.5px] uppercase tracking-wide text-[#645573] bg-[#FAF8FC] border-b border-[#F0EBF4]">
                <th className="px-3 py-2 font-semibold">Row</th>
                <th className="px-3 py-2 font-semibold">Day</th>
                <th className="px-3 py-2 font-semibold">Time</th>
                <th className="px-3 py-2 font-semibold">Subject</th>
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
                  <td className="px-3 py-2 text-[13px] text-[#290044]">
                    {r.subject || '—'}
                    {r.classLabel && <span className="text-[#645573]"> ({r.classLabel})</span>}
                  </td>
                  <td className="px-3 py-2 text-[12.5px] text-[#290044]">
                    {r.faculty || '—'}
                    {(r.facultyEmail || r.sheetEmail) && (
                      <span className="block text-[11.5px] text-[#8A7A98] truncate max-w-[220px]">{r.facultyEmail || r.sheetEmail}</span>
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
    return (
      <div className="space-y-4">
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3.5">
          <p className="text-[14px] font-semibold text-emerald-900">
            {r.created} timetable slot{r.created === 1 ? '' : 's'} imported.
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
              first login to the Faculty Portal.
            </p>
            <ul className="mt-2 divide-y divide-[#F0EBF4] border border-[#F0EBF4] rounded-xl overflow-hidden">
              {r.accounts.map((a) => (
                <li key={a.id} className="px-4 py-2.5 flex flex-wrap items-baseline justify-between gap-2 bg-white">
                  <span className="text-[13px] font-semibold text-[#290044]">{a.name}</span>
                  <span className="text-[12.5px] text-[#645573]">{a.email}</span>
                  <code className="text-[12.5px] font-semibold text-[#500071] bg-[#F0E6F5] px-2 py-0.5 rounded">{a.password}</code>
                </li>
              ))}
            </ul>
          </div>
        )}

        <p className="text-[12.5px] leading-relaxed text-[#645573]">
          Skipped this time: {r.duplicates} already in the timetable, {Math.max(0, r.skipped - r.duplicates)} not
          usable{r.overridden ? `, and ${r.overridden} clash${r.overridden === 1 ? '' : 'es'} saved on your override` : ''}.
          Every import is in the casting log on the Smart Cast dashboard.
        </p>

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
