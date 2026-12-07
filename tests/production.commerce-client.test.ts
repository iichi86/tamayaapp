import { describe, expect, it, vi } from 'vitest';
import type { AuthPort, AuthSnapshot } from '../src/production/ports';
import { createProductionApi, type ApiClientOptions, type RequestJournal } from '../src/production/apiClient';
import { createCommerceClient } from '../src/production/commerceClient';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
function setup(fetchImpl: typeof fetch) {
  let snapshot: AuthSnapshot = { loading: false, user: { uid: 'member-a', email: 'test@example.test', emailVerified: true } };
  const storage = new Map<string, string>();
  const auth: AuthPort = { getSnapshot: () => snapshot, subscribe: () => () => {}, getIdToken: async () => 'fixture-token',
    signIn: async () => {}, signUp: async () => {}, signOut: async () => {}, sendVerification: async () => {},
    reloadUser: async () => {}, resetPassword: async () => {}, reauthenticate: async () => {}, };
  const journal: RequestJournal = { get: async (key) => storage.get(key) ?? null, set: async (key, value) => { storage.set(key, value); }, remove: async (key) => { storage.delete(key); } };
  let next = 0;
  const options: ApiClientOptions = { baseUrl: 'https://api.example.test', storeId: 'tamaya', auth, journal, fetchImpl,
    randomId: () => `commerce-op-${++next}`, fingerprint: async (input) => input };
  return { api: createProductionApi(options), options, changeUser: () => { snapshot = { ...snapshot, user: { ...snapshot.user!, uid: 'member-b' } }; } };
}

describe('commerce uses the existing authenticated, idempotent transport', () => {
  it('treats only a missing capabilities route on a previous server as not ready', async () => {
    const fetcher = vi.fn(async () => json({ error: { code: 'NOT_FOUND', message: '旧サーバー' } }, 404)) as unknown as typeof fetch;
    const api = setup(fetcher).api.commerce!;
    await expect(api.getCapabilities()).resolves.toEqual({
      schemaReady: false, reservationsEnabled: false, paymentsReady: false, pushEnabled: false,
      paymentMethods: [], unavailableReason: '取り置き・オンライン決済・通知は準備中です。',
    });
    expect(fetcher).toHaveBeenCalledOnce();
    await expect(api.listOffers()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    await expect(api.listMyReservations()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
  it.each([403, 500, undefined])('does not hide capability permission/server/network failures (%s)', async (status) => {
    const failure = Object.assign(new Error('failure'), status === undefined ? {} : { status });
    const api = createCommerceClient(async () => { throw failure; });
    await expect(api.getCapabilities()).rejects.toBe(failure);
  });
  it('keeps only capabilities/catalog public and never adds token values to URLs', async () => {
    const fetcher = vi.fn(async () => json([])) as unknown as typeof fetch;
    const s = setup(fetcher); const api = s.api.commerce!;
    await api.getCapabilities(); await api.listOffers(); await api.listMyReservations(); await api.listStaffReservations();
    const calls = vi.mocked(fetcher).mock.calls;
    for (const [, input] of calls.slice(0, 2)) expect(input?.headers).not.toHaveProperty('Authorization');
    for (const [, input] of calls.slice(2)) expect(input?.headers).toHaveProperty('Authorization', 'Bearer fixture-token');
    expect(calls.every(([url]) => !String(url).includes('fixture-token'))).toBe(true);
  });
  it('sends offer version and pickup details, never a client-supplied charge amount', async () => {
    const fetcher = vi.fn(async () => json({ id: 'reservation' })) as unknown as typeof fetch;
    const s = setup(fetcher);
    await s.api.commerce!.requestReservation({ offerId: 'offer-a', expectedOfferVersion: 3, quantity: 2, desiredPickupAt: '2026-12-12T03:00:00Z', note: '連絡' });
    const [url, input] = vi.mocked(fetcher).mock.calls[0];
    expect(String(url)).toMatch(/\/commerce\/me\/reservations$/);
    expect(JSON.parse(String(input?.body))).toEqual({ offerId: 'offer-a', expectedOfferVersion: 3, quantity: 2, desiredPickupAt: '2026-12-12T03:00:00Z', note: '連絡' });
    expect(input?.headers).toHaveProperty('Idempotency-Key');
    expect(String(input?.body)).not.toContain('totalAmount');
  });
  it('reuses a checkout operation after an uncertain connection loss and a client restart', async () => {
    const keys: unknown[] = []; let fail = true;
    const fetcher = vi.fn(async (_url, input) => { keys.push((input?.headers as Record<string, string>)['Idempotency-Key']); if (fail) { fail = false; throw new Error('response lost'); } return json({ id: 'checkout', url: 'https://checkout.example.test/one', expiresAt: '' }); }) as unknown as typeof fetch;
    const s = setup(fetcher);
    await expect(s.api.commerce!.checkout('reservation/a', 'paypay')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await createProductionApi(s.options).commerce!.checkout('reservation/a', 'paypay');
    expect(keys).toEqual(['commerce-op-1', 'commerce-op-1']);
    expect(String(vi.mocked(fetcher).mock.calls[0][0])).toMatch(/reservation%2Fa\/checkout$/);
    expect(JSON.parse(String(vi.mocked(fetcher).mock.calls[0][1]?.body))).toEqual({ method: 'paypay' });
  });
  it('rejects a late private response after an account switch', async () => {
    let done!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>((resolve) => { done = resolve; })) as unknown as typeof fetch;
    const s = setup(fetcher); const pending = s.api.commerce!.listMyReservations();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    s.changeUser(); done(json([{ id: 'old-private-order' }]));
    await expect(pending).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
  });
  it('preserves an unknown payment result and its operation across restart without leaking upstream details', async () => {
    const keys: unknown[] = [];
    let first = true;
    const fetcher = vi.fn(async (_url, input) => {
      keys.push((input?.headers as Record<string, string>)['Idempotency-Key']);
      if (first) { first = false; return json({ error: { code: 'PAYMENT_RESULT_UNKNOWN', message: 'private-provider-detail' } }, 503); }
      return json({ id: 'checkout', url: 'https://checkout.example.test/one', expiresAt: '' });
    }) as unknown as typeof fetch;
    const s = setup(fetcher);
    await expect(s.api.commerce!.checkout('reservation-a', 'card')).rejects.toMatchObject({
      code: 'PAYMENT_RESULT_UNKNOWN', status: 503, message: expect.stringContaining('別の支払いを始めず'),
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await createProductionApi(s.options).commerce!.checkout('reservation-a', 'card');
    expect(keys).toEqual(['commerce-op-1', 'commerce-op-1']);
  });
  it('routes store mutations, device preferences and time sales with the same operation protection', async () => {
    const fetcher = vi.fn(async () => json({})) as unknown as typeof fetch;
    const api = setup(fetcher).api.commerce!;
    await api.saveOffer({ id: 'offer/a', expectedVersion: 2, name: '商品', description: '', priceYen: 300, published: true });
    await api.decideReservation('order/a', { expectedVersion: 3, decision: 'approve' });
    await api.collectReservation('order/a', 4);
    await api.registerPushDevice({ installationId: 'install-a', token: 'ExponentPushToken[fixture]', platform: 'ios', bookingUpdates: true, marketing: false });
    await api.unregisterPushDevice('install/a');
    await api.announceTimeSale({ title: 'タイムセール', body: '本日のお知らせ' });
    const calls = vi.mocked(fetcher).mock.calls;
    expect(calls.map(([url]) => new URL(String(url)).pathname.replace('/v1/stores/tamaya', ''))).toEqual([
      '/commerce/staff/offers/offer%2Fa', '/commerce/staff/reservations/order%2Fa/decision', '/commerce/staff/reservations/order%2Fa/collect',
      '/commerce/me/push-devices', '/commerce/me/push-devices/install%2Fa', '/commerce/staff/time-sales',
    ]);
    expect(calls.map(([, input]) => input?.method)).toEqual(['PUT', 'POST', 'POST', 'PUT', 'DELETE', 'POST']);
    for (const [, input] of calls) expect(input?.headers).toHaveProperty('Idempotency-Key');
  });
});
