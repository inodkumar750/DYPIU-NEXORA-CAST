import { PageRoute, UserRole } from '../types/signage';

export const ALL_ADMIN_MENUS: { id: PageRoute; label: string; description: string }[] = [
  { id: 'dashboard', label: 'Dashboard', description: 'KPI overview & quick actions' },
  { id: 'media', label: 'Media Library', description: 'Upload, edit & delete images/videos' },
  { id: 'playlists', label: 'Playlists', description: 'Build & preview TV / Standy loops' },
  { id: 'campaigns', label: 'Campaigns', description: 'Schedule & manage signage campaigns' },
  { id: 'screens', label: 'Screen Management', description: 'Register displays & launch player' },
  { id: 'groups', label: 'Screen Groups', description: 'Manage floor & building groups' },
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
  'IT Administrator': ['dashboard', 'screens', 'groups', 'publishing', 'monitoring', 'control', 'notifications', 'reports', 'settings', 'smartcast'],
  'Content Manager': ['dashboard', 'media', 'playlists', 'campaigns', 'publishing', 'notifications'],
  'Monitoring User': ['dashboard', 'monitoring', 'reports'],
  // A teacher gets the portal and nothing else; App.tsx turns that single menu into the portal
  // window (no admin sidebar), which is also what the Nexora desktop app opens.
  Faculty: ['faculty'],
};

export function getEffectiveMenus(role: UserRole, allowedMenus?: PageRoute[]): PageRoute[] {
  if (role === 'Super Administrator') {
    return DEFAULT_MENUS_BY_ROLE['Super Administrator'];
  }
  if (Array.isArray(allowedMenus) && allowedMenus.length > 0) {
    return allowedMenus.filter((m) => m !== 'player');
  }
  return DEFAULT_MENUS_BY_ROLE[role] || ['dashboard'];
}
