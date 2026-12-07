import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommerceApi, CommerceCapabilities } from '../shared/commerce';
import type { AuthPort, AuthSnapshot } from '../src/production/ports';
import {
  allowsNotification, notificationTarget, PushNotificationController, readPushPreferences,
  type NotificationPermission, type NotificationTarget, type PushNotificationPort,
} from '../src/production/pushNotificationCore';

const scope = 'https://app.example.invalid/tamaya';
const installationId = '3d593670-e4fb-4dc0-b83f-6086030a8107';
const token = 'ExpoPushToken[synthetic-token-123456]';
const prefKey = (uid: string) => 'tamaya.push.preferences.v1.' + encodeURIComponent(scope) + '.' + uid;
const installationKey = 'tamaya.push.installation.v1.' + encodeURIComponent(scope);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function fixture(options: { supported?: boolean; permission?: NotificationPermission } = {}) {
  let authState: AuthSnapshot = { loading: false, user: { uid: 'member-a', email: 'a@example.invalid', emailVerified: true } };
  const authListeners = new Set<() => void>();
  const auth = {
    getSnapshot: () => authState,
    subscribe: (fn: () => void) => { authListeners.add(fn); return () => { authListeners.delete(fn); }; },
  } as AuthPort;
  const values = new Map<string, string>();
  const storage = {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => { values.set(key, value); }),
  };
  let event: ((target: NotificationTarget, source: 'received' | 'response') => void) | undefined;
  const unsubscribe = vi.fn();
  const port = {
    supported: options.supported ?? true,
    getPermission: vi.fn(async (): Promise<NotificationPermission> => options.permission ?? 'undetermined'),
    requestPermission: vi.fn(async (): Promise<NotificationPermission> => 'granted'),
    getToken: vi.fn(async () => ({ token, platform: 'ios' as const })),
    unregister: vi.fn(async () => {}),
    listen: vi.fn((_options, callback) => { event = callback; return unsubscribe; }),
    takeLastResponse: vi.fn(async () => null),
  } satisfies PushNotificationPort;
  const commerce = {
    getCapabilities: vi.fn(async (): Promise<CommerceCapabilities> => ({ schemaReady: true, reservationsEnabled: true, paymentMode: 'in_store', pushEnabled: true, chatEnabled: true, unavailableReason: null })),
    registerPushDevice: vi.fn(async () => ({ registered: true as const })),
    unregisterPushDevice: vi.fn(async () => ({ removed: true as const })),
  };
  const onEvent = vi.fn();
  const controller = new PushNotificationController({
    auth, commerce: commerce as unknown as CommerceApi, scope, storeId: 'tamaya', port, storage,
    randomId: () => installationId, onEvent,
  });
  return {
    controller, port, commerce, values, storage, onEvent, unsubscribe,
    setAuth(next: AuthSnapshot) { authState = next; },
    emitAuth() { authListeners.forEach(fn => fn()); },
    emit(target: NotificationTarget, source: 'received' | 'response') { event?.(target, source); },
  };
}
afterEach(() => { vi.useRealTimers(); });

describe('push notification data and consent', () => {
  it('keeps booking and marketing consent independent and never trusts malformed storage', () => {
    expect(readPushPreferences(null)).toEqual({ bookingUpdates: false, marketing: false });
    expect(readPushPreferences('{"bookingUpdates":"true","marketing":true}')).toEqual({ bookingUpdates: false, marketing: false });
    expect(readPushPreferences('{"bookingUpdates":true,"marketing":false}')).toEqual({ bookingUpdates: true, marketing: false });
    expect(readPushPreferences('x'.repeat(300))).toEqual({ bookingUpdates: false, marketing: false });
    expect(allowsNotification({ type: 'time_sale', eventId: 'event-1' }, { bookingUpdates: true, marketing: false })).toBe(false);
  });
  it('accepts only an expected-store typed target and discards arbitrary deep links and private data', () => {
    expect(notificationTarget({ type: 'reservation', storeId: 'other', eventId: '1', reservationId: '2' }, 'tamaya')).toBeNull();
    expect(notificationTarget({ type: 'reservation', storeId: 'tamaya', eventId: '1' }, 'tamaya')).toBeNull();
    expect(notificationTarget({ type: 'url', storeId: 'tamaya', eventId: '1', url: 'https://other.example.invalid' }, 'tamaya')).toBeNull();
    expect(notificationTarget({ type: 'reservation', storeId: 'tamaya', eventId: 'event-1', reservationId: 'reservation-1', nickname: 'not-trusted' }, 'tamaya'))
      .toEqual({ type: 'reservation', eventId: 'event-1', reservationId: 'reservation-1' });
  });
  it('routes a chat notification by reservation ID under booking consent without forwarding message contents', () => {
    const target = notificationTarget({ type: 'reservation', storeId: 'tamaya', eventId: 'message:message-1',
      reservationId: 'reservation-1', text: 'private message body', customerPhone: '09012345678' }, 'tamaya');
    expect(target).toEqual({ type: 'reservation', eventId: 'message:message-1', reservationId: 'reservation-1' });
    expect(allowsNotification(target!, { bookingUpdates: true, marketing: false })).toBe(true);
    expect(allowsNotification(target!, { bookingUpdates: false, marketing: true })).toBe(false);
  });
  it('accepts the server reservation-status event format while rejecting unsafe IDs and URL-like targets', () => {
    const payload = { type: 'reservation', storeId: 'tamaya', eventId: 'reservation:3d593670-e4fb-4dc0-b83f-6086030a8107:approved:2', reservationId: '3d593670-e4fb-4dc0-b83f-6086030a8107' };
    expect(notificationTarget(payload, 'tamaya')).toMatchObject({ eventId: payload.eventId, reservationId: payload.reservationId });
    for (const eventId of ['message:<script>', 'message:../private', 'message:\nprivate', 'a'.repeat(129)]) {
      expect(notificationTarget({ ...payload, eventId }, 'tamaya')).toBeNull();
    }
    expect(notificationTarget({ ...payload, reservationId: 'message:other-reservation' }, 'tamaya')).toBeNull();
  });
});
describe('notification preference lifecycle', () => {
  it('does not prompt or call the server when no consent was given', async () => {
    const f = fixture(); await f.controller.synchronize();
    expect(f.controller.getSnapshot().preferences).toEqual({ bookingUpdates: false, marketing: false });
    expect(f.port.requestPermission).not.toHaveBeenCalled();
    expect(f.port.getToken).not.toHaveBeenCalled();
    expect(f.commerce.getCapabilities).not.toHaveBeenCalled();
  });
  it('does not initialize a native device on web, or before verified login', async () => {
    const web = fixture({ supported: false }); await web.controller.synchronize();
    expect(web.port.getPermission).not.toHaveBeenCalled();
    const pending = fixture(); pending.setAuth({ loading: false, user: { uid: 'member-a', email: null, emailVerified: false } });
    await pending.controller.synchronize();
    expect(pending.storage.get).not.toHaveBeenCalled();
    expect(pending.port.requestPermission).not.toHaveBeenCalled();
  });
  it('only an explicit preference change requests OS permission and registers this environment and account', async () => {
    const f = fixture(); await f.controller.synchronize();
    await f.controller.updatePreferences({ bookingUpdates: true, marketing: false });
    expect(f.port.requestPermission).toHaveBeenCalledOnce();
    expect(f.commerce.registerPushDevice).toHaveBeenCalledExactlyOnceWith({
      installationId, token, platform: 'ios', bookingUpdates: true, marketing: false,
    });
    expect(f.values.get(prefKey('member-a'))).toBe('{"bookingUpdates":true,"marketing":false}');
    expect(f.values.get(installationKey)).toBe(installationId);
    expect(f.controller.getSnapshot().registered).toBe(true);
  });
  it('never marks denied permission as registered and does not repeatedly prompt on automatic refresh', async () => {
    const f = fixture({ permission: 'denied' }); f.port.requestPermission.mockResolvedValue('denied');
    await f.controller.synchronize(); await f.controller.updatePreferences({ bookingUpdates: true, marketing: true });
    await f.controller.refresh();
    expect(f.port.requestPermission).toHaveBeenCalledOnce();
    expect(f.commerce.registerPushDevice).not.toHaveBeenCalled();
    expect(f.controller.getSnapshot().permission).toBe('denied');
    expect(f.controller.getSnapshot().registered).toBe(false);
  });
  it('synchronizes previously consented preferences after permission is granted in Settings without a new prompt', async () => {
    const f = fixture({ permission: 'granted' });
    f.values.set(prefKey('member-a'), '{"bookingUpdates":true,"marketing":false}');
    await f.controller.synchronize();
    expect(f.port.requestPermission).not.toHaveBeenCalled();
    expect(f.commerce.registerPushDevice).toHaveBeenCalledOnce();
  });
  it('does not let an app-active refresh invalidate a pending OS permission interaction', async () => {
    const f = fixture(); const permission = deferred<NotificationPermission>();
    f.port.requestPermission.mockImplementationOnce(() => permission.promise);
    await f.controller.synchronize();
    const update = f.controller.updatePreferences({ bookingUpdates: true, marketing: false });
    await vi.waitFor(() => expect(f.port.requestPermission).toHaveBeenCalledOnce());
    await f.controller.refresh();
    expect(f.controller.getSnapshot().busy).toBe(true);
    permission.resolve('granted'); await update;
    expect(f.controller.getSnapshot()).toMatchObject({ busy: false, registered: true });
  });
  it('retries an interrupted opt-out on the next synchronization', async () => {
    const f = fixture({ permission: 'granted' });
    f.values.set(prefKey('member-a'), '{"bookingUpdates":true,"marketing":false}');
    await f.controller.synchronize();
    f.commerce.unregisterPushDevice.mockRejectedValueOnce(new Error('offline'));
    await f.controller.updatePreferences({ bookingUpdates: false, marketing: false });
    expect(f.controller.getSnapshot().registered).toBe(false);
    await f.controller.refresh();
    expect(f.commerce.unregisterPushDevice).toHaveBeenCalledTimes(2);
    expect(f.port.unregister).toHaveBeenCalledTimes(2);
    expect(f.controller.getSnapshot().error).toBeNull();
  });
  it('does not inherit another account consent or publish its late registration result', async () => {
    const f = fixture({ permission: 'granted' }); const registration = deferred<{ registered: true }>();
    await f.controller.synchronize();
    f.commerce.registerPushDevice.mockImplementationOnce(() => registration.promise);
    const update = f.controller.updatePreferences({ bookingUpdates: true, marketing: true });
    await vi.waitFor(() => expect(f.commerce.registerPushDevice).toHaveBeenCalledOnce());
    f.setAuth({ loading: false, user: { uid: 'member-b', email: 'b@example.invalid', emailVerified: true } });
    await f.controller.synchronize();
    registration.resolve({ registered: true }); await update;
    expect(f.controller.getSnapshot()).toMatchObject({ registered: false, busy: false, preferences: { bookingUpdates: false, marketing: false } });
    expect(f.values.has(prefKey('member-b'))).toBe(false);
  });
  it('filters categories and deduplicates the same event, but still processes a later tap', async () => {
    const f = fixture({ permission: 'granted' });
    await f.controller.synchronize(); await f.controller.updatePreferences({ bookingUpdates: true, marketing: false });
    f.emit({ type: 'time_sale', eventId: 'sale-1' }, 'received');
    f.emit({ type: 'reservation', eventId: 'order-1', reservationId: 'reservation-1' }, 'received');
    f.emit({ type: 'reservation', eventId: 'order-1', reservationId: 'reservation-1' }, 'received');
    f.emit({ type: 'reservation', eventId: 'order-1', reservationId: 'reservation-1' }, 'response');
    expect(f.onEvent).toHaveBeenCalledTimes(2);
  });
  it('unregisters before logout and does not re-register the old account after a token callback', async () => {
    const f = fixture({ permission: 'granted' }); f.controller.start();
    await vi.waitFor(() => expect(f.controller.getSnapshot().loading).toBe(false));
    await f.controller.updatePreferences({ bookingUpdates: true, marketing: false });
    await f.controller.beforeSignOut(); f.emitAuth();
    await Promise.resolve();
    expect(f.port.unregister).toHaveBeenCalledOnce();
    expect(f.commerce.unregisterPushDevice).toHaveBeenCalledExactlyOnceWith(installationId);
    expect(f.commerce.registerPushDevice).toHaveBeenCalledOnce();
    f.controller.dispose();
  });
  it('stops native registration when authentication disappears outside the logout button', async () => {
    const f = fixture({ permission: 'granted' });
    await f.controller.synchronize(); await f.controller.updatePreferences({ bookingUpdates: true, marketing: false });
    f.setAuth({ loading: false, user: null }); await f.controller.synchronize();
    expect(f.port.unregister).toHaveBeenCalledOnce();
    expect(f.controller.getSnapshot()).toMatchObject({ registered: false, preferences: { bookingUpdates: false, marketing: false } });
  });
  it('keeps setup unavailable rather than prompting or claiming a configured delivery', async () => {
    const f = fixture();
    f.commerce.getCapabilities.mockResolvedValue({ schemaReady: true, reservationsEnabled: false, paymentMode: 'in_store', pushEnabled: false, chatEnabled: false, unavailableReason: 'preparing' });
    await f.controller.synchronize(); await f.controller.updatePreferences({ bookingUpdates: true, marketing: false });
    expect(f.port.requestPermission).not.toHaveBeenCalled();
    expect(f.controller.getSnapshot()).toMatchObject({ registered: false, error: '通知の配信準備中です。設定が完了すると利用できます。' });
  });
  it('does not hold logout indefinitely if a native or server cleanup is stalled', async () => {
    vi.useFakeTimers();
    const f = fixture({ permission: 'granted' }); await f.controller.synchronize();
    f.port.unregister.mockImplementation(() => new Promise<void>(() => {}));
    const logout = f.controller.beforeSignOut();
    await vi.advanceTimersByTimeAsync(4000);
    await expect(logout).resolves.toBeUndefined();
    expect(f.controller.getSnapshot().registered).toBe(false);
  });
});
