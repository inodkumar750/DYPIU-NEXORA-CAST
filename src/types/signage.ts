export type PageRoute =
  | 'dashboard'
  | 'media'
  | 'playlists'
  | 'campaigns'
  | 'screens'
  | 'groups'
  | 'publishing'
  | 'monitoring'
  | 'control'
  | 'notifications'
  | 'reports'
  | 'users'
  | 'settings'
  | 'smartcast'
  | 'faculty'
  | 'player';

export type MediaCategory =
  | 'University Admissions'
  | 'Events'
  | 'Workshops'
  | 'Placements'
  | 'Student Activities'
  | 'Announcements';

export type MediaType = 'Image' | 'Video';
export type MediaAspectRatio = '16:9' | '9:16';

export interface MediaAsset {
  id: string;
  fileName: string;
  title: string;
  type: MediaType;
  category: MediaCategory;
  uploadDate: string; // YYYY-MM-DD
  durationSeconds?: number; // for videos or default slide duration
  fileSize: string;
  dimensions: string;
  aspectRatio?: MediaAspectRatio;
  thumbnailUrl?: string;
  fileUrl?: string;
  accentTone?: 'primary' | 'secondary' | 'accent' | 'cream';
  uploadedBy: string;
  description?: string;
}

export interface PlaylistItem {
  id: string;
  mediaId: string;
  order: number;
  displayDurationSeconds: number;
  muteAudio: boolean;
  loopVideo: boolean;
}

export type PlaylistStatus = 'Active' | 'Draft' | 'Archived';

export interface Playlist {
  id: string;
  name: string;
  description: string;
  items: PlaylistItem[];
  assignedScreenIds: string[];
  lastUpdated: string;
  status: PlaylistStatus;
  defaultImageDuration: number;
  autoAdvanceVideo: boolean;
  loopPlaylist: boolean;
}

export type CampaignStatus = 'Draft' | 'Scheduled' | 'Active' | 'Paused' | 'Completed';

export interface Campaign {
  id: string;
  name: string;
  description: string;
  playlistId: string;
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
  targetScreenIds: string[];
  targetGroupIds: string[];
  status: CampaignStatus;
  priority: 'Normal' | 'High' | 'Urgent';
  createdBy: string;
  qrUrl?: string;
  qrLabel?: string;
}

export type ConnectionStatus = 'Online' | 'Offline';

export interface ScreenDevice {
  id: string; // e.g., DYPIU-TV-001
  name: string;
  building: string;
  floor: string;
  location: string;
  deviceType: string;
  resolution: string;
  osVersion: string;
  playerAppVersion: string;
  connectionStatus: ConnectionStatus;
  lastSeen: string;
  lastHeartbeat: string;
  /** False when this display has never reported to the server (row typed in by hand, or a TV that has
   *  not been paired yet). Such a row can never show a real "Offline" state — it is not the same fault
   *  as a switched-off TV, and Screen Management says so. Absent on optimistic rows built locally. */
  hasConnected?: boolean;
  assignedPlaylistId: string | null;
  currentMediaId: string | null;
  ipAddress: string;
  storageUsedPct: number;
  playbackError?: string | null;
  isActive: boolean;
  /** Classroom number this display is filed under (Smart Cast casts to a room by that number). */
  classroom?: string | null;
}

export interface ScreenGroup {
  id: string;
  name: string;
  building: string;
  floor: string;
  description: string;
  screenIds: string[];
  assignedPlaylistId: string | null;
  /** Shared server-clock anchor used by players in this group. */
  syncEpochMs?: number;
}

export type PublishingStatus = 'Pending' | 'Publishing' | 'Published' | 'Failed';

export interface PublishJob {
  id: string;
  campaignId: string;
  campaignName: string;
  playlistId: string;
  playlistName: string;
  targetScreenIds: string[];
  publicationDate: string;
  status: PublishingStatus;
  successCount: number;
  failedCount: number;
  progressPct: number;
  initiatedBy: string;
  errorMessage?: string;
}

export type UserRole =
  | 'Super Administrator'
  | 'IT Administrator'
  | 'Content Manager'
  | 'Monitoring User'
  /** A teacher. Opens the Faculty Portal only - never the signage console. */
  | 'Faculty';

export type UserStatus = 'Active' | 'Invited' | 'Suspended';

export interface UserAccount {
  id: string;
  name: string;
  email: string;
  department: string;
  role: UserRole;
  allowedMenus?: PageRoute[];
  password?: string;
  status: UserStatus;
  lastLogin: string;
  avatarUrl?: string;
}

export interface ActivityEvent {
  id: string;
  actionType: 'upload' | 'playlist' | 'campaign' | 'screen' | 'publish';
  title: string;
  detail: string;
  actor: string;
  timestamp: string;
}

export interface UniversitySettings {
  universityName: string;
  campusLocation: string;
  itDepartmentEmail: string;
  supportPhone: string;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  creamColor: string;
  timezone: string;
  dateFormat: string;
  defaultImageDurationSeconds: number;
  defaultTransition: 'Fade' | 'Slide' | 'Cut';
  showTvTicker?: boolean;
  /**
   * Master list of campus building/location names. A name saved here stays in every
   * building dropdown forever, even after the last screen that used it is deleted.
   */
  campusLocations?: string[];
  /**
   * Master list of floor names (in addition to the standard Ground/1st/2nd/3rd).
   * A floor saved here stays in every floor dropdown, managed under
   * Screen Management → “Manage campus locations”.
   */
  campusFloors?: string[];
  /** Bottom bar on the TV player, edited from Notifications → "TV Bar Notification Setting". */
  tvBar?: {
    /** Custom ticker text. Empty/undefined = show the automatic playlist/slide text. */
    text?: string;
    /** Render the ticker text in bold. */
    bold?: boolean;
    /** Show the clock on the right of the bar. Default true. */
    showTime?: boolean;
    /** Bar logo as a data URL (downscaled client-side). Undefined = built-in /dypiu-logo-full.png. */
    logoDataUrl?: string;
  };
  maxUploadSizeMb: number;
  autoTranscodeVideo: boolean;
  notifyOfflineMinutes: number;
  emailAlertsEnabled: boolean;
  playbackFailureAlerts: boolean;
  sessionTimeoutMinutes: number;
  require2FAForAdmins: boolean;
  keycloakRealm: string;
}

export interface NotificationItem {
  id: string;
  title: string;
  message: string;
  timestamp: string;
  unread: boolean;
  category: 'alert' | 'publish' | 'system';
}
