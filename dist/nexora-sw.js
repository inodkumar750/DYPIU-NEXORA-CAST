/*
 * Retired: the Nexora Faculty Portal is no longer installed as a browser app.
 *
 * This file used to keep a Nexora window alive with the browser closed (Web Push) and open the
 * portal when a reminder was clicked. Class reminders now come from the installed Nexora Smart Cast
 * desktop app, so a portal install is only a second icon that does less. Lectures are still
 * announced to the classroom display and by e-mail from the server, so nothing is lost.
 *
 * The file stays at the same address so a machine that installed the portal earlier updates this
 * worker, and the first thing the updated worker does is take itself away: it gives up its push
 * subscription (the server stops queueing reminders to this browser), closes the reminders it was
 * still holding and unregisters. After that there is no Nexora service worker on that machine at
 * all. A machine that never installed anything never fetches this file.
 */

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const sub = await self.registration.pushManager.getSubscription();
        if (sub) await sub.unsubscribe();
      } catch (e) {
        /* nothing subscribed, or the browser refused — unregistering below still stands */
      }
      try {
        const notes = await self.registration.getNotifications();
        notes.forEach((n) => n.close());
      } catch (e) {
        /* no notifications to take down */
      }
      try {
        await self.registration.unregister();
      } catch (e) {
        /* nothing to unregister */
      }
      self.skipWaiting();
    })()
  );
});

/* No push handler, no notificationclick handler, no fetch intercept: this worker only says goodbye. */
