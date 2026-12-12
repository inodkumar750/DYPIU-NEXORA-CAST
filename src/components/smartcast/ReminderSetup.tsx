/**
 * Reminders, in the faculty's own words: what will reach this laptop, and what still cannot.
 *
 * Every line reports a real state (the notification permission, whether the Nexora desktop app
 * answers on this laptop, whether this server can actually send mail). Nothing here claims a
 * reminder will arrive on a laptop that is switched off.
 *
 * The browser's own routes to a closed window (installing the portal as an app, and Web Push) are
 * gone: they only worked on a secure address, which the campus address is not, and installing the
 * portal put a second Nexora icon on the desktop that did nothing the desktop app does not do
 * better. The desktop app is the one way to be reminded with every window shut.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { BellRing, CheckCircle2, ChevronUp, Download } from 'lucide-react';
import { CastButton, CastCard } from './castUi';
import {
  CastAppInfo,
  CastAppPlatform,
  downloadDesktopApp,
  getCastAppInstallers,
  getMailStatus,
  MailStatus,
} from '../../api/castingApi';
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
  const [desktop, setDesktop] = useState<boolean | null>(null);
  const [mail, setMail] = useState<MailStatus | null>(null);
  const [apps, setApps] = useState<Record<CastAppPlatform, CastAppInfo> | null>(null);
  const [saving, setSaving] = useState<CastAppPlatform | ''>('');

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
          <Dot ok={permission === 'granted'} warn={permission === 'default' && desktop !== true} />
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[#290044]">
              Browser notifications — only while this page is open
            </p>
            <p className="text-[12px] leading-snug text-[#645573]">
              {permission === 'granted'
                ? 'Allowed. A reminder appears 10 minutes before class and again when it starts.'
                : permission === 'denied'
                  ? 'Blocked for this site. Reminders still appear inside this page.'
                  : permission === 'unsupported'
                    ? 'This browser has no notification support.'
                    : 'Not allowed for this site, so this page cannot pop up a message of its own. This does not affect the Nexora desktop app below — it draws its own reminder card and needs nothing from the browser.'}
            </p>
            <p className="text-[12px] leading-snug text-[#8A7A98]">
              {permission === 'granted'
                ? 'Handy while the page is open; the desktop app still covers the times it is shut.'
                : 'Only worth allowing if you keep this page open during the day. The desktop app is what reminds you with the page closed.'}
            </p>
            {permission === 'default' && (
              <CastButton className="mt-2" onClick={() => onAskPermission()}>
                <BellRing className="w-3.5 h-3.5" /> Allow notifications in this browser
              </CastButton>
            )}
          </div>
        </div>

        <div className="flex items-start gap-2.5">
          <Dot ok={desktop === true} warn={desktop === null} />
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[#290044]">Nexora desktop app — this is what reminds you</p>
            <p className="text-[12px] leading-snug text-[#645573]">
              {desktop === true
                ? 'Running on this laptop. It works out your own classes from the campus server and shows a reminder card in the corner of your screen 10 minutes before a lecture and again when it starts, with every Nexora window closed — click the card and the Faculty Portal opens. This page only had to be open once, while you were signed in, to hand the app its session. Keep it in the tray; if you have just installed a newer build, run its Desktop or Start-menu shortcut again so the new one is the one that is running.'
                : desktop === false
                  ? 'Not running on this laptop. Install it once below: it puts a Nexora Smart Cast icon on your Desktop, starts by itself when Windows starts, and shows a reminder card in the corner of your screen 10 minutes before every class — click the card and the Faculty Portal opens. No browser window has to stay open. It needs this page open once, signed in, so it can pick up your session.'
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

            {apps && apps.windows?.available && (
              <p className="mt-2 text-[11px] leading-snug text-[#8A7A98]">
                Your browser will warn you about the download — it says the file is “not commonly
                downloaded”, because this installer is new and comes from a college address rather than
                from the internet’s big app stores. Nothing is wrong with it. In that warning choose
                <span className="font-semibold text-[#645573]"> Keep</span> (Chrome keeps it in your
                Downloads folder), then run it, and if Windows shows a blue “protected your PC” screen
                choose <span className="font-semibold text-[#645573]">More info</span> then{' '}
                <span className="font-semibold text-[#645573]">Run anyway</span>. It installs for you
                alone, so it never asks for an admin password.
              </p>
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

        <p className="flex items-start gap-2 text-[12px] leading-snug text-[#8A7A98]">
          <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0 text-emerald-600" />
          The classroom display is told about the class too, so a lecture is announced even if every
          laptop here is switched off.
        </p>
      </div>
    </CastCard>
  );
};
