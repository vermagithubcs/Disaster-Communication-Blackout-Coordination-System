"use strict";

const CACHE_NAME = "relay-shell-v2";
const APP_SHELL = ["/", "/static/styles.css", "/static/app.js", "/static/manifest.json", "/static/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  if (event.request.mode === "navigate") {
    event.respondWith(fetch(event.request).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put("/", copy));
      }
      return response;
    }).catch(async () => (await caches.match("/")) || Response.error()));
    return;
  }
  event.respondWith(caches.match(event.request).then((cached) => cached || fetch(event.request)));
});

let swSyncing = false;

async function syncOutbox() {
  if (swSyncing) return;
  swSyncing = true;
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open("relay-coordination", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox", { keyPath: "client_id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const readItems = () => new Promise((resolve, reject) => {
    const transaction = database.transaction("outbox", "readonly");
    const request = transaction.objectStore("outbox").getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const removeItem = (clientId) => new Promise((resolve, reject) => {
    const transaction = database.transaction("outbox", "readwrite");
    transaction.objectStore("outbox").delete(clientId);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
  });
  try {
    const userResponse = await fetch("/api/auth/me", { credentials: "same-origin", cache: "no-store" });
    if (!userResponse.ok) return;
    const userBody = await userResponse.json();
    if (!userBody.user) return;
    const tokenResponse = await fetch("/api/auth/csrf", { credentials: "same-origin", cache: "no-store" });
    if (!tokenResponse.ok) return;
    const tokenBody = await tokenResponse.json();
    const items = (await readItems()).filter((item) => item.user_id === userBody.user.id);
    for (const item of items) {
      const endpoint = item.kind === "report" ? "/api/reports" : "/api/requests";
      let response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": tokenBody.csrf_token },
          body: JSON.stringify(item.payload),
        });
      } catch (_error) {
        break;
      }
      if (response.status >= 500 || [401, 403, 408, 429].includes(response.status)) break;
      if (response.ok || response.status >= 400) await removeItem(item.client_id);
    }
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    clients.forEach((client) => client.postMessage({ type: "OUTBOX_SYNCED" }));
  } finally {
    swSyncing = false;
    database.close();
  }
}

self.addEventListener("sync", (event) => {
  if (event.tag === "relay-outbox") event.waitUntil(syncOutbox());
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SYNC_OUTBOX") event.waitUntil(syncOutbox());
});
