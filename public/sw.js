self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = { body: event.data.text() };
    }
  }

  const title = payload.title || '🔔 เรียกทนาย!';
  const isCall = payload.type !== 'test';
  const parsedTimestamp = payload.createdAt ? Date.parse(payload.createdAt) : Date.now();
  const options = {
    body: payload.body || 'มีคนกดกริ่งเรียกคุณอยู่',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: isCall ? `lawyer-bell-${payload.callId || Date.now()}` : 'lawyer-bell-test',
    silent: false,
    renotify: true,
    requireInteraction: isCall,
    timestamp: Number.isFinite(parsedTimestamp) ? parsedTimestamp : Date.now(),
    vibrate: [250, 120, 250, 120, 350],
    data: {
      callId: payload.callId || null,
      url: payload.url || '/?mode=receiver',
    },
    actions: isCall
      ? [
          { action: 'ack', title: 'รับทราบ กำลังไป!' },
          { action: 'open', title: 'เปิดแอป' },
        ]
      : [{ action: 'open', title: 'เปิดแอป' }],
  };

  const notifyClients = self.clients
    .matchAll({ type: 'window', includeUncontrolled: true })
    .then((clients) => {
      clients.forEach((client) => {
        try {
          client.postMessage({ type: 'PUSH_CALL', payload });
        } catch {
          // Ignore client message failures
        }
      });
    });

  event.waitUntil(
    Promise.all([self.registration.showNotification(title, options), notifyClients])
  );
});

self.addEventListener('notificationclick', (event) => {
  const data = (event.notification && event.notification.data) || {};
  event.notification.close();

  if (event.action === 'ack' && data.callId) {
    event.waitUntil(
      fetch(`/api/calls/${encodeURIComponent(data.callId)}/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceName: 'ทนาย (จากแถบแจ้งเตือน)',
          replyMessage: 'รับทราบแล้ว กำลังไปครับ!',
        }),
      }).catch(() => {})
    );
    return;
  }

  const targetUrl = data.url || '/?mode=receiver';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          if (client.url.indexOf('mode=receiver') !== -1 || clients.length === 1) {
            return client.focus();
          }
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
