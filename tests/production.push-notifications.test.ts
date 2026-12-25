import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommerceApi, CommerceCapabilities, PushTestStatus } from '../shared/commerce';
import type { AuthPort, AuthSnapshot } from '../src/production/ports';
import {
  allowsNotification, notificationTarget, pushTestFailureMessage, PushNotificationController, readPushPreferences, reservationNotificationIntent,
  type NotificationPermission, type NotificationTarget, type PushNotificationPort,
} from '../src/production/pushNotificationCore';

const scope = 'https://app.example.invalid/tamaya';
const installationId = '3d593670-e4fb-4dc0-b83f-6086030a8107';
const token = 'ExpoPushToken[synthetic-token-123456]';
const prefKey = (uid: string) => 'tamaya.push.preferences.v1.' + encodeURIComponent(scope) + '.' + uid;
const installationKey = 'tamaya.push.installation.v1.' + encodeURIComponent(scope);
const testId = 'f9b4c085-06ab-49d4-96b8-b033e759117a';
function pushTest(state: PushTestStatus['state'] = 'pending', category: PushTestStatus['category'] = 'booking'): PushTestStatus {
  return { id: testId, category, state, errorCode: null, createdAt: '2026-12-07T12:00:00Z', updatedAt: '2026-12-07T12:00:00Z' };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function fixture(options: { supported?: boolean; permission?: NotificationPermission; noticePushEnabled?: boolean; kind?: 'web'; webPushReady?: boolean } = {}) {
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
    kind: options.kind,
    supported: options.supported ?? true,
    getPermission: vi.fn(async (): Promise<NotificationPermission> => options.permission ?? 'undetermined'),
    requestPermission: vi.fn(async (): Promise<NotificationPermission> => 'granted'),
    getToken: vi.fn(async (): ReturnType<PushNotificationPort['getToken']> => ({ token, platform: 'ios' as const })),
    unregister: vi.fn(async () => {}),
    listen: vi.fn((_options, callback) => { event = callback; return unsubscribe; }),
    takeLastResponse: vi.fn(async () => null),
  } satisfies PushNotificationPort;
  const commerce = {
    getCapabilities: vi.fn(async (): Promise<CommerceCapabilities> => ({ schemaReady: true, reservationsEnabled: true, paymentMode: 'in_store', pushEnabled: true, chatEnabled: true, pushTestEnabled: true,
      ...(options.kind === 'web' ? { webPushReady: options.webPushReady ?? true, webPushPublicKey: 'public-test-key', webPushVersion: 1 } : {}),
      ...(options.noticePushEnabled !== undefined ? { noticePushEnabled: options.noticePushEnabled } : {}), unavailableReason: null })),
    registerPushDevice: vi.fn(async () => ({ registered: true as const })),
    unregisterPushDevice: vi.fn(async () => ({ removed: true as const })),
    queuePushTest: vi.fn(async (_installation: string, category: PushTestStatus['category']): Promise<PushTestStatus> => pushTest('pending', category)),
    getPushTest: vi.fn(async (_id: string): Promise<PushTestStatus> => pushTest('accepted')),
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
    expect(readPushPreferences(null)).toEqual({ bookingUpdates: false, marketing: false, notices: false });
    expect(readPushPreferences('{"bookingUpdates":"true","marketing":true}')).toEqual({ bookingUpdates: false, marketing: false, notices: false });
    expect(readPushPreferences('{"bookingUpdates":true,"marketing":false}')).toEqual({ bookingUpdates: true, marketing: false, notices: false });
    expect(readPushPreferences('x'.repeat(300))).toEqual({ bookingUpdates: false, marketing: false, notices: false });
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
  it.each(['requested', 'approved', 'rejected', 'collected'])(
    'opens the reservation list without opening a chat for a %s status notice', (status) => {
      const parsed = notificationTarget({ type: 'reservation', storeId: 'tamaya',
        eventId: `reservation:reservation-1:${status}:2`, reservationId: 'reservation-1' }, 'tamaya');
      expect(parsed).not.toBeNull();
      expect(reservationNotificationIntent(parsed!)).toEqual({ reservationId: 'reservation-1', openChat: false });
    });
  it('opens only the addressed chat for message notices and does not treat sales or self-tests as reservations', () => {
    const parsed = notificationTarget({ type: 'reservation', storeId: 'tamaya',
      eventId: 'message:message-1', reservationId: 'reservation-1' }, 'tamaya');
    expect(reservationNotificationIntent(parsed!)).toEqual({ reservationId: 'reservation-1', openChat: true });
    expect(reservationNotificationIntent({ type: 'time_sale', eventId: 'sale-1' })).toBeNull();
    expect(reservationNotificationIntent({ type: 'test', eventId: `push-test:${testId}`, category: 'booking' })).toBeNull();
    expect(reservationNotificationIntent({ type: 'reservation', eventId: 'message:message-1' })).toBeNull();
  });
  it('accepts only scoped self-test categories and keeps booking and marketing consent independent', () => {
    const payload = { type: 'test', storeId: 'tamaya', eventId: `push-test:${testId}`, category: 'booking', token: 'discard-this', privateText: 'discard-this' };
    const target = notificationTarget(payload, 'tamaya');
    expect(target).toEqual({ type: 'test', eventId: `push-test:${testId}`, category: 'booking' });
    expect(allowsNotification(target!, { bookingUpdates: true, marketing: false })).toBe(true);
    expect(allowsNotification(target!, { bookingUpdates: false, marketing: true })).toBe(false);
    expect(allowsNotification({ ...target!, category: 'marketing' }, { bookingUpdates: true, marketing: false })).toBe(false);
    expect(allowsNotification({ ...target!, category: 'marketing' }, { bookingUpdates: false, marketing: true })).toBe(true);
    expect(notificationTarget({ ...payload, storeId: 'other' }, 'tamaya')).toBeNull();
    expect(notificationTarget({ ...payload, category: 'all' }, 'tamaya')).toBeNull();
    expect(notificationTarget({ ...payload, eventId: 'message:not-a-test' }, 'tamaya')).toBeNull();
    expect(notificationTarget({ ...payload, eventId: 'push-test:../secret' }, 'tamaya')).toBeNull();
  });
  it('maps only safe known delivery failures to guidance without exposing provider text or device tokens', () => {
    expect(pushTestFailureMessage('DEVICE_NOT_REGISTERED')).toContain('通知登録');
    expect(pushTestFailureMessage('EXPO_INVALIDCREDENTIALS')).toContain('資格情報');
    expect(pushTestFailureMessage('recipient_inactive')).toContain('受信設定');
    expect(pushTestFailureMessage('raw private token error')).not.toContain('raw private token error');
  });
});

describe('own-device notification confirmation', () => {
  async function ready() {
    const f = fixture({ permission: 'granted' });
    await f.controller.synchronize();
    await f.controller.updatePreferences({ bookingUpdates: true, marketing: false });
    return f;
  }
  it('sends only the current installation and its selected consent without a customer audience', async () => {
    const f = await ready();
    await f.controller.testNotification('marketing');
    expect(f.commerce.queuePushTest).not.toHaveBeenCalled();
    await f.controller.testNotification('booking');
    expect(f.commerce.queuePushTest).toHaveBeenCalledExactlyOnceWith(installationId, 'booking');
    expect(f.controller.getSnapshot().test).toMatchObject({ id: testId, state: 'pending', deviceReceipt: null });
    f.controller.dispose();
  });
  it('does not enable the test button when the older server lacks the self-test capability', async () => {
    const f = fixture({ permission: 'granted' });
    f.commerce.getCapabilities.mockResolvedValue({ schemaReady: true, reservationsEnabled: true, paymentMode: 'in_store', pushEnabled: true, chatEnabled: true, unavailableReason: null });
    await f.controller.synchronize(); await f.controller.updatePreferences({ bookingUpdates: true, marketing: false });
    expect(f.controller.getSnapshot()).toMatchObject({ registered: true, testEnabled: false });
    await f.controller.testNotification('booking');
    expect(f.commerce.queuePushTest).not.toHaveBeenCalled();
    f.controller.dispose();
  });
  it('never reports a provider ticket or receipt as physical device delivery', async () => {
    vi.useFakeTimers();
    const f = await ready(); f.controller.setTestMonitoring(true);
    f.commerce.getPushTest.mockResolvedValueOnce(pushTest('accepted')).mockResolvedValueOnce(pushTest('delivered'));
    await f.controller.testNotification('booking');
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.controller.getSnapshot().test).toMatchObject({ state: 'accepted', deviceReceipt: null });
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.controller.getSnapshot().test).toMatchObject({ state: 'delivered', deviceReceipt: null });
    f.emit({ type: 'test', eventId: 'push-test:other-test', category: 'booking' }, 'received');
    expect(f.controller.getSnapshot().test?.deviceReceipt).toBeNull();
    f.emit({ type: 'test', eventId: `push-test:${testId}`, category: 'booking' }, 'received');
    expect(f.controller.getSnapshot().test?.deviceReceipt).toBe('received');
    f.emit({ type: 'test', eventId: `push-test:${testId}`, category: 'booking' }, 'response');
    expect(f.controller.getSnapshot().test?.deviceReceipt).toBe('response');
    f.controller.dispose();
  });
  it('matches a native event arriving before the HTTP response, and preserves it across app-active synchronization', async () => {
    const f = await ready(); const pending = deferred<PushTestStatus>();
    f.commerce.queuePushTest.mockImplementationOnce(() => pending.promise);
    const queue = f.controller.testNotification('booking');
    await vi.waitFor(() => expect(f.commerce.queuePushTest).toHaveBeenCalledOnce());
    f.emit({ type: 'test', eventId: `push-test:${testId}`, category: 'booking' }, 'received');
    pending.resolve(pushTest()); await queue;
    expect(f.controller.getSnapshot().test?.deviceReceipt).toBe('received');
    await f.controller.refresh();
    expect(f.controller.getSnapshot().test?.deviceReceipt).toBe('received');
    f.controller.dispose();
  });
  it('polls only while the settings view is mounted and foregrounded, then stops after a bounded attempt count', async () => {
    vi.useFakeTimers(); const f = await ready();
    await f.controller.testNotification('booking');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.commerce.getPushTest).not.toHaveBeenCalled();
    f.controller.setTestMonitoring(true); f.controller.setAppActive(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.commerce.getPushTest).not.toHaveBeenCalled();
    f.controller.setAppActive(true); await vi.advanceTimersByTimeAsync(2000);
    expect(f.commerce.getPushTest).toHaveBeenCalledOnce();
    f.controller.setTestMonitoring(false); await vi.advanceTimersByTimeAsync(10_000);
    expect(f.commerce.getPushTest).toHaveBeenCalledOnce();
    f.controller.setTestMonitoring(true); await vi.advanceTimersByTimeAsync(120_000);
    expect(f.commerce.getPushTest).toHaveBeenCalledTimes(22);
    f.controller.dispose();
  });
  it('clears a test and discards a late queue response on account switch or sign-out', async () => {
    const f = await ready(); const pending = deferred<PushTestStatus>();
    f.commerce.queuePushTest.mockImplementationOnce(() => pending.promise);
    const queue = f.controller.testNotification('booking');
    await vi.waitFor(() => expect(f.commerce.queuePushTest).toHaveBeenCalledOnce());
    f.setAuth({ loading: false, user: { uid: 'member-b', email: null, emailVerified: true } });
    await f.controller.synchronize(); pending.resolve(pushTest()); await queue;
    expect(f.controller.getSnapshot()).toMatchObject({ test: null, testBusy: false, testEnabled: false });
    f.emit({ type: 'test', eventId: `push-test:${testId}`, category: 'booking' }, 'received');
    expect(f.controller.getSnapshot().test).toBeNull();
    await f.controller.updatePreferences({ bookingUpdates: true, marketing: false });
    await f.controller.testNotification('booking');
    expect(f.controller.getSnapshot().test).not.toBeNull();
    await f.controller.beforeSignOut();
    expect(f.controller.getSnapshot()).toMatchObject({ test: null, testBusy: false });
    f.controller.dispose();
  });
  it('does not confuse another category with this test, and discards an in-flight status after consent is withdrawn', async () => {
    vi.useFakeTimers(); const f = await ready();
    await f.controller.updatePreferences({ bookingUpdates: true, marketing: true });
    const pending = deferred<PushTestStatus>(); f.commerce.getPushTest.mockImplementationOnce(() => pending.promise);
    f.controller.setTestMonitoring(true); await f.controller.testNotification('booking');
    f.emit({ type: 'test', eventId: `push-test:${testId}`, category: 'marketing' }, 'received');
    expect(f.controller.getSnapshot().test?.deviceReceipt).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    await f.controller.updatePreferences({ bookingUpdates: false, marketing: true });
    pending.resolve(pushTest('delivered')); await Promise.resolve(); await Promise.resolve();
    expect(f.controller.getSnapshot().test).toBeNull();
    f.controller.dispose();
  });
  it('discards a pending queue result when its consent is withdrawn before the server responds', async () => {
    const f = await ready(); await f.controller.updatePreferences({ bookingUpdates: true, marketing: true });
    const pending = deferred<PushTestStatus>(); f.commerce.queuePushTest.mockImplementationOnce(() => pending.promise);
    const queue = f.controller.testNotification('booking');
    await vi.waitFor(() => expect(f.commerce.queuePushTest).toHaveBeenCalledOnce());
    await f.controller.updatePreferences({ bookingUpdates: false, marketing: true });
    pending.resolve(pushTest('accepted')); await queue;
    expect(f.controller.getSnapshot()).toMatchObject({ test: null, testBusy: false, preferences: { bookingUpdates: false, marketing: true } });
    expect(f.commerce.getPushTest).not.toHaveBeenCalled();
    f.controller.dispose();
  });
  it('allows one explicit status recheck after automatic polling ends without overlapping requests', async () => {
    vi.useFakeTimers(); const f = await ready(); f.controller.setTestMonitoring(true);
    await f.controller.testNotification('booking'); await vi.advanceTimersByTimeAsync(60_000);
    expect(f.commerce.getPushTest).toHaveBeenCalledTimes(22);
    const pending = deferred<PushTestStatus>(); f.commerce.getPushTest.mockImplementationOnce(() => pending.promise);
    const refresh = f.controller.refreshTestStatus(); await f.controller.refreshTestStatus();
    expect(f.commerce.getPushTest).toHaveBeenCalledTimes(23);
    expect(f.controller.getSnapshot().testChecking).toBe(true);
    pending.resolve(pushTest('delivered')); await refresh;
    expect(f.controller.getSnapshot()).toMatchObject({ testChecking: false, test: { state: 'delivered', deviceReceipt: null } });
    f.controller.dispose();
  });
});
describe('notification preference lifecycle', () => {
  it('begins web permission in the user gesture before any asynchronous storage or capability read', async () => {
    const f = fixture({ kind: 'web' }); await f.controller.synchronize();
    expect(f.port.requestPermission).not.toHaveBeenCalled();
    expect(f.commerce.getCapabilities).not.toHaveBeenCalled();
    const held = deferred<void>(); f.storage.set.mockImplementationOnce(() => held.promise);
    const update = f.controller.updatePreferences({ bookingUpdates: true, marketing: false });
    expect(f.port.requestPermission).toHaveBeenCalledOnce();
    expect(f.commerce.getCapabilities).not.toHaveBeenCalled();
    held.resolve(); await update;
    expect(f.controller.getSnapshot().registered).toBe(true);
    expect(f.port.requestPermission).toHaveBeenCalledOnce(); f.controller.dispose();
  });
  it('registers browser subscriptions and self-tests when web is ready even if native push is disabled', async () => {
    const f = fixture({ kind: 'web' });
    const capabilities = await f.commerce.getCapabilities();
    f.commerce.getCapabilities.mockResolvedValue({ ...capabilities, pushEnabled: false });
    f.port.getToken.mockResolvedValue({ platform: 'web', bindingId: installationId,
      subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/example', keys: { p256dh: 'public-key', auth: 'auth-value' } } });
    await f.controller.synchronize(); await f.controller.updatePreferences({ bookingUpdates: true, marketing: false });
    expect(f.controller.getSnapshot()).toMatchObject({ registered: true, testEnabled: true });
    expect(f.commerce.registerPushDevice).toHaveBeenCalledWith(expect.objectContaining({ platform: 'web', bindingId: installationId, installationId }));
    expect(f.port.getToken).toHaveBeenCalledWith(expect.objectContaining({ accountKey: 'member-a', scope, storeId: 'tamaya' }));
    f.controller.dispose();
  });
  it('does not substitute native readiness for unavailable browser push and never registers after denial', async () => {
    const unready = fixture({ kind: 'web', webPushReady: false });
    await unready.controller.synchronize(); await unready.controller.updatePreferences({ bookingUpdates: true, marketing: false });
    expect(unready.controller.getSnapshot()).toMatchObject({ registered: false, testEnabled: false });
    expect(unready.port.getToken).not.toHaveBeenCalled(); expect(unready.commerce.registerPushDevice).not.toHaveBeenCalled();
    unready.controller.dispose();
    const denied = fixture({ kind: 'web' }); denied.port.requestPermission.mockResolvedValue('denied');
    await denied.controller.synchronize(); await denied.controller.updatePreferences({ bookingUpdates: true, marketing: false });
    expect(denied.controller.getSnapshot()).toMatchObject({ registered: false, permission: 'denied' });
    expect(denied.port.getToken).not.toHaveBeenCalled(); denied.controller.dispose();
  });
  it('does not prompt or call the server when no consent was given', async () => {
    const f = fixture(); await f.controller.synchronize();
    expect(f.controller.getSnapshot().preferences).toEqual({ bookingUpdates: false, marketing: false, notices: false });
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
    expect(f.values.get(prefKey('member-a'))).toBe('{"bookingUpdates":true,"marketing":false,"notices":false}');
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

describe('store announcement notification consent and compatibility', () => {
  const notice = { type: 'notice' as const, eventId: 'notice:notice-1:2', noticeId: 'notice-1', noticeVersion: 2 };
  it('does not turn historical reservation or sale consent into announcement consent', () => {
    expect(readPushPreferences('{"bookingUpdates":true,"marketing":true}')).toEqual({ bookingUpdates: true, marketing: true, notices: false });
    expect(readPushPreferences('{"bookingUpdates":false,"marketing":false,"notices":true}')).toEqual({ bookingUpdates: false, marketing: false, notices: true });
    expect(readPushPreferences('{"bookingUpdates":false,"marketing":true,"notices":"true"}').notices).toBe(false);
    expect(allowsNotification(notice, { bookingUpdates: true, marketing: true })).toBe(false);
    expect(allowsNotification(notice, { bookingUpdates: false, marketing: false, notices: true })).toBe(true);
    expect(allowsNotification({ type: 'reservation', eventId: 'reservation-1', reservationId: 'reservation-1' }, { bookingUpdates: false, marketing: false, notices: true })).toBe(false);
    expect(allowsNotification({ type: 'time_sale', eventId: 'sale-1' }, { bookingUpdates: false, marketing: false, notices: true })).toBe(false);
    expect(reservationNotificationIntent(notice)).toBeNull();
  });
  it('keeps only a scoped announcement identifier and validated optional version from a push', () => {
    const raw = { type: 'notice', storeId: 'tamaya', eventId: notice.eventId, noticeId: notice.noticeId, noticeVersion: '2',
      title: 'untrusted title', body: 'untrusted body', url: 'https://other.example.invalid/', customerPhone: 'discard-this' };
    expect(notificationTarget(raw, 'tamaya')).toEqual(notice);
    expect(notificationTarget({ ...raw, noticeVersion: undefined }, 'tamaya')).toEqual({ type: 'notice', eventId: notice.eventId, noticeId: notice.noticeId });
    expect(notificationTarget({ ...raw, storeId: 'other' }, 'tamaya')).toBeNull();
    for (const noticeId of [null, '', '../private', 'https://elsewhere.invalid', 'a'.repeat(129)]) {
      expect(notificationTarget({ ...raw, noticeId }, 'tamaya')).toBeNull();
    }
    for (const noticeVersion of [null, '01', '-1', '1.5', 'Infinity', 0, -1, 1.5, 2_147_483_648]) {
      expect(notificationTarget({ ...raw, noticeVersion }, 'tamaya')).toBeNull();
    }
    expect(notificationTarget({ type: 'test', storeId: 'tamaya', eventId: `push-test:${testId}`, category: 'notices' }, 'tamaya'))
      .toEqual({ type: 'test', eventId: `push-test:${testId}`, category: 'notices' });
  });
  it('checks announcement readiness on explicit opt-in without adding a startup request or enabling other categories', async () => {
    const f = fixture({ noticePushEnabled: true });
    await f.controller.synchronize();
    expect(f.commerce.getCapabilities).not.toHaveBeenCalled();
    expect(f.port.requestPermission).not.toHaveBeenCalled();
    await f.controller.updatePreferences({ bookingUpdates: false, marketing: false, notices: true });
    expect(f.port.requestPermission).toHaveBeenCalledOnce();
    expect(f.commerce.registerPushDevice).toHaveBeenCalledExactlyOnceWith({ installationId, token, platform: 'ios', bookingUpdates: false, marketing: false, notices: true });
    expect(f.controller.getSnapshot()).toMatchObject({ registered: true, noticePushEnabled: true, preferences: { notices: true } });
    f.emit(notice, 'received');
    f.emit({ type: 'time_sale', eventId: 'sale-1' }, 'received');
    expect(f.onEvent).toHaveBeenCalledExactlyOnceWith(notice, 'received');
    f.controller.dispose();
  });
  it('omits the new registration field on old servers and keeps reservation notifications usable', async () => {
    const f = fixture({ permission: 'granted' }); await f.controller.synchronize();
    await f.controller.updatePreferences({ bookingUpdates: true, marketing: false, notices: true });
    expect(f.commerce.registerPushDevice).toHaveBeenCalledExactlyOnceWith({ installationId, token, platform: 'ios', bookingUpdates: true, marketing: false });
    expect(f.controller.getSnapshot()).toMatchObject({ registered: true, noticePushEnabled: false });
    await f.controller.testNotification('notices'); expect(f.commerce.queuePushTest).not.toHaveBeenCalled();
    await f.controller.testNotification('booking'); expect(f.commerce.queuePushTest).toHaveBeenCalledExactlyOnceWith(installationId, 'booking');
    f.controller.dispose();
  });
  it('keeps a pending opt-in without prompting on an unready server and rechecks it on foreground refresh', async () => {
    const f = fixture({ permission: 'granted', noticePushEnabled: false }); await f.controller.synchronize();
    await f.controller.updatePreferences({ bookingUpdates: false, marketing: false, notices: true });
    expect(f.port.getPermission).not.toHaveBeenCalled();
    expect(f.port.requestPermission).not.toHaveBeenCalled();
    expect(f.commerce.registerPushDevice).not.toHaveBeenCalled();
    expect(f.controller.getSnapshot()).toMatchObject({ registered: false, noticePushEnabled: false, preferences: { notices: true } });
    expect(f.controller.getSnapshot().error).toContain('配信準備中');
    f.commerce.getCapabilities.mockResolvedValue({ schemaReady: true, reservationsEnabled: true, paymentMode: 'in_store', pushEnabled: true,
      chatEnabled: true, pushTestEnabled: true, noticePushEnabled: true, unavailableReason: null });
    await f.controller.refresh();
    expect(f.port.requestPermission).not.toHaveBeenCalled();
    expect(f.commerce.registerPushDevice).toHaveBeenCalledExactlyOnceWith({ installationId, token, platform: 'ios', bookingUpdates: false, marketing: false, notices: true });
    expect(f.controller.getSnapshot()).toMatchObject({ registered: true, noticePushEnabled: true, error: null });
    f.controller.dispose();
  });
  it('withdraws previously registered categories when the only remaining opt-in is not supported yet', async () => {
    const f = fixture({ permission: 'granted' }); await f.controller.synchronize();
    await f.controller.updatePreferences({ bookingUpdates: true, marketing: true });
    expect(f.controller.getSnapshot().registered).toBe(true);
    await f.controller.updatePreferences({ bookingUpdates: false, marketing: false, notices: true });
    expect(f.port.unregister).toHaveBeenCalledOnce();
    expect(f.commerce.unregisterPushDevice).toHaveBeenCalledExactlyOnceWith(installationId);
    expect(f.commerce.registerPushDevice).toHaveBeenCalledOnce();
    expect(f.controller.getSnapshot()).toMatchObject({ registered: false, preferences: { bookingUpdates: false, marketing: false, notices: true } });
    expect(f.controller.getSnapshot().error).toContain('配信準備中');
    f.controller.dispose();
  });
  it('tests only the current installation and distinguishes notice receipts from the other categories', async () => {
    const f = fixture({ permission: 'granted', noticePushEnabled: true }); await f.controller.synchronize();
    await f.controller.updatePreferences({ bookingUpdates: false, marketing: false, notices: true });
    await f.controller.testNotification('booking'); await f.controller.testNotification('marketing');
    expect(f.commerce.queuePushTest).not.toHaveBeenCalled();
    await f.controller.testNotification('notices');
    expect(f.commerce.queuePushTest).toHaveBeenCalledExactlyOnceWith(installationId, 'notices');
    f.emit({ type: 'test', eventId: `push-test:${testId}`, category: 'marketing' }, 'received');
    expect(f.controller.getSnapshot().test?.deviceReceipt).toBeNull();
    f.emit({ type: 'test', eventId: `push-test:${testId}`, category: 'notices' }, 'received');
    expect(f.controller.getSnapshot().test?.deviceReceipt).toBe('received');
    f.emit({ type: 'test', eventId: `push-test:${testId}`, category: 'notices' }, 'response');
    expect(f.controller.getSnapshot().test?.deviceReceipt).toBe('response');
    f.controller.dispose();
  });
  it('withdraws announcement consent before a late self-test response without disabling reservation consent', async () => {
    const f = fixture({ permission: 'granted', noticePushEnabled: true }); await f.controller.synchronize();
    await f.controller.updatePreferences({ bookingUpdates: true, marketing: false, notices: true });
    const pending = deferred<PushTestStatus>(); f.commerce.queuePushTest.mockImplementationOnce(() => pending.promise);
    const test = f.controller.testNotification('notices'); await vi.waitFor(() => expect(f.commerce.queuePushTest).toHaveBeenCalledOnce());
    await f.controller.updatePreferences({ bookingUpdates: true, marketing: false, notices: false });
    pending.resolve(pushTest('accepted', 'notices')); await test;
    f.emit(notice, 'response');
    expect(f.onEvent).not.toHaveBeenCalled();
    expect(f.controller.getSnapshot()).toMatchObject({ registered: true, test: null, preferences: { bookingUpdates: true, notices: false } });
    f.controller.dispose();
  });
  it('does not carry notice consent or a late notice-test response to another account', async () => {
    const f = fixture({ permission: 'granted', noticePushEnabled: true }); await f.controller.synchronize();
    await f.controller.updatePreferences({ bookingUpdates: false, marketing: false, notices: true });
    const pending = deferred<PushTestStatus>(); f.commerce.queuePushTest.mockImplementationOnce(() => pending.promise);
    const test = f.controller.testNotification('notices'); await vi.waitFor(() => expect(f.commerce.queuePushTest).toHaveBeenCalledOnce());
    f.setAuth({ loading: false, user: { uid: 'member-b', email: null, emailVerified: true } }); await f.controller.synchronize();
    pending.resolve(pushTest('delivered', 'notices')); await test;
    f.emit(notice, 'response');
    expect(f.onEvent).not.toHaveBeenCalled();
    expect(f.controller.getSnapshot()).toMatchObject({ registered: false, test: null, preferences: { bookingUpdates: false, marketing: false, notices: false } });
    f.controller.dispose();
  });
});
