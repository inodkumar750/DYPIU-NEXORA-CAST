/**
 * Set up your own account, before signing in.
 *
 * The college rarely has a teacher's e-mail address on file, so the account a timetable import made
 * for them has a login name nobody owns and a temporary password nobody can deliver. This is the way
 * in that needs nothing from IT: the teacher picks the name that is theirs and gives their OWN
 * address and their OWN password. The admin may put one short code in front of it; with none saved
 * the name list opens straight away and the college e-mail domain is the only check. The server only
 * ever lets this touch a portal-only account that is still waiting for its owner — nothing here can
 * create an account, reach an administrator, or take over somebody who already signs in.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, AtSign, CheckCircle2, Eye, EyeOff, KeyRound, Lock, User } from 'lucide-react';
import { SetupAccount, setupClaimApi, setupLookupApi } from '../../api/signageApi';
import { UserAccount } from '../../types/signage';

interface Props {
  /** False when the admin left the setup code empty: then no code box is shown at all. */
  requiresCode: boolean;
  /** The allowed college domain, so the address hint is right before the list is even asked for. */
  domain?: string;
  onDone: (token: string, user: UserAccount) => void;
  onBack: () => void;
}

const FIELD =
  'w-full pl-10 pr-4 py-3 text-sm bg-[#EBF1FC] border border-transparent rounded-xl text-[#0F172A] placeholder-[#64748B] focus:outline-none focus:border-[#131E3A] focus:bg-white transition-colors';
const LABEL = 'block text-sm font-medium text-[#1E293B] mb-1.5';
const SUBMIT =
  'w-full py-3 px-4 rounded-xl bg-[#0F172A] hover:bg-[#1E293B] text-white text-sm font-semibold shadow-sm transition-colors disabled:opacity-60 cursor-pointer flex items-center justify-center';

export const AccountSetup: React.FC<Props> = ({ requiresCode, domain: hintDomain = '', onDone, onBack }) => {
  const [code, setCode] = useState('');
  const [accounts, setAccounts] = useState<SetupAccount[]>([]);
  const [domain, setDomain] = useState(hintDomain);
  const [picked, setPicked] = useState<SetupAccount | null>(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  const loadAccounts = useCallback(
    async (value: string) => {
      if (requiresCode && !value) {
        setError('Type the setup code your IT desk gave you.');
        return;
      }
      setBusy(true);
      setError('');
      setNote('');
      const res = await setupLookupApi(value);
      setBusy(false);
      if (!res.success) {
        setError(res.error || 'Account setup could not be opened. Check it with your IT desk.');
        return;
      }
      const list = res.accounts || [];
      setDomain(res.domain || hintDomain);
      setAccounts(list);
      if (list.length === 0) {
        setNote(
          requiresCode
            ? 'No account is waiting for this code. Either it has already been set up by its owner, or your IT desk has not made it ready yet — ask them to press "Make accounts ready".'
            : 'No account is waiting to be set up right now. Either the owners have set theirs up already, or your IT desk has not made them ready yet — ask them to press "Make accounts ready" in User Management.'
        );
      }
    },
    [requiresCode, hintDomain]
  );

  const findAccount = useCallback(() => loadAccounts(code.trim()), [code, loadAccounts]);

  /* With no code there is nothing to wait for, so the names are asked for as soon as this screen
     opens — the teacher sees their name instead of a box they have nothing to type in. */
  useEffect(() => {
    if (!requiresCode) void loadAccounts('');
  }, [requiresCode, loadAccounts]);

  const choose = (account: SetupAccount) => {
    setPicked(account);
    setName(account.name || '');
    setError('');
    setNote('');
  };

  const claim = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!picked) return;
    if (!email.trim()) {
      setError('Type the e-mail address we should send your class reminders to.');
      return;
    }
    if (domain && !email.trim().toLowerCase().endsWith(`@${domain}`)) {
      setError(`Use your college address — it has to end in @${domain}.`);
      return;
    }
    if (password.length < 8) {
      setError('Choose a password of at least 8 characters.');
      return;
    }
    if (password !== confirm) {
      setError('The two passwords do not match.');
      return;
    }

    setBusy(true);
    setError('');
    const res = await setupClaimApi({
      ref: picked.ref,
      code: code.trim(),
      name: name.trim(),
      email: email.trim(),
      password,
    });
    setBusy(false);
    if (!res.success || !res.token || !res.user) {
      setError(
        res.error ||
          (requiresCode
            ? 'Could not set up the account. Check the code with your IT desk.'
            : 'Could not set up the account. Check with your IT desk that your account is ready to be set up.')
      );
      return;
    }
    onDone(res.token, res.user);
  };

  if (!picked) {
    return (
      <div className="space-y-4">
        <p className="text-xs leading-relaxed text-[#64748B]">
          {requiresCode
            ? 'These are the accounts the timetable made for teachers who have never signed in. Type the code your IT desk gives you, then pick your name.'
            : 'These are the accounts the timetable made for teachers who have never signed in. Pick your name, then choose your own college e-mail address and a password.'}
        </p>
        {requiresCode && (
        <div>
          <label htmlFor="setup-code" className={LABEL}>
            Setup code
          </label>
          <div className="relative">
            <KeyRound className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              id="setup-code"
              autoFocus
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
                setError('');
                setNote('');
              }}
              placeholder="Code from your IT desk"
              className={FIELD}
            />
          </div>
          <p className="mt-1.5 text-xs text-[#64748B]">
            One short code covers every teacher whose account was made from the timetable sheet. Ask
            your IT desk for it once — it is not your password.
          </p>
        </div>
        )}

        {error && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 font-medium">
            {error}
          </div>
        )}
        {note && (
          <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs leading-relaxed text-[#7A4B00]">
            {note}
          </div>
        )}

        {requiresCode ? (
          <button type="button" onClick={findAccount} disabled={busy} className={SUBMIT}>
            {busy ? 'Checking…' : 'Continue'}
          </button>
        ) : busy ? (
          <p className="text-center text-xs text-[#64748B]">Loading the accounts waiting for their owner…</p>
        ) : (
          <button
            type="button"
            onClick={findAccount}
            className="w-full inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-[#131E3A] hover:text-[#F59E0B] transition-colors cursor-pointer"
          >
            Check the list again
          </button>
        )}

        {accounts.length > 0 && (
          <div className="space-y-2 pt-1">
            <p className="text-sm font-medium text-[#1E293B]">Which name is yours?</p>
            <p className="text-xs text-[#64748B]">
              These are the accounts still waiting for their owner. Pick yours — the address under
              each name is the one the timetable sheet made, and is usually not a real one.
            </p>
            <div className="max-h-64 overflow-y-auto space-y-2 pr-1">
              {accounts.map((account) => (
                <button
                  key={account.ref}
                  type="button"
                  onClick={() => choose(account)}
                  className="w-full text-left px-4 py-3 rounded-xl border border-[#E2E8F0] hover:border-[#131E3A] hover:bg-[#F8FAFF] transition-colors cursor-pointer"
                >
                  <span className="block text-sm font-semibold text-[#0F172A]">{account.name}</span>
                  <span className="block text-xs text-[#64748B]">
                    {account.department ? `${account.department} · ` : ''}
                    {account.suggestedEmail}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={onBack}
          className="w-full inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-[#131E3A] hover:text-[#F59E0B] transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          Back to Sign In
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={claim} className="space-y-4">
      <div className="p-3 rounded-xl bg-[#F8FAFF] border border-[#E2E8F0]">
        <p className="text-xs text-[#64748B]">Setting up the account for</p>
        <p className="text-sm font-semibold text-[#0F172A]">{picked.name}</p>
        {picked.department && <p className="text-xs text-[#64748B]">{picked.department}</p>}
      </div>

      <div>
        <label htmlFor="setup-name" className={LABEL}>
          Your name
        </label>
        <div className="relative">
          <User className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            id="setup-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="As it should appear on your classes"
            className={FIELD}
          />
        </div>
        <p className="mt-1.5 text-xs text-[#64748B]">
          Fix it if the timetable sheet had it wrong — this is the name the classroom display shows.
        </p>
      </div>

      <div>
        <label htmlFor="setup-email" className={LABEL}>
          Your e-mail address
        </label>
        <div className="relative">
          <AtSign className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            id="setup-email"
            type="email"
            autoFocus
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setError('');
            }}
            placeholder={domain ? `name@${domain}` : 'name@your-college.edu'}
            className={FIELD}
          />
        </div>
        <p className="mt-1.5 text-xs text-[#64748B]">
          This becomes your login name{domain ? ` and must end in @${domain}` : ''}. Class reminders
          and the classroom announcements go to your laptop, not to this address, until the college
          mail server is set up.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor="setup-password" className={LABEL}>
            Password
          </label>
          <div className="relative">
            <Lock className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              id="setup-password"
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setError('');
              }}
              placeholder="At least 8 characters"
              className="w-full pl-10 pr-10 py-3 text-sm bg-[#EBF1FC] border border-transparent rounded-xl text-[#0F172A] placeholder-[#64748B] focus:outline-none focus:border-[#131E3A] focus:bg-white transition-colors"
            />
            <button
              type="button"
              onClick={() => setShowPassword((s) => !s)}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-[#64748B] hover:text-[#0F172A] cursor-pointer"
            >
              {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>
        </div>

        <div>
          <label htmlFor="setup-confirm" className={LABEL}>
            Again
          </label>
          <div className="relative">
            <Lock className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              id="setup-confirm"
              type={showPassword ? 'text' : 'password'}
              value={confirm}
              onChange={(e) => {
                setConfirm(e.target.value);
                setError('');
              }}
              placeholder="Type it once more"
              className={FIELD}
            />
          </div>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 font-medium">
          {error}
        </div>
      )}

      <button type="submit" disabled={busy} className={SUBMIT}>
        {busy ? 'Setting up…' : 'Set up and sign me in'}
      </button>

      <p className="flex items-start gap-2 text-xs leading-relaxed text-[#64748B]">
        <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0 text-emerald-600" />
        Nothing else changes: your classes, your department and your cast rights stay exactly as the
        timetable sheet left them.
      </p>

      <button
        type="button"
        onClick={() => {
          setPicked(null);
          setError('');
        }}
        className="w-full inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-[#131E3A] hover:text-[#F59E0B] transition-colors cursor-pointer"
      >
        <ArrowLeft className="w-3.5 h-3.5" />
        Choose a different name
      </button>
    </form>
  );
};
