/**
 * Timetable reminders for the signed-in faculty member.
 *
 * The server decides who is due what (only the assigned faculty ever sees a lecture),
 * this hook only polls /me/alerts and turns each new alert into an in-app message plus a
 * desktop notification. That notification can only be shown while a window of this page is open
 * (see ../cast/portalApp), which is why the same alert is also posted to the installed desktop app
 * (see ../cast/desktopBridge): the app is what reminds a faculty whose browser is shut, by asking
 * this same endpoint on its own.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { CastAlert, getFacultyAlerts } from '../api/castingApi';
import { closePortalNotification, showPortalNotification } from './portalApp';
import { notifyDesktop } from './desktopBridge';

export type Permission = 'default' | 'granted' | 'denied' | 'unsupported';

const permission = (): Permission =>
  typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;

export interface FacultyAlerts {
  alerts: CastAlert[];
  permission: Permission;
  askPermission: () => Promise<Permission>;
  refresh: () => Promise<void>;
}

export function useFacultyAlerts(onNew?: (a: CastAlert) => void): FacultyAlerts {
  const [alerts, setAlerts] = useState<CastAlert[]>([]);
  const [perm, setPerm] = useState<Permission>(permission);
  const fired = useRef<Set<string>>(new Set());
  /** lecture id -> the notification tag currently on screen for it, so it can be taken back down. */
  const shown = useRef<Map<string, string>>(new Map());
  const notice = useRef(onNew);
  notice.current = onNew;

  const refresh = useCallback(async () => {
    let list: CastAlert[] = [];
    try {
      list = await getFacultyAlerts();
    } catch {
      return; // silent: polling only
    }
    setAlerts(list);

    /* A class that has left the list is one the server no longer wants reminded: the teacher opened a
       cast for it, it was cancelled, or the period is over. Its reminder goes off by itself instead of
       staying on the desktop until somebody clicks it — that is the "it stops automatically" half of the
       rule, and it works even for the notification the server pushed, because both use the same tag. */
    const stillDue = new Set(list.map((a) => a.lectureId));
    for (const [lectureId, tag] of [...shown.current]) {
      if (stillDue.has(lectureId)) continue;
      shown.current.delete(lectureId);
      void closePortalNotification(tag);
    }

    for (const a of list) {
      // The nudge is the stamp of the reminder that produced this alert; the server moves it every
      // reminderRepeatMinutes while the class is not being cast, so a repeat is a new key — one reminder
      // per nudge, not one per poll (the poll is every 30 s) and not one per class.
      const key = `${a.lectureId}-${a.kind}-${a.nudge}`;
      if (fired.current.has(key)) continue;
      fired.current.add(key);
      notice.current?.(a);
      const title = a.kind === 'lecture-soon' ? 'Lecture starting soon' : 'Your lecture has started';
      // One tag per class: each reminder replaces the last instead of stacking a row of them, and the
      // started-with-no-picture reminder stays on screen until the cast opens (or the class ends).
      const tag = `lecture-${a.lectureId}`;
      shown.current.set(a.lectureId, tag);
      void showPortalNotification(title, a.text, tag, a.kind === 'lecture-start');
      // And to the installed Nexora app, which can notify even though a plain http:// LAN address
      // cannot use Web Push. Silent when the app is not installed.
      notifyDesktop(title, a.text);
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 30_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const askPermission = useCallback(async (): Promise<Permission> => {
    if (typeof Notification === 'undefined') return 'unsupported';
    try {
      const r = await Notification.requestPermission();
      setPerm(r);
      return r;
    } catch {
      return permission();
    }
  }, []);

  return { alerts, permission: perm, askPermission, refresh };
}
