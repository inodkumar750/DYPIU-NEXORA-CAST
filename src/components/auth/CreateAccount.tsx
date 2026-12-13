import React, { useState } from 'react';
import { AtSign, Eye, EyeOff, Lock, ShieldCheck, User } from 'lucide-react';
import { UserAccount } from '../../types/signage';
import { registerApi } from '../../api/signageApi';

interface CreateAccountProps {
  /** The address a new account has to be on, as the server states it ('dypiu.ac.in'). */
  domain: string;
  /** The address they had just typed into Sign In, carried over so it is not retyped. */
  initialEmail?: string;
  /** Called with the session the server handed back, so the portal opens without a second sign-in. */
  onDone: (token: string, user: UserAccount) => void;
}

/**
 * A person who has never had a NEXORA account makes one themselves — the case the claim screen
 * (AccountSetup) cannot serve, because there is no waiting name for them to pick. Name, their own
 * college address, their own password twice: the server checks the address really is on the college's
 * domain, fixes the role to Faculty (portal only — nothing here can ask for more), and answers with a
 * session token, so this screen hands straight over to the portal.
 *
 * Same fields, colours and error box as the sign-in form: this is the same card, not a new page.
 */
export const CreateAccount: React.FC<CreateAccountProps> = ({ domain, initialEmail = '', onDone }) => {
  const [name, setName] = useState('');
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const placeholder = domain ? `name@${domain}` : 'name@college.edu';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !email.trim() || !password || !confirm) {
      setError('Fill in your name, college e-mail address and the password twice.');
      return;
    }
    if (password !== confirm) {
      setError('The two passwords do not match — type the same one twice.');
      return;
    }

    setLoading(true);
    setError('');
    const res = await registerApi({
      name: name.trim(),
      email: email.trim(),
      password,
      confirmPassword: confirm,
    });
    if (!res.success || !res.token || !res.user) {
      // The typed name and address stay (they are the painful part to retype); a password that the
      // server refused does not.
      setPassword('');
      setConfirm('');
      setError(res.error || 'Could not create the account. Check the details and try again.');
      setLoading(false);
      return;
    }
    onDone(res.token, res.user);
  };

  const fieldClass =
    'w-full pl-10 pr-4 py-3 text-sm bg-[#EBF1FC] border border-transparent rounded-xl text-[#0F172A] placeholder-[#64748B] focus:outline-none focus:border-[#131E3A] focus:bg-white transition-colors';

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div>
        <label htmlFor="new-name" className="block text-sm font-medium text-[#1E293B] mb-1.5">
          Full name
        </label>
        <div className="relative">
          <User className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            id="new-name"
            type="text"
            required
            autoFocus
            maxLength={120}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError('');
            }}
            placeholder="As the university records it"
            className={fieldClass}
          />
        </div>
      </div>

      <div>
        <label htmlFor="new-email" className="block text-sm font-medium text-[#1E293B] mb-1.5">
          College e-mail address
        </label>
        <div className="relative">
          <AtSign className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            id="new-email"
            type="email"
            required
            maxLength={150}
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setError('');
            }}
            placeholder={placeholder}
            className={fieldClass}
          />
        </div>
        {domain && (
          <p className="mt-1 text-[11px] text-[#64748B]">
            Only a {domain} address is accepted — that is what tells NEXORA you are teaching here.
          </p>
        )}
      </div>

      <div>
        <label htmlFor="new-password" className="block text-sm font-medium text-[#1E293B] mb-1.5">
          Password
        </label>
        <div className="relative">
          <Lock className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            id="new-password"
            type={showPassword ? 'text' : 'password'}
            required
            maxLength={200}
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setError('');
            }}
            placeholder="Choose a password"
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
        <label htmlFor="new-confirm" className="block text-sm font-medium text-[#1E293B] mb-1.5">
          Repeat password
        </label>
        <div className="relative">
          <Lock className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            id="new-confirm"
            type={showPassword ? 'text' : 'password'}
            required
            maxLength={200}
            value={confirm}
            onChange={(e) => {
              setConfirm(e.target.value);
              setError('');
            }}
            placeholder="Type it once more"
            className={fieldClass}
          />
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 font-medium">
          {error}
        </div>
      )}

      <button
        type="submit"
        disabled={loading}
        className="w-full py-3 px-4 rounded-xl bg-[#0F172A] hover:bg-[#1E293B] text-white text-sm font-semibold shadow-sm transition-colors disabled:opacity-60 cursor-pointer flex items-center justify-center"
      >
        {loading ? 'Creating your account...' : 'Create account and sign in'}
      </button>

      <p className="flex items-start gap-2 text-[11px] leading-relaxed text-[#64748B]">
        <ShieldCheck className="w-3.5 h-3.5 mt-px shrink-0 text-[#131E3A]" />
        This opens the Faculty Portal — today&apos;s classes and casting to your classrooms. The console
        that manages screens, media and users stays with the IT desk.
      </p>
    </form>
  );
};
