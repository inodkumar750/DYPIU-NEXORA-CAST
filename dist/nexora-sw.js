/*
 * Nexora Faculty Portal service worker.
 *
 * It exists for two things only: to receive Web Push messages when no tab is open, and to open the
 * Faculty Portal when one of their notifications is clicked. Requests are passed straight to the
 * network — nothing here is cached, so the classroom players and the admin CMS always get fresh
 * content and this worker can never make a screen show yesterday's schedule.
 */

// An updated worker takes over as soon as it is installed; no claim(), so already-open tabs
// (a classroom player, for instance) keep running exactly as they were until they reload.
self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Nexora Smart Cast', body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'Nexora Smart Cast';
  const options = {
    body: data.body || '',
    tag: data.tag || 'nexora-smart-cast',
    // A square Nexora picture: the college emblem is 397x426, and Windows clips a non-square icon
    // into a square slot, which made the reminder look like somebody else's notification.
    icon: '/nexora-appicon-192.png',
    badge: '/nexora-appicon-192.png',
    data: { url: data.url || '/?portal=1' },
    requireInteraction: Boolean(data.sticky),
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/?portal=1';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      // Reuse a portal tab that is already open rather than stacking a second window.
      for (const client of list) {
        if ('focus' in client && client.url.includes('/?portal=1')) return client.focus();
      }
      for (const client of list) {
        if ('focus' in client) return client.focus().then((c) => (c ? c.navigate(target) : null));
      }
      return self.clients.openWindow(target);
    })
  );
});

// Deliberate passthrough: this worker must not be able to serve stale signage or an old bundle.
self.addEventListener('fetch', () => {
  /* no intercept — the browser fetches from the server as if this worker were not there */
});
