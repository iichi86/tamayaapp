import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createExpoPushDispatcher, isExpoPushToken, startPushWorker,
  type PushDeliveryJob, type PushDeliveryStore,
} from '../src/production/pushDispatcher.js';

const token = 'ExpoPushToken[synthetic-token-123456]';
const now = new Date('2026-12-07T06:00:00.000Z');
const job = (input: Partial<PushDeliveryJob> = {}): PushDeliveryJob => ({
  id: '72a4c4bd-459c-4650-84c6-9db09f48b016', leaseId: 'lease-a', token,
  title: 'むさしの玉屋', body: 'お取り置きについて新しい連絡があります。',
  data: { type: 'reservation', storeId: 'tamaya', eventId: 'event-1', reservationId: 'reservation-1' },
  attempts: 1, ...input,
});
function store(jobs: PushDeliveryJob[] = []) {
  return {
    claimPushJobs: vi.fn(async () => jobs),
    markPushAccepted: vi.fn(async () => {}),
    completePushJob: vi.fn(async () => {}),
    retryPushJob: vi.fn(async () => {}),
    failPushJob: vi.fn(async () => {}),
    disablePushDevice: vi.fn(async () => {}),
  } satisfies PushDeliveryStore;
}
const response = (data: unknown, status = 200) => new Response(JSON.stringify({ data }), { status });
afterEach(() => { vi.useRealTimers(); });

describe('Expo push dispatch', () => {
  it('is disabled by default and touches neither the database nor provider', async () => {
    const db = store([job()]), send = vi.fn<typeof fetch>();
    const dispatcher = createExpoPushDispatcher({ store: db, fetchImpl: send });
    expect(await dispatcher.flush()).toMatchObject({ enabled: false, claimed: 0 });
    expect(db.claimPushJobs).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
  });
  it('accepts Expo tokens and the documented legacy UUID format without accepting device URLs', () => {
    expect(isExpoPushToken(token)).toBe(true);
    expect(isExpoPushToken('ExponentPushToken[synthetic-123456]')).toBe(true);
    expect(isExpoPushToken('72a4c4bd-459c-4650-84c6-9db09f48b016')).toBe(true);
    expect(isExpoPushToken('https://other.example.invalid')).toBe(false);
    expect(isExpoPushToken('f'.repeat(64))).toBe(false);
  });
  it('records only acceptance for a send ticket and preserves the later receipt check', async () => {
    const db = store([job()]);
    const send = vi.fn<typeof fetch>().mockResolvedValue(response([{ status: 'ok', id: 'receipt-a' }]));
    const result = await createExpoPushDispatcher({ store: db, enabled: true, fetchImpl: send, now: () => now, accessToken: 'synthetic-access-token' }).flush();
    expect(result).toMatchObject({ accepted: 1, delivered: 0 });
    expect(db.markPushAccepted).toHaveBeenCalledExactlyOnceWith(job().id, 'lease-a', { ticketId: 'receipt-a', checkAfter: new Date(now.getTime() + 15_000) });
    expect(db.completePushJob).not.toHaveBeenCalled();
    const [url, request] = send.mock.calls[0];
    expect(url).toBe('https://exp.host/--/api/v2/push/send');
    expect(request?.redirect).toBe('error');
    expect(request?.headers).toMatchObject({ authorization: 'Bearer synthetic-access-token' });
    expect(JSON.parse(String(request?.body))).toEqual([expect.objectContaining({
      to: token, channelId: 'reservations', collapseId: job().id,
    })]);
  });
  it('marks delivered only when the matching provider receipt is successful', async () => {
    const db = store([job({ ticketId: 'receipt-a' })]);
    const send = vi.fn<typeof fetch>().mockResolvedValue(response({ 'receipt-a': { status: 'ok' } }));
    const result = await createExpoPushDispatcher({ store: db, enabled: true, fetchImpl: send }).flush();
    expect(result).toMatchObject({ accepted: 0, delivered: 1 });
    expect(send.mock.calls[0][0]).toBe('https://exp.host/--/api/v2/push/getReceipts');
    expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual({ ids: ['receipt-a'] });
    expect(db.completePushJob).toHaveBeenCalledExactlyOnceWith(job().id, 'lease-a');
  });
  it.each([['booking', 'reservations'], ['marketing', 'time-sales'], ['notices', 'store-notices']])('sends a private %s test through the correct channel without a business target', async (category, channelId) => {
    const testJob = job({ data: { type: 'test', storeId: 'tamaya', eventId: 'push-test:' + job().id, category } });
    const db = store([testJob]);
    const send = vi.fn<typeof fetch>().mockResolvedValue(response([{ status: 'ok', id: 'test-ticket' }]));
    const result = await createExpoPushDispatcher({ store: db, enabled: true, fetchImpl: send }).flush();
    expect(result).toMatchObject({ accepted: 1, delivered: 0 });
    expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual([expect.objectContaining({ to: token, channelId, data: testJob.data })]);
    expect(db.completePushJob).not.toHaveBeenCalled();
  });
  it('sends a public notice preview through its own channel with a versioned target', async () => {
    const noticeId = 'e8a4c4bd-459c-4650-84c6-9db09f48b016';
    const data = { type: 'notice', storeId: 'tamaya', noticeId, noticeVersion: '2', eventId: `notice:${noticeId}:2` };
    const db = store([job({ data, body: 'お知らせの短い案内' })]);
    const send = vi.fn<typeof fetch>().mockResolvedValue(response([{ status: 'ok', id: 'notice-ticket' }]));
    expect(await createExpoPushDispatcher({ store: db, enabled: true, fetchImpl: send }).flush()).toMatchObject({ accepted: 1, delivered: 0 });
    expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual([expect.objectContaining({ channelId: 'store-notices', data })]);
  });
  it.each([
    { type: 'notice', storeId: 'tamaya', noticeId: 'wrong', noticeVersion: '1', eventId: 'notice:wrong:1' },
    { type: 'notice', storeId: 'tamaya', noticeId: job().id, noticeVersion: '01', eventId: `notice:${job().id}:01` },
    { type: 'notice', storeId: 'tamaya', noticeId: job().id, noticeVersion: '1', eventId: `notice:${job().id}:1`, reservationId: 'private-target' },
    { type: 'notice', storeId: 'tamaya', noticeId: job().id, noticeVersion: '1', eventId: 'wrong-notice-version' },
    { type: 'time_sale', storeId: 'tamaya', eventId: 'event-1', noticeId: job().id, noticeVersion: '1' },
  ])('rejects malformed or ambiguous notice targets: %j', async data => {
    const db = store([job({ data })]), send = vi.fn<typeof fetch>();
    await createExpoPushDispatcher({ store: db, enabled: true, fetchImpl: send }).flush();
    expect(send).not.toHaveBeenCalled(); expect(db.failPushJob).toHaveBeenCalledExactlyOnceWith(job().id, 'lease-a', 'INVALID_PUSH_DATA');
  });
  it.each([
    { type: 'test', storeId: 'tamaya', eventId: 'push-test:' + job().id },
    { type: 'test', storeId: 'tamaya', eventId: 'push-test:' + job().id, category: 'everyone' },
    { type: 'test', storeId: 'tamaya', eventId: 'wrong-test-id', category: 'booking' },
    { type: 'test', storeId: 'tamaya', eventId: 'push-test:' + job().id, category: 'booking', reservationId: 'business-target' },
    { type: 'reservation', storeId: 'tamaya', eventId: 'event-1', category: 'marketing' },
  ])('rejects ambiguous test payload and channel overrides: %j', async data => {
    const db = store([job({ data })]);
    const send = vi.fn<typeof fetch>();
    await createExpoPushDispatcher({ store: db, enabled: true, fetchImpl: send }).flush();
    expect(send).not.toHaveBeenCalled();
    expect(db.failPushJob).toHaveBeenCalledExactlyOnceWith(job().id, 'lease-a', 'INVALID_PUSH_DATA');
  });
  it.each([false, true])('disables a device rejected in a %s receipt path and never retries it', async receipt => {
    const db = store([job({ ticketId: receipt ? 'receipt-a' : null })]);
    const error = { status: 'error', details: { error: 'DeviceNotRegistered' }, message: 'do-not-log-device-details' };
    const send = vi.fn<typeof fetch>().mockResolvedValue(response(receipt ? { 'receipt-a': error } : [error]));
    const result = await createExpoPushDispatcher({ store: db, enabled: true, fetchImpl: send }).flush();
    expect(result.failed).toBe(1);
    expect(db.disablePushDevice).toHaveBeenCalledExactlyOnceWith(token);
    expect(db.failPushJob).toHaveBeenCalledExactlyOnceWith(job().id, 'lease-a', 'DEVICE_NOT_REGISTERED');
    expect(db.retryPushJob).not.toHaveBeenCalled();
  });
  it('retries an unavailable receipt rather than declaring delivery', async () => {
    const db = store([job({ ticketId: 'receipt-a', attempts: 2 })]);
    const result = await createExpoPushDispatcher({
      store: db, enabled: true, now: () => now, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response({})),
    }).flush();
    expect(result).toMatchObject({ retried: 1, delivered: 0 });
    expect(db.retryPushJob).toHaveBeenCalledExactlyOnceWith(job().id, 'lease-a', { code: 'EXPO_RECEIPT_PENDING', notBefore: new Date(now.getTime() + 60_000) });
    expect(db.completePushJob).not.toHaveBeenCalled();
  });
  it('retries a terminal failed receipt with a new send, not by polling the same failed ticket', async () => {
    const db = store([job({ ticketId: 'failed-receipt' })]);
    await createExpoPushDispatcher({
      store: db, enabled: true, now: () => now,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response({ 'failed-receipt': { status: 'error', details: { error: 'InvalidCredentials' } } })),
    }).flush();
    expect(db.retryPushJob).toHaveBeenCalledExactlyOnceWith(job().id, 'lease-a', {
      code: 'EXPO_INVALIDCREDENTIALS', notBefore: new Date(now.getTime() + 30_000), resetTicket: true,
    });
    expect(db.completePushJob).not.toHaveBeenCalled();
    expect(db.disablePushDevice).not.toHaveBeenCalled();
  });
  it.each([429, 502, 503])('retries HTTP %s without interpreting it as a success', async status => {
    const db = store([job()]);
    const result = await createExpoPushDispatcher({
      store: db, enabled: true, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response('sensitive upstream body', { status })),
    }).flush();
    expect(result).toMatchObject({ retried: 1, accepted: 0, delivered: 0 });
    expect(db.retryPushJob.mock.calls[0][2].code).toBe('EXPO_HTTP_' + status);
  });
  it('does not retry an unauthorized provider request indefinitely or persist its body', async () => {
    const db = store([job()]);
    await createExpoPushDispatcher({
      store: db, enabled: true, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response('secret-token-in-body', { status: 401 })),
    }).flush();
    expect(db.failPushJob).toHaveBeenCalledExactlyOnceWith(job().id, 'lease-a', 'EXPO_HTTP_401');
  });
  it('rejects malformed ticket counts for the entire batch', async () => {
    const db = store([job(), job({ id: 'second-job' })]);
    const result = await createExpoPushDispatcher({
      store: db, enabled: true, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response([{ status: 'ok', id: 'receipt-a' }])),
    }).flush();
    expect(result).toMatchObject({ retried: 2, accepted: 0, delivered: 0 });
    expect(db.markPushAccepted).not.toHaveBeenCalled();
  });
  it('refuses arbitrary payload fields before network delivery', async () => {
    const db = store([job({ data: { type: 'reservation', storeId: 'tamaya', eventId: 'a', email: 'private@example.invalid' } })]);
    const send = vi.fn<typeof fetch>();
    await createExpoPushDispatcher({ store: db, enabled: true, fetchImpl: send }).flush();
    expect(send).not.toHaveBeenCalled();
    expect(db.failPushJob).toHaveBeenCalledExactlyOnceWith(job().id, 'lease-a', 'INVALID_PUSH_DATA');
  });
  it('stops retrying at the configured attempt limit', async () => {
    const db = store([job({ attempts: 12 })]);
    await createExpoPushDispatcher({
      store: db, enabled: true, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 503 })),
    }).flush();
    expect(db.failPushJob).toHaveBeenCalledOnce(); expect(db.retryPushJob).not.toHaveBeenCalled();
  });
  it('bounds a provider that ignores AbortSignal and coalesces concurrent flushes', async () => {
    vi.useFakeTimers();
    const db = store([job()]);
    const fetcher = vi.fn<typeof fetch>().mockImplementation(() => new Promise<Response>(() => {}));
    const dispatcher = createExpoPushDispatcher({ store: db, enabled: true, fetchImpl: fetcher, timeoutMs: 100 });
    const first = dispatcher.flush(), second = dispatcher.flush();
    expect(first).toBe(second);
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toMatchObject({ retried: 1, accepted: 0 });
    expect(db.claimPushJobs).toHaveBeenCalledOnce();
  });
});
describe('push background worker', () => {
  it('runs after startup, serializes work and drains before shutdown', async () => {
    vi.useFakeTimers(); let complete!: () => void;
    const pending = new Promise<void>(resolve => { complete = resolve; });
    const flush = vi.fn(async () => { await pending; return { enabled: true, claimed: 0, accepted: 0, delivered: 0, retried: 0, failed: 0 }; });
    const worker = startPushWorker({ enabled: true, flush });
    expect(flush).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(flush).toHaveBeenCalledOnce();
    let stopped = false; const closing = worker.stop().then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false);
    complete(); await closing; expect(stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000); expect(flush).toHaveBeenCalledOnce();
  });
  it('contains both provider and diagnostic callback failures', async () => {
    vi.useFakeTimers();
    const flush = vi.fn().mockRejectedValue(new Error('private upstream details'));
    const onError = vi.fn(() => { throw new Error('logger'); });
    const worker = startPushWorker({ enabled: true, flush }, { onError, intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(flush.mock.calls.length).toBeGreaterThanOrEqual(2);
    await expect(worker.stop()).resolves.toBeUndefined();
  });
});
