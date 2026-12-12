import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  ArrowLeft,
  Cast,
  ChevronLeft,
  ChevronRight,
  Clock,
  EyeOff,
  ListVideo,
  Lock,
  Maximize,
  Minimize,
  Monitor,
  PanelBottomClose,
  PanelBottomOpen,
  Pause,
  Play,
  Unlock,
  Volume2,
  VolumeX,
  Wifi,
} from 'lucide-react';
import { Campaign, MediaAsset, Playlist, ScreenDevice, ScreenGroup } from '../types/signage';
import { API_BASE, formatMediaUrl, getAuthToken, getDeviceKey } from '../api/signageApi';
import { getCastingConfigAsDevice } from '../api/castingApi';
import { useTvReceiver } from '../cast/tvReceiver';
import { CastReceiverOverlay } from '../components/smartcast/CastReceiverOverlay';
import { enterFullSurface, exitFullSurface, isFullSurface, watchFullSurface } from '../cast/fullscreen';
import { markDisplayIdle } from '../components/tv/displayIdle';
import { resolveActiveCampaignForScreen } from '../utils/campaignSchedule';

// Software blur backdrop: shrink the picture to a postage stamp, then stretch it
// back to full size with smoothing — the blur comes from pixel averaging, so no
// GPU filter layer is involved. TVs (e.g. Google TV) whose GPU clips the big CSS
// blur layer to a texture limit (which left a sharp strip on one side) still get
// a uniformly blurred letterbox from this canvas. The CSS blur img paints over
// it and gives the nicer Gaussian wherever the GPU handles it fine.
const StageBlurCanvas: React.FC<{ url: string }> = ({ url }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (!ctx) return;
    let cancelled = false;
    const paint = () => {
      const img = new Image();
      img.onload = () => {
        if (cancelled) return;
        try {
          const cw = Math.min(960, Math.max(64, canvas.clientWidth || 640));
          const ch = Math.min(540, Math.max(48, canvas.clientHeight || 360));
          canvas.width = cw;
          canvas.height = ch;
          const iw = img.naturalWidth || 64;
          const ih = img.naturalHeight || 36;
          const tw = 32;
          const th = Math.max(2, Math.round((tw * ch) / cw));
          const tiny = document.createElement('canvas');
          tiny.width = tw;
          tiny.height = th;
          const tctx = tiny.getContext('2d');
          if (!tctx) return;
          // cover-crop the source into the tiny canvas
          const ir = iw / ih;
          const cr = tw / th;
          let sx = 0;
          let sy = 0;
          let sw = iw;
          let sh = ih;
          if (ir > cr) {
            sw = ih * cr;
            sx = (iw - sw) / 2;
          } else {
            sh = iw / cr;
            sy = (ih - sh) / 2;
          }
          tctx.drawImage(img, sx, sy, sw, sh, 0, 0, tw, th);
          ctx!.imageSmoothingEnabled = true;
          ctx!.clearRect(0, 0, cw, ch);
          ctx!.drawImage(tiny, 0, 0, tw, th, 0, 0, cw, ch);
        } catch {
          /* the CSS blur layer and the cover base stay as the fallback */
        }
      };
      img.src = url;
    };
    paint();
    window.addEventListener('resize', paint);
    return () => {
      cancelled = true;
      window.removeEventListener('resize', paint);
    };
  }, [url]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
      }}
    />
  );
};

// Notification tape — the same admin-pushed campus notices that scroll along the
// bottom of DYPIU OS. Isolated so its polling never re-renders the video player.
type TapeNotice = { id: string | number; text: string; level?: string };
const NoticeTape: React.FC<{ fallback: string; always?: string; bold?: boolean }> = ({ fallback, always, bold }) => {
  const [notices, setNotices] = useState<TapeNotice[]>([]);
  const sigRef = useRef('');

  useEffect(() => {
    let stopped = false;
    const load = async () => {
      try {
        const res = await fetch(`${API_BASE}/device/os-notifications?t=${Date.now()}`, { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        const items: TapeNotice[] = Array.isArray(data?.items) ? data.items : [];
        const sig = JSON.stringify(items);
        if (!stopped && sig !== sigRef.current) {
          sigRef.current = sig;
          setNotices(items);
        }
      } catch {
        // Offline: keep showing the last notices.
      }
    };
    load();
    const timer = window.setInterval(load, 30000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, []);

  const hasNotices = notices.length > 0;
  // The admin's custom bar text (Notifications → TV Bar Notification Setting) is a permanent banner:
  // it always scrolls, even while campus notices are live — notices come first, then the custom text.
  const customText = (always || '').trim();
  const unit = hasNotices || customText ? (
    <>
    {notices.map((n) => (
      <span
        key={n.id}
        style={{ display: 'inline-flex', alignItems: 'center', fontSize: '18px', fontWeight: bold ? 700 : 500, color: n.level === 'urgent' ? '#c02020' : '#111111' }}
      >
        {(n.level === 'urgent' || n.level === 'important') && (
          <span
            style={{
              fontSize: '12px', fontWeight: 700, letterSpacing: '1px', padding: '2px 8px', borderRadius: '5px',
              marginRight: '10px', color: '#fff', background: n.level === 'urgent' ? '#d93636' : '#6b2d8f',
            }}
          >
            {n.level === 'urgent' ? 'URGENT' : 'IMPORTANT'}
          </span>
        )}
        {n.text}
        <span style={{ display: 'inline-block', width: '8px', height: '8px', borderRadius: '50%', background: '#6b2d8f', margin: '0 40px' }} />
      </span>
    ))}
    {customText && (
      <span style={{ fontSize: '14px', fontWeight: bold ? 700 : 500, color: '#111111', paddingRight: hasNotices ? '0' : '64px' }}>
        {customText} •
        {hasNotices && <span style={{ display: 'inline-block', width: '8px', height: '8px', borderRadius: '50%', background: '#6b2d8f', margin: '0 40px' }} />}
      </span>
    )}
    </>
  ) : (
    <span style={{ fontSize: '14px', fontWeight: bold ? 700 : 500, paddingRight: '64px' }}>{fallback}</span>
  );
  // Roughly 110px/s like the OS tape, never faster than 14s per loop.
  const duration = hasNotices || customText
    ? Math.max(14, Math.round((notices.reduce((s, n) => s + n.text.length * 14 + 120, 0) + (customText ? customText.length * 14 + 120 : 0)) / 110))
    : 30;

  return (
    <div style={{ flex: '1 1 0%', minWidth: 0, display: 'flex', alignItems: 'center', margin: '0 24px', height: '100%' }}>
      {hasNotices && (
        <span
          style={{
            flex: '0 0 auto', padding: '0 16px', lineHeight: '34px', fontSize: '14px', fontWeight: 700,
            letterSpacing: '3px', background: '#6b2d8f', color: '#fff', borderRadius: '6px', marginRight: '16px',
          }}
        >
          NOTICE
        </span>
      )}
      <div style={{ flex: 1, minWidth: 0, overflow: 'hidden', position: 'relative', height: '100%', display: 'flex', alignItems: 'center' }}>
        <div
          key={hasNotices ? 'n' : 'f'}
          style={{
            display: 'inline-flex', whiteSpace: 'nowrap', willChange: 'transform',
            animation: `nexora-marquee ${duration}s linear infinite`,
          }}
        >
          {/* Two identical halves: the marquee shifts by 50%, so the loop has no gap. */}
          <span style={{ display: 'inline-flex' }}>{unit}</span>
          <span style={{ display: 'inline-flex' }} aria-hidden="true">{unit}</span>
        </div>
      </div>
    </div>
  );
};

// Isolated Clock Component to prevent re-rendering the slide rotation engine
const LiveClock: React.FC = () => {
  const [time, setTime] = useState('');
  const [date, setDate] = useState('');

  useEffect(() => {
    const update = () => {
      const now = new Date();
      setTime(
        now.toLocaleTimeString('en-US', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: true,
        })
      );
      setDate(
        now.toLocaleDateString('en-US', {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        })
      );
    };
    update();
    const interval = window.setInterval(update, 1000);
    return () => clearInterval(interval);
  }, []);

  return (
    <div
      className="flex items-center gap-3 text-right"
      style={{ display: 'flex', alignItems: 'center', gap: '12px', textAlign: 'right', flexShrink: 0 }}
    >
      <div>
        <div
          className="text-base font-bold font-mono tracking-tight text-black leading-tight tabular-nums"
          style={{ fontSize: '16px', fontWeight: 700, color: '#111111', fontFamily: 'monospace' }}
        >
          {time}
        </div>
        <div
          className="text-[11px] font-medium leading-tight"
          style={{ fontSize: '11px', color: '#555555', fontWeight: 500 }}
        >
          {date}
        </div>
      </div>
      <div
        className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse"
        style={{ width: '10px', height: '10px', borderRadius: '9999px', backgroundColor: '#34d399' }}
        title="Live Heartbeat Active"
      />
    </div>
  );
};

interface TvPlayerPageProps {
  screens: ScreenDevice[];
  playlists: Playlist[];
  mediaAssets: MediaAsset[];
  campaigns?: Campaign[];
  groups?: ScreenGroup[];
  initialScreenId?: string;
  initialKioskMode?: boolean;
  initialCastMode?: boolean;
  showTvTicker?: boolean;
  onToggleTvTicker?: (show: boolean) => void;
  onAssignScreenPlaylist?: (screenId: string, playlistId: string | null) => void;
  onExit: () => void;
}

export const TvPlayerPage: React.FC<TvPlayerPageProps> = ({
  screens,
  playlists,
  mediaAssets,
  campaigns = [],
  groups = [],
  initialScreenId = '',
  initialKioskMode = false,
  initialCastMode = false,
  showTvTicker = true,
  onToggleTvTicker,
  onAssignScreenPlaylist,
  onExit,
}) => {
  const [selectedScreenId, setSelectedScreenId] = useState<string>(initialScreenId);
  const [isKioskMode, setIsKioskMode] = useState<boolean>(initialKioskMode);
  const [isCastMode, setIsCastMode] = useState<boolean>(initialCastMode);
  const [liveShowTicker, setLiveShowTicker] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const p = new URLSearchParams(window.location.search);
      if (p.get('ticker') === '0' || p.get('hideTicker') === '1') return false;
      if (p.get('ticker') === '1') return true;
    }
    return showTvTicker;
  });
  const [wakeLockActive, setWakeLockActive] = useState<boolean>(false);
  // Overrides for the bottom bar, edited in the CMS under Notifications → "TV Bar Notification Setting" (settings.tvBar).
  const [tvBarCfg, setTvBarCfg] = useState<{ text?: string; bold?: boolean; showTime?: boolean; logoDataUrl?: string }>({});
  // When the page runs inside the DYPIU OS shell (webOS app), it reports to the shell and forwards remote keys.
  const embedded = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('embedded') === '1';
  const tellShell = (event: string, extra: Record<string, unknown> = {}) => {
    if (embedded) window.parent.postMessage({ type: 'dypiu-os', event, ...extra }, '*');
  };
  // Remote control from the Control Center (delivered in the heartbeat response).
  const [remoteMessage, setRemoteMessage] = useState<{ text: string; urgent: boolean } | null>(null);
  const [identifying, setIdentifying] = useState(false);

  useEffect(() => {
    if (!embedded) return;
    window.parent.postMessage({ type: 'dypiu-os', event: 'ready', screenId: selectedScreenId }, '*');
    const onKey = (e: KeyboardEvent) => {
      if (!e.repeat) window.parent.postMessage({ type: 'dypiu-os', event: 'key', code: e.keyCode }, '*');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [embedded, selectedScreenId]);

  const pendingAcksRef = useRef<number[]>([]);
  const remoteTimersRef = useRef<{ msg?: number; ident?: number }>({});
  const [castHint, setCastHint] = useState<string>('');
  const [currentSlideIndex, setCurrentSlideIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(true);
  const [isMuted, setIsMuted] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(isFullSurface);
  const [showControls, setShowControls] = useState(!initialKioskMode && !initialCastMode);
  const [slideProgress, setSlideProgress] = useState(0);
  const [nowTick, setNowTick] = useState<Date>(() => new Date());

  // Smart Cast receiver. A TV listens on the cast channel only when it is a real player
  // (its own device key, not an admin previewing a screen) and the admin switched casting
  // on for this display. The flag is re-read every 20 s so switching it off takes effect
  // without restarting the player.
  const [castReceiverOn, setCastReceiverOn] = useState(false);
  useEffect(() => {
    const id = selectedScreenId;
    const realPlayer = !getAuthToken() || isKioskMode || isCastMode;
    if (!id || !realPlayer) {
      setCastReceiverOn(false);
      return;
    }
    let gone = false;
    const check = () =>
      getCastingConfigAsDevice(id)
        .then((c) => {
          if (!gone) setCastReceiverOn(c.castingEnabled);
        })
        .catch(() => undefined);
    check();
    const timer = window.setInterval(check, 20_000);
    return () => {
      gone = true;
      window.clearInterval(timer);
    };
  }, [selectedScreenId, isKioskMode, isCastMode]);
  const castReceiver = useTvReceiver({ screenId: castReceiverOn ? selectedScreenId : '', enabled: castReceiverOn });

  // Real-time live records polled from MySQL backend
  const [liveScreens, setLiveScreens] = useState<ScreenDevice[] | null>(null);
  const [livePlaylists, setLivePlaylists] = useState<Playlist[] | null>(null);
  const [liveMedia, setLiveMedia] = useState<MediaAsset[] | null>(null);
  const [liveCampaigns, setLiveCampaigns] = useState<Campaign[] | null>(null);
  const [liveGroups, setLiveGroups] = useState<ScreenGroup[] | null>(null);

  const controlsTimeoutRef = useRef<number | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  // While a cast is on the screen the scheduled media stays paused, so the classroom
  // never hears two sources at once. It resumes when the session ends.
  useEffect(() => {
    if (!castReceiverOn) return;
    const el = videoRef.current;
    if (!el) return;
    if (castReceiver.state.status === 'receiving' || castReceiver.state.status === 'waiting') {
      if (!el.paused) el.pause();
    } else if (el.paused && el.src) {
      el.play().catch(() => undefined);
    }
  }, [castReceiverOn, castReceiver.state.status]);
  /**
   * While a lecture is on the wall the page behind the picture is pure black. A television's WebView
   * often lays the page out a few pixels short of the panel edge (and several sets then zoom the
   * picture a touch), so any gap at the edge used to show the purple signage background - which the
   * room reads as "the cast stopped and went back to the app". Black there reads as black frame.
   */
  useEffect(() => {
    if (!castReceiverOn) return;
    const onAir = castReceiver.state.status === 'receiving' || castReceiver.state.status === 'lost';
    if (!onAir) return;
    const html = document.documentElement;
    const body = document.body;
    const wasHtml = html.style.background;
    const wasBody = body.style.background;
    html.style.background = '#000';
    body.style.background = '#000';
    return () => {
      html.style.background = wasHtml;
      body.style.background = wasBody;
    };
  }, [castReceiverOn, castReceiver.state.status]);
  const logoTapCountRef = useRef<number>(0);
  const logoTapTimerRef = useRef<number | null>(null);
  const tickerSyncPauseUntilRef = useRef<number>(0);
  // Device clocks are not reliable enough for a group switch. The feed keeps
  // this offset aligned with the server clock using the request midpoint.
  const serverClockRef = useRef({ offsetMs: 0, initialized: false });
  const syncPlaybackOffsetRef = useRef(0);

  // Auth for write calls made from this page: the admin's session, or the TV's own device key.
  const playerHeaders = (): Record<string, string> => {
    const token = getAuthToken();
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = `Bearer ${token}`;
    else {
      h['X-Device-Key'] = getDeviceKey();
      h['X-Screen-Id'] = selectedScreenId || '';
    }
    return h;
  };

  // Keep selectedScreenId synced if launched with a new initialScreenId
  useEffect(() => {
    if (initialScreenId) {
      setSelectedScreenId(initialScreenId);
      setCurrentSlideIndex(0);
    }
  }, [initialScreenId]);

  // Screen Wake Lock API: prevents phone/laptop/TV browser from sleeping during Kiosk or Cast mirroring
  useEffect(() => {
    let wakeLockSentinel: { release: () => Promise<void> } | null = null;
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
    };

    const requestWakeLock = async () => {
      try {
        if (nav.wakeLock) {
          wakeLockSentinel = await nav.wakeLock.request('screen');
          setWakeLockActive(true);
        }
      } catch {
        setWakeLockActive(false);
      }
    };

    requestWakeLock();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        requestWakeLock();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      wakeLockSentinel?.release().catch(() => {});
      setWakeLockActive(false);
    };
  }, []);

  // Drive campaign boundaries from the same corrected clock as synchronized
  // groups. This also makes a group-targeted campaign begin together.
  useEffect(() => {
    const update = () => setNowTick(new Date(Date.now() + serverClockRef.current.offsetMs));
    update();
    const t = window.setInterval(update, 250);
    return () => window.clearInterval(t);
  }, []);

  // Sync local ticker state when prop changes from Dashboard/Settings (unless URL explicitly overrides)
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const p = new URLSearchParams(window.location.search);
      if (p.has('ticker') || p.has('hideTicker')) return;
    }
    setLiveShowTicker(showTvTicker);
  }, [showTvTicker]);

  // Live auto-sync.
  //  • Kiosk / TV (no admin session): a lightweight, version-checked request to /device/:id/feed.
  //    The server answers {unchanged:true} when nothing relevant changed, so an idle TV costs almost nothing.
  //  • Admin preview (signed-in): the authenticated CMS endpoints.
  useEffect(() => {
    let feedVersion = '';
    let cancelled = false;

    const same = <T,>(prev: T | null, next: T) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next);

    const applyData = (d: {
      screens?: ScreenDevice[];
      playlists?: Playlist[];
      media?: MediaAsset[];
      campaigns?: Campaign[];
      groups?: ScreenGroup[];
      settings?: any;
    }) => {
      if (Array.isArray(d.screens)) {
        const incoming = d.screens;
        setLiveScreens((prev) => {
          if (prev && JSON.stringify(prev) === JSON.stringify(incoming)) return prev;
          const oldMatch = prev?.find((x) => x.id === selectedScreenId);
          const newMatch = incoming.find((x) => x.id === selectedScreenId);
          if (oldMatch && newMatch && oldMatch.assignedPlaylistId !== newMatch.assignedPlaylistId) {
            setCurrentSlideIndex(0);
          }
          return incoming;
        });
      }
      if (Array.isArray(d.playlists)) setLivePlaylists((prev) => same(prev, d.playlists!));
      if (Array.isArray(d.media)) setLiveMedia((prev) => same(prev, d.media!));
      if (Array.isArray(d.campaigns)) setLiveCampaigns((prev) => same(prev, d.campaigns!));
      if (Array.isArray(d.groups)) setLiveGroups((prev) => same(prev, d.groups!));
      if (d.settings) {
        // TV bar overrides always follow the server (not gated by the local ticker pause).
        setTvBarCfg((prev) => same(prev, d.settings.tvBar || {}));
      }
      if (d.settings && Date.now() >= tickerSyncPauseUntilRef.current) {
        const p = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
        if (!p || (!p.has('ticker') && !p.has('hideTicker'))) {
          setLiveShowTicker(d.settings.showTvTicker !== false);
        }
      }
    };

    const fetchFeed = async () => {
      if (!selectedScreenId) return;
      const requestedAt = Date.now();
      const res = await fetch(
        `${API_BASE}/device/${encodeURIComponent(selectedScreenId)}/feed?v=${encodeURIComponent(feedVersion)}`,
        { headers: { 'X-Device-Key': getDeviceKey() } }
      );
      const json = await res.json();
      const receivedAt = Date.now();
      if (Number.isFinite(json.serverNowMs)) {
        const measuredOffset = Number(json.serverNowMs) - (requestedAt + receivedAt) / 2;
        serverClockRef.current = {
          // Smooth minor LAN request jitter without allowing one slow
          // request to visibly move a synchronized group.
          offsetMs: serverClockRef.current.initialized
            ? serverClockRef.current.offsetMs * 0.8 + measuredOffset * 0.2
            : measuredOffset,
          initialized: true,
        };
      }
      if (!cancelled && json.success && !json.unchanged && json.data) {
        feedVersion = json.version;
        applyData(json.data);
      }
    };

    const fetchLatestData = async () => {
      try {
        const token = getAuthToken();
        if (token) {
          const h = { Authorization: `Bearer ${token}` };
          const [sR, pR, mR, cR, gR, stR] = await Promise.allSettled(
            ['screens', 'playlists', 'media', 'campaigns', 'groups', 'settings'].map((e) =>
              fetch(`${API_BASE}/${e}`, { headers: h }).then((r) => r.json())
            )
          );
          const ok = (r: PromiseSettledResult<any>) => (r.status === 'fulfilled' && r.value?.success ? r.value.data : undefined);
          const adminWorks = [sR, pR, mR, cR, gR, stR].some((r) => r.status === 'fulfilled' && r.value?.success);
          if (!cancelled) {
            if (adminWorks) {
              applyData({ screens: ok(sR), playlists: ok(pR), media: ok(mR), campaigns: ok(cR), groups: ok(gR), settings: ok(stR) });
            } else {
              // The stored login no longer works (expired or deleted account): fall back to the
              // device feed so this TV keeps its real screen content instead of the demo data.
              feedVersion = '';
              await fetchFeed();
            }
          }
        } else {
          await fetchFeed();
        }
      } catch {
        // Server unreachable: keep playing the last known playlist (offline resilience).
      }
    };

    fetchLatestData();
    // Group revisions are scheduled five seconds ahead. A one-second LAN
    // check makes every member receive and preload the revision in time.
    const pollInterval = window.setInterval(fetchLatestData, 1000);
    return () => {
      cancelled = true;
      clearInterval(pollInterval);
    };
  }, [selectedScreenId]);

  const currentScreens = liveScreens || screens;
  const currentPlaylists = livePlaylists || playlists;
  const currentMedia = liveMedia || mediaAssets;
  const currentCampaigns = liveCampaigns || campaigns;
  const currentGroups = liveGroups || groups;

  // Active Screen resolution (always uses latest MySQL list when available)
  const activeScreen = useMemo(
    () => currentScreens.find((s) => s.id === selectedScreenId) || currentScreens[0],
    [currentScreens, selectedScreenId]
  );

  useEffect(() => {
    if (embedded && activeScreen?.name) {
      window.parent.postMessage({ type: 'dypiu-os', event: 'ready', screenId: activeScreen.id, screenName: activeScreen.name }, '*');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embedded, activeScreen?.id, activeScreen?.name]);

  // Scheduled Campaign override: if an Active/Scheduled campaign is inside its date + daily time window for this screen, play its playlist
  const activeCampaign = useMemo(
    () => resolveActiveCampaignForScreen(activeScreen?.id, currentCampaigns, currentGroups, nowTick),
    [activeScreen?.id, currentCampaigns, currentGroups, nowTick]
  );

  // QR Campaign: show QR overlay for ANY campaign targeting this screen that is within its DATE range
  // (not restricted to time window — QR should show all day, not just during playlist override hours)
  const qrCampaign = useMemo(() => {
    if (!activeScreen?.id) return null;
    const screenId = activeScreen.id;
    const today = new Date();
    const todayStr = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;
    const candidates = currentCampaigns.filter((c) => {
      if (c.status !== 'Active' && c.status !== 'Scheduled') return false;
      if (!c.qrUrl?.trim()) return false;
      if (todayStr < c.startDate || todayStr > c.endDate) return false;
      if (c.targetScreenIds.includes(screenId)) return true;
      if (c.targetGroupIds.length === 0) return false;
      return currentGroups.some((g) => c.targetGroupIds.includes(g.id) && g.screenIds.includes(screenId));
    });
    if (candidates.length === 0) return null;
    // Pick highest priority
    const rank: Record<string, number> = { Urgent: 3, High: 2, Normal: 1 };
    return candidates.slice().sort((a, b) => (rank[b.priority] || 1) - (rank[a.priority] || 1))[0];
  }, [activeScreen?.id, currentCampaigns, currentGroups]);

  const [campaignQrDataUrl, setCampaignQrDataUrl] = useState<string>('');
  // Use qrCampaign (date-range only) for QR display, so QR shows all day not just in time window
  const activeQrUrl = qrCampaign?.qrUrl?.trim() || '';
  const activeQrLabel = qrCampaign?.qrLabel?.trim() || activeCampaign?.qrLabel?.trim() || 'Scan QR Code';

  useEffect(() => {
    let cancelled = false;
    if (!activeQrUrl) {
      setCampaignQrDataUrl('');
      return;
    }
    QRCode.toDataURL(activeQrUrl, {
      width: 240,
      margin: 1,
      color: { dark: '#111827', light: '#FFFFFF' },
    })
      .then((url) => {
        if (!cancelled) setCampaignQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setCampaignQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [activeQrUrl]);

  // Active Playlist resolution: campaigns take priority, then an assigned
  // group playlist (which must keep every member on the shared clock), then a
  // screen's individual fallback playlist.
  const groupDefaultPlaylistId = useMemo(() => {
    if (!activeScreen?.id) return null;
    const grp = currentGroups.find(
      (g) => g.screenIds.includes(activeScreen.id) && Boolean(g.assignedPlaylistId)
    );
    return grp?.assignedPlaylistId || null;
  }, [activeScreen?.id, currentGroups]);

  const effectivePlaylistId =
    activeCampaign?.playlistId || groupDefaultPlaylistId || activeScreen?.assignedPlaylistId;

  // A group playlist has a persisted server-clock epoch. It also anchors
  // group-targeted campaigns, while individual non-group playlists continue
  // to use the ordinary player timer.
  const synchronizedGroup = useMemo(() => {
    if (!activeScreen?.id || !effectivePlaylistId) return null;
    const memberships = currentGroups.filter(
      (g) => g.screenIds.includes(activeScreen.id) && Number(g.syncEpochMs) > 0
    );
    if (activeCampaign) {
      return memberships.find((g) => activeCampaign.targetGroupIds.includes(g.id)) || null;
    }
    return memberships.find((g) => g.assignedPlaylistId === effectivePlaylistId) || null;
  }, [activeScreen?.id, activeCampaign, currentGroups, effectivePlaylistId]);

  const assignedPlaylist = useMemo(() => {
    if (!effectivePlaylistId) return null;
    return currentPlaylists.find((p) => p.id === effectivePlaylistId) || null;
  }, [currentPlaylists, effectivePlaylistId]);

  // Reset slide index when active campaign/playlist transitions
  useEffect(() => {
    setCurrentSlideIndex(0);
    setSlideProgress(0);
  }, [effectivePlaylistId]);

  const handleAssignPlaylistToActiveScreen = async (newPlaylistId: string | null) => {
    if (!activeScreen) return;
    setCurrentSlideIndex(0);
    setSlideProgress(0);
    setLiveScreens((prev) =>
      (prev || screens).map((s) =>
        s.id === activeScreen.id ? { ...s, assignedPlaylistId: newPlaylistId } : s
      )
    );
    onAssignScreenPlaylist?.(activeScreen.id, newPlaylistId);
    try {
      await fetch(`${API_BASE}/screens/${activeScreen.id}/assign-playlist`, {
        method: 'PATCH',
        headers: playerHeaders(),
        body: JSON.stringify({ assignedPlaylistId: newPlaylistId }),
      });
      // If a single-screen Active Campaign is overriding this TV, pause it so the admin's manual playlist switch applies immediately on the physical TV
      let pausedCampaignName = '';
      if (
        activeCampaign &&
        newPlaylistId !== activeCampaign.playlistId &&
        (!activeCampaign.targetGroupIds || activeCampaign.targetGroupIds.length === 0) &&
        activeCampaign.targetScreenIds.length <= 1
      ) {
        await fetch(`${API_BASE}/campaigns/${activeCampaign.id}/status`, {
          method: 'PATCH',
          headers: playerHeaders(),
          body: JSON.stringify({ status: 'Paused' }),
        });
        setLiveCampaigns((prev) =>
          (prev || campaigns).map((c) =>
            c.id === activeCampaign.id ? { ...c, status: 'Paused' } : c
          )
        );
        pausedCampaignName = activeCampaign.name;
      }

      const targetName =
        currentPlaylists.find((p) => p.id === newPlaylistId)?.name || 'Unassigned';
      if (pausedCampaignName) {
        setCastHint(
          `Paused overriding campaign "${pausedCampaignName}" and switched ${activeScreen.id} to "${targetName}" (physical TV syncs in 3s).`
        );
      } else if (activeCampaign && newPlaylistId !== activeCampaign.playlistId) {
        setCastHint(
          `Saved "${targetName}" for ${activeScreen.id}, but multi-TV campaign "${activeCampaign.name}" overrides it until ${activeCampaign.endTime}.`
        );
      } else {
        setCastHint(`Updated ${activeScreen.id} (${activeScreen.name}) -> "${targetName}". Physical TV syncs within 3s.`);
      }
      window.setTimeout(() => setCastHint(''), 5000);
    } catch {
      // Ignore network errors silently
    }
  };

  // Resolve slides to media assets
  const slides = useMemo(() => {
    return (assignedPlaylist?.items || [])
      .slice()
      .sort((a, b) => a.order - b.order)
      .map((item) => {
        const media = currentMedia.find((m) => m.id === item.mediaId);
        return {
          ...item,
          media,
        };
      })
      .filter((s) => Boolean(s.media));
  }, [assignedPlaylist, currentMedia]);

  const isSynchronizedGroup = Boolean(synchronizedGroup && slides.length > 0);

  // INSTANT PRELOADER: Pre-caches image slides in browser memory without consuming hardware video decoders on TV
  useEffect(() => {
    if (!slides || slides.length === 0) return;
    slides.forEach((slide) => {
      const media = slide.media;
      if (!media) return;
      const src = formatMediaUrl(
        media.thumbnailUrl || media.fileUrl || `/src/assets/images/${media.fileName}`
      );
      if (media.type === 'Image' && src) {
        const img = new Image();
        img.src = src;
      }
    });
  }, [slides]);

  // Warm the HTTP cache with the NEXT video's bytes (a plain low-priority fetch,
  // never a second <video>, so the TV's single hardware decoder stays free).
  useEffect(() => {
    if (slides.length < 2) return;
    const next = slides[(currentSlideIndex + 1) % slides.length]?.media;
    if (!next || next.type !== 'Video' || !next.fileUrl) return;
    const url = formatMediaUrl(next.fileUrl);
    if (!url) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      // Only the first few MB: enough for an instant start, cheap on bandwidth.
      fetch(url, { headers: { Range: 'bytes=0-4194303' }, signal: controller.signal, cache: 'force-cache' })
        .then((r) => r.arrayBuffer())
        .catch(() => {});
    }, 1500);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [slides, currentSlideIndex]);

  // Derive the active slide from the shared epoch rather than the moment this
  // particular TV received an update. This is the core group synchronization
  // path: a late client immediately seeks to the correct item/position.
  useEffect(() => {
    if (!isSynchronizedGroup || !synchronizedGroup) return;

    const durations = slides.map((slide) =>
      Math.max(1, slide.displayDurationSeconds || assignedPlaylist?.defaultImageDuration || 10) * 1000
    );
    const cycleMs = durations.reduce((sum, duration) => sum + duration, 0);
    if (cycleMs <= 0) return;

    const updateFromGroupClock = () => {
      const serverNowMs = Date.now() + serverClockRef.current.offsetMs;
      const elapsedMs = Math.max(0, serverNowMs - Number(synchronizedGroup.syncEpochMs));
      let inCycleMs = elapsedMs % cycleMs;
      let index = 0;
      for (; index < durations.length - 1 && inCycleMs >= durations[index]; index += 1) {
        inCycleMs -= durations[index];
      }
      syncPlaybackOffsetRef.current = inCycleMs / 1000;
      setCurrentSlideIndex((previous) => (previous === index ? previous : index));
      setSlideProgress(Math.min(100, Math.round((inCycleMs / durations[index]) * 100)));
    };

    updateFromGroupClock();
    const timer = window.setInterval(updateFromGroupClock, 50);
    return () => window.clearInterval(timer);
  }, [isSynchronizedGroup, synchronizedGroup?.syncEpochMs, slides, assignedPlaylist?.defaultImageDuration]);

  const currentSlide = slides[currentSlideIndex] || slides[0];

  // Keep video playback synced with slide changes and play/pause state
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;
    if (isPlaying) {
      vid.play().catch(() => {});
    } else {
      vid.pause();
    }
  }, [isPlaying, currentSlide?.mediaId]);

  // Video decoders can start a little late even after preload. Align a group
  // member to the shared playback position on load and correct material drift.
  useEffect(() => {
    if (!isSynchronizedGroup || !currentSlide || currentSlide.media?.type !== 'Video') return;
    const alignVideo = () => {
      const video = videoRef.current;
      if (!video || video.readyState < HTMLMediaElement.HAVE_METADATA) return;
      const expected = syncPlaybackOffsetRef.current;
      // Seeking causes a visible hitch, so only correct real drift.
      if (Math.abs(video.currentTime - expected) > 0.5) {
        try {
          video.currentTime = Math.min(expected, Math.max(0, (video.duration || expected) - 0.05));
        } catch {
          // Some TV webviews reject a seek while their decoder is changing source.
        }
      }
      if (isPlaying) video.play().catch(() => {});
    };
    alignVideo();
    const video = videoRef.current;
    video?.addEventListener('loadedmetadata', alignVideo);
    const timer = window.setInterval(alignVideo, 1500);
    return () => {
      video?.removeEventListener('loadedmetadata', alignVideo);
      window.clearInterval(timer);
    };
  }, [isSynchronizedGroup, currentSlide?.mediaId, isPlaying]);

  // Clamp index if playlist shrinks
  useEffect(() => {
    if (slides.length > 0 && currentSlideIndex >= slides.length) {
      setCurrentSlideIndex(0);
    }
  }, [slides.length, currentSlideIndex]);

  // Keyboard navigation for TV / Desktop preview
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (slides.length === 0) return;
      if (e.key === 'ArrowRight') {
        setCurrentSlideIndex((prev) => (prev + 1) % slides.length);
        setSlideProgress(0);
      } else if (e.key === 'ArrowLeft') {
        setCurrentSlideIndex((prev) => (prev - 1 + slides.length) % slides.length);
        setSlideProgress(0);
      } else if (e.key === ' ') {
        e.preventDefault();
        setIsPlaying((p) => !p);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [slides.length]);

  const playlistId = assignedPlaylist?.id;
  const playlistDefaultDuration = assignedPlaylist?.defaultImageDuration;
  const currentSlideMediaId = currentSlide?.mediaId;
  const currentSlideDuration = currentSlide?.displayDurationSeconds;
  const currentSlideIsVideo =
    currentSlide?.media?.type === 'Video' &&
    Boolean(currentSlide.media.fileUrl && /\.(mp4|webm|mov|m4v)(\?|$)/i.test(currentSlide.media.fileUrl.trim()));

  // Slide Rotation Engine (only depends on primitives so 3s polling never resets the slide timer)
  useEffect(() => {
    if (isSynchronizedGroup) return;
    if (!isPlaying || slides.length === 0 || !currentSlideMediaId) return;

    // Real video files advance on their own 'ended' event so they always play
    // to the last frame. This timer is only a watchdog for a video that never
    // starts (broken file / stalled decoder).
    const isVideoSlide =
      currentSlideIsVideo;
    const durationSec = Math.max(
      1,
      currentSlideDuration || playlistDefaultDuration || 10
    );
    const durationMs = isVideoSlide ? Math.max(durationSec * 1000, 20000) : durationSec * 1000;

    // One timeout instead of a 100ms state-updating interval: no re-renders
    // while the slide is on screen, so video playback is never starved.
    const timer = window.setTimeout(() => {
      if (isVideoSlide) {
        const v = videoRef.current;
        // Still actively playing past the watchdog? Let it finish.
        if (v && !v.paused && !v.ended && v.currentTime > 0) return;
      }
      setCurrentSlideIndex((prev) => (prev + 1) % slides.length);
    }, durationMs);

    return () => clearTimeout(timer);
  }, [
    currentSlideIsVideo,
    currentSlideIndex,
    isPlaying,
    slides.length,
    playlistId,
    playlistDefaultDuration,
    currentSlideMediaId,
    currentSlideDuration,
    isSynchronizedGroup,
  ]);

  // Live Heartbeat Telemetry (sends real ping every 15s while screen is active)
  useEffect(() => {
    if (!activeScreen || activeScreen.isActive === false) return;
    // An admin merely previewing a screen must not make it look Online; real TVs (kiosk/cast/no session) do report.
    if (getAuthToken() && !isKioskMode && !isCastMode) return;

    const applyCommands = (
      list: { id: number; command: string; payload?: { text?: string; style?: string; until?: number } | null }[],
      serverNowMs: number
    ) => {
      for (const c of list) {
        const p = c.payload || {};
        // `until` is on the server clock; use the remaining time so a wrong TV clock does not matter.
        const remaining = p.until ? Math.max(0, p.until - serverNowMs) : 0;
        if (c.command === 'reload') {
          window.location.reload();
          return;
        }
        if (c.command === 'identify') {
          tellShell('attention');
          setIdentifying(true);
          window.clearTimeout(remoteTimersRef.current.ident);
          remoteTimersRef.current.ident = window.setTimeout(() => setIdentifying(false), remaining || 15000);
        } else if (c.command === 'message') {
          tellShell('attention');
          setRemoteMessage({ text: p.text || '', urgent: p.style === 'urgent' });
          window.clearTimeout(remoteTimersRef.current.msg);
          remoteTimersRef.current.msg = window.setTimeout(() => setRemoteMessage(null), remaining || 60000);
        } else if (c.command === 'clear_message') {
          window.clearTimeout(remoteTimersRef.current.msg);
          setRemoteMessage(null);
        }
        pendingAcksRef.current.push(c.id);
      }
    };

    const sendHeartbeat = async () => {
      const acks = pendingAcksRef.current.slice();
      try {
        const res = await fetch(`${API_BASE}/device/${activeScreen.id}/heartbeat`, {
          method: 'POST',
          headers: playerHeaders(),
          body: JSON.stringify({
            currentMediaId: currentSlide?.mediaId || null,
            playerAppVersion: 'web-player',
            playbackError: null,
            ackCommands: acks,
          }),
        });
        if (!res.ok) return;
        const json = await res.json();
        pendingAcksRef.current = pendingAcksRef.current.filter((id) => !acks.includes(id));
        if (Array.isArray(json.commands) && json.commands.length > 0) {
          applyCommands(json.commands, Date.parse(json.timestamp) || Date.now());
        }
      } catch (err) {
        // Silently fail if server is unreachable
      }
    };

    sendHeartbeat();
    const heartbeatTimer = window.setInterval(sendHeartbeat, 10000);
    return () => clearInterval(heartbeatTimer);
  }, [activeScreen?.id, activeScreen?.isActive, currentSlide?.mediaId, isKioskMode, isCastMode]);

  // Auto-hide controls when mouse is inactive (disabled when Kiosk locked)
  const handleRevealControls = () => {
    if (isKioskMode) return;
    setShowControls(true);
    if (controlsTimeoutRef.current) window.clearTimeout(controlsTimeoutRef.current);
    controlsTimeoutRef.current = window.setTimeout(() => {
      setShowControls(false);
    }, 4000);
  };

  // Whether the page owns the screen is the browser's decision, not this page's: F11, the remote's
  // back button and the browser's own menu all change it. Follow the real state instead of assuming
  // the request worked, which used to leave the button showing the wrong icon.
  useEffect(() => watchFullSurface(setIsFullscreen), []);

  const toggleFullscreen = () => {
    if (isFullSurface()) void exitFullSurface().then(setIsFullscreen);
    else void enterFullSurface().then(setIsFullscreen);
  };

  // Option 3: Clean Cast / Mirror Mode handler
  const activateCastMode = () => {
    setIsCastMode(true);
    setShowControls(false);
    void enterFullSurface().then(setIsFullscreen);
    setCastHint(
      'Cast View active (Screen Awake on). On phone: open Smart View / Cast. On Windows: press Win + K to mirror to Sansui TV.'
    );
    window.setTimeout(() => setCastHint(''), 5500);
  };

  // Triple-tap DYP badge in footer to unlock Kiosk mode
  const handleLogoTap = () => {
    logoTapCountRef.current += 1;
    if (logoTapTimerRef.current) window.clearTimeout(logoTapTimerRef.current);
    logoTapTimerRef.current = window.setTimeout(() => {
      logoTapCountRef.current = 0;
    }, 1200);

    if (logoTapCountRef.current >= 3) {
      logoTapCountRef.current = 0;
      setIsKioskMode(false);
      setIsCastMode(false);
      setShowControls(true);
    }
  };

  const handleToggleTickerBar = async () => {
    const next = !liveShowTicker;
    tickerSyncPauseUntilRef.current = Date.now() + 8000;
    setLiveShowTicker(next);
    if (onToggleTvTicker) {
      onToggleTvTicker(next);
    }
    try {
      await fetch(`${API_BASE}/settings/ticker`, {
        method: 'PATCH',
        headers: playerHeaders(),
        body: JSON.stringify({ showTvTicker: next }),
      });
      setCastHint(
        next
          ? 'Bottom notice bar & clock enabled — physical TVs update within 3s.'
          : 'Bottom notice bar hidden — clean fullscreen media synced to all TVs within 3s.'
      );
      window.setTimeout(() => setCastHint(''), 4000);
    } catch {
      // ignore transient network error
    }
  };

  /* Tell the pairing chip whether the glass is free, so the code can be large while nothing is on the
     screen and get out of the way the moment signage or a lecture arrives. Only a display whose own
     screen row was found counts: before that the player is still working out which screen it is, and a
     card flashing over the loading screen is worse than no card. A screen that has been switched off in
     Screen Management is left alone too — the server refuses to issue it a code, and the standby notice
     is the correct thing for a person to read. */
  useEffect(() => {
    const freeOfOwnContent = Boolean(activeScreen)
      && activeScreen.isActive !== false
      && (!currentSlide || !currentSlide.media);
    const pictureOnAir = castReceiver.state.status === 'receiving';
    markDisplayIdle(freeOfOwnContent && !pictureOnAir);
  }, [activeScreen, castReceiver.state.status, currentSlide]);

  if (activeScreen && activeScreen.isActive === false) {
    return (
      <div className="fixed inset-0 bg-[#1A0B2E] text-white flex flex-col items-center justify-center space-y-4 p-6 text-center">
        <Monitor className="w-16 h-16 text-[#EEE3B0]/70" />
        <h2 className="text-2xl font-bold font-display">Screen in Standby Mode</h2>
        <p className="text-white/70 text-sm max-w-md">
          {activeScreen.id} ({activeScreen.name}) is currently deactivated from Screen Management. Reactivate it from the dashboard to resume playback.
        </p>
        {!isKioskMode && (
          <button
            onClick={onExit}
            className="mt-4 px-4 py-2 bg-[#500071] rounded-lg text-white font-medium hover:bg-[#8A2A78] cursor-pointer"
          >
            Exit to Dashboard
          </button>
        )}
      </div>
    );
  }

  if (!currentSlide || !currentSlide.media) {
    /* A display with no playlist is still a cast target. This branch used to replace the whole page,
       so the cast layer (which lives in the main return below) was never mounted here and a faculty
       cast arrived on a screen that kept showing this notice - exactly the room-355 symptom. The
       overlay is a sibling rather than a child so the card's space-y-5 cannot nudge the full-screen
       video out of place. */
    return (
      <>
        {castReceiverOn && (
          <CastReceiverOverlay
            state={castReceiver.state}
            videoRef={castReceiver.videoRef}
            screenName={activeScreen?.name}
            onPlay={castReceiver.resume}
          />
        )}
        <div className="fixed inset-0 bg-[#1A0B2E] text-white flex flex-col items-center justify-center space-y-5 p-6 text-center">
        <Monitor className="w-16 h-16 text-[#EEE3B0] animate-pulse" />
        <h2 className="text-2xl font-bold font-display">
          {castReceiverOn
            ? 'Ready for Class Casting'
            : assignedPlaylist ? 'Playlist Has No Media Slides' : 'No Playlist Assigned'}
        </h2>
        <p className="text-white/75 text-sm max-w-md">
          {castReceiverOn ? (
            <>No playlist is assigned to <strong>{activeScreen?.id || selectedScreenId}</strong>, so this
              display is kept free for live lectures. Start a cast from the faculty laptop and it appears here.</>
          ) : (
            <>Screen <strong>{activeScreen?.id || selectedScreenId}</strong> ({activeScreen?.name || 'TV'}) currently has{' '}
              {assignedPlaylist ? `empty playlist "${assignedPlaylist.name}"` : 'no playlist assigned'}.</>
          )}
        </p>
        {!isKioskMode && (
          <div className="bg-black/40 border border-white/15 rounded-xl p-4 space-y-3 w-full max-w-md text-left">
            <div>
              <label className="block text-xs text-[#EEE3B0] font-semibold mb-1">
                Switch Preview Screen
              </label>
              <select
                value={selectedScreenId}
                onChange={(e) => {
                  setSelectedScreenId(e.target.value);
                  setCurrentSlideIndex(0);
                  setSlideProgress(0);
                }}
                className="w-full bg-[#290044] border border-white/20 rounded-lg px-3 py-2 text-xs text-white focus:outline-none cursor-pointer"
              >
                {currentScreens.map((scr) => (
                  <option key={scr.id} value={scr.id}>
                    {scr.id} — {scr.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs text-[#EEE3B0] font-semibold mb-1">
                Assign &amp; Push Playlist to {activeScreen?.id || selectedScreenId}
              </label>
              <select
                value={activeScreen?.assignedPlaylistId || ''}
                onChange={(e) => handleAssignPlaylistToActiveScreen(e.target.value || null)}
                className="w-full bg-[#290044] border border-[#8A2A78] rounded-lg px-3 py-2 text-xs text-white focus:outline-none cursor-pointer"
              >
                <option value="">-- Select a Playlist --</option>
                {currentPlaylists.map((pl) => (
                  <option key={pl.id} value={pl.id}>
                    {pl.name} ({pl.items.length} slides)
                  </option>
                ))}
              </select>
            </div>
            <div className="pt-1 flex justify-end">
              <button
                onClick={onExit}
                className="px-4 py-2 bg-[#500071] rounded-lg text-xs text-white font-semibold hover:bg-[#8A2A78] cursor-pointer"
              >
                Exit to Dashboard
              </button>
            </div>
          </div>
        )}
        </div>
      </>
    );
  }

  const media = currentSlide.media;

  // Bar text: a custom message from "TV Bar Notification Setting" wins; otherwise the live playlist/slide text.
  const tvBarCustom = (tvBarCfg.text || '').trim();
  const tickerMessage = tvBarCustom
    ? `${tvBarCustom} •`
    : `📢 [${assignedPlaylist?.name}] — ${media.title} • ${media.description || 'Welcome to D.Y. Patil International University Campus Network'} •`;
  const isVideoFileUrl = (url?: string | null) =>
    Boolean(url && /\.(mp4|webm|mov|m4v)(\?|$)/i.test(url.trim()));
  const isActualVideo = media.type === 'Video' && isVideoFileUrl(media.fileUrl);
  const rawImageSource =
    media.thumbnailUrl ||
    media.fileUrl ||
    `/src/assets/images/${media.fileName}`;
  const imageSource = formatMediaUrl(rawImageSource);
  const videoSrc = formatMediaUrl(media.fileUrl);
  const videoPoster = isVideoFileUrl(media.thumbnailUrl) ? undefined : imageSource || undefined;

  return (
    <div
      onMouseMove={handleRevealControls}
      onTouchStart={handleRevealControls}
      className="fixed inset-0 w-screen h-screen z-50 bg-black select-none overflow-hidden flex flex-col"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: '100vw',
        height: '100vh',
        zIndex: 50,
        backgroundColor: '#000000',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        userSelect: 'none',
        cursor: showControls && !isKioskMode ? 'default' : 'none',
      }}
    >
      {/* Remote-control overlays (sent from the Control Center) */}
      {remoteMessage && (
        <div
          className={`absolute left-0 right-0 top-0 z-[70] px-10 py-6 text-center text-3xl font-bold leading-snug text-white shadow-2xl ${
            remoteMessage.urgent ? 'bg-red-600' : 'bg-blue-700'
          }`}
        >
          {remoteMessage.text}
        </div>
      )}
      {identifying && (
        <div className="absolute inset-0 z-[80] flex flex-col items-center justify-center bg-[#1A0B2E]/95 text-center">
          <div className="text-5xl font-bold text-[#EEE3B0]">{activeScreen?.name || 'NEXORA Display'}</div>
          <div className="mt-4 text-3xl text-white">{activeScreen?.id}</div>
        </div>
      )}

      {/* Main Playback Area */}

      {/* Cast Mode Toast Hint */}
      {castHint && (
        <div className="absolute top-6 left-1/2 -translate-x-1/2 z-50 bg-[#290044]/95 border border-[#EEE3B0]/50 text-[#EEE3B0] px-4 py-2.5 rounded-xl text-xs font-medium shadow-xl max-w-md text-center">
          {castHint}
        </div>
      )}

      {/* Smart Cast receiver: Ready to Cast / Waiting / Connecting / Receiving / Lost / Ended */}
      {castReceiverOn && (
        <CastReceiverOverlay
          state={castReceiver.state}
          videoRef={castReceiver.videoRef}
          screenName={activeScreen?.name}
          onPlay={castReceiver.resume}
        />
      )}

      {/* Floating Header Controls (Hidden in Kiosk Mode; Appears on Hover / Tap otherwise) */}
      {!isKioskMode && (
        <div
          className={`absolute top-4 left-4 right-4 z-40 flex items-center justify-between gap-2 transition-opacity duration-300 ${
            showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        >
          <div className="flex items-center gap-3 bg-black/70 backdrop-blur-md px-4 py-2 rounded-xl border border-white/10 text-white flex-wrap">
            <button
              onClick={onExit}
              className="flex items-center gap-2 text-sm text-[#EEE3B0] hover:text-white font-medium cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              Dashboard
            </button>
            <span className="text-white/30">|</span>
            <div className="flex items-center gap-2 text-xs">
              <Wifi className="w-3.5 h-3.5 text-emerald-400" />
              <span>Control TV:</span>
              <select
                value={selectedScreenId}
                onChange={(e) => {
                  setSelectedScreenId(e.target.value);
                  setCurrentSlideIndex(0);
                  setSlideProgress(0);
                }}
                className="bg-white/10 border border-white/20 rounded px-2 py-1 text-xs text-white focus:outline-none cursor-pointer"
              >
                {currentScreens.map((scr) => (
                  <option key={scr.id} value={scr.id} className="bg-[#290044] text-white">
                    {scr.id} — {scr.name}
                  </option>
                ))}
              </select>
            </div>
            <span className="text-white/30 hidden sm:inline">|</span>
            <div className="hidden sm:flex items-center gap-1.5 bg-[#500071] px-2.5 py-1 rounded-lg border border-[#8A2A78] text-xs font-semibold text-[#EEE3B0]">
              <ListVideo className="w-3.5 h-3.5 shrink-0" />
              <span>Playlist:</span>
              <select
                value={effectivePlaylistId || ''}
                onChange={(e) => handleAssignPlaylistToActiveScreen(e.target.value || null)}
                title="Change which playlist this screen plays (updates physical TV in 3s)"
                className="bg-transparent text-[#EEE3B0] font-semibold focus:outline-none cursor-pointer"
              >
                <option value="" className="bg-[#290044] text-white">
                  Unassigned
                </option>
                {currentPlaylists.map((pl) => (
                  <option key={pl.id} value={pl.id} className="bg-[#290044] text-white">
                    {pl.name}
                  </option>
                ))}
              </select>
            </div>
            {activeCampaign && (
              <span
                className="hidden md:inline-flex items-center gap-1 text-[11px] text-[#290044] bg-[#EEE3B0] px-2 py-0.5 rounded-md font-semibold"
                title={`Active scheduled campaign (${activeCampaign.startTime}–${activeCampaign.endTime})`}
              >
                Scheduled: {activeCampaign.name}
              </span>
            )}
            {wakeLockActive && (
              <span className="hidden md:inline-flex items-center gap-1 text-[11px] text-emerald-300 bg-emerald-500/15 border border-emerald-400/30 px-2 py-0.5 rounded-md">
                Screen Awake
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 bg-black/70 backdrop-blur-md px-3 py-2 rounded-xl border border-white/10 text-white">
            {slides.length > 1 && (
              <button
                onClick={() => {
                  setCurrentSlideIndex((prev) => (prev - 1 + slides.length) % slides.length);
                  setSlideProgress(0);
                }}
                className="p-1.5 rounded-lg hover:bg-white/20 text-white/90 cursor-pointer"
                title="Previous Slide (Left Arrow)"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
            )}
            <button
              onClick={() => setIsPlaying((p) => !p)}
              className="p-1.5 rounded-lg hover:bg-white/20 text-white/90 cursor-pointer"
              title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
            >
              {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
            </button>
            {slides.length > 1 && (
              <button
                onClick={() => {
                  setCurrentSlideIndex((prev) => (prev + 1) % slides.length);
                  setSlideProgress(0);
                }}
                className="p-1.5 rounded-lg hover:bg-white/20 text-white/90 cursor-pointer"
                title="Next Slide (Right Arrow)"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            )}
            {isActualVideo && (
              <button
                onClick={() => setIsMuted((m) => !m)}
                className="p-1.5 rounded-lg hover:bg-white/20 text-white/90 cursor-pointer"
                title={isMuted ? 'Unmute' : 'Mute'}
              >
                {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
            )}
            <button
              onClick={handleToggleTickerBar}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                liveShowTicker
                  ? 'hover:bg-white/20 text-[#EEE3B0]'
                  : 'bg-[#500071] text-white border border-[#8A2A78]'
              }`}
              title={
                liveShowTicker
                  ? 'Hide bottom notice bar & clock (Full-screen media)'
                  : 'Show bottom notice bar & clock'
              }
            >
              {liveShowTicker ? (
                <>
                  <PanelBottomClose className="w-3.5 h-3.5" />
                  <span className="hidden md:inline">Hide Bar</span>
                </>
              ) : (
                <>
                  <PanelBottomOpen className="w-3.5 h-3.5" />
                  <span className="hidden md:inline">Show Bar</span>
                </>
              )}
            </button>
            <button
              onClick={activateCastMode}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                isCastMode
                  ? 'bg-emerald-600/80 text-white'
                  : 'hover:bg-white/20 text-[#EEE3B0]'
              }`}
              title="Clean Fullscreen Cast View (Option 3: Screen Mirror / Cast)"
            >
              <Cast className="w-3.5 h-3.5" />
              <span className="hidden md:inline">Cast View</span>
            </button>
            <button
              onClick={() => {
                setIsKioskMode(true);
                setShowControls(false);
                void enterFullSurface().then(setIsFullscreen);
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg hover:bg-white/20 text-white/90 text-xs font-medium cursor-pointer"
              title="Lock Kiosk Mode (Option 2: 24/7 TV Signage — Triple-tap DYP logo to unlock)"
            >
              <Lock className="w-3.5 h-3.5" />
              <span className="hidden md:inline">Kiosk Lock</span>
            </button>
            <button
              onClick={() => setShowControls(false)}
              className="p-1.5 rounded-lg hover:bg-white/20 text-white/80 cursor-pointer"
              title="Hide Controls Now"
            >
              <EyeOff className="w-4 h-4" />
            </button>
            <button
              onClick={toggleFullscreen}
              className="p-1.5 rounded-lg hover:bg-white/20 text-white/90 cursor-pointer"
              title="Toggle Fullscreen (F11)"
            >
              {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
            </button>
          </div>
        </div>
      )}

      {/* Main Playback Area (100% Contained Fullscreen Media — inline CSS guarantees fit even on older TV WebViews) */}
      <div
        onClick={isKioskMode && !liveShowTicker ? handleLogoTap : undefined}
        className="flex-1 min-h-0 min-w-0 relative bg-[#0F051D] overflow-hidden"
        style={{
          flex: '1 1 0%',
          minHeight: 0,
          minWidth: 0,
          position: 'relative',
          backgroundColor: '#0F051D',
          overflow: 'hidden',
          width: '100%',
          // Base layer: the same image drawn plain with cover directly on the stage, so
          // the letterbox still shows the image on TVs (e.g. Google TV) whose GPU clips
          // the big blurred layer; where blur works it simply paints over this.
          ...(!isActualVideo && imageSource
            ? {
                backgroundImage: `url("${imageSource}")`,
                backgroundSize: 'cover',
                backgroundPosition: 'center',
              }
            : null),
        }}
      >
        {/* Blurred copy of the image fills the letterbox instead of flat purple */}
        {!isActualVideo && imageSource && (
          <React.Fragment key={`bg-${media.id}`}>
            <StageBlurCanvas url={imageSource} />
            <img
              src={imageSource}
              alt=""
              aria-hidden="true"
              draggable={false}
              decoding="async"
              style={{
                position: 'absolute',
                top: '-8%',
                left: '-8%',
                width: '116%',
                height: '116%',
                objectFit: 'cover',
                filter: 'blur(26px) saturate(1.08) brightness(0.92)',
                WebkitFilter: 'blur(26px) saturate(1.08) brightness(0.92)',
                pointerEvents: 'none',
              }}
              onError={(e) => {
                e.currentTarget.style.display = 'none';
              }}
            />
            <div
              aria-hidden="true"
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                backgroundColor: 'rgba(15, 5, 29, 0.25)',
                pointerEvents: 'none',
              }}
            />
          </React.Fragment>
        )}
        <div
          className="absolute inset-0 flex items-center justify-center p-0 overflow-hidden"
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 0,
            overflow: 'hidden',
          }}
        >
          {isActualVideo ? (
            <video
              ref={videoRef}
              key={media.id}
              src={videoSrc}
              poster={videoPoster}
              preload="auto"
              autoPlay
              muted={isMuted}
              playsInline
              loop={Boolean(currentSlide.loopVideo) || slides.length === 1}
              disablePictureInPicture
              controlsList="nodownload noremoteplayback nofullscreen"
              onCanPlay={(e) => {
                if (isPlaying && e.currentTarget.paused) {
                  e.currentTarget.play().catch(() => {});
                }
              }}
              onError={() => {
                // Unplayable file: skip instead of freezing on a black frame.
                if (slides.length > 1) setCurrentSlideIndex((prev) => (prev + 1) % slides.length);
              }}
              onEnded={() => {
                if (!currentSlide.loopVideo && slides.length > 1) {
                  setCurrentSlideIndex((prev) => (prev + 1) % slides.length);
                }
              }}
              className="w-full h-full max-w-full max-h-full object-contain"
              style={{
                width: '100%',
                height: '100%',
                maxWidth: '100%',
                maxHeight: '100%',
                objectFit: 'contain',
                display: 'block',
                backgroundColor: '#000000',
                transform: 'translateZ(0)',
                willChange: 'transform',
              }}
            />
          ) : (
            <img
              key={media.id}
              src={imageSource}
              alt={media.title}
              decoding="async"
              className="w-full h-full max-w-full max-h-full object-contain select-none transition-opacity duration-200"
              style={{
                width: '100%',
                height: '100%',
                maxWidth: '100%',
                maxHeight: '100%',
                objectFit: 'contain',
                display: 'block',
              }}
              onError={(e) => {
                // Neutral placeholder so a missing upload never becomes a broken-image icon or a retry loop.
                e.currentTarget.onerror = null;
                e.currentTarget.src =
                  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 9'><rect width='16' height='9' fill='%23290044'/></svg>";
              }}
            />
          )}
        </div>

        {/* Optional Campaign QR Code Overlay (bottom-right inside stage) */}
        {campaignQrDataUrl && (
          <div
            className="absolute bottom-5 right-5 z-20 bg-white/95 text-[#1A1025] rounded-2xl p-2.5 shadow-2xl border-2 border-[#500071]/25 text-center max-w-[160px]"
            style={{
              position: 'absolute',
              right: '20px',
              bottom: '20px',
              zIndex: 20,
              backgroundColor: 'rgba(255, 255, 255, 0.96)',
              color: '#1A1025',
              borderRadius: '14px',
              padding: '10px',
              textAlign: 'center',
              maxWidth: '160px',
            }}
          >
            <img
              src={campaignQrDataUrl}
              alt={activeQrLabel}
              className="w-28 h-28 mx-auto block rounded-md"
              style={{ width: '116px', height: '116px', display: 'block', margin: '0 auto' }}
            />
            <p
              className="mt-1.5 text-[11px] font-bold text-[#290044] leading-tight break-words"
              style={{ marginTop: '6px', fontSize: '11px', fontWeight: 700, color: '#290044' }}
            >
              {activeQrLabel}
            </p>
          </div>
        )}

        {/* Slide & Playlist Counter Overlay Badge */}
        {!isKioskMode && (
          <div
            className={`absolute ${
              campaignQrDataUrl ? 'bottom-5 left-6' : liveShowTicker ? 'bottom-20 right-6' : 'bottom-6 right-6'
            } z-20 bg-black/70 backdrop-blur-md border border-white/10 text-white/90 px-3 py-1.5 rounded-lg text-xs font-mono transition-opacity duration-300 flex items-center gap-2 ${
              showControls ? 'opacity-100' : 'opacity-0'
            }`}
          >
            <ListVideo className="w-3.5 h-3.5 text-[#EEE3B0]" />
            <span>
              {assignedPlaylist?.name} · Slide {currentSlideIndex + 1} of {slides.length} ({currentSlide.displayDurationSeconds}s)
            </span>
          </div>
        )}
      </div>

      {/* Campus Signage Bottom Ticker Bar (Optional — controlled from TV Bar toggle or Settings) */}
      {liveShowTicker && (
      <footer
        className="h-11 bg-white text-black flex items-center justify-between px-4 border-t border-black/10 shrink-0 z-30"
        style={{
          height: '44px',
          minHeight: '44px',
          backgroundColor: '#FFFFFF',
          color: '#111111',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingLeft: '16px',
          paddingRight: '16px',
          borderTop: '1px solid rgba(0, 0, 0, 0.12)',
          flexShrink: 0,
          zIndex: 30,
        }}
      >
        {/* Left: Brand Identity & Live Screen Info (Triple-tap DYP badge to unlock Kiosk mode) */}
        <div
          className="flex items-center gap-3"
          style={{ display: 'flex', alignItems: 'center', gap: '12px' }}
        >
          <button
            type="button"
            onClick={handleLogoTap}
            title={isKioskMode ? 'Triple-tap to unlock Kiosk Controls' : 'D.Y. Patil International University'}
            className="flex items-center justify-center cursor-default bg-transparent"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: 'transparent',
              border: 'none',
              padding: 0,
            }}
          >
            <img
              src={tvBarCfg.logoDataUrl || '/dypiu-logo-full.png?v=2'}
              alt="D.Y. Patil International University logo"
              draggable={false}
              style={{
                height: '34px',
                width: 'auto',
                objectFit: 'contain',
                display: 'block',
                pointerEvents: 'none',
              }}
            />
          </button>
          <div className="hidden sm:block">
            <p
              className="font-bold text-sm tracking-tight font-display leading-tight"
              style={{ margin: 0, fontWeight: 700, fontSize: '13px', color: '#111111' }}
            >
              D.Y. Patil International University
            </p>
            <p
              className="text-xs leading-tight"
              style={{ margin: 0, fontSize: '12px', color: '#555555' }}
            >
              {activeScreen?.name} · {activeScreen?.building} ({activeScreen?.floor})
            </p>
          </div>
        </div>

        {/* Center: Live Scrolling Notice Ticker showing Active Playlist & Slide */}
        <NoticeTape fallback={tickerMessage} always={tvBarCustom} bold={tvBarCfg.bold} />

        {/* Right: Isolated Real-time Clock (hidden when "Show time" is off in TV Bar Notification Setting) */}
        {tvBarCfg.showTime !== false && <LiveClock />}
      </footer>
      )}
    </div>
  );
};
