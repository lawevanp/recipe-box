// Service worker: lets Recipe Box be installed as an app and keeps working offline.
// Pages and recipes: try the network first (so edits show up right away), fall back to the
// last saved copy when offline. Photos never change once added, so they're served from the
// saved copy when there is one.

const CACHE = "recipe-box-v3";
const CORE = [
  "./", "index.html", "recipes.html", "recipe.html",
  "css/style.css?v=7", "js/app.js?v=6", "data/recipes.txt",
  "manifest.webmanifest", "icons/icon-192.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;

  if (url.pathname.includes("/photos/") || url.pathname.includes("/icons/")) {
    event.respondWith(caches.match(req).then((hit) => hit || fetchAndSave(req)));
    return;
  }

  event.respondWith(
    fetchAndSave(req).catch(() =>
      caches.match(req, { ignoreSearch: req.mode === "navigate" })
        .then((hit) => hit || caches.match(url.pathname.endsWith("/") ? "index.html" : req, { ignoreSearch: true }))
        .then((hit) => hit || Response.error())),
  );
});

async function fetchAndSave(req) {
  const res = await fetch(req);
  if (res.ok) {
    const copy = res.clone();
    caches.open(CACHE).then((c) => c.put(req, copy));
  }
  return res;
}
