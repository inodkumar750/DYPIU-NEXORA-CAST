import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityEvent,
  Campaign,
  CampaignStatus,
  MediaAsset,
  NotificationItem,
  PageRoute,
  Playlist,
  PublishJob,
  ScreenDevice,
  ScreenGroup,
  UniversitySettings,
  UserAccount,
} from './types/signage';
import {
  DEFAULT_SETTINGS,
  EMPTY_ACTIVITIES,
  EMPTY_CAMPAIGNS,
  EMPTY_MEDIA_ASSETS,
  EMPTY_NOTIFICATIONS,
  EMPTY_PLAYLISTS,
  EMPTY_SCREENS,
  EMPTY_SCREEN_GROUPS,
  EMPTY_USERS,
} from './data/defaultState';
import { BASE_FLOORS } from './data/floors';
import { NAV_ITEMS, Sidebar } from './components/layout/Sidebar';
import { Header } from './components/layout/Header';
import { ToastContainer, ToastMessage } from './components/ui/Toast';
import { Modal } from './components/ui/Modal';
import {
  getScreens,
  createScreen,
  updateScreenApi,
  assignScreenPlaylistApi,
  toggleScreenActiveApi,
  reconnectScreenApi,
  deleteScreenApi,
  getMedia,
  uploadMediaFile,
  deleteMediaApi,
  updateMediaApi,
  getPlaylists,
  savePlaylistApi,
  deletePlaylistApi,
  addMediaToPlaylistApi,
  getCampaigns,
  saveCampaignApi,
  updateCampaignStatusApi,
  deleteCampaignApi,
  getGroups,
  saveGroupApi,
  deleteGroupApi,
  getPublishJobs,
  dispatchPublishApi,
  getUsers,
  saveUserApi,
  toggleUserStatusApi,
  deleteUserApi,
  verifySessionApi,
  getSettings,
  saveSettingsApi,
  getDeviceFeed,
} from './api/signageApi';
import { getEffectiveMenus } from './utils/rbac';

import { DashboardPage } from './pages/DashboardPage';
import { MediaLibraryPage } from './pages/MediaLibraryPage';
import { PlaylistsPage } from './pages/PlaylistsPage';
import { CampaignsPage } from './pages/CampaignsPage';
import { ScreenManagementPage } from './pages/ScreenManagementPage';
import { ScreenGroupsPage } from './pages/ScreenGroupsPage';
import { PublishingPage } from './pages/PublishingPage';
import { MonitoringPage } from './pages/MonitoringPage';
import { ControlCenterPage } from './pages/ControlCenterPage';
import { ReportsPage } from './pages/ReportsPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { UserManagementPage } from './pages/UserManagementPage';
import { SettingsPage } from './pages/SettingsPage';
import { TvPlayerPage } from './pages/TvPlayerPage';
import { DisplayCodeChip } from './components/tv/DisplayCodeChip';
import { LoginPage } from './pages/LoginPage';
import { TvPairingPage } from './pages/TvPairingPage';
import { SmartCastPage } from './pages/SmartCastPage';
import { FacultyPortalPage } from './pages/FacultyPortalPage';
import { FacultyPortalHeader } from './components/smartcast/FacultyPortalHeader';

export default function App() {
  const urlParams =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const tvParam = urlParams?.get('tv') || urlParams?.get('screen') || '';
  const isKioskParam = urlParams?.get('kiosk') === '1' || urlParams?.get('kiosk') === 'true';
  const isCastParam = urlParams?.get('cast') === '1' || urlParams?.get('cast') === 'true';
  const isPlayerUrl =
    typeof window !== 'undefined' &&
    (Boolean(tvParam) ||
      window.location.search.includes('tv') ||
      window.location.search.includes('player') ||
      window.location.search.includes('kiosk') ||
      window.location.search.includes('cast') ||
      window.location.pathname.includes('player'));
  // ?portal=1 is the start URL the Nexora desktop app opens when its tray icon says "Open Faculty
  // Portal": the faculty member lands on their own timetable, not the CMS.
  const isPortalUrl = typeof window !== 'undefined' && urlParams?.get('portal') === '1';
  const [activeRoute, setActiveRoute] = useState<PageRoute>(
    isPlayerUrl ? 'player' : isPortalUrl ? 'faculty' : 'dashboard'
  );
  // A kiosk TV remembers the screen it was paired with; with none (or ?pair=1) it shows a pairing code instead.
  const storedScreenId = (() => {
    try {
      return window.localStorage.getItem('nexora_screen_id') || '';
    } catch {
      return '';
    }
  })();
  const forcePair = urlParams?.get('pair') === '1';
  const tvId = forcePair ? '' : tvParam || (isKioskParam ? storedScreenId : '');
  const needsPairing = isKioskParam && !tvId;
  const [launchScreenId, setLaunchScreenId] = useState<string>(tvId);

  useEffect(() => {
    if (isKioskParam && tvParam) {
      try {
        window.localStorage.setItem('nexora_screen_id', tvParam);
      } catch {
        /* ignore */
      }
    }
  }, [isKioskParam, tvParam]);
  const [launchKioskMode, setLaunchKioskMode] = useState<boolean>(isKioskParam);
  const [launchCastMode, setLaunchCastMode] = useState<boolean>(isCastParam);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);

  // Authenticated Admin Session (TV ?player URLs bypass login)
  const [authToken, setAuthToken] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return window.localStorage.getItem('campuscast_auth_token');
  });
  const [authUser, setAuthUser] = useState<UserAccount | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      const raw = window.localStorage.getItem('campuscast_auth_user');
      return raw ? (JSON.parse(raw) as UserAccount) : null;
    } catch {
      return null;
    }
  });

  // The Faculty Portal as its own window (no admin sidebar, no console):
  //  - ?portal=1 -> the start URL of the Nexora desktop app and the faculty desktop icon;
  //  - an account allowed nothing but "Faculty Portal" -> gets the portal on any URL, so a teacher
  //    can never land in the signage console by typing the address.
  // An admin who is allowed more than that can step out to the console (see FacultyPortalHeader).
  const [portalExited, setPortalExited] = useState(false);
  const portalRequested = React.useMemo<boolean>(() => {
    if (portalExited) return false;
    if (isPortalUrl) return true;
    if (!authUser) return false;
    const menus = getEffectiveMenus(authUser.role, authUser.allowedMenus);
    return menus.length === 1 && menus[0] === 'faculty';
  }, [authUser, portalExited]);
  // ...and only when this account may actually use it: someone whose menus do not include the Faculty
  // Portal (an admin opening ?portal=1 out of curiosity) gets the console they really have, instead
  // of a blank page. The login screen uses portalRequested, which is known before there is a user.
  const portalMode = React.useMemo<boolean>(() => {
    if (!portalRequested || !authUser) return false;
    return getEffectiveMenus(authUser.role, authUser.allowedMenus).includes('faculty');
  }, [portalRequested, authUser]);

  // Domain State — starts empty and is filled from the API; empty means "nothing on record yet".
  const [mediaAssets, setMediaAssets] = useState<MediaAsset[]>(EMPTY_MEDIA_ASSETS);
  const [playlists, setPlaylists] = useState<Playlist[]>(EMPTY_PLAYLISTS);
  const [campaigns, setCampaigns] = useState<Campaign[]>(EMPTY_CAMPAIGNS);
  const [screens, setScreens] = useState<ScreenDevice[]>(EMPTY_SCREENS);
  const [groups, setGroups] = useState<ScreenGroup[]>(EMPTY_SCREEN_GROUPS);
  const [publishJobs, setPublishJobs] = useState<PublishJob[]>([]);
  const [users, setUsers] = useState<UserAccount[]>(EMPTY_USERS);
  const [activities, setActivities] = useState<ActivityEvent[]>(EMPTY_ACTIVITIES);
  const [notifications, setNotifications] =
    useState<NotificationItem[]>(EMPTY_NOTIFICATIONS);
  const [settings, setSettings] = useState<UniversitySettings>(DEFAULT_SETTINGS);

  // Campus buildings for every dropdown: the saved master location list plus any
  // building currently used by a screen or group, so names added once always show up.
  const campusBuildings = useMemo(() => {
    const names = new Map<string, string>(); // lowercased key -> first spelling typed
    const addName = (raw?: string) => {
      const b = raw?.trim();
      if (!b || b.toLowerCase() === 'unassigned building') return;
      if (!names.has(b.toLowerCase())) names.set(b.toLowerCase(), b);
    };
    (settings.campusLocations || []).forEach(addName);
    screens.forEach((s) => addName(s.building));
    groups.forEach((g) => addName(g.building));
    return [...names.values()].sort((a, b) => a.localeCompare(b));
  }, [settings.campusLocations, screens, groups]);

  // Floors for every dropdown: the standard floors, the saved master floor list,
  // and any floor a screen already uses, so names added once always show up.
  const campusFloors = useMemo(() => {
    const names = new Map<string, string>(); // lowercased key -> first spelling typed
    const addName = (raw?: string) => {
      const f = raw?.trim();
      if (!f || f.toLowerCase() === 'all') return;
      if (!names.has(f.toLowerCase())) names.set(f.toLowerCase(), f);
    };
    BASE_FLOORS.forEach(addName);
    (settings.campusFloors || []).forEach(addName);
    screens.forEach((s) => addName(s.floor));
    return [...names.values()].sort((a, b) => a.localeCompare(b));
  }, [settings.campusFloors, screens]);

  // Signals to trigger creation modals when coming from Dashboard Quick Actions
  const [uploadMediaSignal, setUploadMediaSignal] = useState(0);
  const [createPlaylistSignal, setCreatePlaylistSignal] = useState(0);
  const [addScreenSignal, setAddScreenSignal] = useState(0);
  const [createCampaignSignal, setCreateCampaignSignal] = useState(0);

  // Toasts & timers
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const timersRef = useRef<number[]>([]);

  useEffect(() => {
    return () => {
      timersRef.current.forEach((t) => window.clearTimeout(t));
    };
  }, []);

  // Load live records from the MySQL backend (requires a signed-in session; TV player URLs load their own feed)
  const reloadAll = useCallback(async () => {
    // The portal window loads its own timetable data; the console records below are not this
    // account's to read (and pulling them would only produce a row of permission errors).
    if (isPlayerUrl || portalMode) return;
    {
      try {
        const [
          dbScreens,
          dbMedia,
          dbPlaylists,
          dbCampaigns,
          dbGroups,
          dbJobs,
          dbUsers,
          dbSettings,
        ] = await Promise.allSettled([
          getScreens(),
          getMedia(),
          getPlaylists(),
          getCampaigns(),
          getGroups(),
          getPublishJobs(),
          getUsers(),
          getSettings(),
        ]);

        if (dbScreens.status === 'fulfilled') setScreens(dbScreens.value);
        if (dbMedia.status === 'fulfilled') setMediaAssets(dbMedia.value);
        if (dbPlaylists.status === 'fulfilled') setPlaylists(dbPlaylists.value);
        if (dbCampaigns.status === 'fulfilled') setCampaigns(dbCampaigns.value);
        if (dbGroups.status === 'fulfilled') setGroups(dbGroups.value);
        if (dbJobs.status === 'fulfilled') setPublishJobs(dbJobs.value);
        if (dbUsers.status === 'fulfilled') setUsers(dbUsers.value);
        if (dbSettings.status === 'fulfilled' && dbSettings.value) setSettings(dbSettings.value);
      } catch (err) {
        console.warn('Backend connection notice (using local data fallback):', err);
      }
    }
  }, [isPlayerUrl]);

  useEffect(() => {
    if (authToken) reloadAll();
  }, [authToken, reloadAll]);

  /* A TV is not signed in to anything: what it presents is its pairing (screen id + device key), so
     the console records above are not its to read and reloadAll deliberately skips them. Without a
     feed of its own a kiosk player had nothing to play — screens, playlists and media stayed empty,
     activeScreen stayed undefined and the wall showed the dark "No Playlist Assigned" card, which a
     room reads as a blank screen. This is the one call that fixes it: the same records, addressed to
     the display instead of to a user, re-checked on the same rhythm the console uses. */
  const feedVersionRef = useRef('');
  const loadDeviceFeed = useCallback(async () => {
    if (!isKioskParam || !tvId) return;
    try {
      const feed = await getDeviceFeed(tvId, feedVersionRef.current);
      if (feed.unchanged) return;
      feedVersionRef.current = feed.version;
      if (feed.screens) setScreens(feed.screens);
      if (feed.playlists) setPlaylists(feed.playlists);
      if (feed.media) setMediaAssets(feed.media);
      if (feed.campaigns) setCampaigns(feed.campaigns);
      if (feed.groups) setGroups(feed.groups);
      if (feed.settings) setSettings(feed.settings);
    } catch (err: any) {
      // Only "this display is not in Screen Management" justifies a new pairing. Forget the pairing
      // we hold, then hand the wall a fresh code for the IT team to adopt; the old Android app cannot
      // clear its own copy of the id, so the URL says ?pair=1 as well.
      if (err?.status === 404) {
        try {
          window.localStorage.removeItem('nexora_screen_id');
          window.localStorage.removeItem('nexora_device_key');
        } catch {
          /* storage switched off: the rewritten URL alone still shows a code */
        }
        window.location.replace(`${window.location.pathname}?kiosk=1&ticker=1&pair=1`);
      }
    }
  }, [isKioskParam, tvId]);

  useEffect(() => {
    if (!isKioskParam || !tvId) return;
    loadDeviceFeed();
    const timer = window.setInterval(loadDeviceFeed, 5000);
    return () => window.clearInterval(timer);
  }, [isKioskParam, tvId, loadDeviceFeed]);

  const pushToast = useCallback((text: string, tone: 'info' | 'success' | 'error' = 'info') => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, text, tone }]);
    const timer = window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
    timersRef.current.push(timer);
  }, []);

  const appendActivity = useCallback(
    (
      actionType: ActivityEvent['actionType'],
      title: string,
      detail: string,
      actor = authUser?.name || 'Administrator'
    ) => {
      setActivities((prev) => [
        {
          id: `act-${Date.now()}`,
          actionType,
          title,
          detail,
          actor,
          timestamp: 'Just now',
        },
        ...prev,
      ]);
    },
    [authUser?.name]
  );

  const handleQuickAction = (
    action: 'upload-media' | 'create-playlist' | 'add-screen' | 'create-campaign'
  ) => {
    if (action === 'upload-media') {
      setActiveRoute('media');
      setUploadMediaSignal((n) => n + 1);
    } else if (action === 'create-playlist') {
      setActiveRoute('playlists');
      setCreatePlaylistSignal((n) => n + 1);
    } else if (action === 'add-screen') {
      setActiveRoute('screens');
      setAddScreenSignal((n) => n + 1);
    } else if (action === 'create-campaign') {
      setActiveRoute('campaigns');
      setCreateCampaignSignal((n) => n + 1);
    }
  };

  // Media Handlers
  const handleAddMedia = async (asset: MediaAsset, file?: File | null) => {
    setMediaAssets((prev) => [asset, ...prev]);
    appendActivity('upload', `Uploaded ${asset.fileName}`, `${asset.category} · ${asset.fileSize}`);
    pushToast(`Uploading "${asset.title}" to server...`, 'info');

    try {
      const saved = await uploadMediaFile(asset, file);
      setMediaAssets((prev) => prev.map((m) => (m.id === asset.id ? saved : m)));
      pushToast(`Media "${asset.title}" saved to library and database.`, 'success');
    } catch (err: any) {
      console.error('API Error:', err);
      pushToast(`Failed to save media: ${err?.message || 'Upload error'}`, 'error');
    }
  };

  const handleUpdateMedia = (updated: MediaAsset) => {
    setMediaAssets((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
    updateMediaApi(updated)
      .then(() => pushToast(`Updated metadata for "${updated.title}".`, 'success'))
      .catch(() => {});
  };

  const handleDeleteMedia = (id: string) => {
    const target = mediaAssets.find((m) => m.id === id);
    setMediaAssets((prev) => prev.filter((m) => m.id !== id));
    deleteMediaApi(id).catch((err) => console.error('API Error:', err));
    setPlaylists((prev) =>
      prev.map((pl) => {
        if (!pl.items.some((item) => item.mediaId === id)) return pl;
        const nextItems = pl.items
          .filter((item) => item.mediaId !== id)
          .map((item, idx) => ({ ...item, order: idx + 1 }));
        return {
          ...pl,
          items: nextItems,
          lastUpdated: '2026-11-23 09:37',
        };
      })
    );
    if (target) pushToast(`Removed "${target.title}" from Media Library.`);
  };

  const handleAddToPlaylist = (playlistId: string, mediaId: string) => {
    const media = mediaAssets.find((m) => m.id === mediaId);
    const playlist = playlists.find((p) => p.id === playlistId);
    addMediaToPlaylistApi(playlistId, mediaId).catch((err) => console.error('API Error:', err));
    setPlaylists((prev) =>
      prev.map((pl) => {
        if (pl.id !== playlistId) return pl;
        return {
          ...pl,
          lastUpdated: '2026-11-23 09:37',
          items: [
            ...pl.items,
            {
              id: `pi-${Date.now()}`,
              mediaId,
              order: pl.items.length + 1,
              displayDurationSeconds:
                media?.type === 'Video'
                  ? media.durationSeconds || 30
                  : pl.defaultImageDuration,
              muteAudio: true,
              loopVideo: false,
            },
          ],
        };
      })
    );
    if (media && playlist) {
      appendActivity('playlist', `Updated "${playlist.name}"`, `Added "${media.title}"`);
      pushToast(`Added "${media.title}" to playlist "${playlist.name}".`, 'success');
    }
  };

  // Playlist Handlers
  const handleSavePlaylist = (pl: Playlist) => {
    const exists = playlists.some((p) => p.id === pl.id);
    setPlaylists((prev) =>
      exists ? prev.map((p) => (p.id === pl.id ? pl : p)) : [pl, ...prev]
    );
    savePlaylistApi(pl).catch((err) => console.error('API Error:', err));
    appendActivity(
      'playlist',
      `${exists ? 'Updated' : 'Created'} playlist "${pl.name}"`,
      `${pl.items.length} media slides configured`
    );
    pushToast(`Saved playlist "${pl.name}" to database.`, 'success');
  };

  const handleDeletePlaylist = (id: string) => {
    const target = playlists.find((p) => p.id === id);
    setPlaylists((prev) => prev.filter((p) => p.id !== id));
    deletePlaylistApi(id).catch((err) => console.error('API Error:', err));
    if (target) pushToast(`Deleted playlist "${target.name}".`);
  };

  // Campaign Handlers
  const handleSaveCampaign = (cmp: Campaign) => {
    const exists = campaigns.some((c) => c.id === cmp.id);
    setCampaigns((prev) =>
      exists ? prev.map((c) => (c.id === cmp.id ? cmp : c)) : [cmp, ...prev]
    );
    saveCampaignApi(cmp).catch((err) => console.error('API Error:', err));
    appendActivity(
      'campaign',
      `${exists ? 'Updated' : 'Created'} campaign "${cmp.name}"`,
      `${cmp.startDate} → ${cmp.endDate} (${cmp.startTime}–${cmp.endTime}) · ${cmp.status}`
    );
    pushToast(
      `Campaign "${cmp.name}" ${exists ? 'updated' : 'saved'} as ${cmp.status}.`,
      'success'
    );
  };

  const handleUpdateCampaignStatus = (id: string, status: CampaignStatus) => {
    setCampaigns((prev) => prev.map((c) => (c.id === id ? { ...c, status } : c)));
    updateCampaignStatusApi(id, status).catch((err) => console.error('API Error:', err));
    pushToast(`Campaign status changed to ${status}.`);
  };

  const handleDeleteCampaign = (id: string) => {
    setCampaigns((prev) => prev.filter((c) => c.id !== id));
    deleteCampaignApi(id).catch((err) => console.error('API Error:', err));
    pushToast('Campaign removed from schedule.');
  };

  // Screen Handlers
  const handleAddScreen = async (scr: ScreenDevice) => {
    setScreens((prev) => [scr, ...prev]);
    try {
      await createScreen(scr);
      appendActivity('screen', `Registered ${scr.id} (${scr.name})`, `${scr.building} · ${scr.floor}`);
      pushToast(`Added screen ${scr.id} to database.`, 'success');
    } catch (err: any) {
      console.error('API Error:', err);
      pushToast(`Notice: saved locally. (${err.message || 'offline'})`, 'info');
    }
  };

  const handleUpdateScreen = async (updated: ScreenDevice) => {
    setScreens((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    try {
      await updateScreenApi(updated);
      pushToast(`Saved ${updated.id} (${updated.name}) to database.`, 'success');
    } catch (err: any) {
      console.error('API Error:', err);
      pushToast(`Notice: updated locally. (${err.message || 'offline'})`, 'info');
    }
  };

  const handleAssignScreenToPlaylist = async (playlistId: string, targetScreenIds: string[]) => {
    setScreens((prev) =>
      prev.map((s) => {
        if (targetScreenIds.includes(s.id)) {
          return { ...s, assignedPlaylistId: playlistId };
        } else if (s.assignedPlaylistId === playlistId) {
          return { ...s, assignedPlaylistId: null };
        }
        return s;
      })
    );

    for (const scr of screens) {
      const willBeAssigned = targetScreenIds.includes(scr.id);
      const isCurrentlyAssigned = scr.assignedPlaylistId === playlistId;
      if (willBeAssigned !== isCurrentlyAssigned) {
        assignScreenPlaylistApi(scr.id, willBeAssigned ? playlistId : null).catch(console.error);
      }
    }
    pushToast(`Updated TV display assignments in database.`, 'success');
  };

  const handleToggleActiveScreen = (id: string) => {
    setScreens((prev) =>
      prev.map((s) => {
        if (s.id !== id) return s;
        const nextActive = !s.isActive;
        return {
          ...s,
          isActive: nextActive,
          connectionStatus: nextActive ? s.connectionStatus : 'Offline',
          lastSeen: nextActive ? s.lastSeen : 'Turned Off (Standby)',
        };
      })
    );
    toggleScreenActiveApi(id).catch((err) => console.error('API Error:', err));
    pushToast(`Updated power state for ${id}.`);
  };

  const handleDeleteScreen = async (id: string) => {
    const target = screens.find((s) => s.id === id);
    setScreens((prev) => prev.filter((s) => s.id !== id));
    setGroups((prev) =>
      prev.map((g) => ({
        ...g,
        screenIds: g.screenIds.filter((sid) => sid !== id),
      }))
    );
    setCampaigns((prev) =>
      prev.map((c) => ({
        ...c,
        targetScreenIds: c.targetScreenIds.filter((sid) => sid !== id),
      }))
    );
    try {
      await deleteScreenApi(id);
      appendActivity('screen', `Deleted screen ${id}`, target ? target.name : 'Removed display');
      pushToast(`Deleted screen ${id}.`, 'success');
    } catch (err) {
      console.error('API Error:', err);
      pushToast(`Failed to delete screen ${id} from server.`, 'info');
      refreshScreensLive();
    }
  };

  const handleSimulateReconnect = async (id: string) => {
    setScreens((prev) =>
      prev.map((s) => (s.id === id ? { ...s, isActive: true, playbackError: null } : s))
    );
    try {
      await reconnectScreenApi(id);
      await refreshScreensLive();
    } catch (err) {
      console.error('API Error:', err);
    }
    appendActivity('screen', `Sent wake signal to ${id}`, 'Waiting for physical TV heartbeat');
    pushToast(
      `Wake/Reconnect signal sent to ${id}. It will turn Online automatically once the physical TV responds.`,
      'info'
    );
  };

  // Group Handlers
  const handleSaveGroup = (grp: ScreenGroup) => {
    const exists = groups.some((g) => g.id === grp.id);
    setGroups((prev) =>
      exists ? prev.map((g) => (g.id === grp.id ? grp : g)) : [grp, ...prev]
    );
    saveGroupApi(grp).catch((err) => console.error('API Error:', err));
    pushToast(`Saved screen group "${grp.name}".`, 'success');
  };

  const handleDeleteGroup = (id: string) => {
    setGroups((prev) => prev.filter((g) => g.id !== id));
    deleteGroupApi(id).catch((err) => console.error('API Error:', err));
    pushToast('Screen group removed.');
  };

  // Publishing — real server dispatch. The /publishing/dispatch endpoint validates the
  // campaign/playlist/targets against MySQL, activates the campaign, sets the playlist on
  // the target screens and writes the job row; TVs pick the content up on their next manifest fetch.
  const refreshPublishJobs = async () => {
    try {
      setPublishJobs(await getPublishJobs());
      return true;
    } catch (err) {
      console.error('API Error:', err);
      return false;
    }
  };

  const handleTriggerPublish = async (campaign: Campaign) => {
    const pl = playlists.find((p) => p.id === campaign.playlistId);
    const now = new Date();
    const tempId = `pub-pending-${campaign.id}`;
    // Honest "in flight" row — replaced by the real job rows once the server answers.
    setPublishJobs((prev) => [
      {
        id: tempId,
        campaignId: campaign.id,
        campaignName: campaign.name,
        playlistId: campaign.playlistId,
        playlistName: pl?.name || 'Playlist',
        targetScreenIds: campaign.targetScreenIds,
        publicationDate: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${now.toTimeString().slice(0, 5)}`,
        status: 'Pending',
        successCount: 0,
        failedCount: 0,
        progressPct: 5,
        initiatedBy: authUser?.name || 'Signed-in user',
      },
      ...prev,
    ]);

    try {
      const result = await dispatchPublishApi(campaign.id, campaign.targetScreenIds);
      if (!(await refreshPublishJobs())) {
        // Server answered but the job list reload failed — settle the row from the response.
        setPublishJobs((prev) =>
          prev.map((j) =>
            j.id === tempId
              ? {
                  ...j,
                  id: result.jobId || j.id,
                  status: 'Published' as const,
                  progressPct: 100,
                  successCount: result.onlineCount,
                  failedCount: result.offlineCount,
                }
              : j
          )
        );
      }
      appendActivity('publish', `Dispatched "${campaign.name}"`, result.message);
      pushToast(result.message, 'success');
    } catch (err: any) {
      // Nothing was dispatched — remove the placeholder and tell the user honestly.
      setPublishJobs((prev) => prev.filter((j) => j.id !== tempId));
      appendActivity(
        'publish',
        `Dispatch failed for "${campaign.name}"`,
        err?.message || 'Server unreachable'
      );
      pushToast(
        `Could not dispatch "${campaign.name}": ${err?.message || 'server unreachable'}`,
        'error'
      );
    }
  };

  const handleRetryPublishJob = async (jobId: string) => {
    const job = publishJobs.find((j) => j.id === jobId);
    if (!job) return;
    setPublishJobs((prev) =>
      prev.map((j) =>
        j.id === jobId
          ? { ...j, status: 'Publishing', progressPct: 40, errorMessage: undefined }
          : j
      )
    );
    try {
      // Re-dispatch the same campaign against the same targets; the server re-resolves
      // everything from the database and writes a fresh job row.
      const result = await dispatchPublishApi(job.campaignId, job.targetScreenIds);
      if (!(await refreshPublishJobs())) {
        setPublishJobs((prev) => [
          {
            ...job,
            status: 'Published' as const,
            progressPct: 100,
            successCount: result.onlineCount,
            failedCount: result.offlineCount,
            errorMessage: undefined,
          },
          ...prev.filter((j) => j.id !== jobId),
        ]);
      }
      appendActivity('publish', `Retried "${job.campaignName}"`, result.message);
      pushToast(result.message, 'success');
    } catch (err: any) {
      setPublishJobs((prev) =>
        prev.map((j) =>
          j.id === jobId
            ? {
                ...j,
                status: 'Failed',
                progressPct: 100,
                errorMessage: err?.message || 'Server unreachable',
              }
            : j
        )
      );
      pushToast(`Retry failed: ${err?.message || 'server unreachable'}`, 'error');
    }
  };

  // Users & Settings Handlers
  const handleSaveUser = async (
    usr: UserAccount
  ): Promise<{ success: boolean; error?: string }> => {
    const res = await saveUserApi(usr).catch((err) => ({
      success: false,
      error: err?.message || 'Network error',
    }));
    if (!res.success) {
      return { success: false, error: res.error || 'Could not save user account.' };
    }

    const exists = users.some((u) => u.id === usr.id);
    const { password: _omit, ...cleanUser } = usr;
    setUsers((prev) =>
      exists ? prev.map((u) => (u.id === usr.id ? cleanUser : u)) : [cleanUser, ...prev]
    );
    // Sync from MySQL so timestamps & defaults match database (awaited so a photo
    // uploaded right after the save is not overwritten by this older snapshot).
    try {
      const fresh = await getUsers();
      if (Array.isArray(fresh) && fresh.length > 0) setUsers(fresh);
    } catch {
      /* keep the optimistic update above */
    }

    if (authUser && authUser.id === usr.id) {
      const updatedMe = { ...authUser, ...cleanUser };
      setAuthUser(updatedMe);
      if (typeof window !== 'undefined') {
        window.localStorage.setItem('campuscast_auth_user', JSON.stringify(updatedMe));
      }
    }

    pushToast(`Saved user "${usr.name}" (${usr.role}) to MySQL database.`, 'success');
    return { success: true };
  };

  // A profile photo was uploaded/removed on the server; sync the row + our own header avatar.
  const handleAvatarSaved = (fresh: UserAccount) => {
    setUsers((prev) => prev.map((u) => (u.id === fresh.id ? { ...u, avatarUrl: fresh.avatarUrl } : u)));
    if (authUser && authUser.id === fresh.id) {
      const updatedMe = { ...authUser, avatarUrl: fresh.avatarUrl };
      setAuthUser(updatedMe);
      if (typeof window !== 'undefined') {
        window.localStorage.setItem('campuscast_auth_user', JSON.stringify(updatedMe));
      }
    }
  };

  const handleToggleUserStatus = (id: string) => {
    if (authUser?.id === id) {
      pushToast('Cannot suspend your own active signed-in session.');
      return;
    }
    setUsers((prev) =>
      prev.map((u) =>
        u.id === id
          ? { ...u, status: u.status === 'Suspended' ? 'Active' : 'Suspended' }
          : u
      )
    );
    toggleUserStatusApi(id).catch((err) => console.error('API Error:', err));
    pushToast('Updated user account status in database.');
  };

  const handleDeleteUser = (id: string) => {
    if (authUser?.id === id) {
      pushToast('Cannot delete your own active signed-in account.');
      return;
    }
    setUsers((prev) => prev.filter((u) => u.id !== id));
    deleteUserApi(id).catch((err) => console.error('API Error:', err));
    pushToast('Deleted user account from database.');
  };

  const handleLoginSuccess = (token: string, user: UserAccount) => {
    setAuthToken(token);
    setAuthUser(user);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('campuscast_auth_token', token);
      window.localStorage.setItem('campuscast_auth_user', JSON.stringify(user));
    }
    const menus = getEffectiveMenus(user.role, user.allowedMenus);
    setActiveRoute(portalRequested && menus.includes('faculty') ? 'faculty' : menus[0] || 'dashboard');
    getUsers()
      .then((fresh) => {
        if (Array.isArray(fresh) && fresh.length > 0) setUsers(fresh);
      })
      .catch(() => {});
    pushToast(`Welcome back, ${user.name} (${user.role})`, 'success');
  };

  const handleLogout = useCallback(
    (reason?: string) => {
      setAuthToken(null);
      setAuthUser(null);
      if (typeof window !== 'undefined') {
        window.localStorage.removeItem('campuscast_auth_token');
        window.localStorage.removeItem('campuscast_auth_user');
      }
      if (reason) pushToast(reason);
    },
    [pushToast]
  );

  // Real-time session validation & RBAC permission sync every 5 seconds
  useEffect(() => {
    if (!authToken || isPlayerUrl) return;
    let cancelled = false;

    const validateLiveSession = async () => {
      try {
        const res = await verifySessionApi(authToken);
        if (cancelled) return;
        if (!res.success && (res.status === 401 || res.status === 403)) {
          handleLogout(res.error || 'Your session is no longer active.');
          return;
        }
        if (res.success && res.user) {
          setAuthUser((prev) => {
            if (prev && JSON.stringify(prev) === JSON.stringify(res.user)) return prev;
            if (typeof window !== 'undefined') {
              window.localStorage.setItem('campuscast_auth_user', JSON.stringify(res.user));
            }
            return res.user!;
          });
        }
      } catch {
        // Keep current session cleanly on transient network hiccup
      }
    };

    validateLiveSession();
    const timer = window.setInterval(validateLiveSession, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [authToken, isPlayerUrl, handleLogout]);

  // Global API feedback: surface server-side failures (validation, permissions, conflicts) and re-sync optimistic UI.
  useEffect(() => {
    if (isPlayerUrl) return;
    let lastSync = 0;
    const onError = (e: Event) => {
      const msg = (e as CustomEvent<string>).detail || 'The server rejected this change.';
      pushToast(msg, 'error');
      if (Date.now() - lastSync > 2000) {
        lastSync = Date.now();
        reloadAll();
      }
    };
    const onUnauthorized = (e: Event) => {
      handleLogout((e as CustomEvent<string>).detail || 'Your session has expired. Please sign in again.');
    };
    window.addEventListener('campuscast:api-error', onError);
    window.addEventListener('campuscast:unauthorized', onUnauthorized);
    return () => {
      window.removeEventListener('campuscast:api-error', onError);
      window.removeEventListener('campuscast:unauthorized', onUnauthorized);
    };
  }, [isPlayerUrl, pushToast, reloadAll, handleLogout]);

  const refreshScreensLive = useCallback(async () => {
    try {
      const latest = await getScreens();
      if (Array.isArray(latest)) {
        setScreens((prev) =>
          JSON.stringify(prev) === JSON.stringify(latest) ? prev : latest
        );
      }
    } catch {
      // Ignore transient network errors
    }
  }, []);

  // Poll live screen heartbeats & TV ON/OFF state every 5s in Dashboard / Monitoring / Screen Management
  useEffect(() => {
    if (!authUser || activeRoute === 'player' || portalMode) return;
    refreshScreensLive();
    const timer = window.setInterval(refreshScreensLive, 5000);
    return () => window.clearInterval(timer);
  }, [authUser, activeRoute, portalMode, refreshScreensLive]);

  const allowedMenus = React.useMemo<PageRoute[]>(
    () => (authUser ? getEffectiveMenus(authUser.role, authUser.allowedMenus) : []),
    [authUser]
  );

  useEffect(() => {
    if (!authUser || activeRoute === 'player') return;
    // In the portal window the timetable is the only page there is.
    if (portalMode) {
      if (activeRoute !== 'faculty') setActiveRoute('faculty');
      return;
    }
    if (allowedMenus.length > 0 && !allowedMenus.includes(activeRoute)) {
      setActiveRoute(allowedMenus[0]);
    }
  }, [authUser, activeRoute, allowedMenus, portalMode]);

  const navigateGuarded = useCallback(
    (route: PageRoute) => {
      if (route === 'player') {
        setActiveRoute('player');
        return;
      }
      if (authUser && !allowedMenus.includes(route)) {
        pushToast(`Access restricted: "${route}" is not enabled for your role.`);
        return;
      }
      setActiveRoute(route);
    },
    [authUser, allowedMenus, pushToast]
  );

  const handleSaveSettings = (updated: UniversitySettings) => {
    setSettings(updated);
    saveSettingsApi(updated).catch((err) => console.error('API Error:', err));
    pushToast('Saved platform settings to MySQL database.', 'success');
  };

  // Location master list: a building saved once stays in every dropdown (see campusBuildings).
  const addCampusBuilding = (name: string) => {
    const clean = name.trim();
    if (!clean || clean.toLowerCase() === 'unassigned building') return;
    const master = settings.campusLocations || [];
    if (master.some((b) => b.trim().toLowerCase() === clean.toLowerCase())) return;
    const updated: UniversitySettings = { ...settings, campusLocations: [...master, clean] };
    setSettings(updated);
    saveSettingsApi(updated).catch((err) => console.error('API Error:', err));
  };

  const removeCampusBuilding = (name: string) => {
    const master = settings.campusLocations || [];
    if (!master.some((b) => b.trim().toLowerCase() === name.trim().toLowerCase())) return;
    const updated: UniversitySettings = {
      ...settings,
      campusLocations: master.filter((b) => b.trim().toLowerCase() !== name.trim().toLowerCase()),
    };
    setSettings(updated);
    saveSettingsApi(updated).catch((err) => console.error('API Error:', err));
  };

  // Floor master list: a floor saved once stays in every dropdown (see campusFloors).
  const addCampusFloor = (name: string) => {
    const clean = name.trim();
    if (!clean) return;
    const master = settings.campusFloors || [];
    if (master.some((f) => f.trim().toLowerCase() === clean.toLowerCase())) return;
    const updated: UniversitySettings = { ...settings, campusFloors: [...master, clean] };
    setSettings(updated);
    saveSettingsApi(updated).catch((err) => console.error('API Error:', err));
  };

  const removeCampusFloor = (name: string) => {
    const master = settings.campusFloors || [];
    if (!master.some((f) => f.trim().toLowerCase() === name.trim().toLowerCase())) return;
    const updated: UniversitySettings = {
      ...settings,
      campusFloors: master.filter((f) => f.trim().toLowerCase() !== name.trim().toLowerCase()),
    };
    setSettings(updated);
    saveSettingsApi(updated).catch((err) => console.error('API Error:', err));
  };

  const currentNav = NAV_ITEMS.find((item) => item.id === activeRoute) || NAV_ITEMS[0];
  const offlineCount = screens.filter((s) => s.connectionStatus === 'Offline').length;
  const totalMediaCount = mediaAssets.length;

  if (needsPairing) return <TvPairingPage />;

  if (activeRoute === 'player') {
    return (
      <>
      {/* A paired display still has to be reachable: the code it shows is its own, so the app never
          needs reinstalling to cast again. Rendered before the player and left below the cast layer
          (z-70 against the layer's z-85), so a live lecture hides it without any coordination. */}
      {launchKioskMode && launchScreenId ? <DisplayCodeChip screenId={launchScreenId} /> : null}
      <TvPlayerPage
        screens={screens}
        playlists={playlists}
        mediaAssets={mediaAssets}
        campaigns={campaigns}
        groups={groups}
        initialScreenId={launchScreenId}
        initialKioskMode={launchKioskMode}
        initialCastMode={launchCastMode}
        showTvTicker={settings.showTvTicker !== false}
        onToggleTvTicker={(show) =>
          setSettings((prev) => ({ ...prev, showTvTicker: show }))
        }
        onAssignScreenPlaylist={(screenId, playlistId) => {
          setScreens((prev) =>
            prev.map((s) =>
              s.id === screenId ? { ...s, assignedPlaylistId: playlistId } : s
            )
          );
        }}
        onExit={() => {
          setLaunchKioskMode(false);
          setLaunchCastMode(false);
          if (typeof window !== 'undefined' && window.location.search) {
            window.history.replaceState({}, '', window.location.pathname);
          }
          setActiveRoute(allowedMenus[0] || 'dashboard');
        }}
      />
      </>
    );
  }

  if (!authUser) {
    return (
      <>
        <LoginPage
          onLoginSuccess={handleLoginSuccess}
          onOpenTvMode={() => setActiveRoute('player')}
          portalMode={portalRequested}
        />
        <ToastContainer
          toasts={toasts}
          onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
        />
      </>
    );
  }

  // The Faculty Portal window (?portal=1, which is what the Nexora desktop app opens, and any account
  // allowed only the Faculty Portal): their own timetable and the cast button, with no admin sidebar,
  // no console header and no console data behind it.
  if (portalMode) {
    return (
      <div className="min-h-screen flex flex-col bg-[#FAF8FC] text-[#1A1025]">
        <FacultyPortalHeader
          user={authUser}
          onLogout={() => {
            setPortalExited(false);
            handleLogout('You have signed out cleanly.');
          }}
          onOpenAdminConsole={
            allowedMenus.length > 1
              ? () => {
                  setPortalExited(true);
                  if (typeof window !== 'undefined' && window.location.search) {
                    window.history.replaceState({}, '', window.location.pathname);
                  }
                  setActiveRoute(allowedMenus.find((m) => m !== 'faculty') || 'dashboard');
                }
              : undefined
          }
        />
        <main className="flex-1 p-4 sm:p-6 max-w-[1180px] w-full mx-auto">
          <FacultyPortalPage pushToast={pushToast} />
        </main>
        <ToastContainer
          toasts={toasts}
          onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
        />
      </div>
    );
  }

  return (
    <div className="min-h-screen flex bg-[#FAF8FC] text-[#1A1025]">
      <Sidebar
        activeRoute={activeRoute}
        onNavigate={navigateGuarded}
        allowedMenus={allowedMenus}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
        offlineCount={offlineCount}
      />

      <div className="flex-1 min-w-0 flex flex-col">
        <Header
          pageTitle={currentNav.label}
          breadcrumbParent="Campus Signage"
          onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
          onNavigate={navigateGuarded}
          notifications={notifications}
          onMarkAllRead={() =>
            setNotifications((prev) => prev.map((n) => ({ ...n, unread: false })))
          }
          screens={screens}
          campaigns={campaigns}
          mediaAssets={mediaAssets}
          playlists={playlists}
          onOpenHelp={() => setHelpOpen(true)}
          currentUser={authUser}
          allowedMenus={allowedMenus}
          onLogout={() => handleLogout('You have signed out cleanly.')}
        />

        <main className="flex-1 p-4 sm:p-6 max-w-[1480px] w-full mx-auto">
          {activeRoute === 'dashboard' && allowedMenus.includes('dashboard') && (
            <DashboardPage
              screens={screens}
              campaigns={campaigns}
              playlists={playlists}
              mediaAssets={mediaAssets}
              totalMediaCount={totalMediaCount}
              activities={activities}
              onNavigate={navigateGuarded}
              onQuickAction={handleQuickAction}
            />
          )}

          {activeRoute === 'media' && allowedMenus.includes('media') && (
            <MediaLibraryPage
              mediaAssets={mediaAssets}
              playlists={playlists}
              currentUserName={authUser?.name}
              openUploadSignal={uploadMediaSignal}
              onAddMedia={handleAddMedia}
              onUpdateMedia={handleUpdateMedia}
              onDeleteMedia={handleDeleteMedia}
              onAddToPlaylist={handleAddToPlaylist}
            />
          )}

          {activeRoute === 'playlists' && allowedMenus.includes('playlists') && (
            <PlaylistsPage
              playlists={playlists}
              screens={screens}
              mediaAssets={mediaAssets}
              campaigns={campaigns}
              groups={groups}
              currentUserName={authUser?.name}
              openCreateSignal={createPlaylistSignal}
              onSavePlaylist={handleSavePlaylist}
              onDeletePlaylist={handleDeletePlaylist}
              onAssignScreens={handleAssignScreenToPlaylist}
              onSchedulePlaylist={handleSaveCampaign}
              onDeleteSchedule={handleDeleteCampaign}
            />
          )}

          {activeRoute === 'campaigns' && allowedMenus.includes('campaigns') && (
            <CampaignsPage
              campaigns={campaigns}
              playlists={playlists}
              screens={screens}
              groups={groups}
              currentUserName={authUser?.name}
              openWizardSignal={createCampaignSignal}
              onSaveCampaign={handleSaveCampaign}
              onUpdateStatus={handleUpdateCampaignStatus}
              onDeleteCampaign={handleDeleteCampaign}
            />
          )}

          {activeRoute === 'screens' && allowedMenus.includes('screens') && (
            <ScreenManagementPage
              screens={screens}
              playlists={playlists}
              mediaAssets={mediaAssets}
              campaigns={campaigns}
              groups={groups}
              openAddSignal={addScreenSignal}
              campusBuildings={campusBuildings}
              onAddBuilding={addCampusBuilding}
              onRemoveBuilding={removeCampusBuilding}
              campusFloors={campusFloors}
              onAddFloor={addCampusFloor}
              onRemoveFloor={removeCampusFloor}
              onAddScreen={handleAddScreen}
              onUpdateScreen={handleUpdateScreen}
              onToggleActiveScreen={handleToggleActiveScreen}
              onDeleteScreen={handleDeleteScreen}
              pushToast={pushToast}
              onRefreshScreens={refreshScreensLive}
              onLaunchPlayer={(screenId, mode) => {
                setLaunchScreenId(screenId);
                setLaunchKioskMode(mode === 'kiosk');
                setLaunchCastMode(mode === 'cast');
                setActiveRoute('player');
              }}
            />
          )}

          {activeRoute === 'groups' && allowedMenus.includes('groups') && (
            <ScreenGroupsPage
              groups={groups}
              screens={screens}
              playlists={playlists}
              campusBuildings={campusBuildings}
              onAddBuilding={addCampusBuilding}
              onSaveGroup={handleSaveGroup}
              onDeleteGroup={handleDeleteGroup}
            />
          )}

          {activeRoute === 'publishing' && allowedMenus.includes('publishing') && (
            <PublishingPage
              publishJobs={publishJobs}
              campaigns={campaigns}
              playlists={playlists}
              screens={screens}
              onTriggerPublish={handleTriggerPublish}
              onRetryJob={handleRetryPublishJob}
            />
          )}

          {activeRoute === 'monitoring' && allowedMenus.includes('monitoring') && (
            <MonitoringPage
              screens={screens}
              playlists={playlists}
              mediaAssets={mediaAssets}
              campusBuildings={campusBuildings}
              onSimulateReconnect={handleSimulateReconnect}
              pushToast={pushToast}
              onPollHeartbeats={async () => {
                await refreshScreensLive();
                pushToast('Refreshed live TV heartbeats from MySQL.', 'success');
              }}
            />
          )}

          {activeRoute === 'control' && allowedMenus.includes('control') && (
            <ControlCenterPage
              screens={screens}
              groups={groups}
              campusBuildings={campusBuildings}
              onAddBuilding={addCampusBuilding}
              onRefreshScreens={refreshScreensLive}
              pushToast={pushToast}
            />
          )}

          {activeRoute === 'notifications' && allowedMenus.includes('notifications') && <NotificationsPage pushToast={pushToast} />}

          {activeRoute === 'reports' && allowedMenus.includes('reports') && (
            <ReportsPage
              campaigns={campaigns}
              screens={screens}
              mediaAssets={mediaAssets}
              publishJobs={publishJobs}
              onExportToast={(msg) => pushToast(msg, 'success')}
            />
          )}

          {activeRoute === 'users' && allowedMenus.includes('users') && (
            <UserManagementPage
              users={users}
              currentUserId={authUser.id}
              onSaveUser={handleSaveUser}
              onToggleUserStatus={handleToggleUserStatus}
              onDeleteUser={handleDeleteUser}
              onAvatarSaved={handleAvatarSaved}
            />
          )}

          {activeRoute === 'settings' && allowedMenus.includes('settings') && (
            <SettingsPage
              settings={settings}
              onSaveSettings={handleSaveSettings}
            />
          )}

          {activeRoute === 'smartcast' && allowedMenus.includes('smartcast') && (
            <SmartCastPage pushToast={pushToast} />
          )}

          {activeRoute === 'faculty' && allowedMenus.includes('faculty') && (
            <FacultyPortalPage pushToast={pushToast} />
          )}
        </main>
      </div>

      {/* Help Modal */}
      <Modal
        isOpen={helpOpen}
        onClose={() => setHelpOpen(false)}
        title="NEXORA Signage — Getting Started"
        subtitle="Production CMS — all data is stored on the NEXORA server"
        size="md"
      >
        <div className="space-y-4 text-xs text-[#645573] leading-relaxed">
          <p>
            <strong className="text-[#290044]">Live server data:</strong> Media uploads, playlists, campaigns, schedules, pairing codes and publishing all persist to the NEXORA API (MySQL + the dynamic uploads folder). Empty lists mean nothing has been created yet — add content and it appears on the paired TVs.
          </p>
          <div className="p-3.5 rounded-xl bg-[#FAF8FC] border border-[#E8E2EE] space-y-1.5">
            <p className="font-semibold text-[#290044]">First steps:</p>
            <ul className="list-disc pl-4 space-y-1">
              <li>Upload posters and videos under <strong>Media Library</strong>, then build <strong>Playlists</strong></li>
              <li>Register TVs under <strong>Screen Management</strong> with a pairing code (the Screen ID is suggested serially and can be typed in by hand)</li>
              <li>Set your university name, campus locations and playback defaults under <strong>Settings</strong></li>
            </ul>
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setHelpOpen(false)}
              className="px-4 py-2 rounded-lg bg-[#500071] text-white font-semibold hover:bg-[#8A2A78]"
            >
              Got it
            </button>
          </div>
        </div>
      </Modal>

      <ToastContainer
        toasts={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
      />
    </div>
  );
}
