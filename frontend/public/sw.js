/// Digby PWA Service Worker
const CACHE_NAME = 'digby-v406';

// What changed in this version — shown to users in the update notification
const VERSION_MESSAGE = "Browser notifications: turn them on in Account → Profile and Digby will tell you when it has a question, needs your approval, or finishes a run you left running.";
const STATIC_ASSETS = [
  // '/' is intentionally NOT cached — it references script bundles by hash,
  // and caching it would cause users to load stale JS after every deployment.
  '/manifest.json',
  '/icon-192x192.png',
  '/icon-512x512.png',
  '/apple-touch-icon.png',
  '/offline.html',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(STATIC_ASSETS);
    })
  );
  // Do NOT self.skipWaiting() here — that forces an immediate takeover
  // that triggers multiple page reloads on mobile first-visit.
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames
            .filter((name) => name !== CACHE_NAME)
            .map((name) => caches.delete(name))
        )
      )
      .then(async () => {
        const allClients = await self.clients.matchAll({ type: 'window' });
        if (allClients.length > 0) {
          allClients.forEach((client) => {
            client.postMessage({ type: 'SW_UPDATED', message: VERSION_MESSAGE });
          });
        }
      })
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'GET_VERSION') {
    event.ports[0].postMessage({
      type: 'SW_VERSION',
      version: CACHE_NAME,
      message: VERSION_MESSAGE,
    });
  }
  // User clicked "Reload" in the update notification
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
    self.clients.claim();
  }
});

self.addEventListener('fetch', (event) => {
  // Only handle GET requests
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // Skip blob: URLs — these are local in-memory blobs used for reading files
  // and must NOT be intercepted by the service worker
  if (url.protocol === 'blob:') return;

  // Skip API requests - always go to network
  if (url.pathname.startsWith('/api/')) return;

  // Never intercept binary downloads / agent artifacts — let the browser fetch
  // them natively. Routing a large octet-stream through respondWith(fetch())
  // can corrupt the download (the browser receives the SW-proxied stream instead
  // of the native one, and gets a hash-named blob it can't open), and there's
  // nothing to cache here anyway.
  if (url.pathname === '/DigbyAgent.pkg' ||
      url.pathname === '/Digby.dmg' ||
      url.pathname === '/install-digby-agent.sh' ||
      url.pathname === '/digby-imessage-agent.tar.gz' ||
      url.pathname === '/desktop-latest.json' ||
      url.pathname === '/DigbyAgent.pkg.json' ||
      url.pathname === '/windows-latest.json' ||
      /\.(pkg|dmg|zip|tar\.gz|tgz|exe|msi)$/i.test(url.pathname)) {
    return;
  }

  // Never cache the HTML pages — always fetch fresh from network.
  // This ensures users always get the latest script bundle references.
  if (event.request.mode === 'navigate' ||
      event.request.destination === 'document') {
    event.respondWith(
      fetch(event.request).catch(() => caches.match('/offline.html'))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) {
        return cachedResponse;
      }
      return fetch(event.request).then((response) => {
        // Cache successful responses for static assets (images, styles, fonts only)
        // Intentionally NOT caching scripts — Next.js content-hash filenames
        // handle script cache-busting automatically.
        if (
          response.ok &&
          (event.request.destination === 'image' ||
            event.request.destination === 'style' ||
            event.request.destination === 'font')
        ) {
          const responseClone = response.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseClone);
          });
        }
        return response;
      }).catch(() => {
        // Return offline page for document requests when offline
        if (event.request.destination === 'document') {
          return caches.match('/offline.html');
        }
      });
    })
  );
});

// ── Browser notifications (AGT-1 Web Push) ──────────────────────────────────
// Push and notification-click ONLY — nothing here touches caching or fetch.
// The payload is minimal by design (backend push/web-push.service.ts
// buildWebPushPayload): a fixed title, a generic line and a same-origin chat
// link — never message content, because push services are third-party relays.
// Every push shows a notification (browsers revoke subscriptions whose pushes
// stay silent); a newer card for the same chat + kind replaces the older one
// through its tag. Top-level function declarations so the handlers are
// unit-testable (frontend/lib/sw-push-handlers.test.ts runs this file in a vm).

/** A same-origin path, or '/'. Never an absolute or protocol-relative URL. */
function digbySafeUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 512) return '/';
  if (raw.charAt(0) !== '/' || raw.charAt(1) === '/' || raw.charAt(1) === '\\') return '/';
  return raw;
}

/** The push message JSON, or {} when absent / unreadable (the generic card then shows). */
function digbyParsePushData(event) {
  if (!event || !event.data) return {};
  try {
    var parsed = event.data.json();
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

/** showNotification(title, options) arguments for a payload. */
function digbyNotificationFromPayload(payload) {
  var p = payload && typeof payload === 'object' ? payload : {};
  var title = typeof p.title === 'string' && p.title ? p.title.slice(0, 80) : 'Digby';
  var body = typeof p.body === 'string' && p.body ? p.body.slice(0, 160) : 'Open Digby to see what changed.';
  var tag = typeof p.tag === 'string' && p.tag ? p.tag.slice(0, 160) : 'digby';
  return {
    title: title,
    options: {
      body: body,
      tag: tag,
      icon: '/icon-192x192.png',
      badge: '/icon-192x192.png',
      data: { url: digbySafeUrl(p.url), kind: typeof p.kind === 'string' ? p.kind : null },
    },
  };
}

function digbyHandlePush(event, scope) {
  var n = digbyNotificationFromPayload(digbyParsePushData(event));
  return scope.registration.showNotification(n.title, n.options);
}

/** Focus a Digby window on the linked chat (navigating it there), or open one. */
function digbyHandleNotificationClick(event, scope) {
  event.notification.close();
  var data = event.notification.data || {};
  var origin = scope.location.origin;
  var target = new URL(digbySafeUrl(data.url), origin).href;
  return scope.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    var same = list.filter(function (c) {
      try { return new URL(c.url).origin === origin; } catch (e) { return false; }
    });
    for (var i = 0; i < same.length; i++) {
      if (same[i].url === target && typeof same[i].focus === 'function') return same[i].focus();
    }
    var client = same.find(function (c) { return typeof c.focus === 'function'; });
    if (!client) return scope.clients.openWindow(target);
    return Promise.resolve(client.focus()).then(function (focused) {
      var win = focused || client;
      if (typeof win.navigate !== 'function') return scope.clients.openWindow(target);
      // navigate() rejects for a window this worker does not control — open one instead.
      return win.navigate(target).catch(function () { return scope.clients.openWindow(target); });
    });
  });
}

self.addEventListener('push', (event) => {
  event.waitUntil(digbyHandlePush(event, self));
});

self.addEventListener('notificationclick', (event) => {
  event.waitUntil(digbyHandleNotificationClick(event, self));
});
