import { afterEach, describe, expect, it, vi } from 'vitest';
import { validWebPushEndpoint, validWebPushSubscription } from '../src/production/webPush.js';
import { createWebPushProvider, sendWebPushRequest, WebPushProviderError } from '../src/production/webPushProvider.js';
import { createExpoPushDispatcher, type PushDeliveryJob, type PushDeliveryStore } from '../src/production/pushDispatcher.js';
import { commerceConfiguration } from '../src/production/commerceConfiguration.js';
import { createECDH } from 'node:crypto';

// Synthetic shape-only keys; the provider is always injected and no network send occurs.
const privateKey = Buffer.alloc(32, 2).toString('base64url');
const fixturePair = createECDH('prime256v1'); fixturePair.setPrivateKey(Buffer.from(privateKey, 'base64url'));
const publicKey = fixturePair.getPublicKey().toString('base64url');
const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/synthetic-web-subscription', expirationTime: null,
  keys: { p256dh: publicKey, auth: Buffer.alloc(16, 3).toString('base64url') } };
const bindingId = '11111111-2222-4333-8444-555555555555';
const message = { title: 'むさしの玉屋', body: 'お取り置きについて新しい連絡があります。',
  data: { type: 'reservation', storeId: 'tamaya', eventId: 'event-1', reservationId: 'reservation-1' }, bindingId };
const config = { enabled: true, publicKey, privateKey, subject: 'https://tamayaapp.onrender.com/support' };
afterEach(() => { vi.useRealTimers(); });

describe('standard Web Push validation and provider handoff', () => {
  it.each(['https://fcm.googleapis.com/fcm/send/token', 'https://updates.push.services.mozilla.com/wpush/v2/token',
    'https://web.push.apple.com/Qtoken', 'https://wns2-test.notify.windows.com/w/?token=synthetic'])('accepts an HTTPS browser push provider: %s', endpoint => {
    expect(validWebPushEndpoint(endpoint)).toBe(true);
  });
  it.each(['http://fcm.googleapis.com/fcm/send/token', 'https://fcm.googleapis.com:8443/fcm/send/token',
    'https://fcm.googleapis.com.evil.test/fcm/send/token', 'https://fcm.googleapis.com@evil.test/token',
    'https://user:password@fcm.googleapis.com/token', 'https://127.0.0.1/admin', 'https://169.254.169.254/latest/meta-data',
    'https://[::1]/admin', 'https://localhost/push', 'https://example.test/push', 'https://fcm.googleapis.com/fcm/send/token#fragment',
    'https://fcm.googleapis.com/', 'https://notify.windows.com/push', 'https://evil.notify.windows.com.evil.test/w/'])('rejects an arbitrary/ambiguous outbound destination: %s', endpoint => {
    expect(validWebPushEndpoint(endpoint)).toBe(false);
    expect(validWebPushSubscription({ ...subscription, endpoint })).toBe(false);
  });
  it('validates canonical bounded browser key material without accepting extra fields', () => {
    expect(validWebPushSubscription(subscription)).toBe(true);
    for (const value of [null, [], { ...subscription, extra: 'no' }, { ...subscription, expirationTime: -1 },
      { ...subscription, expirationTime: 1.2 }, { ...subscription, keys: { ...subscription.keys, extra: 'no' } },
      { ...subscription, keys: { p256dh: 'x'.repeat(87), auth: subscription.keys.auth } },
      { ...subscription, keys: { ...subscription.keys, auth: subscription.keys.auth + '=' } }]) expect(validWebPushSubscription(value)).toBe(false);
  });
  it('hands only the fixed sanitized envelope to the established library using server-only VAPID configuration', async () => {
    const send = vi.fn(async () => ({ statusCode: 201, body: '', headers: {} }));
    await createWebPushProvider(config, send).send(subscription, message);
    // Expiry stays at the provider default, as in the existing native transport.
    expect(send).toHaveBeenCalledExactlyOnceWith(subscription, JSON.stringify(message), {
      urgency: 'high', timeout: 8000, vapidDetails: { publicKey, privateKey, subject: config.subject },
    });
    expect(JSON.stringify(message)).not.toContain(privateKey);
  });
  it('makes no external call for disabled or invalid destinations', async () => {
    const send = vi.fn(async () => ({ statusCode: 201, body: '', headers: {} }));
    await expect(createWebPushProvider({ enabled: false }, send).send(subscription, message)).rejects.toMatchObject({ code: 'WEB_PUSH_NOT_CONFIGURED' });
    await expect(createWebPushProvider(config, send).send({ ...subscription, endpoint: 'http://localhost/internal' }, message)).rejects.toMatchObject({ code: 'INVALID_WEB_PUSH_SUBSCRIPTION' });
    expect(send).not.toHaveBeenCalled();
  });
  it('uses the library-generated encrypted request with redirect blocking and discards response bodies', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('unneeded provider detail', { status: 201 }));
    const result = await sendWebPushRequest(subscription, JSON.stringify(message), { vapidDetails: config }, fetcher);
    expect(result).toEqual({ statusCode: 201, body: '', headers: {} });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(subscription.endpoint, expect.objectContaining({ method: 'POST', redirect: 'error',
      signal: expect.any(AbortSignal), body: expect.any(Uint8Array) }));
    expect(fetcher.mock.calls[0][1]?.headers).toMatchObject({ 'Content-Encoding': 'aes128gcm' });
    expect(Buffer.from(fetcher.mock.calls[0][1]?.body as Uint8Array).toString()).not.toContain(message.body);
  });
  it('enforces an absolute deadline even if the injected transport ignores abort', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>(() => new Promise(() => {}));
    const request = sendWebPushRequest(subscription, JSON.stringify(message), { vapidDetails: config }, fetcher);
    const rejected = expect(request).rejects.toThrow('WEB_PUSH_TIMEOUT');
    await vi.advanceTimersByTimeAsync(8000); await rejected;
    expect((fetcher.mock.calls[0][1]?.signal as AbortSignal).aborted).toBe(true);
  });
  it.each([[410, false, true], [404, false, true], [429, true, false], [503, true, false], [401, false, false], [302, false, false]] as const)('maps provider status %s to a bounded safe error', async (statusCode, retryable, deviceGone) => {
    const send = vi.fn(async () => { throw { statusCode, endpoint: subscription.endpoint, body: 'provider-private-detail' }; });
    await expect(createWebPushProvider(config, send).send(subscription, message)).rejects.toMatchObject({ retryable, deviceGone });
  });
  it('keeps native Expo readiness independent of absent/invalid browser configuration', () => {
    const native = { PUSH_ENABLED: '1', EXPO_PUSH_ACCESS_TOKEN: 'synthetic-expo-token' };
    const context = { environment: 'production' as const, publicBaseUrl: 'https://tamayaapp.onrender.com' };
    for (const partial of [{}, { WEB_PUSH_ENABLED: '1' }, { WEB_PUSH_ENABLED: '1', WEB_PUSH_VAPID_PRIVATE_KEY: 'bad' }]) {
      const value = commerceConfiguration({ ...native, ...partial }, context);
      expect(value.pushEnabled).toBe(true); expect(value.webPush.enabled).toBe(false);
    }
    const ready = commerceConfiguration({ ...native, WEB_PUSH_ENABLED: '1', WEB_PUSH_VAPID_PUBLIC_KEY: publicKey,
      WEB_PUSH_VAPID_PRIVATE_KEY: privateKey, WEB_PUSH_VAPID_SUBJECT: config.subject }, context);
    expect(ready.webPush.enabled).toBe(true);
    const mismatched = commerceConfiguration({ ...native, WEB_PUSH_ENABLED: '1', WEB_PUSH_VAPID_PUBLIC_KEY: publicKey,
      WEB_PUSH_VAPID_PRIVATE_KEY: Buffer.alloc(32, 3).toString('base64url'), WEB_PUSH_VAPID_SUBJECT: config.subject }, context);
    expect(mismatched.webPush.enabled).toBe(false); expect(mismatched.pushEnabled).toBe(true);
  });
});

function fixture(jobs: PushDeliveryJob[]) {
  return { claimPushJobs: vi.fn(async () => jobs), markPushAccepted: vi.fn(async () => {}), completePushJob: vi.fn(async () => {}),
    completeWebPushJob: vi.fn(async () => {}), retryPushJob: vi.fn(async () => {}), failPushJob: vi.fn(async () => {}),
    disablePushDevice: vi.fn(async () => {}) } satisfies PushDeliveryStore;
}
const webJob = (): PushDeliveryJob => ({ id: '72a4c4bd-459c-4650-84c6-9db09f48b016', leaseId: 'lease-web', token: 'webpush:synthetic-opaque-token',
  title: message.title, body: message.body, data: message.data, attempts: 1, transport: 'web', subscription, bindingId });

describe('shared notification queue transport dispatch', () => {
  it('routes browser jobs solely to Web Push and never submits subscription credentials to Expo', async () => {
    const db = fixture([webJob()]), fetcher = vi.fn<typeof fetch>(), send = vi.fn(async () => {});
    const result = await createExpoPushDispatcher({ store: db, enabled: true, nativeEnabled: false, fetchImpl: fetcher,
      webPush: { enabled: true, send } }).flush();
    expect(db.claimPushJobs).toHaveBeenCalledExactlyOnceWith(100, 60, ['web']);
    expect(send).toHaveBeenCalledExactlyOnceWith(subscription, message);
    expect(fetcher).not.toHaveBeenCalled(); expect(db.completeWebPushJob).toHaveBeenCalledOnce();
    expect(db.markPushAccepted).not.toHaveBeenCalled(); expect(db.completePushJob).not.toHaveBeenCalled();
    expect(result).toMatchObject({ claimed: 1, delivered: 1, accepted: 0 });
  });
  it('retains the exact Expo send/receipt behavior when both transports are enabled', async () => {
    const native = { ...webJob(), id: '72a4c4bd-459c-4650-84c6-9db09f48b017', token: 'ExpoPushToken[synthetic-native-123456]', transport: undefined, subscription: undefined, bindingId: undefined };
    const db = fixture([native, webJob()]), fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ data: [{ status: 'ok', id: 'expo-receipt' }] }))), send = vi.fn(async () => {});
    expect(await createExpoPushDispatcher({ store: db, enabled: true, fetchImpl: fetcher, webPush: { enabled: true, send } }).flush()).toMatchObject({ accepted: 1, delivered: 1 });
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual([expect.objectContaining({ to: native.token })]);
    expect(db.markPushAccepted).toHaveBeenCalledWith(native.id, native.leaseId, expect.objectContaining({ ticketId: 'expo-receipt' }));
  });
  it('does not claim browser jobs when browser configuration is stopped', async () => {
    const db = fixture([]);
    await createExpoPushDispatcher({ store: db, enabled: true, webPush: { enabled: false, send: vi.fn() } }).flush();
    expect(db.claimPushJobs).toHaveBeenCalledExactlyOnceWith(100, 60);
  });
  it('disables an expired subscription and retries transient failure using the existing lease rules', async () => {
    for (const error of [new WebPushProviderError('WEB_PUSH_SUBSCRIPTION_GONE', false, true), new WebPushProviderError('WEB_PUSH_HTTP_503', true)]) {
      const db = fixture([webJob()]);
      await createExpoPushDispatcher({ store: db, enabled: true, webPush: { enabled: true, send: async () => { throw error; } } }).flush();
      if (error.deviceGone) { expect(db.disablePushDevice).toHaveBeenCalledExactlyOnceWith(webJob().token); expect(db.failPushJob).toHaveBeenCalledOnce(); }
      else { expect(db.retryPushJob).toHaveBeenCalledWith(webJob().id, webJob().leaseId, expect.objectContaining({ code: 'WEB_PUSH_HTTP_503' })); expect(db.disablePushDevice).not.toHaveBeenCalled(); }
    }
  });
});
