// Minimal service worker: exists only so the album page is installable
// ("Add to Home Screen"). It does NOT cache — a private gallery must always
// show fresh content, and a caching SW previously served stale assets.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});
// No fetch handler on purpose: Chrome dropped that installability requirement
// in 88, and a pass-through handler only adds a hop on every request.
