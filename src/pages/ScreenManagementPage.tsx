import React, { useCallback, useEffect, useState } from 'react';
import {
  Cast,
  Check,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  Film,
  Image as ImageIcon,
  ListVideo,
  MapPin,
  Monitor,
  Play,
  Plus,
  Power,
  QrCode,
  RefreshCw,
  Search,
  Trash2,
  Tv,
} from 'lucide-react';
import { Campaign, MediaAsset, Playlist, ScreenDevice, ScreenGroup } from '../types/signage';
import { StatusBadge } from '../components/ui/StatusBadge';
import { Modal } from '../components/ui/Modal';
import { MediaThumbnail, formatDuration } from '../components/ui/MediaThumbnail';
import { resolveActiveCampaignForScreen } from '../utils/campaignSchedule';
import {
  adoptPairingApi,
  getClassroomOptions,
  getPendingPairings,
  ClassroomOption,
  PendingPairing,
} from '../api/signageApi';
import { BASE_FLOORS } from '../data/floors';
import { sortClassrooms } from '../utils/classroomOrder';

interface ScreenManagementPageProps {
  screens: ScreenDevice[];
  playlists: Playlist[];
  mediaAssets: MediaAsset[];
  campaigns?: Campaign[];
  groups?: ScreenGroup[];
  openAddSignal: number;
  /** Master building list (saved locations + everything screens use). */
  campusBuildings?: string[];
  /** Save a building name in the master location list so it stays in every dropdown. */
  onAddBuilding?: (name: string) => void;
  /** Remove an unused location from the master list. */
  onRemoveBuilding?: (name: string) => void;
  /** Master floor list (standard floors + saved floors + everything screens use). */
  campusFloors?: string[];
  /** Save a floor name in the master list so it stays in every dropdown. */
  onAddFloor?: (name: string) => void;
  /** Remove an added floor from the master list (standard floors cannot be removed). */
  onRemoveFloor?: (name: string) => void;
  onAddScreen: (screen: ScreenDevice) => void;
  onUpdateScreen: (screen: ScreenDevice) => void;
  onToggleActiveScreen: (id: string) => void;
  onDeleteScreen?: (id: string) => void;
  onLaunchPlayer?: (screenId: string, mode: 'kiosk' | 'cast') => void;
  /** Toast helper from App — used by the live pairing modal. */
  pushToast?: (text: string, tone?: 'info' | 'success' | 'error') => void;
  /** Reload screens from the server right after a TV is adopted. */
  onRefreshScreens?: () => Promise<void> | void;
}

export const ScreenManagementPage: React.FC<ScreenManagementPageProps> = ({
  screens,
  playlists,
  mediaAssets,
  campaigns = [],
  groups = [],
  openAddSignal,
  campusBuildings = [],
  onAddBuilding,
  onRemoveBuilding,
  campusFloors = [],
  onAddFloor,
  onRemoveFloor,
  onAddScreen,
  onUpdateScreen,
  onToggleActiveScreen,
  onDeleteScreen,
  onLaunchPlayer,
  pushToast,
  onRefreshScreens,
}) => {
  const [search, setSearch] = useState('');
  const [buildingFilter, setBuildingFilter] = useState('All');
  const [floorFilter, setFloorFilter] = useState('All');
  const [statusFilter, setStatusFilter] = useState<'All' | 'Online' | 'Offline'>('All');

  // Modals
  const [addOpen, setAddOpen] = useState(false);
  const [pairingOpen, setPairingOpen] = useState(false);
  // Live pairing requests from TVs — codes the server issued, polled while the modal is open.
  const [pendingPairings, setPendingPairings] = useState<PendingPairing[]>([]);
  const [pairingError, setPairingError] = useState('');
  const [adoptBusy, setAdoptBusy] = useState(false);
  const [adoptForm, setAdoptForm] = useState<Record<string, { name: string; building: string; floor: string }>>({});
  const [locationsOpen, setLocationsOpen] = useState(false);
  const [newLocation, setNewLocation] = useState('');
  const [locationError, setLocationError] = useState('');
  const [newFloor, setNewFloor] = useState('');
  const [floorError, setFloorError] = useState('');

  const [detailScreen, setDetailScreen] = useState<ScreenDevice | null>(null);
  const [connectScreen, setConnectScreen] = useState<ScreenDevice | null>(null);
  const [copiedKey, setCopiedKey] = useState<string>('');
  const [editScreen, setEditScreen] = useState<ScreenDevice | null>(null);
  const [confirmDeleteScreen, setConfirmDeleteScreen] = useState<ScreenDevice | null>(null);
  const [assignTarget, setAssignTarget] = useState<ScreenDevice | null>(null);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string>('');
  const [playlistPreview, setPlaylistPreview] = useState<{
    playlist: Playlist;
    activeMediaId: string;
  } | null>(null);

  // Add / Edit Form fields
  const [formId, setFormId] = useState('');
  const [formName, setFormName] = useState('');
  const [formBuilding, setFormBuilding] = useState('');
  const [formFloor, setFormFloor] = useState('');
  const [formLocation, setFormLocation] = useState('');
  const [formDeviceType, setFormDeviceType] = useState('');
  const [formPlaylistId, setFormPlaylistId] = useState(playlists[0]?.id || '');
  const [formError, setFormError] = useState('');
  // Classroom numbers come from Smart Cast's own classroom list, so a room typed here and a room typed
  // on the Classrooms tab are the same room. "__new__" is the "type a new number" choice.
  const [classrooms, setClassrooms] = useState<ClassroomOption[]>([]);
  const [formClassroom, setFormClassroom] = useState('');
  const [newClassroom, setNewClassroom] = useState('');

  useEffect(() => {
    if (openAddSignal > 0) {
      openAddModal();
    }
  }, [openAddSignal]);

  // While the pairing modal is open, poll the server for TVs waiting to be adopted.
  const refreshPendingPairings = useCallback(async () => {
    try {
      setPendingPairings(await getPendingPairings());
      setPairingError('');
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : 'Cannot reach the server.');
    }
  }, []);

  useEffect(() => {
    if (!pairingOpen) return;
    refreshPendingPairings();
    const t = window.setInterval(refreshPendingPairings, 4000);
    return () => window.clearInterval(t);
  }, [pairingOpen, refreshPendingPairings]);

  // Master location list first, plus anything a screen currently uses.
  const buildings = [
    'All',
    ...Array.from(new Set([...campusBuildings, ...screens.map((s) => s.building)]))
      .filter((b) => b && b !== 'Unassigned building')
      .sort((a, b) => a.localeCompare(b)),
  ];
  // Master floor list (standard + saved + in use) first, then "All" for the filter.
  const floors = [
    'All',
    ...Array.from(new Set([...campusFloors, ...screens.map((s) => s.floor)]))
      .filter((f) => f)
      .sort((a, b) => a.localeCompare(b)),
  ];

  const filteredScreens = screens.filter((s) => {
    const q = search.trim().toLowerCase();
    const matchesSearch =
      !q ||
      s.id.toLowerCase().includes(q) ||
      s.name.toLowerCase().includes(q) ||
      s.location.toLowerCase().includes(q) ||
      // Typing a classroom number lists that room's displays — how an admin checks a group.
      (s.classroom || '').toLowerCase().includes(q);
    const matchesBuilding = buildingFilter === 'All' || s.building === buildingFilter;
    const matchesFloor = floorFilter === 'All' || s.floor === floorFilter;
    const matchesStatus = statusFilter === 'All' || s.connectionStatus === statusFilter;
    return matchesSearch && matchesBuilding && matchesFloor && matchesStatus;
  });

  const getPlaylist = (id: string | null): Playlist | undefined =>
    playlists.find((p) => p.id === id);

  const getPlaylistMedia = (playlist: Playlist | undefined): MediaAsset[] => {
    if (!playlist) return [];
    return playlist.items
      .slice()
      .sort((a, b) => a.order - b.order)
      .map((item) => mediaAssets.find((m) => m.id === item.mediaId))
      .filter((m): m is MediaAsset => Boolean(m));
  };

  const renderMiniMediaFeed = (
    playlist: Playlist | undefined,
    maxVisible = 4,
    interactive = true
  ) => {
    if (!playlist) return null;
    const slides = getPlaylistMedia(playlist);
    if (slides.length === 0) {
      return (
        <p className="mt-1 text-[11px] text-[#6E607D]">Empty playlist (0 slides)</p>
      );
    }

    const visibleSlides = slides.slice(0, maxVisible);
    const remainingCount = slides.length - visibleSlides.length;
    const imageCount = slides.filter((s) => s.type === 'Image').length;
    const videoCount = slides.filter((s) => s.type === 'Video').length;

    return (
      <div className="mt-1.5 space-y-1">
        <div className="flex items-center gap-1.5">
          {visibleSlides.map((asset) => {
            const thumb = (
              <div className="relative w-12 h-7 rounded overflow-hidden border border-[#E8E2EE] bg-[#290044]/10 shrink-0">
                <MediaThumbnail
                  src={asset.thumbnailUrl}
                  alt={asset.title}
                  type={asset.type}
                  durationSeconds={asset.durationSeconds}
                  accentTone={asset.accentTone}
                  className="w-full h-full !rounded-none !border-0"
                  showDuration={false}
                />
                {asset.type === 'Video' && (
                  <span
                    aria-hidden="true"
                    className="absolute bottom-0.5 right-0.5 w-3.5 h-3.5 rounded bg-black/75 text-white flex items-center justify-center"
                  >
                    <Play className="w-2 h-2 fill-current" />
                  </span>
                )}
              </div>
            );

            if (!interactive) {
              return (
                <div key={asset.id} title={`${asset.title} (${asset.type})`}>
                  {thumb}
                </div>
              );
            }

            return (
              <button
                key={asset.id}
                type="button"
                onClick={() =>
                  setPlaylistPreview({ playlist, activeMediaId: asset.id })
                }
                title={`Preview ${asset.title} (${asset.type})`}
                aria-label={`Preview ${asset.title}`}
                className="group/thumb rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8A2A78] hover:ring-2 hover:ring-[#8A2A78]/60 transition-all"
              >
                {thumb}
              </button>
            );
          })}

          {remainingCount > 0 && (
            <button
              type="button"
              onClick={() =>
                interactive &&
                setPlaylistPreview({
                  playlist,
                  activeMediaId: slides[maxVisible].id,
                })
              }
              title={`View all ${slides.length} slides in ${playlist.name}`}
              className="h-7 px-1.5 rounded border border-[#E8E2EE] bg-[#FAF8FC] text-[10px] font-mono font-semibold text-[#500071] hover:bg-[#EEE3B0]/50 transition-colors tabular-nums"
            >
              +{remainingCount}
            </button>
          )}
        </div>
        <p className="text-[11px] text-[#645573] tabular-nums">
          {imageCount > 0 ? `${imageCount} img` : ''}
          {imageCount > 0 && videoCount > 0 ? ' · ' : ''}
          {videoCount > 0 ? `${videoCount} vid` : ''}
        </p>
      </div>
    );
  };

  // The classroom dropdown reads the same list Smart Cast uses; if the server is unreachable the field
  // still offers "type a new classroom number", so a screen can always be registered.
  const loadClassrooms = useCallback(async () => {
    try {
      setClassrooms(sortClassrooms(await getClassroomOptions()));
    } catch {
      setClassrooms([]);
    }
  }, []);

  const openAddModal = () => {
    // Suggest the next serial from the trailing number of existing screen IDs.
    // The field stays editable, so a different ID can always be typed in by hand.
    const maxId = screens.reduce((max, s) => {
      const match = s.id.match(/(\d+)\s*$/);
      return match ? Math.max(max, parseInt(match[1], 10)) : max;
    }, 0);
    const nextNum = String(maxId + 1).padStart(3, '0');
    setFormId(`DYPIU-TV-${nextNum}`);
    setFormName('');
    setFormBuilding(screens[0]?.building || campusBuildings[0] || '');
    setFormFloor(floors.find((f) => f !== 'All') || '');
    setFormLocation('');
    setFormDeviceType('');
    setFormPlaylistId(playlists[0]?.id || '');
    setFormClassroom('');
    setNewClassroom('');
    setFormError('');
    loadClassrooms();
    setAddOpen(true);
  };

  const openEditModal = (scr: ScreenDevice) => {
    setEditScreen(scr);
    setFormId(scr.id);
    setFormName(scr.name);
    setFormBuilding(scr.building);
    setFormFloor(scr.floor);
    setFormLocation(scr.location);
    setFormDeviceType(scr.deviceType);
    setFormPlaylistId(scr.assignedPlaylistId || '');
    setFormClassroom(scr.classroom || '');
    setNewClassroom('');
    setFormError('');
    loadClassrooms();
  };

  // What the two classroom controls add up to: an existing number, a freshly typed one, or "" for
  // "not grouped" (which takes the display out of any classroom it was filed under).
  const chosenClassroom = () => (formClassroom === '__new__' ? newClassroom.trim() : formClassroom.trim());

  const classroomProblem = () =>
    formClassroom === '__new__' && !newClassroom.trim()
      ? 'Type the classroom number (for example A612), or pick an existing one.'
      : '';

  // How many displays the room would hold after this save (this one included), so the hint under the
  // dropdown can say what the cast will do: reach one screen, or reach the whole group.
  const classroomSize = () => {
    const name = chosenClassroom();
    if (!name) return 0;
    const known = classrooms.find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (!known) return 1; // a number typed for the first time: this screen would be the room's first display
    const alreadyHere = (editScreen?.classroom || '').toLowerCase() === known.name.toLowerCase();
    return known.screenCount + (alreadyHere ? 0 : 1);
  };

  const handleCreateScreen = (e: React.FormEvent) => {
    e.preventDefault();
    if (!formId.trim() || !formName.trim() || !formBuilding.trim()) {
      setFormError('Screen ID, Screen Name, and Building are required.');
      return;
    }
    if (classroomProblem()) {
      setFormError(classroomProblem());
      return;
    }
    const created: ScreenDevice = {
      id: formId.trim().toUpperCase(),
      name: formName.trim(),
      building: formBuilding.trim(),
      floor: formFloor,
      location: formLocation.trim() || `${formBuilding} ${formFloor}`,
      deviceType: formDeviceType.trim() || 'Not reported',
      // Everything below is reported by the TV itself once it first checks in
      // with the server — nothing is invented here.
      resolution: 'Not reported',
      osVersion: 'Not reported',
      playerAppVersion: '',
      connectionStatus: 'Offline',
      lastSeen: 'Never',
      lastHeartbeat: 'Never',
      assignedPlaylistId: formPlaylistId || null,
      currentMediaId: null,
      ipAddress: '',
      storageUsedPct: 0,
      playbackError: null,
      isActive: true,
      // Chosen here, filed by the server: the screen row is created first, then it joins that
      // classroom's group, so a cast to the number reaches it along with its roommates.
      classroom: chosenClassroom() || null,
    };
    onAddScreen(created);
    onAddBuilding?.(formBuilding.trim());
    setAddOpen(false);
  };

  const handleSaveEdit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editScreen || !formName.trim()) {
      setFormError('Screen Name is required.');
      return;
    }
    if (classroomProblem()) {
      setFormError(classroomProblem());
      return;
    }
    onUpdateScreen({
      ...editScreen,
      name: formName.trim(),
      building: formBuilding,
      floor: formFloor,
      location: formLocation.trim(),
      deviceType: formDeviceType,
      assignedPlaylistId: formPlaylistId || null,
      classroom: chosenClassroom() || null,
    });
    onAddBuilding?.(formBuilding.trim());
    setEditScreen(null);
  };

  const toast = (text: string, tone?: 'info' | 'success' | 'error') => pushToast?.(text, tone);
  const buildingOptions = buildings.filter((b) => b !== 'All');

  // Real pairing: the TV already asked the server for this code. Claiming it calls
  // /screens/pair-verify, which creates the screen row server-side and links the TV to it.
  const adoptPendingTv = async (p: PendingPairing) => {
    const f = adoptForm[p.code] || { name: '', building: buildingOptions[0] || '', floor: '' };
    if (!f.name.trim()) {
      toast('Give the screen a name first.', 'error');
      return;
    }
    if (!f.building.trim()) {
      toast('Choose or type a building for this screen.', 'error');
      return;
    }
    setAdoptBusy(true);
    try {
      const res = await adoptPairingApi(p.code, {
        screenName: f.name.trim(),
        building: f.building.trim(),
        floor: f.floor,
        location: '',
      });
      toast(`${f.name.trim()} adopted as ${res.screenId}. The TV will connect within a few seconds.`, 'success');
      onAddBuilding?.(f.building.trim());
      await refreshPendingPairings();
      await onRefreshScreens?.();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not adopt this TV.', 'error');
    } finally {
      setAdoptBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="type-section-title text-[#290044]">
            Campus screen fleet
          </h2>
          <p className="type-support text-[#645573]">
            Register Smart TVs, assign playlists, inspect device health, and pair new Android TV players.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <a
            href="/CampusCast-TV.apk"
            download="CampusCast-TV.apk"
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-[#EEE3B0] text-[#290044] type-button hover:bg-[#e5d692] transition-colors whitespace-nowrap"
          >
            <Download className="w-4 h-4" />
            Download TV APK
          </a>
          <button
            type="button"
            onClick={() => setPairingOpen(true)}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg border border-[#500071] text-[#500071] bg-white type-button hover:bg-[#FAF8FC] transition-colors whitespace-nowrap"
          >
            <QrCode className="w-4 h-4" />
            Pair a TV
          </button>
          <button
            type="button"
            onClick={() => {
              setNewLocation('');
              setLocationError('');
              setLocationsOpen(true);
            }}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg border border-[#500071] text-[#500071] bg-white type-button hover:bg-[#FAF8FC] transition-colors whitespace-nowrap"
          >
            <MapPin className="w-4 h-4" />
            Manage locations
          </button>
          <button
            type="button"
            onClick={openAddModal}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-[#500071] text-white type-button hover:bg-[#8A2A78] transition-colors whitespace-nowrap"
          >
            <Plus className="w-4 h-4" />
            Register screen
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white border border-[#E8E2EE] rounded-xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search className="w-4 h-4 text-[#6E607D] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search Screen ID, name, or location..."
            className="w-full pl-9 pr-3 py-2 text-xs bg-[#FAF8FC] border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78] focus:bg-white"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <select
            value={buildingFilter}
            onChange={(e) => setBuildingFilter(e.target.value)}
            aria-label="Filter by building"
            className="px-3 py-2 bg-[#FAF8FC] border border-[#E8E2EE] rounded-lg text-[#290044] focus:outline-none focus:border-[#8A2A78]"
          >
            {buildings.map((b) => (
              <option key={b} value={b}>
                {b === 'All' ? 'All Buildings' : b}
              </option>
            ))}
          </select>

          <select
            value={floorFilter}
            onChange={(e) => setFloorFilter(e.target.value)}
            aria-label="Filter by floor"
            className="px-3 py-2 bg-[#FAF8FC] border border-[#E8E2EE] rounded-lg text-[#290044] focus:outline-none focus:border-[#8A2A78]"
          >
            {floors.map((f) => (
              <option key={f} value={f}>
                {f === 'All' ? 'All Floors' : f}
              </option>
            ))}
          </select>

          <div className="flex items-center p-1 bg-[#FAF8FC] border border-[#E8E2EE] rounded-lg">
            {(['All', 'Online', 'Offline'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`px-3 py-1 rounded-md font-medium transition-colors ${
                  statusFilter === st
                    ? 'bg-[#500071] text-white'
                    : 'text-[#645573] hover:text-[#290044]'
                }`}
              >
                {st}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Screens Table */}
      <div className="bg-white border border-[#E8E2EE] rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#E8E2EE] bg-[#FAF8FC] text-[11px] font-semibold text-[#645573] whitespace-nowrap">
                <th className="py-3 px-4">Screen ID</th>
                <th className="py-3 px-4 min-w-[230px]">Screen Name</th>
                <th className="py-3 px-4">Building &amp; Floor</th>
                <th className="py-3 px-4">Classroom</th>
                <th className="py-3 px-4">Device Type</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Last Seen</th>
                <th className="py-3 px-4">Assigned Playlist</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#F1ECF6] text-xs">
              {filteredScreens.map((scr) => (
                <tr
                  key={scr.id}
                  className={`hover:bg-[#FAF8FC] transition-colors ${
                    !scr.isActive ? 'opacity-55' : ''
                  }`}
                >
                  <td className="py-3 px-4 font-mono font-semibold text-[#500071] whitespace-nowrap">
                    {scr.id}
                  </td>
                  <td className="py-3 px-4 min-w-[230px]">
                    <p className="font-semibold text-[#290044] whitespace-nowrap">
                      {scr.name}
                    </p>
                    <p className="text-[11px] text-[#645573] whitespace-nowrap">
                      {scr.location}
                    </p>
                  </td>
                  <td className="py-3 px-4 text-[#290044] whitespace-nowrap">
                    {scr.building} · <span className="text-[#645573]">{scr.floor}</span>
                  </td>
                  {/* The classroom number is the cast target: faculty pick this number and every display
                      filed under it takes the lesson. Same chip the Smart Cast device list uses. */}
                  <td className="py-3 px-4 whitespace-nowrap">
                    {scr.classroom ? (
                      <span className="inline-flex items-center px-2 py-0.5 rounded font-mono text-[10px] font-semibold bg-[#F0E6F5] text-[#500071] whitespace-nowrap">
                        {scr.classroom}
                      </span>
                    ) : (
                      <span className="text-[11px] text-[#6E607D]">not grouped</span>
                    )}
                  </td>
                  <td className="py-3 px-4 text-[#645573] whitespace-nowrap">
                    {scr.deviceType}
                  </td>
                  <td className="py-3 px-4 whitespace-nowrap">
                    {/* A display that has never reported in is not an offline television — the row was typed
                        in and its TV has not been paired with this server yet, and "Offline · Never" read
                        as a fault on a screen nobody could find. Standby still wins: an admin switched that
                        one off on purpose. */}
                    <StatusBadge
                      status={!scr.isActive ? 'Standby' : scr.hasConnected === false ? 'Not connected yet' : scr.connectionStatus}
                    />
                  </td>
                  <td className="py-3 px-4 font-mono tabular-nums text-[#645573] whitespace-nowrap">
                    {scr.isActive && scr.hasConnected === false ? 'Waiting to pair' : scr.lastSeen}
                  </td>
                  <td className="py-3 px-4">
                    {(() => {
                      const liveCampaign = resolveActiveCampaignForScreen(scr.id, campaigns, groups);
                      const scheduledCampaign =
                        liveCampaign ||
                        campaigns.find(
                          (c) =>
                            (c.status === 'Active' || c.status === 'Scheduled') &&
                            (c.targetScreenIds.includes(scr.id) ||
                              (c.targetGroupIds || []).some((gid) =>
                                groups.find((g) => g.id === gid)?.screenIds.includes(scr.id)
                              ))
                        ) ||
                        null;
                      const assignedPlaylist = getPlaylist(
                        liveCampaign?.playlistId || scr.assignedPlaylistId
                      );
                      if (!assignedPlaylist && !scheduledCampaign) {
                        return <span className="text-[#6E607D]">Unassigned</span>;
                      }
                      return (
                        <div className="min-w-[190px] space-y-1">
                          {assignedPlaylist && (
                            <p className="text-[#500071] font-medium leading-snug">
                              {assignedPlaylist.name}
                            </p>
                          )}
                          {scheduledCampaign && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#EEE3B0]/65 text-[#500071] text-[10px] font-semibold whitespace-nowrap">
                              <QrCode className="w-3 h-3" />
                              {liveCampaign ? 'Live' : `${scheduledCampaign.startTime}–${scheduledCampaign.endTime}`} · {scheduledCampaign.name}
                              {scheduledCampaign.qrUrl?.trim() ? ' (QR)' : ''}
                            </span>
                          )}
                          {assignedPlaylist && renderMiniMediaFeed(assignedPlaylist, 4, true)}
                        </div>
                      );
                    })()}
                  </td>
                  <td className="py-3 px-4 text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setCopiedKey('');
                          setConnectScreen(scr);
                        }}
                        title="TV Kiosk & Cast Connect"
                        className="p-1.5 rounded-md text-[#500071] hover:bg-[#EEE3B0]/50 cursor-pointer"
                      >
                        <Tv className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setDetailScreen(scr)}
                        title="View Details"
                        className="p-1.5 rounded-md text-[#500071] hover:bg-[#EEE3B0]/40"
                      >
                        <Eye className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => openEditModal(scr)}
                        title="Edit Screen"
                        className="p-1.5 rounded-md text-[#500071] hover:bg-[#EEE3B0]/40"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setAssignTarget(scr);
                          setSelectedPlaylistId(scr.assignedPlaylistId || playlists[0]?.id || '');
                        }}
                        title="Assign Playlist"
                        className="p-1.5 rounded-md text-[#8A2A78] hover:bg-[#EEE3B0]/40"
                      >
                        <ListVideo className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onToggleActiveScreen(scr.id)}
                        title={scr.isActive ? 'Deactivate Screen' : 'Reactivate Screen'}
                        className={`p-1.5 rounded-md ${
                          scr.isActive
                            ? 'text-rose-600 hover:bg-rose-50'
                            : 'text-emerald-700 hover:bg-emerald-50'
                        }`}
                      >
                        <Power className="w-3.5 h-3.5" />
                      </button>
                      {onDeleteScreen && (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteScreen(scr)}
                          title="Delete Screen"
                          className="p-1.5 rounded-md text-[#645573] hover:text-rose-700 hover:bg-rose-50 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Add / Edit Screen Modal */}
      <Modal
        isOpen={addOpen || Boolean(editScreen)}
        onClose={() => {
          setAddOpen(false);
          setEditScreen(null);
        }}
        title={editScreen ? `Edit Screen · ${editScreen.id}` : 'Add Campus Screen'}
        subtitle="Configure physical location and initial playback assignment"
        size="md"
      >
        <form onSubmit={editScreen ? handleSaveEdit : handleCreateScreen} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-[#290044] mb-1">
                Screen ID *
              </label>
              <input
                type="text"
                value={formId}
                disabled={Boolean(editScreen)}
                onChange={(e) => setFormId(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono border border-[#E8E2EE] rounded-lg disabled:bg-[#FAF8FC] focus:outline-none focus:border-[#8A2A78]"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-[#290044] mb-1">
                Screen Name *
              </label>
              <input
                type="text"
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                placeholder="e.g., Main Entrance"
                className="w-full px-3 py-2 text-xs border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78]"
              />
            </div>
          </div>

          {/* The classroom number is what groups displays and what faculty cast to, so it sits right
              under the name — first thing in the dialog, never below the fold. */}
          <div className="rounded-lg border border-[#D9C2E0] bg-[#FBF7FC] p-3">
            <label className="block text-xs font-semibold text-[#290044] mb-1">
              Classroom{' '}
              <span className="font-normal text-[#645573]">— the number faculty cast to</span>
            </label>
            <select
              value={formClassroom}
              onChange={(e) => {
                setFormClassroom(e.target.value);
                if (e.target.value !== '__new__') setNewClassroom('');
                setFormError('');
              }}
              className="w-full px-3 py-2 text-xs border border-[#E8E2EE] rounded-lg bg-white focus:outline-none focus:border-[#8A2A78]"
            >
              <option value="">— Not grouped (corridor / reception display) —</option>
              {editScreen?.classroom &&
                !classrooms.some((c) => c.name.toLowerCase() === editScreen.classroom?.toLowerCase()) && (
                  <option value={editScreen.classroom}>{editScreen.classroom}</option>
                )}
              {classrooms.map((c) => (
                <option key={c.id} value={c.name}>
                  {c.name} · {c.screenCount === 1 ? '1 screen' : `${c.screenCount} screens`}
                </option>
              ))}
              <option value="__new__">+ Type a new classroom number…</option>
            </select>
            {formClassroom === '__new__' ? (
              <input
                autoFocus
                type="text"
                value={newClassroom}
                onChange={(e) => {
                  setNewClassroom(e.target.value);
                  setFormError('');
                }}
                placeholder="Classroom number, e.g. A612"
                className="mt-2 w-full px-3 py-2 text-xs font-mono border border-[#8A2A78] rounded-lg focus:outline-none focus:border-[#8A2A78]"
              />
            ) : null}
            <p className="mt-1 text-[10px] text-[#645573]">
              {classroomSize() === 0
                ? 'Not grouped displays are still cast to one by one; only a classroom number casts to a group.'
                : classroomSize() === 1
                  ? `Only display in ${chosenClassroom()}, so a cast to ${chosenClassroom()} reaches this screen alone.`
                  : `${chosenClassroom()} holds ${classroomSize()} displays — this one joins them, and a cast to ${chosenClassroom()} reaches all of them.`}
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-[#290044] mb-1">Building</label>
              <select
                value={formBuilding}
                onChange={(e) => setFormBuilding(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-[#E8E2EE] rounded-lg bg-white focus:outline-none focus:border-[#8A2A78]"
              >
                {!formBuilding && <option value="">Choose a building…</option>}
                {Array.from(
                  new Set([...buildings.filter((b) => b !== 'All'), formBuilding].filter(Boolean))
                ).map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[10px] text-[#645573]">
                New building? Add it once under “Manage campus locations” and it appears here.
              </p>
            </div>
            <div>
              <label className="block text-xs font-semibold text-[#290044] mb-1">Floor</label>
              <select
                value={formFloor}
                onChange={(e) => setFormFloor(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-[#E8E2EE] rounded-lg bg-white focus:outline-none focus:border-[#8A2A78]"
              >
                <option value="">Choose a floor…</option>
                {Array.from(new Set([...floors, formFloor].filter((f) => f && f !== 'All'))).map(
                  (f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  )
                )}
              </select>
              <p className="mt-1 text-[10px] text-[#645573]">
                Need another floor? Add it under “Manage campus locations” and it appears here.
              </p>
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-[#290044] mb-1">
              Specific Location
            </label>
            <input
              type="text"
              value={formLocation}
              onChange={(e) => setFormLocation(e.target.value)}
              placeholder="e.g., North Atrium Reception Desk"
              className="w-full px-3 py-2 text-xs border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78]"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-[#290044] mb-1">
                Device Hardware
              </label>
              <input
                type="text"
                value={formDeviceType}
                onChange={(e) => setFormDeviceType(e.target.value)}
                placeholder='e.g., LG webOS 55" Commercial'
                className="w-full px-3 py-2 text-xs border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78]"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-[#290044] mb-1">
                Assigned Playlist
              </label>
              <select
                value={formPlaylistId}
                onChange={(e) => setFormPlaylistId(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78]"
              >
                <option value="">Unassigned</option>
                {playlists.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {formPlaylistId && (
            <div className="p-3 rounded-lg bg-[#FAF8FC] border border-[#E8E2EE]">
              <p className="text-[11px] font-semibold text-[#290044]">
                Playlist Media Preview
              </p>
              {renderMiniMediaFeed(getPlaylist(formPlaylistId), 6, false)}
            </div>
          )}

          {formError && <p className="text-xs font-medium text-rose-700">{formError}</p>}

          <div className="flex justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={() => {
                setAddOpen(false);
                setEditScreen(null);
              }}
              className="px-4 py-2 rounded-lg border border-[#E8E2EE] text-xs font-semibold text-[#290044]"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-5 py-2 rounded-lg bg-[#500071] text-white text-xs font-semibold hover:bg-[#8A2A78]"
            >
              {editScreen ? 'Save Changes' : 'Register Screen'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Pair a TV Modal — live pairing requests from the server */}
      <Modal
        isOpen={pairingOpen}
        onClose={() => setPairingOpen(false)}
        title="Pair Android TV Signage Player"
        subtitle="The TV asks the server for a pairing code and shows it on screen — adopt that request below."
        size="md"
      >
        <div className="space-y-3 py-1">
          {pairingError && (
            <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800">
              {pairingError}
            </div>
          )}

          {pendingPairings.length === 0 ? (
            <div className="p-6 rounded-xl bg-[#FAF8FC] border border-[#E8E2EE] text-center space-y-3">
              <p className="text-sm font-semibold text-[#290044]">No TV is requesting a pairing right now</p>
              <p className="text-xs text-[#645573] leading-relaxed">
                Open CampusCast Player on the campus Android TV — it asks the server for a pairing code and shows
                it on screen. The request appears here within a few seconds and expires after 10 minutes. To
                register a display without a TV in front of you, use “Add Screen” and type the Screen ID manually.
              </p>
              <button
                type="button"
                onClick={refreshPendingPairings}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#E8E2EE] text-xs font-semibold text-[#290044] hover:bg-white"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Check again
              </button>
            </div>
          ) : (
            pendingPairings.map((p) => {
              const f = adoptForm[p.code] || { name: '', building: buildingOptions[0] || '', floor: '' };
              const set = (patch: Partial<typeof f>) =>
                setAdoptForm((cur) => ({ ...cur, [p.code]: { ...f, ...patch } }));
              return (
                <div key={p.code} className="p-3 rounded-xl border border-amber-200 bg-[#FFFBEB] space-y-2">
                  <p className="text-xs text-[#645573]">
                    Pairing code <span className="font-mono font-bold text-[#290044]">{p.code}</span> from{' '}
                    <span className="font-mono">{p.ipAddress || 'unknown IP'}</span> · {p.secondsLeft}s left
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      value={f.name}
                      onChange={(e) => set({ name: e.target.value })}
                      placeholder="Screen name (e.g. Hallway TV 2)"
                      className="flex-1 min-w-40 px-3 py-2 text-xs bg-white border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78]"
                    />
                    <select
                      value={f.building}
                      onChange={(e) => set({ building: e.target.value })}
                      className="w-40 px-3 py-2 text-xs bg-white border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78]"
                    >
                      {Array.from(
                        new Set([...buildingOptions, f.building].filter(Boolean))
                      ).map((b) => (
                        <option key={b} value={b}>
                          {b}
                        </option>
                      ))}
                    </select>
                    <input
                      value={f.floor}
                      onChange={(e) => set({ floor: e.target.value })}
                      placeholder="Floor (leave empty if not sure)"
                      className="w-44 px-3 py-2 text-xs bg-white border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78]"
                    />
                    <button
                      type="button"
                      disabled={adoptBusy}
                      onClick={() => adoptPendingTv(p)}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#500071] text-white text-xs font-semibold hover:bg-[#8A2A78] disabled:opacity-60"
                    >
                      <Tv className="w-3.5 h-3.5" />
                      Adopt TV
                    </button>
                  </div>
                </div>
              );
            })
          )}

          <p className="text-[11px] text-[#8A7D96]">
            This list refreshes automatically every few seconds while the window is open.
          </p>
        </div>
      </Modal>

      {/* Manage Campus Locations Modal */}
      <Modal
        isOpen={locationsOpen}
        onClose={() => setLocationsOpen(false)}
        title="Manage campus locations"
        subtitle="Buildings and floors added here appear in every location and floor dropdown — on screen forms, filters, groups and the TV pairing flow."
      >
        <div className="space-y-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const name = newLocation.trim();
              if (!name) return;
              const exists = buildings
                .filter((b) => b !== 'All')
                .some((b) => b.trim().toLowerCase() === name.toLowerCase());
              if (exists) {
                setLocationError('That location is already in the list.');
                return;
              }
              onAddBuilding?.(name);
              setNewLocation('');
              setLocationError('');
            }}
            className="flex items-end gap-3"
          >
            <label className="flex-1 space-y-1.5">
              <span className="type-label block text-[#290044]">Add a location</span>
              <input
                type="text"
                value={newLocation}
                onChange={(e) => {
                  setNewLocation(e.target.value);
                  setLocationError('');
                }}
                placeholder="e.g. Library Block"
                className="w-full px-3 py-2.5 text-sm bg-[#FAF8FC] border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78] focus:bg-white"
              />
            </label>
            <button
              type="submit"
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-[#500071] text-white type-button hover:bg-[#8A2A78] transition-colors whitespace-nowrap"
            >
              <Plus className="w-4 h-4" />
              Add
            </button>
          </form>
          {locationError && <p className="type-support text-red-600">{locationError}</p>}

          <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
            {buildings.filter((b) => b !== 'All').length === 0 && (
              <p className="type-support text-[#645573]">
                No locations yet. Add one above, or save a screen, group or TV with a building
                name — it gets saved here automatically.
              </p>
            )}
            {buildings
              .filter((b) => b !== 'All')
              .map((b) => {
                const usedBy = screens.filter(
                  (s) => s.building.trim().toLowerCase() === b.trim().toLowerCase()
                ).length;
                return (
                  <div
                    key={b}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5 bg-[#FAF8FC] border border-[#E8E2EE] rounded-lg"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-[#290044] truncate">{b}</p>
                      <p className="type-support text-[#645573]">
                        {usedBy === 0 ? 'Not in use' : `${usedBy} screen${usedBy === 1 ? '' : 's'} here`}
                      </p>
                    </div>
                    {usedBy === 0 && onRemoveBuilding && (
                      <button
                        type="button"
                        onClick={() => onRemoveBuilding(b)}
                        title="Remove this location from the list"
                        className="p-2 rounded-lg text-[#645573] hover:text-red-600 hover:bg-red-50 transition-colors"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                );
              })}
          </div>

          <p className="type-support text-[#645573]">
            Tip: forms save their building here automatically, so you only ever type a new
            location once. A location in use by a screen cannot be removed.
          </p>

          <div className="pt-4 border-t border-[#E8E2EE]">
            <h3 className="text-sm font-bold text-[#290044] mb-3">Floors</h3>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const name = newFloor.trim();
                if (!name) return;
                const exists = floors
                  .filter((f) => f !== 'All')
                  .some((f) => f.trim().toLowerCase() === name.toLowerCase());
                if (exists) {
                  setFloorError('That floor is already in the list.');
                  return;
                }
                onAddFloor?.(name);
                setNewFloor('');
                setFloorError('');
              }}
              className="flex items-end gap-3"
            >
              <label className="flex-1 space-y-1.5">
                <span className="type-label block text-[#290044]">Add a floor</span>
                <input
                  type="text"
                  value={newFloor}
                  onChange={(e) => {
                    setNewFloor(e.target.value);
                    setFloorError('');
                  }}
                  placeholder="e.g. 4th Floor"
                  className="w-full px-3 py-2.5 text-sm bg-[#FAF8FC] border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78] focus:bg-white"
                />
              </label>
              <button
                type="submit"
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-[#500071] text-white type-button hover:bg-[#8A2A78] transition-colors whitespace-nowrap"
              >
                <Plus className="w-4 h-4" />
                Add
              </button>
            </form>
            {floorError && <p className="type-support text-red-600 mt-2">{floorError}</p>}

            <div className="space-y-2 max-h-72 overflow-y-auto pr-1 mt-3">
              {floors.filter((f) => f !== 'All').length === 0 && (
                <p className="type-support text-[#645573]">
                  No floors yet. Add one above — it will appear in every floor dropdown.
                </p>
              )}
              {floors
                .filter((f) => f !== 'All')
                .map((f) => {
                  const usedBy = screens.filter(
                    (s) => s.floor.trim().toLowerCase() === f.trim().toLowerCase()
                  ).length;
                  const isStandard = BASE_FLOORS.some(
                    (b) => b.trim().toLowerCase() === f.trim().toLowerCase()
                  );
                  return (
                    <div
                      key={f}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 bg-[#FAF8FC] border border-[#E8E2EE] rounded-lg"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-[#290044] truncate">{f}</p>
                        <p className="type-support text-[#645573]">
                          {usedBy === 0 ? 'Not in use' : `${usedBy} screen${usedBy === 1 ? '' : 's'} here`}
                        </p>
                      </div>
                      {usedBy === 0 && onRemoveFloor && !isStandard ? (
                        <button
                          type="button"
                          onClick={() => onRemoveFloor(f)}
                          title="Remove this floor from the list"
                          className="p-2 rounded-lg text-[#645573] hover:text-red-600 hover:bg-red-50 transition-colors"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      ) : isStandard ? (
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-[#8A7D96]">
                          Standard
                        </span>
                      ) : null}
                    </div>
                  );
                })}
            </div>

            <p className="type-support text-[#645573] mt-3">
              Tip: Ground, 1st, 2nd and 3rd Floor are always available. Extra floors you add here
              stay in every floor dropdown. A floor in use by a screen cannot be removed.
            </p>
          </div>
        </div>
      </Modal>

      {/* Assign Playlist Modal */}
      <Modal
        isOpen={Boolean(assignTarget)}
        onClose={() => setAssignTarget(null)}
        title={`Assign Playlist · ${assignTarget?.id}`}
        subtitle={assignTarget?.name}
        size="sm"
      >
        <div className="space-y-4">
          <select
            value={selectedPlaylistId}
            onChange={(e) => setSelectedPlaylistId(e.target.value)}
            className="w-full px-3 py-2.5 text-xs border border-[#E8E2EE] rounded-lg focus:outline-none focus:border-[#8A2A78]"
          >
            <option value="">Unassigned</option>
            {playlists.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.items.length} slides)
              </option>
            ))}
          </select>

          {selectedPlaylistId && (
            <div className="p-3 rounded-lg bg-[#FAF8FC] border border-[#E8E2EE]">
              <p className="text-[11px] font-semibold text-[#290044]">
                Included Images & Videos
              </p>
              {renderMiniMediaFeed(getPlaylist(selectedPlaylistId), 5, false)}
            </div>
          )}
          <div className="flex justify-end gap-3">
            <button
              type="button"
              onClick={() => setAssignTarget(null)}
              className="px-4 py-2 rounded-lg border border-[#E8E2EE] text-xs font-semibold text-[#290044]"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                if (assignTarget) {
                  onUpdateScreen({
                    ...assignTarget,
                    assignedPlaylistId: selectedPlaylistId || null,
                  });
                  setAssignTarget(null);
                }
              }}
              className="px-4 py-2 rounded-lg bg-[#500071] text-white text-xs font-semibold hover:bg-[#8A2A78]"
            >
              Update Assignment
            </button>
          </div>
        </div>
      </Modal>

      {/* View Screen Details Modal */}
      <Modal
        isOpen={Boolean(detailScreen)}
        onClose={() => setDetailScreen(null)}
        title={detailScreen ? `${detailScreen.id} · ${detailScreen.name}` : 'Screen Details'}
        subtitle={detailScreen ? `${detailScreen.building} · ${detailScreen.floor}` : ''}
        size="md"
      >
        {detailScreen && (
          <div className="space-y-4 text-xs">
            <div className="flex items-center justify-between p-3.5 rounded-xl bg-[#FAF8FC] border border-[#E8E2EE]">
              <div>
                <p className="text-[#645573]">Connection State</p>
                <p className="font-mono font-semibold text-[#290044] mt-0.5">
                  IP {detailScreen.ipAddress} ·{' '}
                  {detailScreen.hasConnected === false
                    ? 'Has never connected — pair the TV from the Faculty Portal or Screen Management'
                    : `Last heartbeat ${detailScreen.lastHeartbeat}`}
                </p>
              </div>
              <StatusBadge
                status={detailScreen.hasConnected === false ? 'Not connected yet' : detailScreen.connectionStatus}
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="p-3 rounded-lg border border-[#E8E2EE]">
                <p className="text-[#645573]">Hardware</p>
                <p className="font-semibold text-[#290044] mt-0.5">{detailScreen.deviceType}</p>
              </div>
              <div className="p-3 rounded-lg border border-[#E8E2EE]">
                <p className="text-[#645573]">Display Resolution</p>
                <p className="font-mono font-semibold text-[#290044] mt-0.5">
                  {detailScreen.resolution}
                </p>
              </div>
              <div className="p-3 rounded-lg border border-[#E8E2EE]">
                <p className="text-[#645573]">OS & Player Build</p>
                <p className="font-mono font-semibold text-[#290044] mt-0.5">
                  {detailScreen.osVersion} · v{detailScreen.playerAppVersion}
                </p>
              </div>
              <div className="p-3 rounded-lg border border-[#E8E2EE]">
                <p className="text-[#645573]">Local Cache Used</p>
                <p className="font-mono font-semibold text-[#290044] mt-0.5 tabular-nums">
                  {detailScreen.storageUsedPct}%
                </p>
              </div>
            </div>

            <div className="p-3 rounded-lg border border-[#E8E2EE]">
              <p className="text-[#645573]">Assigned Playlist</p>
              <p className="font-semibold text-[#500071] mt-0.5">
                {getPlaylist(detailScreen.assignedPlaylistId)?.name || 'Unassigned'}
              </p>
              {renderMiniMediaFeed(
                getPlaylist(detailScreen.assignedPlaylistId),
                6,
                false
              )}
            </div>

            {detailScreen.playbackError && (
              <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800">
                Diagnostic Alert: {detailScreen.playbackError}
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* Assigned Playlist Media Preview Modal */}
      <Modal
        isOpen={Boolean(playlistPreview)}
        onClose={() => setPlaylistPreview(null)}
        title={playlistPreview?.playlist.name || 'Playlist Preview'}
        subtitle="Click any slide below to inspect images and videos in this playlist"
        size="lg"
      >
        {playlistPreview && (() => {
          const slides = getPlaylistMedia(playlistPreview.playlist);
          const activeSlide =
            slides.find((s) => s.id === playlistPreview.activeMediaId) || slides[0];
          if (!activeSlide) {
            return (
              <p className="text-xs text-[#645573]">
                No media assets are currently linked to this playlist.
              </p>
            );
          }
          return (
            <div className="space-y-4">
              <MediaThumbnail
                src={activeSlide.thumbnailUrl}
                alt={activeSlide.title}
                type={activeSlide.type}
                durationSeconds={activeSlide.durationSeconds}
                accentTone={activeSlide.accentTone}
              />

              <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-[#FAF8FC] border border-[#E8E2EE] text-xs">
                <div className="min-w-0">
                  <p className="font-semibold text-[#290044] truncate">
                    {activeSlide.title}
                  </p>
                  <p className="text-[11px] font-mono text-[#6E607D] truncate">
                    {activeSlide.fileName} · {activeSlide.dimensions}
                  </p>
                </div>
                <span className="inline-flex items-center gap-1.5 font-medium text-[#500071]">
                  {activeSlide.type === 'Video' ? (
                    <Film className="w-3.5 h-3.5" />
                  ) : (
                    <ImageIcon className="w-3.5 h-3.5" />
                  )}
                  {activeSlide.type}
                  {activeSlide.type === 'Video' && activeSlide.durationSeconds
                    ? ` · ${formatDuration(activeSlide.durationSeconds)}`
                    : ''}
                </span>
              </div>

              <div className="space-y-1.5">
                <p className="text-[11px] font-semibold text-[#645573]">
                  Playlist Slides ({slides.length})
                </p>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  {slides.map((slide, idx) => {
                    const isCurrent = slide.id === activeSlide.id;
                    return (
                      <button
                        key={`${slide.id}-${idx}`}
                        type="button"
                        onClick={() =>
                          setPlaylistPreview({
                            playlist: playlistPreview.playlist,
                            activeMediaId: slide.id,
                          })
                        }
                        className={`text-left p-1.5 rounded-lg border transition-colors ${
                          isCurrent
                            ? 'border-[#500071] bg-[#EEE3B0]/35'
                            : 'border-[#E8E2EE] bg-white hover:border-[#8A2A78]/50'
                        }`}
                      >
                        <MediaThumbnail
                          src={slide.thumbnailUrl}
                          alt={slide.title}
                          type={slide.type}
                          durationSeconds={slide.durationSeconds}
                          accentTone={slide.accentTone}
                        />
                        <p className="mt-1.5 text-[11px] font-medium text-[#290044] truncate">
                          {idx + 1}. {slide.title}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Connect Smart TV Display (Option 2 Kiosk + Option 3 Wireless Cast) Modal */}
      <Modal
        isOpen={Boolean(connectScreen)}
        onClose={() => setConnectScreen(null)}
        title={connectScreen ? `Connect ${connectScreen.id} — ${connectScreen.name}` : 'Connect Display'}
        subtitle="Launch or configure 24/7 Kiosk mode (Option 2) or Wireless Cast / Screen Mirror (Option 3)"
        size="lg"
      >
        {connectScreen && (() => {
          const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
          const host = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
          const kioskUrl = `${origin}/?tv=${encodeURIComponent(connectScreen.id)}&kiosk=1`;
          const castUrl = `${origin}/?tv=${encodeURIComponent(connectScreen.id)}&cast=1`;
          const apkUrl = `${origin}/CampusCast-TV.apk`;
          const manifestUrl = `http://${host}:5000/api/v1/device/${encodeURIComponent(connectScreen.id)}/manifest`;

          const copyUrl = (key: string, value: string) => {
            navigator.clipboard?.writeText(value).catch(() => {});
            setCopiedKey(key);
            window.setTimeout(() => setCopiedKey(''), 2000);
          };

          return (
            <div className="space-y-4 text-xs">
              {/* Standalone Android TV APK */}
              <div className="p-4 rounded-xl border border-[#500071]/30 bg-[#EEE3B0]/20 space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <Monitor className="w-4 h-4 text-[#500071]" />
                    <span className="font-bold text-[#290044] text-sm">
                      CampusCast Android TV App (CampusCast-TV.apk)
                    </span>
                  </div>
                  <a
                    href={apkUrl}
                    download="CampusCast-TV.apk"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#500071] text-white font-semibold hover:bg-[#8A2A78]"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Download APK (3.1 MB)
                  </a>
                </div>
                <p className="text-[#645573]">
                  Install this standalone APK on your Android/Sansui TV via USB pendrive or <strong>Downloader / Send Files to TV</strong>. On first launch, enter Server URL <code className="font-mono text-[#500071]">{origin}</code> and select <strong>{connectScreen.id}</strong>.
                </p>
              </div>

              {/* Option 2: 24/7 Kiosk Mode */}
              <div className="p-4 rounded-xl border border-[#E8E2EE] bg-[#FAF8FC] space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Tv className="w-4 h-4 text-[#500071]" />
                    <span className="font-bold text-[#290044] text-sm">
                      Option 2 · 24/7 TV Kiosk Mode (TV Bro / Fully Kiosk / Built-in TV Browser)
                    </span>
                  </div>
                </div>
                <p className="text-[#645573]">
                  Locks directly to <strong>{connectScreen.id}</strong> with no dashboard controls and keeps the screen awake. Triple-tap the bottom-left <strong>DYP</strong> badge on the TV to unlock controls.
                </p>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={kioskUrl}
                    className="flex-1 px-3 py-2 rounded-lg border border-[#E8E2EE] bg-white font-mono text-[11px] text-[#290044]"
                  />
                  <button
                    type="button"
                    onClick={() => copyUrl('kiosk', kioskUrl)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#E8E2EE] bg-white font-semibold text-[#290044] hover:bg-[#EEE3B0]/30 cursor-pointer"
                  >
                    {copiedKey === 'kiosk' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedKey === 'kiosk' ? 'Copied' : 'Copy'}
                  </button>
                  {onLaunchPlayer && (
                    <button
                      type="button"
                      onClick={() => {
                        const id = connectScreen.id;
                        setConnectScreen(null);
                        onLaunchPlayer(id, 'kiosk');
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#500071] text-white font-semibold hover:bg-[#8A2A78] cursor-pointer"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      Launch Kiosk
                    </button>
                  )}
                </div>
                <div className="pt-1 border-t border-[#E8E2EE]/70 flex items-center justify-between gap-2 text-[11px] text-[#645573]">
                  <span className="truncate font-mono">Device Manifest API: {manifestUrl}</span>
                  <button
                    type="button"
                    onClick={() => copyUrl('manifest', manifestUrl)}
                    className="shrink-0 text-[#500071] font-semibold hover:underline cursor-pointer"
                  >
                    {copiedKey === 'manifest' ? 'Copied API!' : 'Copy API URL'}
                  </button>
                </div>
              </div>

              {/* Option 3: Wireless Cast / Screen Mirror */}
              <div className="p-4 rounded-xl border border-[#E8E2EE] bg-white space-y-2.5">
                <div className="flex items-center gap-2">
                  <Cast className="w-4 h-4 text-[#8A2A78]" />
                  <span className="font-bold text-[#290044] text-sm">
                    Option 3 · Wireless Cast / Screen Mirror (Phone Smart View or Laptop Win + K)
                  </span>
                </div>
                <p className="text-[#645573]">
                  Opens a clean fullscreen display on your phone or laptop with <strong>Screen Wake Lock</strong> active so mirroring never dims or times out.
                </p>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={castUrl}
                    className="flex-1 px-3 py-2 rounded-lg border border-[#E8E2EE] bg-[#FAF8FC] font-mono text-[11px] text-[#290044]"
                  />
                  <button
                    type="button"
                    onClick={() => copyUrl('cast', castUrl)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#E8E2EE] bg-white font-semibold text-[#290044] hover:bg-[#EEE3B0]/30 cursor-pointer"
                  >
                    {copiedKey === 'cast' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedKey === 'cast' ? 'Copied' : 'Copy'}
                  </button>
                  {onLaunchPlayer && (
                    <button
                      type="button"
                      onClick={() => {
                        const id = connectScreen.id;
                        setConnectScreen(null);
                        onLaunchPlayer(id, 'cast');
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#8A2A78] text-white font-semibold hover:bg-[#500071] cursor-pointer"
                    >
                      <Cast className="w-3.5 h-3.5" />
                      Launch Cast View
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Delete Screen Confirmation Modal */}
      <Modal
        isOpen={!!confirmDeleteScreen}
        onClose={() => setConfirmDeleteScreen(null)}
        title="Delete Screen"
        subtitle={
          confirmDeleteScreen
            ? `${confirmDeleteScreen.id} · ${confirmDeleteScreen.name}`
            : undefined
        }
        size="sm"
        footer={
          confirmDeleteScreen && (
            <>
              <button
                type="button"
                onClick={() => setConfirmDeleteScreen(null)}
                className="px-4 py-2 rounded-lg text-xs font-semibold text-[#645573] hover:bg-[#FAF8FC] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const id = confirmDeleteScreen.id;
                  setConfirmDeleteScreen(null);
                  onDeleteScreen?.(id);
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-rose-600 text-white hover:bg-rose-700 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Delete Screen
              </button>
            </>
          )
        }
      >
        {confirmDeleteScreen && (
          <div className="space-y-3 text-xs text-[#645573]">
            <p>
              Are you sure you want to permanently remove{' '}
              <span className="font-bold text-[#290044]">
                {confirmDeleteScreen.name} ({confirmDeleteScreen.id})
              </span>{' '}
              from registered screens?
            </p>
            <p className="text-[11px] text-[#645573]">
              This will also remove it from any screen groups and campaign target lists.
            </p>
          </div>
        )}
      </Modal>
    </div>
  );
};
