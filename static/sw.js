/* Service Worker — handles Web Push notifications */

self.addEventListener('push', event => {
  if (!event.data) return;
  let payload;
  try { payload = event.data.json(); } catch { payload = { title: 'Auction Watchlist', body: event.data.text() }; }

  event.waitUntil(
    self.registration.showNotification(payload.title || 'Auction Watchlist', {
      body:    payload.body  || 'New watchlist items found!',
      icon:    '/icon.png',
      badge:   '/icon.png',
      tag:     'watchlist-new',
      renotify: true,
      data:    { url: payload.url || '/' },
    })
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = (event.notification.data || {}).url || '/';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const c of list) {
        if (c.url.includes('localhost') && 'focus' in c) return c.focus();
      }
      if (clients.openWindow) return clients.openWindow(url);
    })
  );
});
