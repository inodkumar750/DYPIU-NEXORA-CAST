import React, { useEffect, useState } from 'react';
import { AtSign, Eye, EyeOff, Lock, Tv, UserPlus } from 'lucide-react';
import { UserAccount } from '../types/signage';
import { getSetupStatusApi, loginApi, type SetupStatus } from '../api/signageApi';
import { AccountSetup } from '../components/auth/AccountSetup';
import { CreateAccount } from '../components/auth/CreateAccount';

interface LoginPageProps {
  onLoginSuccess: (token: string, user: UserAccount) => void;
  onOpenTvMode: () => void;
  /** True in the Faculty Portal window (?portal=1 / the Nexora desktop app): a teacher signs in here
   *  for their own timetable, so the signage-console wording and the TV-player shortcut do not belong. */
  portalMode?: boolean;
}

export const LoginPage: React.FC<LoginPageProps> = ({
  onLoginSuccess,
  onOpenTvMode,
  portalMode = false,
}) => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // The college does not always hold a teacher's e-mail address, so an account made from a timetable
  // sheet cannot always be handed over. 'setup' is that hand-over: the teacher sets their own address
  // and password, and is signed in by the same step.
  const [setupMode, setSetupMode] = useState(false);
  // A teacher arriving for the first time has no account at all — not even a waiting name to claim.
  // In the portal window (the desktop app opens straight onto this screen) they make their own account
  // here, and are signed in by the same step. The console keeps a plain sign-in form.
  const [createMode, setCreateMode] = useState(false);
  /* The address a failed Sign in proved has no account yet (the server says so with code
     'no_account'). It holds the e-mail so the box can name it and hand it to the Create account form
     — a teacher who just typed it should not have to type it again. Empty means nothing to show. */
  const [noAccountFor, setNoAccountFor] = useState('');
  const [prefillEmail, setPrefillEmail] = useState('');
  /* Asked of the server before the link is shown. Account setup is the admin's switch, and it may or
     may not want a code: a teacher who clicks into a form the server is going to refuse only learns
     that the portal is broken. Until the answer arrives there is no link at all. */
  const [setupStatus, setSetupStatus] = useState<SetupStatus | null>(null);

  useEffect(() => {
    let live = true;
    getSetupStatusApi().then((status) => {
      if (live) setSetupStatus(status);
    });
    return () => {
      live = false;
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) {
      setError('Please enter both university email and password.');
      return;
    }

    setLoading(true);
    setError('');
    try {
      const res = await loginApi(email.trim(), password);
      if (!res.success || !res.token || !res.user) {
        setNoAccountFor(res.noAccount ? email.trim() : '');
        setError(res.error || 'Unable to sign in. Check your credentials.');
        setLoading(false);
        return;
      }
      onLoginSuccess(res.token, res.user);
    } catch {
      setError('Cannot connect to NEXORA backend server (port 5000).');
      setLoading(false);
    }
  };

  /** Leaves the sign-in form for the create-account form with the address already typed in. */
  const startCreatingAccount = () => {
    setPrefillEmail(noAccountFor || email.trim());
    setNoAccountFor('');
    setCreateMode(true);
    setError('');
  };

  // The tab row only appears where it is both wanted and allowed: the portal window, and the server
  // saying new accounts may be created. An older server says neither, so it says nothing.
  const showTabs = portalMode && !setupMode && Boolean(setupStatus?.registration);

  return (
    <div className="min-h-screen grid grid-cols-1 lg:grid-cols-2 bg-white">
      {/* Left Brand Panel — Deep Navy + DYPIU Logo + NEXORA Title */}
      <div className="bg-[#131E3A] text-white flex flex-col items-center justify-center px-8 py-12 lg:py-16 text-center">
        <div className="bg-white rounded-3xl px-7 py-6 shadow-2xl w-48 sm:w-52 mb-8">
          <img
            src="/dypiu-logo.png"
            alt="D. Y. Patil International University, Akurdi, Pune"
            className="w-full h-auto object-contain select-none"
          />
        </div>

        <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-white">
          {portalMode ? 'NEXORA Faculty Portal' : 'DYPIU Digital Signage'}
        </h1>
        <p className="mt-1.5 text-2xl sm:text-3xl font-bold text-[#F59E0B] tracking-wide">
          NEXORA
        </p>
        <p className="mt-3 text-sm text-[#A5B4CF]">
          D. Y. Patil International University, Akurdi, Pune
        </p>
      </div>

      {/* Right Sign-In Panel — Clean White + Soft Slate Inputs + Role-Based Access */}
      <div className="bg-white flex flex-col items-center justify-center px-6 sm:px-12 py-10">
        <div className="w-full max-w-md space-y-6">
          {/* Emblem + Sign In Heading */}
          <div className="flex flex-col items-center text-center">
            <img
              src="/dypiu-emblem.png"
              alt="DYPIU Emblem"
              className="w-12 h-12 mb-2 object-contain select-none"
            />
            <h2 className="text-3xl font-bold text-[#0F172A] tracking-tight">
              {setupMode ? 'Set Up Account' : createMode ? 'Create Account' : 'Sign In'}
            </h2>
            <p className="mt-1 text-xs text-[#64748B]">
              {setupMode
                ? setupStatus?.requiresCode
                  ? 'Your own e-mail address and password, with the code from your IT desk'
                  : 'Pick your name, then choose your own college e-mail address and password'
                : createMode
                  ? 'Your own college e-mail address and password, then the portal opens'
                  : portalMode ? "Today's classes and Smart Cast" : 'NEXORA Campus Signage Console'}
            </p>
          </div>

          {showTabs && (
            <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-[#EBF1FC]" role="tablist" aria-label="Signing in">
              <button
                type="button"
                role="tab"
                aria-selected={!createMode}
                onClick={() => { setCreateMode(false); setNoAccountFor(''); setError(''); }}
                className={`py-2 rounded-lg text-sm font-semibold transition-colors cursor-pointer ${
                  !createMode
                    ? 'bg-white text-[#0F172A] shadow-sm'
                    : 'text-[#64748B] hover:text-[#0F172A]'
                }`}
              >
                Sign in
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={createMode}
                onClick={() => { setCreateMode(true); setPrefillEmail(email.trim()); setNoAccountFor(''); setError(''); }}
                className={`py-2 rounded-lg text-sm font-semibold transition-colors cursor-pointer ${
                  createMode
                    ? 'bg-white text-[#0F172A] shadow-sm'
                    : 'text-[#64748B] hover:text-[#0F172A]'
                }`}
              >
                Create account
              </button>
            </div>
          )}

          {setupMode ? (
            <AccountSetup
              requiresCode={Boolean(setupStatus?.requiresCode)}
              domain={setupStatus?.domain || ''}
              onDone={onLoginSuccess}
              onBack={() => { setSetupMode(false); setError(''); }}
            />
          ) : createMode ? (
            <CreateAccount
              domain={setupStatus?.registrationDomain || ''}
              initialEmail={prefillEmail}
              onDone={onLoginSuccess}
            />
          ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-[#1E293B] mb-1.5">
                Email
              </label>
              <div className="relative">
                <AtSign className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="email"
                  required
                  autoFocus
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setError('');
                    setNoAccountFor('');
                  }}
                  placeholder="name@dypiu.ac.in"
                  className="w-full pl-10 pr-4 py-3 text-sm bg-[#EBF1FC] border border-transparent rounded-xl text-[#0F172A] placeholder-[#64748B] focus:outline-none focus:border-[#131E3A] focus:bg-white transition-colors"
                />
              </div>
            </div>

            <div>
              <label className="block text-sm font-medium text-[#1E293B] mb-1.5">
                Password
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  required
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setError('');
                  }}
                  placeholder="Enter your password"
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

            {/* A first-time teacher's usual route into this screen: they type the address from their
                ID card, press Sign In, and there is no account yet — because they have not made one.
                "Invalid email or password" reads as a wrong password and they hunt for it, so say what
                is actually missing and put the way to fix it under their hand, with the address already
                carried over. The server only reports this while self-registration is open; the tabs
                check is the second half, so nothing here offers a form the server would refuse. */}
            {noAccountFor && showTabs ? (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 space-y-2.5">
                <p className="text-xs leading-relaxed text-[#78350F]">
                  No NEXORA account uses{' '}
                  <span className="font-semibold">{noAccountFor}</span> yet. Create your account first
                  with this address and a password of your own — after that you can sign in with it
                  here, every day.
                </p>
                <button
                  type="button"
                  onClick={startCreatingAccount}
                  className="w-full py-2.5 px-3 rounded-lg bg-white border border-amber-300 text-xs font-semibold text-[#78350F] hover:bg-amber-100 transition-colors cursor-pointer"
                >
                  Create the account for this address
                </button>
              </div>
            ) : (
              error && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 font-medium">
                  {error}
                </div>
              )
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full py-3 px-4 rounded-xl bg-[#0F172A] hover:bg-[#1E293B] text-white text-sm font-semibold shadow-sm transition-colors disabled:opacity-60 cursor-pointer flex items-center justify-center"
            >
              {loading ? 'Signing in...' : 'Sign In'}
            </button>
          </form>
          )}

          {/* Only when an account has never been handed over: no e-mail address on file, no way to
              deliver a temporary password. Nothing here creates an account — it hands an existing one
              to its owner. Shown only when the admin has actually opened setup: before that this link
              led to a form the server refused, which read as a broken portal. */}
          {!setupMode && setupStatus?.enabled && (
            <button
              type="button"
              onClick={() => { setSetupMode(true); setCreateMode(false); setError(''); }}
              className="w-full inline-flex items-center justify-center gap-1.5 pt-3 border-t border-[#E2E8F0] text-xs font-semibold text-[#131E3A] hover:text-[#F59E0B] transition-colors cursor-pointer"
            >
              <UserPlus className="w-3.5 h-3.5" />
              {createMode
                ? 'Account already made for you by the IT desk? Set it up with your name'
                : setupStatus.requiresCode
                  ? 'No password yet? Set up your account with the code from your IT desk'
                  : 'No password yet? Set up your account with your college e-mail address'}
            </button>
          )}

          {/* Bottom TV Mode Bypass Link — the signage console only. A teacher in the Faculty Portal
              window has nothing to do with the TV player, and it must not look like one. */}
          {!portalMode && (
            <div className="pt-3 border-t border-[#E2E8F0] flex items-center justify-between text-xs text-[#64748B]">
              <span>Smart TVs &amp; Standys auto-play without login</span>
              <button
                type="button"
                onClick={onOpenTvMode}
                className="inline-flex items-center gap-1.5 font-semibold text-[#131E3A] hover:text-[#F59E0B] transition-colors cursor-pointer"
              >
                <Tv className="w-3.5 h-3.5" />
                Open TV Player
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
