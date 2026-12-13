import React from 'react';
import { LogOut } from 'lucide-react';
import { UserAccount } from '../../types/signage';

interface FacultyPortalHeaderProps {
  user: UserAccount;
  onLogout: () => void;
}

/**
 * The header of the Faculty Portal window (?portal=1, and the window the Nexora desktop app opens).
 * A teacher has one job here - see today's classes and cast to the room - so this bar carries their
 * name, the sign out, and nothing else. The admin sidebar belongs to the console, not to this window:
 * there is deliberately no link or button that steps from one into the other, on this account or any
 * other. Console access is decided by the role the server gives, and it is reached by opening the
 * plain address, never from a shortcut that sits on a staff desktop.
 */
export const FacultyPortalHeader: React.FC<FacultyPortalHeaderProps> = ({
  user,
  onLogout,
}) => {
  const initials = (user.name || user.email || '?')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join('') || '?';

  return (
    <header className="sticky top-0 z-30 bg-[#290044] text-white border-b border-white/10">
      <div className="max-w-[1180px] w-full mx-auto px-4 sm:px-6 h-16 flex items-center gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          {/* The university logo, same treatment as the console sidebar: the crest is dark on
              transparent, so it sits on a white chip instead of directly on the purple bar. */}
          <span className="w-9 h-9 rounded-xl bg-white flex items-center justify-center shrink-0 overflow-hidden shadow-sm">
            <img src="/dypiu-logo.png" alt="D. Y. Patil International University logo" className="w-[30px] h-[30px] object-contain" />
          </span>
          <span className="min-w-0">
            <span className="block text-sm font-bold leading-tight tracking-wide truncate">
              NEXORA Faculty Portal
            </span>
            <span className="block text-[11px] text-white/60 leading-tight truncate">
              D. Y. Patil International University, Akurdi, Pune
            </span>
          </span>
        </div>

        <div className="ml-auto flex items-center gap-2 sm:gap-3">
          {user.avatarUrl ? (
            <img
              src={user.avatarUrl}
              alt=""
              className="w-8 h-8 rounded-full object-cover ring-1 ring-white/25 shrink-0"
            />
          ) : (
            <span
              aria-hidden
              className="w-8 h-8 rounded-full bg-white/15 text-xs font-bold flex items-center justify-center ring-1 ring-white/25 shrink-0"
            >
              {initials}
            </span>
          )}
          <span className="hidden sm:block text-right leading-tight">
            <span className="block text-sm font-semibold truncate max-w-[180px]">{user.name || user.email}</span>
            <span className="block text-[11px] text-white/60">{user.role}</span>
          </span>

          <button
            type="button"
            onClick={onLogout}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold text-white/80 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Sign out</span>
          </button>
        </div>
      </div>
    </header>
  );
};
