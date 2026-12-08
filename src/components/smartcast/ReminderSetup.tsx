/**
 * Reminders, in the faculty's own words: what will reach this laptop, and what still cannot.
 *
 * Every line reports a real browser or server state (the install prompt, the notification
 * permission, the push subscription the server actually holds). Nothing here claims a reminder
 * will arrive on a laptop that is switched off, and nothing hides the fact that a browser only
 * allows install and push on a secure address.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { BellRing, CheckCircle2, ChevronUp, Download, MonitorSmartphone, ShieldAlert, XCircle } from 'lucide-react';
import { CastButton, CastCard } from './castUi';
import {
  armBrowserPush,
  CastAppInfo,
  CastAppPlatform,
  disarmBrowserPush,
  downloadDesktopApp,
  getCastAppInstallers,
  getMailStatus,
  getPushDevices,
  MailStatus,
  PushDevice,
  sendPushTest,
} from '../../api/castingApi';
import { enablePortalApp, onPortalAppState, portalSupport, promptInstall } from '../../cast/portalApp';
import { desktopConnected } from '../../cast/desktopBridge';

type Permission = 'default' | 'granted' | 'denied' | 'unsupported';

interface Props {
  permission: Permission;
  onAskPermission: () => Promise<Permission>;
  pushToast?: (message: string, kind?: 'success' | 'error' | 'info') => void;
  /**
   * Given when the portal is open in its own Nexora window: the card is folded away there (the app
   * already delivers reminders), so this offers the way back to the short line. Omitted in a normal
   * browser tab, where the card stays open and needs no "hide".
   */
  onCollapse?: () => void;
}

const sizeText = (bytes?: number) =>
  !bytes ? '' : bytes > 1048576 ? ` (${(bytes / 1048576).toFixed(1)} MB)` : ` (${Math.max(1, Math.round(bytes / 1024))} KB)`;

const Dot = ({ ok, warn }: { ok: boolean; warn?: boolean }) => (
  <span
    className={`mt-0.5 w-2 h-2 shrink-0 rounded-full ${ok ? 'bg-emerald-500' : warn ? 'bg-amber-500' : 'bg-[#C9BBDA]'}`}
    aria-hidden
  />
);

export const ReminderSetup: React.FC<Props> = ({ permission, onAskPermission, pushToast, onCollapse }) => {
  const [app, setApp] = useState({ support: portalSupport(), installed: false, installReady: false, standalone: false });
  const [devices, setDevices] = useState<PushDevice[]>([]);
  const [desktop, setDesktop] = useState<boolean | null>(null);
  const [mail, setMail] = useState<MailStatus | null>(null);
  const [apps, setApps] = useState<Record<CastAppPlatform, CastAppInfo> | null>(null);
  const [saving, setSaving] = useState<CastAppPlatform | ''>('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  useEffect(() => {
    // One ping to 127.0.0.1 tells us whether the installed Nexora app is running here.
    let alive = true;
    desktopConnected().then((ok) => alive && setDesktop(ok));
    getCastAppInstallers().then((list) => alive && setApps(list)).catch(() => alive && setApps(null));
    getMailStatus().then((m) => alive && setMail(m)).catch(() => alive && setMail(null));
    return () => {
      alive = false;
    };
  }, []);

  /** The server hands over the real built file; if IT has not published one, there is nothing to offer. */
  const grab = useCallback(
    async (platform: CastAppPlatform) => {
      setSaving(platform);
      try {
        await downloadDesktopApp(platform);
        pushToast?.('The installer is in your Downloads folder. Run it and answer nothing but the prompts.', 'success');
      } catch (err) {
        pushToast?.((err as Error)?.message || 'Could not download the installer.', 'error');
      } finally {
        setSaving('');
      }
    },
    [pushToast]
  );

  useEffect(() => {
    let alive = true;
    enablePortalApp().then(() => {
      if (alive) onPortalAppState(setApp);
    });
    getPushDevices().then((list) => alive && setDevices(list)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const armed = devices.length > 0;
  const port = window.location.port ? `:${window.location.port}` : '';
  const portalUrl = `${window.location.protocol}//localhost${port}/?portal=1`;

  const install = useCallback(async () => {
    const accepted = await promptInstall();
    if (accepted) pushToast?.('Faculty Portal installed. Open it from your desktop or Start menu.', 'success');
  }, [pushToast]);

  const arm = useCallback(async () => {
    if (permission !== 'granted') {
      const granted = await onAskPermission();
      if (granted !== 'granted') {
        setNote('Notifications are blocked for this site, so the browser will not accept reminders.');
        return;
      }
    }
    setBusy(true);
    setNote('');
    const result = await armBrowserPush().catch((err) => ({ ok: false, status: 'failed', reason: err?.message || '' }));
    setBusy(false);
    if (result.ok) {
      setNote('');
      pushToast?.('Reminders will now arrive even when this window is closed.', 'success');
    } else if (result.status === 'unsupported') {
      setNote(`This address cannot install apps or receive reminders. Open ${portalUrl} on this laptop instead.`);
    } else {
      setNote(result.reason || 'This browser did not accept the subscription.');
    }
    getPushDevices().then(setDevices).catch(() => undefined);
  }, [onAskPermission, permission, portalUrl, pushToast]);

  const [testing, setTesting] = useState(false);

  const testPush = useCallback(async () => {
    setTesting(true);
    setNote('');
    try {
      const result = await sendPushTest();
      if (result.delivered > 0) {
        pushToast?.(`Test reminder sent to ${result.delivered} browser(s) by the browser itself, not by this page.`, 'success');
      } else {
        setNote(result.reason || 'The browser did not accept the test reminder.');
      }
      getPushDevices().then(setDevices).catch(() => undefined);
    } catch (err: any) {
      setNote(err?.message || 'The server could not send the test reminder.');
    } finally {
      setTesting(false);
    }
  }, [pushToast]);

  const disarm = useCallback(async () => {
    setBusy(true);
    await disarmBrowserPush();
    const list = await getPushDevices().catch(() => devices.filter((d) => d.id !== devices[0]?.id));
    setDevices(list || []);
    setBusy(false);
    pushToast?.('This browser will no longer receive reminders while closed.', 'info');
  }, [devices, pushToast]);

  return (
    <CastCard
      title="Class reminders"
      subtitle="How this laptop hears about a class: while you work, and with every Nexora window closed."
      action={onCollapse ? (
        <CastButton onClick={onCollapse}>
          <ChevronUp className="w-3.5 h-3.5" /> Hide
        </CastButton>
      ) : undefined}
    >
      <div className="space-y-3">
        <div className="flex items-start gap-2.5">
          <Dot ok={app.standalone} warn={!app.standalone && app.support === 'ok'} />
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[#290044]">Installed app</p>
            <p className="text-[12px] leading-snug text-[#645573]">
              {app.standalone
                ? 'Running as an installed app — its own window, its own taskbar button, and reminders carry the Nexora name and icon.'
                : app.installReady
                  ? 'Your browser is ready to install the portal as its own app. Do it: an installed Nexora app reminds you as Nexora, in its own window.'
                  : app.support === 'ok'
                    ? 'Not installed yet. Opened as a normal web page, Windows files the reminder under the browser that shows it — install it and it says Nexora, not the browser.'
                    : 'This address cannot install apps.'}
            </p>
            {!app.standalone && app.installReady && (
              <CastButton className="mt-2" tone="primary" onClick={install}>
                <Download className="w-3.5 h-3.5" /> Install Faculty Portal
              </CastButton>
            )}
            {!app.standalone && !app.installReady && app.support === 'ok' && (
              <p className="mt-1 text-[12px] text-[#8A7A98]">
                Or the browser menu (⋮) → Install Nexora Faculty Portal.
              </p>
            )}
          </div>
        </div>

        <div className="flex items-start gap-2.5">
          <Dot ok={permission === 'granted'} warn={permission === 'default'} />
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[#290044]">Desktop notifications</p>
            <p className="text-[12px] leading-snug text-[#645573]">
              {permission === 'granted'
                ? 'Allowed. A reminder appears 10 minutes before class and again when it starts.'
                : permission === 'denied'
                  ? 'Blocked for this site. Reminders still appear inside this page.'
                  : permission === 'unsupported'
                    ? 'This browser has no notification support.'
                    : 'Not allowed yet — nothing pops up on your desktop until you allow it.'}
            </p>
            {permission === 'default' && (
              <CastButton className="mt-2" onClick={() => onAskPermission()}>
                <BellRing className="w-3.5 h-3.5" /> Allow notifications
              </CastButton>
            )}
          </div>
        </div>

        <div className="flex items-start gap-2.5">
          <Dot ok={armed} warn={!armed && app.support === 'ok'} />
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[#290044]">Reminders with the browser closed</p>
            <p className="text-[12px] leading-snug text-[#645573]">
              {armed
                ? `Armed on ${devices.length} browser${devices.length === 1 ? '' : 's'} for your account. The browser wakes for the reminder and shows it as Nexora; no login, no open page. Your laptop still has to be on and online.`
                : app.support === 'ok'
                  ? 'Off. Once armed, the server sends the reminder to this laptop on its own — no login and no tab open at that moment.'
                  : `Not available on this address. Open ${portalUrl} (a browser allows push only on localhost or https), then arm it here.`}
            </p>
            {app.support === 'ok' && !armed && (
              <CastButton className="mt-2" tone="primary" busy={busy} onClick={arm}>
                <MonitorSmartphone className="w-3.5 h-3.5" /> Arm reminders
              </CastButton>
            )}
            {armed && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <CastButton tone="primary" busy={testing} onClick={testPush}>
                  <BellRing className="w-3.5 h-3.5" /> Send test reminder
                </CastButton>
                <CastButton busy={busy} onClick={disarm}>
                  <XCircle className="w-3.5 h-3.5" /> Turn off on this browser
                </CastButton>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-start gap-2.5">
          <Dot ok={desktop === true} warn={desktop === null} />
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[#290044]">Nexora desktop app</p>
            <p className="text-[12px] leading-snug text-[#645573]">
              {desktop === true
                ? 'Running on this laptop, so a reminder also appears as a Windows/macOS notification — including on the plain campus address, where the browser itself cannot deliver them.'
                : desktop === false
                  ? 'Not running on this laptop. IT can install NexoraSmartCastSetup.exe (Windows) or Nexora Smart Cast (Mac); it adds reminders that work on this campus address.'
                  : 'Checking this laptop…'}
            </p>

            {apps && (apps.windows?.available || apps.mac?.available) && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {apps.windows?.available && (
                  <CastButton tone="primary" busy={saving === 'windows'} onClick={() => grab('windows')}>
                    <Download className="w-3.5 h-3.5" /> Install on this laptop (Windows){sizeText(apps.windows.size)}
                  </CastButton>
                )}
                {apps.mac?.available && (
                  <CastButton busy={saving === 'mac'} onClick={() => grab('mac')}>
                    <Download className="w-3.5 h-3.5" /> Download for Mac{sizeText(apps.mac.size)}
                  </CastButton>
                )}
                <span className="text-[11px] text-[#8A7A98]">
                  It installs for you alone, needs no admin password, and can be removed from your own apps list.
                </span>
              </div>
            )}

            {apps && !apps.windows?.available && !apps.mac?.available && (
              <p className="mt-2 text-[12px] leading-snug text-[#8A7A98]">
                No installer has been published on this server yet. IT builds it once
                (desktop\win\build.ps1 on Windows, desktop/mac/build-mac.sh on a Mac) and puts the file in
                desktop/installs/ — after that the button appears here and faculty can download it themselves.
              </p>
            )}

            {apps && apps.windows?.available && !apps.mac?.available && (
              <p className="mt-2 text-[11px] leading-snug text-[#8A7A98]">
                The Mac version has to be built on a Mac; when it is on the server it appears next to this button.
              </p>
            )}

            {apps?.windows?.updated && (
              <p className="mt-1 text-[11px] text-[#8A7A98]">
                Windows build dated {String(apps.windows.updated).slice(0, 10)}.
              </p>
            )}
          </div>
        </div>

        <div className="flex items-start gap-2.5">
          <Dot ok={Boolean(mail?.ready && mail.to)} warn={!mail || !mail.ready || !mail.to} />
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[#290044]">E-mail reminders</p>
            <p className="text-[12px] leading-snug text-[#645573]">
              {mail === null
                ? 'Could not ask this server about mail delivery.'
                : mail.ready && mail.to
                  ? `On. The same reminder is also mailed to ${mail.to} — shortly before the class and again when it starts, whether or not this laptop is awake.`
                  : mail.ready
                    ? 'The college mail server is set up on this server, but your account has no e-mail address, so there is nowhere to send it. The admin fills it in under User Management.'
                    : 'Not running yet: this server has no college mail server set on it (IT enters SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM once). Until then a lecture records "reminder-email-skipped" in the cast log instead of pretending it was mailed — and every class waiting to be mailed goes out as soon as those values are filled in.'}
            </p>
          </div>
        </div>

        {note && (
          <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] leading-snug text-[#7A4B00]">
            <ShieldAlert className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            {note}
          </p>
        )}

        <p className="flex items-start gap-2 text-[12px] leading-snug text-[#8A7A98]">
          <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0 text-emerald-600" />
          The classroom display is told about the class too, so a lecture is announced even if every
          laptop here is switched off.
        </p>
      </div>
    </CastCard>
  );
};
