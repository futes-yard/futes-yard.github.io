/* FUTES Yard service worker — push notifications + home-screen badge.
   Deliberately NO page/asset caching: HTML and everything else always come
   from the network, so invisible updates and the same clean URL keep working
   exactly as before. The only stored value is the badge count (Cache API). */
"use strict";
/* FY_SW_VERSION="2026-12-24-badge-2" — bump on every sw.js change so
   installed apps pick up the new worker; page updates stay network-only. */

const FY_BADGE_CACHE = "fy-badge-v1";
const FY_BADGE_KEY = "./__fy_badge_count__";

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    // Drop any caches from older experiments except our badge store.
    try {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== FY_BADGE_CACHE).map((k) => caches.delete(k)));
    } catch (e) { /* ignore */ }
    await self.clients.claim();
  })());
});

/* Pass-through for page navigations only: never serve a stale index.html,
   and never intercept media/config/API requests (range requests, uploads
   and realtime must go straight to the network untouched). */
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || req.mode !== "navigate") return;
  let url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    fetch(req, { cache: "no-store" }).catch(() => fetch(req))
  );
});

async function fyGetBadgeCount() {
  try {
    const cache = await caches.open(FY_BADGE_CACHE);
    const res = await cache.match(FY_BADGE_KEY);
    if (!res) return 0;
    const n = parseInt(await res.text(), 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch (e) { return 0; }
}

async function fySetBadgeCount(n) {
  const count = Math.max(0, Math.floor(Number(n) || 0));
  try {
    const cache = await caches.open(FY_BADGE_CACHE);
    await cache.put(FY_BADGE_KEY, new Response(String(count), {
      headers: { "Content-Type": "text/plain" },
    }));
  } catch (e) { /* ignore */ }
  try {
    if (self.navigator && typeof self.navigator.setAppBadge === "function") {
      if (count > 0) await self.navigator.setAppBadge(count);
      else if (typeof self.navigator.clearAppBadge === "function") await self.navigator.clearAppBadge();
    }
  } catch (e) { /* Badging API not available on this device */ }
  return count;
}

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type !== "fy-set-badge" && data.type !== "fy-clear-badge") return;
  const wanted = data.type === "fy-clear-badge" ? 0 : data.count;
  event.waitUntil((async () => {
    const count = await fySetBadgeCount(wanted);
    // Reply on the MessageChannel port so the page's badge test can prove
    // the service-worker path worked instead of failing silently.
    try {
      const port = event.ports && event.ports[0];
      if (port) port.postMessage({
        ok: true,
        count: count,
        badgeSupported: !!(self.navigator && typeof self.navigator.setAppBadge === "function"),
      });
    } catch (e) { /* page already gone */ }
  })());
});

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let payload = {};
    try { payload = event.data ? event.data.json() : {}; } catch (e) {
      try { payload = { body: event.data ? event.data.text() : "" }; } catch (_) { payload = {}; }
    }
    const title = payload.title || "FUTES Yard";
    const view = payload.view === "groups" ? "groups" : "chats";
    const url = payload.url || ("./#" + view);
    const tag = payload.tag || ("fy-" + view);

    // Badge: server may send an absolute count, else increment by 1.
    let count;
    if (typeof payload.badgeCount === "number") count = payload.badgeCount;
    else count = (await fyGetBadgeCount()) + (payload.badgeIncrement || 1);
    await fySetBadgeCount(count);

    await self.registration.showNotification(title, {
      body: payload.body || "You have a new message",
      icon: "icon-192.png",
      badge: "icon-192.png",
      tag: tag,
      renotify: true,
      timestamp: Date.now(),
      data: { url: url, view: view },
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const view = data.view === "groups" ? "groups" : "chats";
  const target = new URL(data.url || ("./#" + view), self.registration.scope).href;
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of all) {
      // Focus an existing FUTES Yard tab/app and tell it where to go.
      try {
        await client.focus();
        client.postMessage({ type: "fy-navigate", view: view });
        return;
      } catch (e) { /* try next client */ }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil((async () => {
    // Browser rotated/expired the subscription. Re-subscribe with the same
    // options when possible, then tell any open page to save the new endpoint.
    let sub = null;
    try {
      const opts = event.oldSubscription && event.oldSubscription.options;
      if (opts && opts.applicationServerKey) {
        sub = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: opts.applicationServerKey,
        });
      }
    } catch (e) { sub = null; }
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of all) {
      client.postMessage({
        type: "fy-push-subscription-change",
        subscription: sub ? sub.toJSON() : null,
        oldEndpoint: event.oldSubscription ? event.oldSubscription.endpoint : null,
      });
    }
  })());
});
