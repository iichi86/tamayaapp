import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProductionApi, type ApiClientOptions, type RequestJournal } from '../src/production/apiClient';
import type { AuthPort, AuthSnapshot } from '../src/production/ports';

function setup(fetchImpl: typeof fetch, storage = new Map<string, string>(), overrides: Partial<ApiClientOptions> = {}) {
  let snapshot: AuthSnapshot = { loading: false, user: { uid: 'customer-a', email: 'fake@example.test', emailVerified: true } };
  const auth: AuthPort = {
    getSnapshot: () => snapshot, subscribe: () => () => {}, getIdToken: async () => 'private-id-token',
    signIn: async () => {}, signUp: async () => {}, signOut: async () => {}, sendVerification: async () => {},
    reloadUser: async () => {}, resetPassword: async () => {}, reauthenticate: async () => {},
  };
  let next = 0;
  const journal: RequestJournal = { get: async (key) => storage.get(key) ?? null, set: async (key, value) => { storage.set(key, value); }, remove: async (key) => { storage.delete(key); } };
  const options: ApiClientOptions = { baseUrl: 'https://api.example.test', storeId: 'tamaya', auth, journal,
    randomId: () => `operation-${++next}`, fingerprint: async (value: string) => value, fetchImpl, ...overrides };
  return { api: createProductionApi(options), options, storage, changeUser: (uid: string) => { snapshot = { ...snapshot, user: { ...snapshot.user!, uid } }; } };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
afterEach(() => { vi.useRealTimers(); });

describe('production transport and durable operation IDs', () => {
  it('negotiates nullable signup coupon presentation and keeps signup redemption separate from purchase amount entry', async () => {
    const fetcher = vi.fn(async () => json({})) as unknown as typeof fetch;
    const s = setup(fetcher);
    await s.api.store(); await s.api.me();
    await s.api.signupReward!.redeem('signup-a/b', true);
    const calls = vi.mocked(fetcher).mock.calls;
    for (const [, request] of calls.slice(1)) expect(request?.headers).toHaveProperty('x-tamaya-coupon-version', '2');
    expect(calls[0][1]?.headers).not.toHaveProperty('x-tamaya-coupon-version');
    expect(calls[0][1]?.headers).not.toHaveProperty('Authorization');
    expect(String(calls[2][0])).toMatch(/\/staff\/coupons\/signup-a%2Fb\/redeem-signup$/);
    expect(calls[2][1]?.headers).toHaveProperty('Authorization', 'Bearer private-id-token');
    expect(calls[2][1]?.headers).toHaveProperty('Idempotency-Key');
    expect(JSON.parse(String(calls[2][1]?.body))).toEqual({ eligiblePurchaseConfirmed: true });
    expect(String(calls[2][1]?.body)).not.toContain('purchaseAmountYen');
  });
  it('reuses an uncertain signup redemption operation and drops a response after account change', async () => {
    let lost = true; const keys: unknown[] = [];
    const fetcher = vi.fn(async (_url, request) => {
      keys.push((request?.headers as Record<string, string>)['Idempotency-Key']);
      if (lost) { lost = false; throw new Error('lost after redemption'); }
      return json({ coupon: { id: 'signup-a', status: 'used', expiresAt: null } });
    }) as unknown as typeof fetch;
    const s = setup(fetcher);
    await expect(s.api.signupReward!.redeem('signup-a', true)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await createProductionApi(s.options).signupReward!.redeem('signup-a', true);
    expect(keys).toEqual(['operation-1', 'operation-1']);
    let resolve!: (value: Response) => void;
    const late = setup(vi.fn(() => new Promise<Response>(done => { resolve = done; })) as unknown as typeof fetch);
    const pending = late.api.signupReward!.redeem('signup-b', true);
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    late.changeUser('customer-b'); resolve(json({ coupon: { id: 'signup-b', status: 'used', expiresAt: null } }));
    await expect(pending).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
  });
  it('sends birthday consent and staff purchase confirmation as protected separate mutations', async () => {
    const fetcher = vi.fn(async () => json({})) as unknown as typeof fetch;
    const s = setup(fetcher);
    const registration = { month: 12, acceptedTermsVersion: 'terms-current', acceptedPrivacyVersion: 'privacy-current' };
    await s.api.birthday!.register(registration);
    await s.api.birthday!.redeem('birthday/coupon', true);
    const calls = vi.mocked(fetcher).mock.calls;
    expect(String(calls[0][0])).toMatch(/\/me\/birthday$/);
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual(registration);
    expect(String(calls[1][0])).toMatch(/\/staff\/coupons\/birthday%2Fcoupon\/redeem-birthday$/);
    expect(JSON.parse(String(calls[1][1]?.body))).toEqual({ eligiblePurchaseConfirmed: true });
    for (const [, options] of calls) {
      expect(options?.method).toBe('POST');
      expect(options?.headers).toHaveProperty('Authorization', 'Bearer private-id-token');
      expect(options?.headers).toHaveProperty('Idempotency-Key');
      expect(String(options?.body)).not.toContain('purchaseAmountYen');
    }
  });
  it('retains uncertain birthday registration for retry and discards a result after account change', async () => {
    let fail = true;
    const keys: unknown[] = [];
    const fetcher = vi.fn(async (_url, input) => {
      keys.push((input?.headers as Record<string, string>)['Idempotency-Key']);
      if (fail) { fail = false; throw new Error('connection lost after registration'); }
      return json({ birthday: { ready: true, month: 12, year: 2026 } });
    }) as unknown as typeof fetch;
    const s = setup(fetcher);
    const input = { month: 12, acceptedTermsVersion: 'terms-current', acceptedPrivacyVersion: 'privacy-current' };
    await expect(s.api.birthday!.register(input)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await createProductionApi(s.options).birthday!.register(input);
    expect(keys).toEqual(['operation-1', 'operation-1']);
    let complete!: (response: Response) => void;
    const pendingFetcher = vi.fn(() => new Promise<Response>(resolve => { complete = resolve; })) as unknown as typeof fetch;
    const other = setup(pendingFetcher);
    const pending = other.api.birthday!.register(input);
    await vi.waitFor(() => expect(pendingFetcher).toHaveBeenCalledOnce());
    other.changeUser('customer-b'); complete(json({ birthday: { ready: true, month: 12, year: 2026 } }));
    await expect(pending).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
  });

  it('requests embedded member QR and sends amountless scans, visits and notice deletion without fabricated amounts', async () => {
    const fetcher = vi.fn(async () => json({ deleted: true })) as unknown as typeof fetch;
    const s = setup(fetcher);
    await s.api.me();
    await s.api.scanAndGrantStamp('tamaya-member:v2.signed.card');
    await s.api.grantVisitStamp('member/a');
    await s.api.deleteNotice('notice/a');
    const calls = vi.mocked(fetcher).mock.calls;
    expect(String(calls[0][0])).toMatch(/\/me\?include=member-qr$/);
    expect(String(calls[1][0])).toMatch(/\/staff\/scan-stamp$/);
    expect(JSON.parse(String(calls[1][1]?.body))).toEqual({ qr: 'tamaya-member:v2.signed.card' });
    expect(String(calls[2][0])).toMatch(/\/staff\/members\/member%2Fa\/visit-stamp$/);
    expect(JSON.parse(String(calls[2][1]?.body))).toEqual({});
    expect(String(calls[3][0])).toMatch(/\/staff\/notices\/notice%2Fa$/);
    expect(calls[3][1]?.method).toBe('DELETE');
    for (const [, input] of calls.slice(1)) {
      expect(input?.headers).toHaveProperty('Idempotency-Key');
      expect(String(input?.body)).not.toContain('purchaseAmountYen');
    }
  });

  it('retains the scan request ID after an uncertain connection loss and never automatically awards twice', async () => {
    let first = true;
    const keys: unknown[] = [];
    const fetcher = vi.fn(async (_url, input) => {
      keys.push((input?.headers as Record<string, string>)['Idempotency-Key']);
      if (first) { first = false; throw new Error('response lost after write'); }
      return json({ member: { stamps: 1 }, coupon: null });
    }) as unknown as typeof fetch;
    const s = setup(fetcher);
    await expect(s.api.scanAndGrantStamp('signed-qr')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(fetcher).toHaveBeenCalledOnce();
    const restarted = createProductionApi(s.options);
    await restarted.scanAndGrantStamp('signed-qr');
    expect(keys).toEqual(['operation-1', 'operation-1']);
    expect(s.storage.size).toBe(0);
  });
  it('reuses an uncertain operation after a restart and clears it only after success', async () => {
    const keys: unknown[] = [];
    let first = true;
    const fetcher = vi.fn(async (_url, init) => {
      keys.push((init?.headers as Record<string, string>)['Idempotency-Key']);
      if (first) { first = false; throw new Error('Connection lost after commit'); }
      return json({ member: { stamps: 0 }, coupon: { id: 'one-coupon' } });
    }) as unknown as typeof fetch;
    const s = setup(fetcher);
    await expect(s.api.grantStamp('member-a', 500)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(s.storage.size).toBe(1);
    const restarted = createProductionApi(s.options);
    await restarted.grantStamp('member-a', 500);
    expect(keys).toEqual(['operation-1', 'operation-1']);
    expect(s.storage.size).toBe(0);
    await restarted.grantStamp('member-a', 500);
    expect(keys[2]).toBe('operation-2');
  });

  it('coalesces repeated taps into one HTTP mutation', async () => {
    let resolve!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>((done) => { resolve = done; })) as unknown as typeof fetch;
    const s = setup(fetcher);
    const one = s.api.redeemCoupon('coupon-a');
    const two = s.api.redeemCoupon('coupon-a');
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    resolve(json({ coupon: { status: 'used' } }));
    await expect(Promise.all([one, two])).resolves.toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 429, 500, 503])('retains operation ID after retryable/uncertain status %s', async (status) => {
    const s = setup(vi.fn(async () => json({ error: { code: 'ERROR', message: '再試行' } }, status)) as unknown as typeof fetch);
    await expect(s.api.grantStamp('member-a', 500)).rejects.toMatchObject({ status });
    expect(s.storage.size).toBe(1);
  });

  it.each([400, 404, 409, 422])('clears definitively rejected operation after status %s', async (status) => {
    const s = setup(vi.fn(async () => json({ error: { code: 'ERROR', message: '処理不可' } }, status)) as unknown as typeof fetch);
    await expect(s.api.grantStamp('member-a', 500)).rejects.toMatchObject({ status });
    expect(s.storage.size).toBe(0);
  });

  it('never places authentication tokens in a URL or sends credentials on public reads', async () => {
    const fetcher = vi.fn(async () => json({})) as unknown as typeof fetch;
    const s = setup(fetcher);
    await s.api.store(); await s.api.me();
    const calls = vi.mocked(fetcher).mock.calls;
    expect(calls[0][1]?.headers).not.toHaveProperty('Authorization');
    expect(calls[1][1]?.headers).toHaveProperty('Authorization', 'Bearer private-id-token');
    expect(calls.every(([url]) => !String(url).includes('private-id-token'))).toBe(true);
  });

  it('rejects a private response from a previous signed-in identity', async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>((done) => { finish = done; })) as unknown as typeof fetch;
    const s = setup(fetcher);
    const request = s.api.me();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    s.changeUser('customer-b');
    finish(json({ member: { nickname: 'previous-private-data' } }));
    await expect(request).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED', status: 401 });
  });

  it('refuses mutations while signed out and leaves no operation journal', async () => {
    const fetcher = vi.fn(async () => json({})) as unknown as typeof fetch;
    const s = setup(fetcher);
    s.options.auth.getSnapshot = () => ({ loading: false, user: null });
    s.options.auth.getIdToken = async () => null;
    await expect(s.api.grantStamp('member-a', 500)).rejects.toMatchObject({ status: 401 });
    expect(fetcher).not.toHaveBeenCalled(); expect(s.storage.size).toBe(0);
  });

  it('coalesces simultaneous authenticated GETs, then releases the response instead of caching it', async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>((done) => { finish = done; })) as unknown as typeof fetch;
    const s = setup(fetcher);
    const token = vi.spyOn(s.options.auth, 'getIdToken');
    const one = s.api.me(); const two = s.api.me();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    expect(token).toHaveBeenCalledOnce();
    finish(json({ member: { id: 'member-a' } }));
    await expect(Promise.all([one, two])).resolves.toHaveLength(2);
    const next = s.api.me();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    finish(json({ member: { id: 'member-a' } }));
    await next;
  });

  it('never joins another identity, and rejects both late callers joined by the previous identity', async () => {
    const finishes: Array<(response: Response) => void> = [];
    const fetcher = vi.fn(() => new Promise<Response>((done) => { finishes.push(done); })) as unknown as typeof fetch;
    const s = setup(fetcher);
    const one = s.api.me(); const two = s.api.me();
    const previous = Promise.allSettled([one, two]);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    s.changeUser('customer-b');
    const current = s.api.me();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    finishes[0](json({ member: { id: 'private-member-a' } }));
    finishes[1](json({ member: { id: 'private-member-b' } }));
    expect(await previous).toEqual([
      { status: 'rejected', reason: expect.objectContaining({ code: 'ACCOUNT_CHANGED' }) },
      { status: 'rejected', reason: expect.objectContaining({ code: 'ACCOUNT_CHANGED' }) },
    ]);
    await expect(current).resolves.toMatchObject({ member: { id: 'private-member-b' } });
  });

  it('shares public reads independently of account changes and keeps different paths separate', async () => {
    const finishes: Array<(response: Response) => void> = [];
    const fetcher = vi.fn(() => new Promise<Response>((done) => { finishes.push(done); })) as unknown as typeof fetch;
    const s = setup(fetcher);
    const first = s.api.store();
    s.changeUser('customer-b');
    const second = s.api.store(); const notices = s.api.notices();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    finishes[0](json({ name: 'public-store' })); finishes[1](json({ notices: [] }));
    await expect(Promise.all([first, second, notices])).resolves.toHaveLength(3);
  });

  it('does not join a pre-write GET when refreshing after a successful mutation', async () => {
    const finishes: Array<(response: Response) => void> = [];
    const fetcher = vi.fn((_url, init) => init?.method === 'PATCH' ? Promise.resolve(json({ member: { nickname: 'new' } }))
      : new Promise<Response>((done) => { finishes.push(done); })) as unknown as typeof fetch;
    const s = setup(fetcher);
    const previous = s.api.me();
    await vi.waitFor(() => expect(finishes).toHaveLength(1));
    await s.api.updateNickname('new');
    const current = s.api.me();
    await vi.waitFor(() => expect(finishes).toHaveLength(2));
    finishes[1](json({ member: { nickname: 'new' } })); finishes[0](json({ member: { nickname: 'old' } }));
    await expect(current).resolves.toMatchObject({ member: { nickname: 'new' } });
    await previous;
  });

  it('retries a non-JSON 503 once after a delay, allowing a waking server to recover', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockResolvedValueOnce(new Response('<html>Starting</html>', { status: 503 }))
      .mockResolvedValueOnce(json({ name: 'ready' })) as unknown as typeof fetch;
    const s = setup(fetcher, new Map(), { readRetryDelayMs: 60 });
    const result = s.api.store();
    await vi.advanceTimersByTimeAsync(59);
    expect(fetcher).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ name: 'ready' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([502, 503, 504])('bounds retries of unavailable status %s and keeps the HTTP cause', async (status) => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => new Response('Unavailable', { status })) as unknown as typeof fetch;
    const s = setup(fetcher, new Map(), { readRetryDelayMs: 20 });
    const check = expect(s.api.store()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', status });
    await vi.runAllTimersAsync();
    await check;
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([401, 403, 404, 409, 429, 500, 501])('does not automatically retry HTTP status %s', async (status) => {
    const fetcher = vi.fn(async () => json({ error: { code: 'SERVER_ERROR', message: '処理できません' } }, status)) as unknown as typeof fetch;
    const s = setup(fetcher);
    await expect(s.api.store()).rejects.toMatchObject({ code: 'SERVER_ERROR', status });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('preserves a malformed non-transient HTTP status instead of blaming the device connection', async () => {
    const fetcher = vi.fn(async () => new Response('Not implemented', { status: 501 })) as unknown as typeof fetch;
    await expect(setup(fetcher).api.store()).rejects.toMatchObject({ code: 'INVALID_RESPONSE', status: 501 });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('rejects invalid successful JSON without retry and preserves an uncertain mutation operation ID', async () => {
    const fetcher = vi.fn(async () => new Response('invalid JSON', { status: 200 })) as unknown as typeof fetch;
    const s = setup(fetcher);
    await expect(s.api.store()).rejects.toMatchObject({ code: 'INVALID_RESPONSE', status: 200 });
    await expect(s.api.grantStamp('member-a', 500)).rejects.toMatchObject({ code: 'INVALID_RESPONSE', status: 200 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(s.storage.size).toBe(1);
  });

  it('bounds a stalled fetch and body parser by the total read budget, including retry delay', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const fetcher = vi.fn((_url, init) => {
      signals.push(init!.signal as AbortSignal);
      return signals.length === 1 ? new Promise<Response>(() => {}) : Promise.resolve({ ok: true, status: 200, json: () => new Promise(() => {}) } as unknown as Response);
    }) as unknown as typeof fetch;
    const s = setup(fetcher, new Map(), { timeoutMs: 100, readBudgetMs: 150, readRetryDelayMs: 20 });
    const check = expect(s.api.store()).rejects.toMatchObject({ code: 'READ_TIMEOUT', status: 0 });
    await vi.advanceTimersByTimeAsync(100);
    expect(fetcher).toHaveBeenCalledOnce(); expect(signals[0].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(20);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(29);
    expect(signals[1].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await check;
    expect(signals[1].aborted).toBe(true); expect(vi.getTimerCount()).toBe(0);
  });

  it('retries a transient connection failure only once and uses a neutral connection error', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => { throw new TypeError('private network diagnostics'); }) as unknown as typeof fetch;
    const s = setup(fetcher, new Map(), { readRetryDelayMs: 10 });
    const check = expect(s.api.store()).rejects.toMatchObject({ code: 'NETWORK_ERROR', message: expect.stringContaining('サーバーに接続できませんでした') });
    await vi.runAllTimersAsync();
    await check;
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('stops retrying a private read when the signed-in identity changes during backoff', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => new Response('Starting', { status: 503 })) as unknown as typeof fetch;
    const s = setup(fetcher, new Map(), { readRetryDelayMs: 50 });
    const check = expect(s.api.me()).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    await vi.advanceTimersByTimeAsync(49);
    s.changeUser('customer-b');
    await vi.advanceTimersByTimeAsync(1);
    await check;
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('does not retry a timed-out mutation and retains its operation ID even if fetch ignores abort', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const s = setup(fetcher, new Map(), { timeoutMs: 50 });
    const check = expect(s.api.grantStamp('member-a', 500)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await vi.runAllTimersAsync();
    await check;
    expect(fetcher).toHaveBeenCalledOnce(); expect(s.storage.size).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a late successful native fetch after timeout and retries with the same operation ID', async () => {
    vi.useFakeTimers();
    let finish!: (response: Response) => void;
    const keys: string[] = [];
    const fetcher = vi.fn((_url, init) => {
      keys.push((init?.headers as Record<string, string>)['Idempotency-Key']);
      return keys.length === 1 ? new Promise<Response>((done) => { finish = done; }) : Promise.resolve(json({ member: { stamps: 1 } }));
    }) as unknown as typeof fetch;
    const s = setup(fetcher, new Map(), { timeoutMs: 50 });
    const check = expect(s.api.grantStamp('member-a', 500)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await vi.advanceTimersByTimeAsync(50);
    await check;
    expect(s.storage.size).toBe(1);
    finish(json({ member: { stamps: 1 } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.storage.size).toBe(1);
    await s.api.grantStamp('member-a', 500);
    expect(keys).toEqual(['operation-1', 'operation-1']);
    expect(s.storage.size).toBe(0);
  });

  it('ignores successful body parsing that completes after a mutation timeout', async () => {
    vi.useFakeTimers();
    let finishBody!: (payload: unknown) => void;
    const fetcher = vi.fn(async () => ({ ok: true, status: 200,
      json: () => new Promise((done) => { finishBody = done; }) } as unknown as Response)) as unknown as typeof fetch;
    const s = setup(fetcher, new Map(), { timeoutMs: 50 });
    const check = expect(s.api.grantStamp('member-a', 500)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await vi.advanceTimersByTimeAsync(50);
    await check;
    finishBody({ member: { stamps: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.storage.size).toBe(1);
  });

  it('stops a retry if the account changes during its delay', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => new Response('Starting', { status: 503 })) as unknown as typeof fetch;
    const s = setup(fetcher, new Map(), { readRetryDelayMs: 20 });
    const check = expect(s.api.me()).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    await vi.advanceTimersByTimeAsync(1);
    s.changeUser('customer-b');
    await vi.advanceTimersByTimeAsync(20);
    await check;
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('does not retry a timed-out mutation and retains its operation ID', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const s = setup(fetcher, new Map(), { timeoutMs: 50 });
    const check = expect(s.api.grantStamp('member-a', 500)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await vi.advanceTimersByTimeAsync(50);
    await check;
    expect(fetcher).toHaveBeenCalledOnce(); expect(s.storage.size).toBe(1); expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a stalled authentication SDK and does not create a mutation journal or expose SDK errors', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => json({})) as unknown as typeof fetch;
    const s = setup(fetcher, new Map(), { timeoutMs: 50 });
    s.options.auth.getIdToken = () => new Promise(() => {});
    const check = expect(s.api.grantStamp('member-a', 500)).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE' });
    await vi.advanceTimersByTimeAsync(50);
    await check;
    expect(fetcher).not.toHaveBeenCalled(); expect(s.storage.size).toBe(0);
    s.options.auth.getIdToken = async () => { throw new Error('sensitive SDK diagnostic'); };
    await expect(s.api.me()).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE', message: 'ログイン状態を確認できませんでした。少し待ってから更新してください。' });
  });

  it('opts into stable QR while accepting an old server temporary QR response', async () => {
    const fetcher = vi.fn(async () => json({ token: 'temporary-presentation', expiresAt: '2026-11-18T00:01:00.000Z' })) as unknown as typeof fetch;
    const result = await setup(fetcher).api.qr();
    expect(String(vi.mocked(fetcher).mock.calls[0][0])).toMatch(/\/me\/qr\?format=stable-v2$/);
    expect(result.expiresAt).toBe('2026-11-18T00:01:00.000Z');
  });
});
