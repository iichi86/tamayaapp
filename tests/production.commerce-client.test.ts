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
  it('keeps dashboard and page reads private and encodes cursor without accepting new query fields', async () => {
    const fetcher = vi.fn(async () => json({})) as unknown as typeof fetch;
    const s = setup(fetcher), api = s.api.commerce!;
    await api.getStaffDashboard!();
    await api.getStaffReservationsPage!({ filter: 'today', cursor: 'cursor&storeId=foreign/private' });
    await api.getStaffReservation!('reservation/private');
    const calls = vi.mocked(fetcher).mock.calls;
    expect(new URL(String(calls[0][0])).pathname).toBe('/v1/stores/tamaya/commerce/staff/dashboard');
    const pageUrl = new URL(String(calls[1][0]));
    expect(pageUrl.pathname).toBe('/v1/stores/tamaya/commerce/staff/reservations/page');
    expect([...pageUrl.searchParams.entries()]).toEqual([['filter', 'today'], ['cursor', 'cursor&storeId=foreign/private']]);
    expect(new URL(String(calls[2][0])).pathname).toBe('/v1/stores/tamaya/commerce/staff/reservations/reservation%2Fprivate');
    for (const [, input] of calls) {
      expect(input?.headers).toHaveProperty('Authorization', 'Bearer fixture-token');
      expect(input?.method).toBe('GET'); expect(input?.body).toBeUndefined();
    }
  });
  it('sends pickup policy acknowledgement and protects pause/resume as a staff mutation', async () => {
    const fetcher = vi.fn(async () => json({})) as unknown as typeof fetch;
    const s = setup(fetcher), api = s.api.commerce!;
    const input = { offerId: 'offer-a', expectedOfferVersion: 3, quantity: 1,
      desiredPickupAt: '2026-12-12T03:00:00Z', note: '', customerName: '架空 太郎', customerPhone: '09000000000',
      acceptedPickupPolicyVersion: '2026-12-10-1' };
    await api.requestReservation(input);
    await api.setReservationAutoCancelPaused!('reservation/a', { expectedVersion: 2, paused: true });
    await api.setReservationAutoCancelPaused!('reservation/a', { expectedVersion: 3, paused: false, confirmImmediateCancel: true });
    const calls = vi.mocked(fetcher).mock.calls;
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual(input);
    expect(String(calls[1][0])).toMatch(/\/staff\/reservations\/reservation%2Fa\/auto-cancel$/);
    expect(JSON.parse(String(calls[1][1]?.body))).toEqual({ expectedVersion: 2, paused: true });
    expect(JSON.parse(String(calls[2][1]?.body))).toEqual({ expectedVersion: 3, paused: false, confirmImmediateCancel: true });
    for (const [, options] of calls) {
      expect(options?.headers).toHaveProperty('Idempotency-Key');
      expect(options?.headers).toHaveProperty('Authorization', 'Bearer fixture-token');
      expect(options?.method).toBe('POST');
    }
    expect(String(calls[1][1]?.body)).not.toContain('autoCancelAt');
  });
  it('retains an uncertain pause operation across restart and rejects private dashboard results after account switch', async () => {
    let lost = true; const keys: unknown[] = [];
    const fetcher = vi.fn(async (_url, input) => {
      keys.push((input?.headers as Record<string, string>)['Idempotency-Key']);
      if (lost) { lost = false; throw new Error('response lost'); }
      return json({ id: 'reservation-a', lifecycle: { autoCancelPaused: true } });
    }) as unknown as typeof fetch;
    const s = setup(fetcher), input = { expectedVersion: 2, paused: true };
    await expect(s.api.commerce!.setReservationAutoCancelPaused!('reservation-a', input)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await createProductionApi(s.options).commerce!.setReservationAutoCancelPaused!('reservation-a', input);
    expect(keys).toEqual(['commerce-op-1', 'commerce-op-1']);
    let complete!: (response: Response) => void;
    const later = vi.fn(() => new Promise<Response>(resolve => { complete = resolve; })) as unknown as typeof fetch;
    const changed = setup(later), pending = changed.api.commerce!.getStaffDashboard!();
    await vi.waitFor(() => expect(later).toHaveBeenCalledOnce());
    changed.changeUser(); complete(json({ counts: { requested: 42 } }));
    await expect(pending).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
  });

  it('treats only a missing capabilities route on a previous server as not ready', async () => {
    const fetcher = vi.fn(async () => json({ error: { code: 'NOT_FOUND', message: '旧サーバー' } }, 404)) as unknown as typeof fetch;
    const api = setup(fetcher).api.commerce!;
    await expect(api.getCapabilities()).resolves.toEqual({
      schemaReady: false, reservationsEnabled: false, paymentMode: 'in_store', pushEnabled: false, chatEnabled: false,
      unavailableReason: '取り置き・通知は準備中です。',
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
  it('sends required private contact with the offer version, never a client-supplied total or payment flag', async () => {
    const fetcher = vi.fn(async () => json({ id: 'reservation' })) as unknown as typeof fetch;
    const s = setup(fetcher);
    const reservationInput = { offerId: 'offer-a', expectedOfferVersion: 3, quantity: 2, desiredPickupAt: '2026-12-12T03:00:00Z', note: '連絡', customerName: 'テストのお客様', customerPhone: '09012345678' };
    await s.api.commerce!.requestReservation(reservationInput);
    const [url, input] = vi.mocked(fetcher).mock.calls[0];
    expect(String(url)).toMatch(/\/commerce\/me\/reservations$/);
    expect(JSON.parse(String(input?.body))).toEqual({ offerId: 'offer-a', expectedOfferVersion: 3, quantity: 2, desiredPickupAt: '2026-12-12T03:00:00Z', note: '連絡', customerName: 'テストのお客様', customerPhone: '09012345678' });
    expect(input?.headers).toHaveProperty('Idempotency-Key');
    expect(String(input?.body)).not.toContain('totalAmount');
    expect(input?.headers).toHaveProperty('Authorization', 'Bearer fixture-token');
    expect(String(url)).not.toContain('09012345678');
    expect(s.api.commerce).not.toHaveProperty('checkout');
  });
  it('authenticates own-device tests and sends only installation and category, never arbitrary recipients or message data', async () => {
    const fetcher = vi.fn(async () => json({})) as unknown as typeof fetch;
    const api = setup(fetcher).api.commerce!;
    await api.queuePushTest('install-a', 'booking');
    await api.getPushTest('test/a');
    const calls = vi.mocked(fetcher).mock.calls;
    expect(String(calls[0][0])).toMatch(/\/commerce\/me\/push-tests$/);
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual({ installationId: 'install-a', category: 'booking' });
    expect(calls[0][1]?.headers).toHaveProperty('Idempotency-Key');
    expect(String(calls[1][0])).toMatch(/\/commerce\/me\/push-tests\/test%2Fa$/);
    expect(calls[1][1]?.method).toBe('GET');
    expect(calls[1][1]?.body).toBeUndefined();
    for (const [, input] of calls) expect(input?.headers).toHaveProperty('Authorization', 'Bearer fixture-token');
  });
  it('reuses a reservation operation after an uncertain connection loss and a client restart', async () => {
    const keys: unknown[] = []; let fail = true;
    const fetcher = vi.fn(async (_url, input) => { keys.push((input?.headers as Record<string, string>)['Idempotency-Key']); if (fail) { fail = false; throw new Error('response lost'); } return json({ id: 'reservation-a' }); }) as unknown as typeof fetch;
    const s = setup(fetcher);
    const input = { offerId: 'offer-a', expectedOfferVersion: 3, quantity: 2, desiredPickupAt: '2026-12-12T03:00:00Z', note: '', customerName: 'テストのお客様', customerPhone: '09012345678' };
    await expect(s.api.commerce!.requestReservation(input)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await createProductionApi(s.options).commerce!.requestReservation(input);
    expect(keys).toEqual(['commerce-op-1', 'commerce-op-1']);
    expect(String(vi.mocked(fetcher).mock.calls[0][0])).toMatch(/\/commerce\/me\/reservations$/);
    expect(JSON.parse(String(vi.mocked(fetcher).mock.calls[0][1]?.body))).toEqual(input);
  });
  it('rejects a late private response after an account switch', async () => {
    let done!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>((resolve) => { done = resolve; })) as unknown as typeof fetch;
    const s = setup(fetcher); const pending = s.api.commerce!.listMyReservations();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    s.changeUser(); done(json([{ id: 'old-private-order' }]));
    await expect(pending).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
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
  it('keeps customer and staff message reads authenticated and encodes the only pagination parameter', async () => {
    const fetcher = vi.fn(async () => json({ messages: [], nextCursor: null, canSend: true })) as unknown as typeof fetch;
    const api = setup(fetcher).api.commerce!;
    await api.listReservationMessages('reservation/a');
    await api.listReservationMessages('reservation/a', true, 'cursor&staff=true');
    const calls = vi.mocked(fetcher).mock.calls;
    expect(String(calls[0][0])).toMatch(/\/commerce\/me\/reservations\/reservation%2Fa\/messages$/);
    const staffUrl = new URL(String(calls[1][0]));
    expect(staffUrl.pathname).toMatch(/\/commerce\/staff\/reservations\/reservation%2Fa\/messages$/);
    expect([...staffUrl.searchParams.entries()]).toEqual([['before', 'cursor&staff=true']]);
    for (const [, options] of calls) {
      expect(options?.headers).toHaveProperty('Authorization', 'Bearer fixture-token');
      expect(options?.method).toBe('GET');
      expect(options?.body).toBeUndefined();
    }
  });
  it('sends plain text only and leaves sender identity to the authenticated server', async () => {
    const fetcher = vi.fn(async () => json({ id: 'message-a' })) as unknown as typeof fetch;
    const api = setup(fetcher).api.commerce!;
    const text = '受取時刻のご相談\n<b>こちらは文字です</b>';
    await api.sendReservationMessage('reservation-a', text);
    await api.sendReservationMessage('reservation-a', 'お待ちしております。', true);
    const calls = vi.mocked(fetcher).mock.calls;
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual({ text });
    expect(JSON.parse(String(calls[1][1]?.body))).toEqual({ text: 'お待ちしております。' });
    expect(String(calls[0][0])).toMatch(/\/commerce\/me\/reservations\/reservation-a\/messages$/);
    expect(String(calls[1][0])).toMatch(/\/commerce\/staff\/reservations\/reservation-a\/messages$/);
    for (const [url, options] of calls) {
      expect(options?.headers).toHaveProperty('Authorization', 'Bearer fixture-token');
      expect(options?.headers).toHaveProperty('Idempotency-Key');
      expect(options?.method).toBe('POST');
      expect(String(url)).not.toContain('受取');
      expect(String(options?.body)).not.toContain('senderRole');
    }
  });
  it('retries an uncertain message with the same operation ID after a client restart', async () => {
    let lost = true;
    const keys: unknown[] = [];
    const fetcher = vi.fn(async (_url, options) => {
      keys.push((options?.headers as Record<string, string>)['Idempotency-Key']);
      if (lost) { lost = false; throw new Error('response lost after saving'); }
      return json({ id: 'saved-once', text: '15時に伺います。' });
    }) as unknown as typeof fetch;
    const s = setup(fetcher);
    await expect(s.api.commerce!.sendReservationMessage('reservation-a', '15時に伺います。')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await createProductionApi(s.options).commerce!.sendReservationMessage('reservation-a', '15時に伺います。');
    expect(keys).toEqual(['commerce-op-1', 'commerce-op-1']);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each(['list', 'send'])('discards a late private message %s result after the signed-in account changes', async mode => {
    let done!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { done = resolve; })) as unknown as typeof fetch;
    const s = setup(fetcher);
    const pending = mode === 'list' ? s.api.commerce!.listReservationMessages('reservation-a') : s.api.commerce!.sendReservationMessage('reservation-a', '私の予約への連絡');
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    s.changeUser(); done(json(mode === 'list' ? { messages: [{ text: '旧会員だけの連絡' }], canSend: true, nextCursor: null } : { text: '旧会員だけの連絡' }));
    await expect(pending).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
  });
});
