import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebPushNotifications, webPushApplicationKey } from '../src/production/pushNotifications';
import { isWebAppLocation, isInstalledWebApp, registerPwaWorker, pwaWorkerRequest } from '../src/production/webApp';

vi.mock('../src/production/webApp', async original => ({ ...await original<typeof import('../src/production/webApp')>(),
  registerPwaWorker: vi.fn(), pwaWorkerRequest: vi.fn() }));
const publicKey = Buffer.from(Uint8Array.from({ length: 65 }, (_, index) => index === 0 ? 4 : index)).toString('base64url');
const preferences = { bookingUpdates: true, marketing: false, notices: false };
const input = { storeId: 'tamaya', accountKey: 'member-a', scope: 'https://tamayaapp.onrender.com|tamaya|tamayaapp', webPushPublicKey: publicKey };
const target = { storeId: 'tamaya', type: 'reservation', eventId: 'message:one', reservationId: 'reservation-one' };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { resolve, promise }; }

function browser() {
  let permission: NotificationPermission = 'default', active: unknown = null, current: FakeSubscription | null = null;
  let counter = 0;
  const storage = new Map<string, string>();
  const messages = new Set<(event: unknown) => void>();
  class FakeSubscription {
    id = ++counter;
    unsubscribe = vi.fn(async () => { if (current === this) current = null; return true; });
    toJSON() { return { endpoint: `https://fcm.googleapis.com/fcm/send/subscription-${this.id}`,
      expirationTime: null, keys: { p256dh: 'public-subscription-key', auth: 'auth-subscription-key' } }; }
  }
  const registration = { active: {}, getNotifications: vi.fn(async () => []), pushManager: {
    getSubscription: vi.fn(async () => current),
    subscribe: vi.fn(async () => { current = new FakeSubscription(); return current; }),
  } };
  const serviceWorker = { getRegistration: vi.fn(async () => registration),
    addEventListener: vi.fn((_name, listener) => { messages.add(listener); }),
    removeEventListener: vi.fn((_name, listener) => { messages.delete(listener); }) };
  const notification = { get permission() { return permission; }, requestPermission: vi.fn(async () => { permission = 'granted'; return permission; }) };
  vi.stubGlobal('navigator', { serviceWorker, userAgent: 'Chrome', platform: 'Linux', maxTouchPoints: 0 });
  vi.stubGlobal('Notification', notification);
  vi.stubGlobal('window', { isSecureContext: true,
    location: { origin: 'https://tamayaapp.onrender.com', hostname: 'tamayaapp.onrender.com', pathname: '/app/' },
    PushManager: function () {}, Notification: notification, navigator, crypto: { randomUUID: () => crypto.randomUUID() },
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } });
  vi.mocked(registerPwaWorker).mockResolvedValue(registration as unknown as ServiceWorkerRegistration);
  vi.mocked(pwaWorkerRequest).mockImplementation(async (_registration, message) => {
    if (message.action === 'set') { active = message; return null; }
    if (message.action === 'read') return (active as { bindingId?: string } | null)?.bindingId ?? null;
    if (message.action === 'clear') {
      if (active && (active as { bindingId?: string }).bindingId !== message.bindingId) return false;
      active = null; return true;
    }
    return target;
  });
  return { registration, notification, storage, messages, FakeSubscription,
    permission(value: NotificationPermission) { permission = value; },
    emit(value: unknown) { messages.forEach(listener => listener({ data: value, source: { scriptURL: 'https://tamayaapp.onrender.com/app/service-worker.js' } })); },
    get active() { return active; }, get current() { return current; } };
}
beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('web app scope and application key', () => {
  it('permits only the production app path, with explicit isolated localhost tests', () => {
    expect(isWebAppLocation({ origin: 'https://tamayaapp.onrender.com', hostname: 'tamayaapp.onrender.com', pathname: '/app/' }, true)).toBe(true);
    for (const pathname of ['/', '/privacy', '/application/', '/v1/stores/tamaya/me']) expect(isWebAppLocation({ origin: 'https://tamayaapp.onrender.com', hostname: 'tamayaapp.onrender.com', pathname }, true)).toBe(false);
    expect(isWebAppLocation({ origin: 'https://other.invalid', hostname: 'other.invalid', pathname: '/app/' }, true)).toBe(false);
    expect(isWebAppLocation({ origin: 'http://localhost:9999', hostname: 'localhost', pathname: '/app/' }, true)).toBe(false);
    expect(isWebAppLocation({ origin: 'http://localhost:9999', hostname: 'localhost', pathname: '/app/' }, true, true)).toBe(true);
    expect(isWebAppLocation({ origin: 'http://192.168.1.5', hostname: '192.168.1.5', pathname: '/app/' }, false, true)).toBe(false);
  });
  it('converts only the established uncompressed VAPID public-key representation', () => {
    expect([...webPushApplicationKey(publicKey)]).toEqual([...Buffer.from(publicKey, 'base64url')]);
    for (const value of ['', 'https://example.invalid/key', 'A'.repeat(87), publicKey + '=']) expect(() => webPushApplicationKey(value)).toThrow();
  });
});
describe('browser notification adapter', () => {
  it('never asks permission, registers a subscription or contacts the worker merely by loading', async () => {
    const b = browser(), port = createWebPushNotifications();
    expect(port.supported).toBe(true); expect(await port.getPermission()).toBe('undetermined');
    expect(b.notification.requestPermission).not.toHaveBeenCalled(); expect(registerPwaWorker).not.toHaveBeenCalled();
    expect(b.registration.pushManager.subscribe).not.toHaveBeenCalled();
  });
  it('requires an installed Apple mobile web app and preserves browser permission denial', async () => {
    const b = browser(); Object.assign(navigator, { userAgent: 'iPhone', platform: 'iPhone' });
    const page = createWebPushNotifications(); expect(page.supported).toBe(false); expect(await page.requestPermission()).toBe('unsupported');
    Object.assign(window, { matchMedia: () => ({ matches: true }) }); expect(isInstalledWebApp()).toBe(true);
    const installed = createWebPushNotifications(); expect(installed.supported).toBe(true);
    b.permission('denied'); expect(await installed.requestPermission()).toBe('denied'); expect(b.notification.requestPermission).not.toHaveBeenCalled();
  });
  it('uses a stable per-account opaque binding and sends no member identity to the worker or API device', async () => {
    const b = browser(), port = createWebPushNotifications(); const receive = vi.fn();
    const stop = port.listen({ ...input, preferences }, receive); await port.requestPermission();
    const registered = await port.getToken(input);
    expect(registered).toMatchObject({ platform: 'web', bindingId: expect.stringMatching(/^[0-9a-f-]{36}$/), subscription: { expirationTime: null } });
    expect(b.active).toEqual({ type: 'TAMAYA_WEB_PUSH_BINDING', action: 'set', bindingId: (registered as { bindingId: string }).bindingId, storeId: 'tamaya', preferences });
    expect(JSON.stringify(b.active)).not.toContain('member-a'); expect(JSON.stringify(registered)).not.toContain('member-a');
    stop(); port.listen({ ...input, preferences }, receive); const again = await port.getToken(input);
    expect(again).toEqual(registered); expect(b.registration.pushManager.subscribe).toHaveBeenCalledOnce();
  });
  it('drops old-account, wrong-store, disabled-category and malformed worker targets; logout clears and unsubscribes', async () => {
    const b = browser(), port = createWebPushNotifications(), receive = vi.fn();
    port.listen({ ...input, preferences }, receive); await port.requestPermission(); const device = await port.getToken(input) as { bindingId: string };
    b.emit({ type: 'TAMAYA_WEB_PUSH_EVENT', bindingId: 'old-binding', source: 'response', data: target });
    b.emit({ type: 'TAMAYA_WEB_PUSH_EVENT', bindingId: device.bindingId, source: 'received', data: { ...target, storeId: 'other' } });
    b.emit({ type: 'TAMAYA_WEB_PUSH_EVENT', bindingId: device.bindingId, source: 'received', data: { ...target, type: 'time_sale' } });
    expect(receive).not.toHaveBeenCalled();
    b.emit({ type: 'TAMAYA_WEB_PUSH_EVENT', bindingId: device.bindingId, source: 'received', data: { ...target, text: 'discard private text', url: 'https://other.invalid' } });
    expect(receive).toHaveBeenCalledExactlyOnceWith({ type: 'reservation', eventId: 'message:one', reservationId: 'reservation-one' }, 'received');
    const subscription = b.current!; await port.unregister(); expect(b.active).toBeNull(); expect(subscription.unsubscribe).toHaveBeenCalledOnce();
    b.emit({ type: 'TAMAYA_WEB_PUSH_EVENT', bindingId: device.bindingId, source: 'response', data: target }); expect(receive).toHaveBeenCalledOnce();
  });
  it('serializes a late subscription against logout and the next account without unsubscribing its new device', async () => {
    const b = browser(), port = createWebPushNotifications(); port.listen({ ...input, preferences }, vi.fn()); await port.requestPermission();
    const held = deferred<InstanceType<typeof b.FakeSubscription>>(); const oldSubscription = new b.FakeSubscription();
    b.registration.pushManager.subscribe.mockImplementationOnce(() => held.promise);
    const old = port.getToken(input); const oldResult = old.catch(error => error);
    await vi.waitFor(() => expect(b.registration.pushManager.subscribe).toHaveBeenCalledOnce());
    const cleanup = port.unregister(); const nextInput = { ...input, accountKey: 'member-b' };
    port.listen({ ...nextInput, preferences }, vi.fn()); const next = port.getToken(nextInput);
    held.resolve(oldSubscription); expect((await oldResult).message).toBe('WEB_PUSH_SESSION_CHANGED'); await cleanup;
    const registered = await next; expect(registered).toMatchObject({ platform: 'web' });
    expect(oldSubscription.unsubscribe).toHaveBeenCalledOnce(); expect(b.current?.unsubscribe).not.toHaveBeenCalled();
  });
});
