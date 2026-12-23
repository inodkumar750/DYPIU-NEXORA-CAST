import { PageRoute, UserRole } from '../types/signage';

// Retired from the console (Dec 2026): the generic-CMS trio. The pages and the player
// playlist pipeline stay in the code — saved playlists keep playing on TVs — but no role
// is offered these menus and the console opens on Smart Cast instead of the Dashboard.
const RETIRED_MENUS: PageRoute[] = ['dashboard', 'media', 'playlists'];

export const ALL_ADMIN_MENUS: { id: PageRoute; label: string; description: string }[] = [
  { id: 'campaigns', label: 'Campaigns', description: 'Schedule & manage signage campaigns' },
  { id: 'screens', label: 'Screen Management', description: 'Register displays & launch player' },
  { id: 'publishing', label: 'Publishing', description: 'Push sync jobs & retry queue' },
  { id: 'monitoring', label: 'Monitoring', description: 'Live screen health & heartbeats' },
  { id: 'control', label: 'Control Center', description: 'Command all screens on the network at once' },
  { id: 'notifications', label: 'Notifications', description: 'Push the scrolling tape on the TV home screen' },
  { id: 'reports', label: 'Reports', description: 'Uptime, impressions & audit exports' },
  { id: 'users', label: 'User Management', description: 'Manage accounts, passwords & menus' },
  { id: 'settings', label: 'Settings', description: 'Platform defaults & TV bar config' },
  { id: 'smartcast', label: 'Smart Cast', description: 'Classroom casting: devices, faculty, timetable, sessions' },
  { id: 'faculty', label: 'Faculty Portal', description: "Faculty view: today's lectures and START CASTING" },
];

export const DEFAULT_MENUS_BY_ROLE: Record<UserRole, PageRoute[]> = {
  'Super Administrator': ALL_ADMIN_MENUS.map((m) => m.id),
  'IT Administrator': ['screens', 'publishing', 'monitoring', 'control', 'notifications', 'reports', 'settings', 'smartcast'],
  'Content Manager': ['campaigns', 'publishing', 'notifications'],
  'Monitoring User': ['monitoring', 'reports'],
  // A teacher gets the portal and nothing else; App.tsx turns that single menu into the portal
  // window (no admin sidebar), which is also what the Nexora desktop app opens.
  Faculty: ['faculty'],
};

export function getEffectiveMenus(role: UserRole, allowedMenus?: PageRoute[]): PageRoute[] {
  if (role === 'Super Administrator') {
    return DEFAULT_MENUS_BY_ROLE['Super Administrator'];
  }
  if (Array.isArray(allowedMenus) && allowedMenus.length > 0) {
    // Saved accounts may still list the retired menus; drop them like 'player' so no role
    // can land on or link to a page that left the sidebar.
    return allowedMenus.filter((m) => m !== 'player' && !RETIRED_MENUS.includes(m));
  }
  return DEFAULT_MENUS_BY_ROLE[role] || ['smartcast'];
}
