import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

const source = await readFile(new URL('../public/service-worker.js', import.meta.url), 'utf8');
const bindingA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', bindingB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const preferences = { bookingUpdates: true, marketing: false, notices: true };
const reservation = { storeId: 'tamaya', type: 'reservation', eventId: 'message:one', reservationId: 'reservation-one' };
const payload = (data = reservation, bindingId = bindingA) => ({ title: 'お店からの連絡', body: 'アプリでご確認ください。', data, bindingId });

/** A small IndexedDB transaction harness; real browser storage is checked separately. */
function fixture() {
  const records = new Map(), listeners = new Map(), shown = [], messages = [], opened = [], cached = new Map();
  let clients = [], nextShow;
  const indexedDB = { open() {
    const request = {};
    queueMicrotask(() => {
      request.result = { objectStoreNames: { contains: () => true }, close() {}, transaction() {
        const tx = { pending: 0, finished: false };
        const complete = () => queueMicrotask(() => { if (!tx.pending && !tx.finished) { tx.finished = true; tx.oncomplete?.(); } });
        tx.objectStore = () => ({
          get(key) { tx.pending++; const request = {}; queueMicrotask(() => { request.result = records.get(key); request.onsuccess?.(); tx.pending--; complete(); }); return request; },
          put(value, key) { records.set(key, structuredClone(value)); complete(); },
          delete(key) { records.delete(key); complete(); },
        });
        complete(); return tx;
      } };
      request.onsuccess?.();
    });
    return request;
  } };
  const registration = {
    async getNotifications() { return shown.filter(item => !item.closed); },
    async showNotification(title, options) {
      if (nextShow) { const wait = nextShow; nextShow = null; await wait; }
      shown.push({ title, ...structuredClone(options), closed: false, close() { this.closed = true; } });
    },
  };
  const fetches = [];
  let offline = false;
  const context = { URL, Response, Date, indexedDB, console, queueMicrotask,
    caches: { async open() { return { async put(key, value) { cached.set(key, value); } }; }, async keys() { return ['other-app-cache']; }, async delete() {}, async match(key) { return cached.get(key); } },
    fetch: async (request, options) => { fetches.push({ request, options }); if (offline) throw new Error('NETWORK_UNAVAILABLE'); return new Response('<p>offline</p>', { headers: { 'content-type': 'text/html' } }); },
    self: { location: { origin: 'https://tamayaapp.onrender.com' }, registration,
      clients: { async matchAll() { return clients; }, async claim() {}, async openWindow(url) { opened.push(url); return null; } },
      skipWaiting: async () => {}, addEventListener(name, listener) { listeners.set(name, listener); } },
  };
  runInNewContext(source, context, { filename: 'service-worker.js' });
  async function event(name, data = {}) {
    const work = [];
    const ev = { ...data, waitUntil(promise) { work.push(promise); } };
    listeners.get(name)(ev); await Promise.all(work); return ev;
  }
  async function message(data, url = 'https://tamayaapp.onrender.com/app/') {
    let response;
    await event('message', { data, source: { url }, ports: [{ postMessage(value) { response = value; } }] });
    return structuredClone(response);
  }
  return { records, shown, messages, opened, fetches, cached, event, message,
    async bind(bindingId = bindingA, prefs = preferences, storeId = 'tamaya') {
      return message({ type: 'TAMAYA_WEB_PUSH_BINDING', action: 'set', bindingId, preferences: prefs, storeId });
    },
    async push(raw) { await event('push', { data: { json: () => raw } }); },
    async click(notification) { await event('notificationclick', { notification }); },
    online(value) { offline = !value; },
    client(url = 'https://tamayaapp.onrender.com/app/') { const client = { url, visibilityState: 'visible', postMessage(value) { messages.push(structuredClone(value)); }, async focus() { this.focused = true; } }; clients.push(client); return client; },
    holdDisplay(promise) { nextShow = promise; },
  };
}

test('worker caches only the generic offline page; private APIs and resources never enter fetch handling', async () => {
  const f = fixture(); await f.event('install');
  assert.deepEqual([...f.cached.keys()], ['/app/offline.html']);
  for (const request of [
    { method: 'GET', mode: 'cors', url: 'https://tamayaapp.onrender.com/v1/stores/tamaya/me' },
    { method: 'POST', mode: 'navigate', url: 'https://tamayaapp.onrender.com/app/' },
    { method: 'GET', mode: 'cors', url: 'https://tamayaapp.onrender.com/app/_expo/static/js/main.js' },
    { method: 'GET', mode: 'navigate', url: 'https://tamayaapp.onrender.com/privacy' },
    { method: 'GET', mode: 'navigate', url: 'https://other.invalid/app/' },
  ]) {
    let handled = false; await f.event('fetch', { request, respondWith() { handled = true; } }); assert.equal(handled, false);
  }
  f.online(false); let response;
  await f.event('fetch', { request: { method: 'GET', mode: 'navigate', url: 'https://tamayaapp.onrender.com/app/' }, respondWith(value) { response = value; } });
  assert.equal(await (await response).text(), '<p>offline</p>');
});
test('push requires the active account binding, expected store and independent category consent', async () => {
  const f = fixture(); f.client();
  await f.push(payload()); assert.equal(f.shown.length, 0);
  await f.bind();
  await f.push(payload(reservation, bindingB));
  await f.push(payload({ ...reservation, storeId: 'other' }));
  await f.push(payload({ storeId: 'tamaya', type: 'time_sale', eventId: 'sale-one' }));
  await f.push(payload({ storeId: 'tamaya', type: 'test', eventId: 'push-test:one', category: 'marketing' }));
  assert.equal(f.shown.length, 0);
  await f.push(payload()); assert.equal(f.shown.length, 1); assert.equal(f.messages.length, 1);
  assert.equal(f.shown[0].icon, '/app/icons/icon-192.png');
  assert.deepEqual(f.messages[0].data, reservation);
  await f.push(payload({ storeId: 'tamaya', type: 'notice', eventId: 'notice-one', noticeId: 'notice-one', noticeVersion: '2' }));
  assert.equal(f.shown.length, 2); assert.equal(f.shown[1].data.data.noticeVersion, 2);
});
test('worker rejects malformed payloads and strips supplied URLs, personal data and chat text from routing', async () => {
  const f = fixture(); await f.bind();
  for (const bad of [null, {}, { ...payload(), title: 'x'.repeat(121) }, { ...payload(), body: 'x'.repeat(401) },
    payload({ ...reservation, eventId: '../private' }), payload({ ...reservation, reservationId: 'https://other.invalid' }),
    payload({ storeId: 'tamaya', type: 'url', eventId: 'one', url: 'https://other.invalid' }),
    payload({ storeId: 'tamaya', type: 'notice', eventId: 'one', noticeId: 'one', noticeVersion: 0 })]) await f.push(bad);
  assert.equal(f.shown.length, 0);
  await f.push(payload({ ...reservation, url: 'https://other.invalid/private', text: 'discard private chat', phone: 'discard phone' }));
  assert.deepEqual(f.shown[0].data.data, reservation);
  await f.click(f.shown[0]); assert.deepEqual(f.opened, ['/app/']);
  assert.equal(JSON.stringify(f.records.get('response')).includes('private'), false);
});
test('account switch and consent changes suppress old notifications; an old cleanup cannot clear the new binding', async () => {
  const f = fixture(); await f.bind(); await f.push(payload());
  const cleared = await f.message({ type: 'TAMAYA_WEB_PUSH_BINDING', action: 'clear', bindingId: bindingA });
  assert.equal(cleared.value, true); assert.equal(f.shown[0].closed, true);
  await f.bind(bindingB);
  assert.equal((await f.message({ type: 'TAMAYA_WEB_PUSH_BINDING', action: 'clear', bindingId: bindingA })).value, false);
  await f.push(payload()); await f.click(f.shown[0]); assert.equal(f.shown.length, 1); assert.equal(f.opened.length, 0);
  await f.push(payload(reservation, bindingB)); assert.equal(f.shown.length, 2);
  await f.bind(bindingB, { bookingUpdates: false, marketing: true, notices: false });
  await f.push(payload(reservation, bindingB)); await f.click(f.shown[1]);
  assert.equal(f.shown.length, 2); assert.equal(f.opened.length, 0);
});
test('a cold notification opens only the app and consumes one matching, unexpired routing envelope', async () => {
  const f = fixture(); await f.bind(); await f.push(payload()); await f.click(f.shown[0]);
  assert.deepEqual(f.opened, ['/app/']);
  const wrong = await f.message({ type: 'TAMAYA_WEB_PUSH_LAST_RESPONSE', storeId: 'tamaya', bindingId: bindingB });
  assert.equal(wrong.value, null); assert.ok(f.records.get('response'));
  const first = await f.message({ type: 'TAMAYA_WEB_PUSH_LAST_RESPONSE', storeId: 'tamaya', bindingId: bindingA });
  assert.deepEqual(first.value, reservation);
  assert.equal((await f.message({ type: 'TAMAYA_WEB_PUSH_LAST_RESPONSE', storeId: 'tamaya', bindingId: bindingA })).value, null);
  f.records.set('response', { bindingId: bindingA, data: reservation, createdAt: Date.now() - 600001 });
  assert.equal((await f.message({ type: 'TAMAYA_WEB_PUSH_LAST_RESPONSE', storeId: 'tamaya', bindingId: bindingA })).value, null);
  assert.equal(f.records.has('response'), false);
});
test('existing app clients are focused and receive routing, while other pages and origins are excluded', async () => {
  const f = fixture(), current = f.client(); f.client('https://tamayaapp.onrender.com/privacy'); f.client('https://other.invalid/app/');
  await f.bind(); await f.push(payload()); await f.click(f.shown[0]);
  assert.equal(current.focused, true); assert.equal(f.opened.length, 0); assert.equal(f.messages.length, 2);
  assert.equal((await f.message({ type: 'TAMAYA_WEB_PUSH_BINDING', action: 'set', bindingId: bindingB, storeId: 'tamaya', preferences }, 'https://other.invalid/app/')).ok, false);
  assert.equal((await f.message({ type: 'TAMAYA_WEB_PUSH_BINDING', action: 'set', bindingId: bindingB, storeId: 'tamaya', preferences }, 'https://tamayaapp.onrender.com/privacy')).ok, false);
  assert.equal((await f.message({ type: 'TAMAYA_WEB_PUSH_BINDING', action: 'set', bindingId: [bindingB], storeId: 'tamaya', preferences })).ok, false);
  assert.equal(f.records.get('active').bindingId, bindingA);
});
test('an in-flight browser display cannot remain visible after the active binding is cleared', async () => {
  const f = fixture(); await f.bind();
  let release; const held = new Promise(resolve => { release = resolve; }); f.holdDisplay(held);
  const incoming = f.push(payload()); await new Promise(resolve => setImmediate(resolve));
  await f.message({ type: 'TAMAYA_WEB_PUSH_BINDING', action: 'clear', bindingId: bindingA });
  release(); await incoming; assert.equal(f.shown.filter(item => !item.closed).length, 0); assert.equal(f.messages.length, 0);
});
