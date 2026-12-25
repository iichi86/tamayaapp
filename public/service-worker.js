/* Public shell and notification routing only. Never cache accounts, QR codes, API responses or chat. */
'use strict';
const APP = '/app/';
const OFFLINE = '/app/offline.html';
const CACHE = 'tamaya-public-offline-v1';
const DB = 'tamaya-web-push-v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const EVENT = /^[A-Za-z0-9_:-]{1,128}$/;
let stateRevision = 0;

function database() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains('state')) request.result.createObjectStore('state'); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('STORAGE_UNAVAILABLE'));
  });
}
async function state(write, action) {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('state', write ? 'readwrite' : 'readonly');
      const store = tx.objectStore('state');
      let value;
      tx.oncomplete = () => resolve(value);
      tx.onerror = () => reject(new Error('STORAGE_UNAVAILABLE'));
      tx.onabort = () => reject(new Error('STORAGE_UNAVAILABLE'));
      action(store, result => { value = result; });
    });
  } finally { db.close(); }
}
const read = key => state(false, (store, done) => { const request = store.get(key); request.onsuccess = () => done(request.result ?? null); });
function target(raw, storeId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.storeId !== storeId
    || !['reservation', 'time_sale', 'notice', 'test'].includes(raw.type) || typeof raw.eventId !== 'string' || !EVENT.test(raw.eventId)) return null;
  if (raw.type === 'reservation' && (typeof raw.reservationId !== 'string' || !ID.test(raw.reservationId))) return null;
  if (raw.type === 'notice' && (typeof raw.noticeId !== 'string' || !ID.test(raw.noticeId))) return null;
  if (raw.type === 'test' && (!['booking', 'marketing', 'notices'].includes(raw.category) || !/^push-test:[A-Za-z0-9_-]{1,100}$/.test(raw.eventId))) return null;
  let noticeVersion;
  if (raw.type === 'notice' && raw.noticeVersion !== undefined) {
    if (typeof raw.noticeVersion !== 'number' && (typeof raw.noticeVersion !== 'string' || !/^[1-9]\d{0,9}$/.test(raw.noticeVersion))) return null;
    noticeVersion = Number(raw.noticeVersion);
    if (!Number.isSafeInteger(noticeVersion) || noticeVersion < 1 || noticeVersion > 2147483647) return null;
  }
  return { storeId, type: raw.type, eventId: raw.eventId,
    ...(raw.type === 'reservation' ? { reservationId: raw.reservationId } : {}),
    ...(raw.type === 'notice' ? { noticeId: raw.noticeId, ...(noticeVersion !== undefined ? { noticeVersion } : {}) } : {}),
    ...(raw.type === 'test' ? { category: raw.category } : {}) };
}
function allowed(data, preferences) {
  const category = data.type === 'test' ? data.category : data.type === 'reservation' ? 'booking' : data.type === 'notice' ? 'notices' : 'marketing';
  return category === 'booking' ? preferences.bookingUpdates === true : category === 'notices' ? preferences.notices === true : preferences.marketing === true;
}
function envelope(raw, active) {
  if (!active || !raw || typeof raw !== 'object' || typeof raw.bindingId !== 'string' || raw.bindingId !== active.bindingId || !UUID.test(raw.bindingId)) return null;
  const data = target(raw.data, active.storeId);
  return data && allowed(data, active.preferences) ? { bindingId: active.bindingId, data } : null;
}
async function clientsForApp() {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: false });
  return clients.filter(client => {
    try { const url = new URL(client.url); return url.origin === self.location.origin && url.pathname.startsWith(APP); } catch { return false; }
  });
}
async function announce(value, source) {
  const clients = await clientsForApp();
  clients.forEach(client => client.postMessage({ type: 'TAMAYA_WEB_PUSH_EVENT', ...value, source }));
  return clients;
}
async function closeNotices() { const notifications = await self.registration.getNotifications(); notifications.forEach(notification => notification.close()); }

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const response = await fetch(OFFLINE, { cache: 'reload', credentials: 'omit' });
    if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) throw new Error('OFFLINE_PAGE_UNAVAILABLE');
    const cache = await caches.open(CACHE); await cache.put(OFFLINE, response);
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name.startsWith('tamaya-public-offline-') && name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || request.mode !== 'navigate' || url.origin !== self.location.origin || !url.pathname.startsWith(APP)) return;
  event.respondWith(fetch(request).catch(async () => (await caches.match(OFFLINE)) ?? Response.error()));
});
self.addEventListener('message', event => {
  event.waitUntil((async () => {
    const port = event.ports?.[0];
    try {
      const source = event.source;
      const sourceUrl = source?.url ? new URL(source.url) : null;
      if (!sourceUrl || sourceUrl.origin !== self.location.origin || !sourceUrl.pathname.startsWith(APP)) throw new Error('INVALID_CLIENT');
      const message = event.data;
      if (message?.type === 'TAMAYA_WEB_PUSH_BINDING' && message.action === 'set') {
        if (typeof message.bindingId !== 'string' || !UUID.test(message.bindingId) || typeof message.storeId !== 'string' || !ID.test(message.storeId)
          || !message.preferences || typeof message.preferences !== 'object' || Array.isArray(message.preferences)
          || !['bookingUpdates', 'marketing', 'notices'].every(key => typeof message.preferences[key] === 'boolean')) throw new Error('INVALID_BINDING');
        ++stateRevision;
        const active = { bindingId: message.bindingId, storeId: message.storeId, preferences: {
          bookingUpdates: message.preferences.bookingUpdates, marketing: message.preferences.marketing, notices: message.preferences.notices } };
        await state(true, (store, done) => { store.put(active, 'active'); done(null); });
        port?.postMessage({ ok: true });
      } else if (message?.type === 'TAMAYA_WEB_PUSH_BINDING' && message.action === 'read') {
        const active = await read('active'); port?.postMessage({ ok: true, value: active?.bindingId ?? null });
      } else if (message?.type === 'TAMAYA_WEB_PUSH_BINDING' && message.action === 'clear') {
        ++stateRevision;
        const cleared = await state(true, (store, done) => {
          const request = store.get('active'); request.onsuccess = () => {
            const current = request.result;
            if (current && current.bindingId !== message.bindingId) { done(false); return; }
            store.delete('active'); store.delete('response'); done(true);
          };
        });
        if (cleared) await closeNotices();
        port?.postMessage({ ok: true, value: cleared });
      } else if (message?.type === 'TAMAYA_WEB_PUSH_LAST_RESPONSE') {
        const value = await state(true, (store, done) => {
          const activeRequest = store.get('active'); activeRequest.onsuccess = () => {
            const active = activeRequest.result;
            const request = store.get('response'); request.onsuccess = () => {
              const response = request.result;
              const expired = response && (!Number.isFinite(response.createdAt) || Date.now() - response.createdAt > 600000 || response.createdAt > Date.now() + 30000);
              if (expired) store.delete('response');
              if (expired || !active || active.bindingId !== message.bindingId || active.storeId !== message.storeId) { done(null); return; }
              const value = envelope(response, active);
              if (!value) { done(null); return; }
              store.delete('response'); done(value.data);
            };
          };
        });
        port?.postMessage({ ok: true, value });
      } else throw new Error('INVALID_MESSAGE');
    } catch { port?.postMessage({ ok: false }); }
  })());
});
self.addEventListener('push', event => {
  event.waitUntil((async () => {
    try {
      const revision = stateRevision;
      const raw = event.data?.json();
      const value = envelope(raw, await read('active'));
      if (revision !== stateRevision || !value || typeof raw.title !== 'string' || !raw.title.trim() || raw.title.length > 120
        || typeof raw.body !== 'string' || raw.body.length > 400) return;
      await self.registration.showNotification(raw.title, { body: raw.body,
        icon: '/app/icons/icon-192.png', badge: '/app/icons/icon-192.png', tag: value.data.eventId, data: value });
      if (revision !== stateRevision) {
        for (const notification of await self.registration.getNotifications()) if (notification.data?.bindingId === value.bindingId) notification.close();
        return;
      }
      await announce(value, 'received');
    } catch { /* Invalid/unbound notifications never display account information. */ }
  })());
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    try {
      const revision = stateRevision;
      const value = envelope(event.notification.data, await read('active'));
      if (revision !== stateRevision || !value) return;
      // One short-lived routing envelope; no account, token, QR, message or response body is stored.
      await state(true, (store, done) => { store.put({ ...value, createdAt: Date.now() }, 'response'); done(null); });
      if (revision !== stateRevision) return;
      const clients = await announce(value, 'response');
      const visible = clients.find(client => client.visibilityState === 'visible') ?? clients[0];
      if (visible) await visible.focus(); else await self.clients.openWindow(APP);
    } catch { /* A notification never authorizes a reservation or a member read. */ }
  })());
});
