import type { ProductionApi, AuthPort } from './ports';
import type { ApiErrorBody } from '../../shared/contracts';
import { createCommerceClient } from './commerceClient';
import { COUPON_PRESENTATION_HEADER, COUPON_PRESENTATION_VERSION } from '../../shared/signupReward';

export class ApiError extends Error {
  constructor(public readonly code: string, public readonly status: number, message: string) { super(message); }
}
export interface RequestJournal {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}
export interface ApiClientOptions {
  baseUrl: string; storeId: string; auth: AuthPort; journal: RequestJournal;
  randomId(): string; fingerprint(input: string): Promise<string>;
  fetchImpl?: typeof fetch;
  /** Per-attempt override. Reads otherwise allow 30 s; mutations allow 15 s. */
  timeoutMs?: number;
  /** Includes authentication, both GET attempts and the one retry delay. */
  readBudgetMs?: number;
  readRetryDelayMs?: number;
}

/** Unknown mutation results keep their operation ID, including across app restarts. */
export function createProductionApi(options: ApiClientOptions): ProductionApi {
  const fetcher = options.fetchImpl ?? fetch;
  const base = `${options.baseUrl}/v1/stores/${encodeURIComponent(options.storeId)}`;
  const inFlight = new Map<string, Promise<unknown>>();
  const reads = new Map<string, Promise<unknown>>();
  const retryableStatuses = new Set([502, 503, 504]);
  const accountChanged = () => new ApiError('ACCOUNT_CHANGED', 401, 'ログイン中の会員が変わりました。もう一度開き直してください。');
  const readTimeout = () => new ApiError('READ_TIMEOUT', 0, 'サーバーからの応答に時間がかかっています。少し待ってから更新してください。');
  const unavailable = (status: number) => new ApiError('SERVICE_UNAVAILABLE', status,
    'サーバーの起動中、または一時的に応答できない状態です。少し待ってから更新してください。');
  const networkError = (mutation: boolean) => new ApiError('NETWORK_ERROR', 0, mutation
    ? '通信を確認できません。結果が保存されている場合があります。通信が戻ったら更新するか、同じ操作を再試行してください。'
    : 'サーバーに接続できませんでした。少し待ってから更新してください。接続できない状態が続く場合は、通信状況も確認してください。');

  /** Race as well as abort: a stalled native fetch/body reader must still finish. */
  async function bounded<T>(work: (signal: AbortSignal) => Promise<T>, milliseconds: number, timeoutError: () => ApiError): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(() => work(controller.signal)),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(timeoutError()); }, Math.max(0, milliseconds));
        }),
      ]);
    } finally { clearTimeout(timer); }
  }

  async function request<T>(path: string, method = 'GET', body?: unknown, publicRead = false): Promise<T> {
    const uid = options.auth.getSnapshot().user?.uid;
    const mutation = method !== 'GET';
    const assertIdentity = () => {
      if (!publicRead && options.auth.getSnapshot().user?.uid !== uid) throw accountChanged();
    };
    if (!publicRead && !uid) throw new ApiError('UNAUTHENTICATED', 401, 'ログインしてください。');
    // Only in-flight reads are shared. No member response is retained as a cache.
    const readKey = JSON.stringify([publicRead ? 'public' : 'private', publicRead ? null : uid, path]);
    if (!mutation && reads.has(readKey)) {
      const result = await reads.get(readKey) as T;
      assertIdentity();
      return result;
    }
    const deadline = Date.now() + (options.readBudgetMs ?? 45000);
    const remaining = () => Math.max(0, deadline - Date.now());
    const authenticate = async () => {
      if (publicRead) return null;
      try {
        const token = await bounded(() => options.auth.getIdToken(),
          Math.min(options.timeoutMs ?? 15000, mutation ? Infinity : remaining()),
          () => new ApiError('AUTH_UNAVAILABLE', 0, 'ログイン状態の確認に時間がかかっています。少し待ってから更新してください。'));
        assertIdentity();
        if (!token) throw new ApiError('UNAUTHENTICATED', 401, 'ログインしてください。');
        return token;
      } catch (error) {
        assertIdentity();
        if (error instanceof ApiError) throw error;
        throw new ApiError('AUTH_UNAVAILABLE', 0, 'ログイン状態を確認できませんでした。少し待ってから更新してください。');
      }
    };
    const perform = async (token: string | null, operation?: string): Promise<T> => {
      const journalKey = `tamaya.production.operation.v1.${operation}`;
      let key: string | null = null;
      if (mutation) {
        key = await options.journal.get(journalKey);
        if (!key) { key = options.randomId(); await options.journal.set(journalKey, key); }
      }
      const attempt = async (): Promise<T> => bounded(async (signal) => {
        assertIdentity();
        const response = await fetcher(`${base}${path}`, {
          method, signal, credentials: 'omit', cache: 'no-store',
          headers: {
            Accept: 'application/json',
            ...(!publicRead ? { [COUPON_PRESENTATION_HEADER]: COUPON_PRESENTATION_VERSION } : {}),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...(key ? { 'Idempotency-Key': key } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        if (signal.aborted) throw mutation ? networkError(true) : readTimeout();
        assertIdentity();
        // HTTP status remains meaningful when a proxy returns HTML instead of JSON.
        if (!response.ok && mutation && [400, 404, 409, 422].includes(response.status)) await options.journal.remove(journalKey);
        if (!response.ok && retryableStatuses.has(response.status)) throw unavailable(response.status);
        let payload: T | ApiErrorBody;
        try { payload = await response.json() as T | ApiErrorBody; }
        catch { throw new ApiError('INVALID_RESPONSE', response.status, 'サーバーからの応答を読み取れませんでした。少し待ってから更新してください。'); }
        if (signal.aborted) throw mutation ? networkError(true) : readTimeout();
        assertIdentity();
        if (!response.ok) {
          const error = (payload as ApiErrorBody)?.error;
          throw new ApiError(error?.code ?? 'REQUEST_FAILED', response.status,
            error?.message ?? '処理できませんでした。時間をおいて再度お試しください。');
        }
        if (mutation) { await options.journal.remove(journalKey); reads.clear(); }
        assertIdentity();
        return payload as T;
      }, mutation ? options.timeoutMs ?? 15000 : Math.min(options.timeoutMs ?? 30000, remaining()),
      mutation ? () => networkError(true) : readTimeout);

      for (let count = 0; ; count++) {
        try {
          if (!mutation && remaining() <= 0) throw readTimeout();
          return await attempt();
        }
        catch (error) {
          assertIdentity();
          const failure = error instanceof ApiError ? error : networkError(mutation);
          const retryable = failure.code === 'NETWORK_ERROR' || failure.code === 'READ_TIMEOUT' || retryableStatuses.has(failure.status);
          const delay = options.readRetryDelayMs ?? 600;
          if (mutation || count >= 1 || !retryable || remaining() <= delay) throw failure;
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
          assertIdentity();
          if (remaining() <= 0) throw readTimeout();
        }
      }
    };
    if (!mutation) {
      const promise = authenticate().then((token) => perform(token));
      reads.set(readKey, promise);
      try { const result = await promise; assertIdentity(); return result; }
      finally { if (reads.get(readKey) === promise) reads.delete(readKey); }
    }
    const token = await authenticate();
    const operation = await options.fingerprint(`${uid ?? 'public'}:${options.storeId}:${method}:${path}:${JSON.stringify(body)}`);
    assertIdentity();
    if (inFlight.has(operation)) {
      const result = await inFlight.get(operation) as T;
      assertIdentity();
      return result;
    }
    const promise = perform(token, operation);
    inFlight.set(operation, promise);
    try { return await promise; } finally { if (inFlight.get(operation) === promise) inFlight.delete(operation); }
  }
  return {
    commerce: createCommerceClient(request),
    calendar: {
      getMonth: (month) => request(`/calendar?month=${encodeURIComponent(month)}`, 'GET', undefined, true),
      saveDay: (date, input) => request(`/staff/calendar/${encodeURIComponent(date)}`, 'PUT', input),
    },
    birthday: {
      register: (input) => request('/me/birthday', 'POST', input),
      redeem: (id, eligiblePurchaseConfirmed) => request(`/staff/coupons/${encodeURIComponent(id)}/redeem-birthday`, 'POST', { eligiblePurchaseConfirmed }),
    },
    signupReward: {
      redeem: (id, eligiblePurchaseConfirmed) => request(`/staff/coupons/${encodeURIComponent(id)}/redeem-signup`, 'POST', { eligiblePurchaseConfirmed }),
    },
    store: () => request('', 'GET', undefined, true),
    notices: () => request('/notices', 'GET', undefined, true),
    me: () => request('/me?include=member-qr'),
    register: (input) => request('/me/register', 'POST', input),
    updateNickname: (nickname) => request('/me', 'PATCH', { nickname }),
    qr: () => request('/me/qr?format=stable-v2'),
    deleteAccount: () => request('/me', 'DELETE', { confirmation: '退会する' }),
    staffMembers: (query) => request(`/staff/members?query=${encodeURIComponent(query)}`),
    staffMember: (id) => request(`/staff/members/${encodeURIComponent(id)}`),
    resolveQr: (qr) => request('/staff/resolve-qr', 'POST', { qr }),
    grantStamp: (id, purchaseAmountYen) => request(`/staff/members/${encodeURIComponent(id)}/stamps`, 'POST', { purchaseAmountYen }),
    scanAndGrantStamp: (qr) => request('/staff/scan-stamp', 'POST', { qr }),
    grantVisitStamp: (id) => request(`/staff/members/${encodeURIComponent(id)}/visit-stamp`, 'POST', {}),
    redeemCoupon: (id, purchaseAmountYen = 0) => request(`/staff/coupons/${encodeURIComponent(id)}/redeem`, 'POST', { purchaseAmountYen }),
    saveNotice: ({ id, ...input }) => request(`/staff/notices${id ? `/${encodeURIComponent(id)}` : ''}`, id ? 'PUT' : 'POST', input),
    deleteNotice: (id) => request(`/staff/notices/${encodeURIComponent(id)}`, 'DELETE'),
    stats: () => request('/staff/stats'),
    staffAccounts: () => request('/owner/staff'),
    setStaffAccount: (uid, input) => request(`/owner/staff/${encodeURIComponent(uid)}`, 'PUT', input),
    audit: () => request('/owner/audit'),
  };
}
