/**
 * Faculty account setup — the admin half of "the teacher sets up their own account".
 *
 * A timetable sheet usually carries names only, so the accounts the import makes have a login name
 * nobody owns and a temporary password nobody can deliver (this server has no mail server). This card
 * replaces that hand-over: turn it on, make the accounts ready, and the teacher finishes it on the
 * login screen. A short code in front of it is optional — with none saved, any address on the allowed
 * domain can claim a waiting name by itself, which is what a college of ten teachers usually wants.
 * A code that IS set is stored as a hash and never shown again, so the admin keeps their own copy.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { KeyRound, RefreshCw, Save, Sparkles, Users, XCircle } from 'lucide-react';
import {
  enrollSetupAccountsApi,
  getSetupAdminApi,
  saveSetupAdminApi,
  SetupAdminState,
} from '../../api/signageApi';

/** No look-alike characters: this code is read out loud across a staff room. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newCode(length = 8) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

const INPUT =
  'w-full px-3 py-2 text-xs bg-[#FAF8FC] border border-[#E8E2EE] rounded-lg text-[#290044] placeholder-[#6E607D] focus:outline-none focus:border-[#8A2A78] focus:bg-white transition-colors';

export const FacultySetupPanel: React.FC = () => {
  const [state, setState] = useState<SetupAdminState | null>(null);
  const [enabled, setEnabled] = useState(false);
  // The second, independent switch: a person with no account at all making their own. Open until the
  // admin closes it, so a fresh campus works without anyone configuring anything.
  const [openRegistration, setOpenRegistration] = useState(true);
  const [code, setCode] = useState('');
  const [domain, setDomain] = useState('');
  const [saving, setSaving] = useState(false);
  const [enrolling, setEnrolling] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    const data = await getSetupAdminApi();
    if (!data) return;
    setState(data);
    setEnabled(data.enabled);
    setDomain(data.domain || '');
    setOpenRegistration(data.openRegistration === undefined ? true : Boolean(data.openRegistration));
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const save = async () => {
    setSaving(true);
    setError('');
    setNote('');
    const res = await saveSetupAdminApi({
      enabled,
      code: code.trim(),
      domain: domain.trim(),
      openRegistration,
    });
    setSaving(false);
    if (!res.success) {
      setError(res.error || 'Could not save the setup settings.');
      return;
    }
    setCode('');
    setNote(
      `${
        !enabled
          ? 'Saved. The login screen no longer offers account setup.'
          : res.data?.requiresCode
          ? 'Saved. Tell the code to your faculty once — it works for every account still waiting, and it is not their password.'
          : 'Saved. Setup is open without a code: a teacher only needs an address on the allowed domain. Put a code in this box to close it again.'
      } ${
        openRegistration
          ? 'A teacher with no account at all can still make their own on the login screen.'
          : 'Nobody can make their own account now — create theirs here or in the user list.'
      }`
    );
    refresh();
  };

  /** Takes the code away, so setup needs nothing but an address on the allowed domain. */
  const removeCode = async () => {
    setSaving(true);
    setError('');
    setNote('');
    const res = await saveSetupAdminApi({ enabled: true, clearCode: true, domain: domain.trim() });
    setSaving(false);
    if (!res.success) {
      setError(res.error || 'Could not remove the setup code.');
      return;
    }
    setCode('');
    setNote(
      'The code is removed. Any address on the allowed domain can now finish setup by itself — on this campus that means any teacher, without asking you. Type a new code and save to close it again.'
    );
    refresh();
  };

  const enroll = async () => {
    setEnrolling(true);
    setError('');
    setNote('');
    const res = await enrollSetupAccountsApi();
    setEnrolling(false);
    if (!res.success) {
      setError(res.error || 'Could not prepare those accounts.');
      return;
    }
    const wayIn = state?.configured ? 'the setup code is the way in now' : 'their own college address is the way in now';
    setNote(
      res.count === 1
        ? `One account is ready to be claimed. Its old temporary password no longer works — ${wayIn}.`
        : `${res.count} accounts are ready to be claimed. Their old temporary passwords no longer work — ${wayIn}.`
    );
    refresh();
  };

  const waiting = state?.waiting ?? 0;
  const ready = state?.ready ?? 0;

  return (
    <div className="bg-white border border-[#E8E2EE] rounded-xl p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-[#290044]">
            <KeyRound className="w-4 h-4" />
            Faculty account setup
          </h3>
          <p className="text-xs leading-relaxed text-[#645573] max-w-2xl">
            For the teachers whose e-mail address the college does not have: they open the Faculty
            Portal, press <span className="font-semibold">“No password yet? Set up your account”</span>{' '}
            and finish it themselves — their own address, their own password. No new account is
            created: it hands over the one the timetable sheet already made.
          </p>
        </div>
        <div className="flex items-center gap-2 whitespace-nowrap">
          <span className="text-[11px] text-[#645573]">
            {waiting} never signed in · {ready} ready to claim
          </span>
          <button
            type="button"
            onClick={refresh}
            title="Refresh the counts"
            className="p-2 rounded-lg text-[#645573] hover:bg-[#FAF8FC] hover:text-[#290044] transition-colors cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <label className="flex items-start gap-2.5 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          className="mt-0.5 w-4 h-4 accent-[#500071] cursor-pointer"
        />
        <span className="text-xs leading-relaxed text-[#290044]">
          <span className="font-semibold">Let faculty set up their own accounts.</span> Off means the
          login screen shows nothing of the kind and the server refuses these requests outright.
        </span>
      </label>

      <label className="flex items-start gap-2.5 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={openRegistration}
          onChange={(e) => {
            setOpenRegistration(e.target.checked);
            setNote('');
          }}
          className="mt-0.5 w-4 h-4 accent-[#500071] cursor-pointer"
        />
        <span className="text-xs leading-relaxed text-[#290044]">
          <span className="font-semibold">Let a teacher who has no account make one.</span> The login
          screen then offers{' '}
          <span className="font-semibold">“Create account”</span>: full name, their own{' '}
          <span className="font-semibold">{state?.registrationDomain || 'dypiu.ac.in'}</span> address,
          their own password — and the portal opens. Every such account is{' '}
          <span className="font-semibold">Faculty</span> and portal only (no console, no user list), it
          appears in the user list at once where you can suspend it, and it is written in the activity
          log. There is no mail server here, so nothing proves the address is theirs: this one box is
          what opens and closes it. Off means the login screen shows only Sign in and the server refuses
          the request.
        </span>
      </label>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor="fac-setup-code" className="block text-xs font-medium text-[#1E293B] mb-1.5">
            Setup code{' '}
            {state?.configured
              ? '(optional — one is already set; type a new one to replace it)'
              : '(optional — leave empty to need no code)'}
          </label>
          <div className="flex items-center gap-2">
            <input
              id="fac-setup-code"
              value={code}
              onChange={(e) => {
                setCode(e.target.value.toUpperCase());
                setNote('');
              }}
              placeholder={state?.configured ? '••••••••  (kept as it is)' : 'K7M2XQ4P'}
              autoComplete="off"
              spellCheck={false}
              className={`${INPUT} font-mono tracking-wider`}
            />
            <button
              type="button"
              onClick={() => setCode(newCode())}
              title="Make a code nobody could guess"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#E8E2EE] text-[11px] font-medium text-[#290044] hover:bg-[#FAF8FC] transition-colors whitespace-nowrap cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              Generate
            </button>
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-[#6E607D]">
            Optional. 6 characters or more, letters and digits; stored as a hash, so this box cannot
            show it back to you — write it down while you have it, and changing it stops the old one
            working. {state?.configured
              ? 'An empty box keeps the code you already have.'
              : 'Left empty, setup needs no code at all: any address on the allowed domain can claim a waiting name.'}
          </p>
          {state?.configured && (
            <button
              type="button"
              onClick={removeCode}
              disabled={saving}
              className="mt-1.5 inline-flex items-center gap-1.5 text-[11px] font-medium text-[#8A2A78] hover:text-[#500071] transition-colors disabled:opacity-50 cursor-pointer"
            >
              <XCircle className="w-3.5 h-3.5" />
              Remove the code (open setup to the whole domain)
            </button>
          )}
        </div>

        <div>
          <label htmlFor="fac-setup-domain" className="block text-xs font-medium text-[#1E293B] mb-1.5">
            Allowed e-mail domain
          </label>
          <input
            id="fac-setup-domain"
            value={domain}
            onChange={(e) => {
              setDomain(e.target.value.trim().toLowerCase());
              setNote('');
            }}
            placeholder="your-college.edu"
            autoComplete="off"
            spellCheck={false}
            className={INPUT}
          />
          <p className="mt-1 text-[11px] leading-relaxed text-[#6E607D]">
            What comes after the @. A teacher cannot finish setup with an address outside it, so a
            personal Gmail never becomes a campus login.
          </p>
        </div>
      </div>

      {error && (
        <p className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700 font-medium">{error}</p>
      )}
      {note && (
        <p className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs leading-relaxed text-[#166534]">
          {note}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={save}
          disabled={saving}
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-[#500071] text-white text-xs font-medium hover:bg-[#8A2A78] transition-colors disabled:opacity-60 cursor-pointer"
        >
          <Save className="w-4 h-4" />
          {saving ? 'Saving…' : 'Save setup settings'}
        </button>
        <button
          type="button"
          onClick={enroll}
          disabled={enrolling || waiting === 0}
          title={
            waiting === 0
              ? 'Every faculty account has already signed in at least once.'
              : 'Moves never-signed-in faculty accounts to Invited and stops their temporary password working'
          }
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg border border-[#D8CCE2] text-xs font-medium text-[#290044] hover:bg-[#FAF8FC] transition-colors disabled:opacity-50 cursor-pointer"
        >
          <Users className="w-4 h-4" />
          {enrolling ? 'Preparing…' : `Make ${waiting} account${waiting === 1 ? '' : 's'} ready to claim`}
        </button>
        <span className="text-[11px] leading-relaxed text-[#6E607D] max-w-md">
          Preparing an account is what makes the login screen offer it: its temporary password stops
          working. If a teacher never claims theirs, set them a password by hand in the edit dialog —
          they are never locked out.
        </span>
      </div>
    </div>
  );
};
