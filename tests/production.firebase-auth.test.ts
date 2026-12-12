import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFirebaseAuth } from '../src/production/firebaseAuth';
import { createProductionApi } from '../src/production/apiClient';
import type { ClientConfiguration } from '../src/production/config';

interface TestUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  getIdToken: ReturnType<typeof vi.fn<(forceRefresh?: boolean) => Promise<string>>>;
}
const sdk = vi.hoisted(() => ({
  auth: { currentUser: null as TestUser | null, languageCode: '' },
  publish: (() => {}) as () => void,
  reload: vi.fn<(user: TestUser) => Promise<void>>(),
}));
vi.mock('firebase/app', () => ({ initializeApp: () => ({}) }));
vi.mock('firebase/auth', () => ({
  initializeAuth: () => sdk.auth,
  onIdTokenChanged: (_auth: unknown, listener: () => void) => { sdk.publish = listener; return () => {}; },
  reload: (user: TestUser) => sdk.reload(user),
  connectAuthEmulator: vi.fn(), createUserWithEmailAndPassword: vi.fn(),
  EmailAuthProvider: { credential: vi.fn() }, reauthenticateWithCredential: vi.fn(),
  sendEmailVerification: vi.fn(), sendPasswordResetEmail: vi.fn(),
  signInWithEmailAndPassword: vi.fn(), signOut: vi.fn(),
}));
vi.mock('../src/production/firebasePersistence', () => ({ authPersistence: () => ({}) }));

const config: ClientConfiguration = {
  mode: 'production', apiUrl: 'https://api.example.test', storeId: 'tamaya',
  firebase: { apiKey: 'test-public-key', authDomain: 'example.test', projectId: 'test-project', appId: 'test-app' },
};
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((complete, fail) => { resolve = complete; reject = fail; });
  return { promise, resolve, reject };
}
function user(uid: string): TestUser {
  return { uid, email: `${uid}@example.test`, emailVerified: false,
    getIdToken: vi.fn<(forceRefresh?: boolean) => Promise<string>>().mockResolvedValue(`${uid}-cached-test-token`) };
}
function adapter(current: TestUser) {
  sdk.auth.currentUser = current;
  const auth = createFirebaseAuth(config);
  sdk.publish();
  return auth;
}
beforeEach(() => {
  sdk.auth.currentUser = null; sdk.publish = () => {};
  sdk.reload.mockReset(); sdk.reload.mockResolvedValue(undefined);
});

describe('Firebase verification refresh and authenticated token reads', () => {
  it('a verified-session subscriber waits for the forced token before the real API client sends /me', async () => {
    const current = user('member-a');
    const details = deferred<void>(); const fresh = deferred<string>();
    current.getIdToken.mockImplementation(force => force ? fresh.promise : Promise.resolve('old-unverified-test-token'));
    sdk.reload.mockImplementation(async target => {
      // Firebase reload may notify listeners before getIdToken(true) finishes.
      target.emailVerified = true; sdk.publish(); await details.promise;
    });
    const auth = adapter(current);
    const fetcher = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ member: null, staff: null }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const api = createProductionApi({ baseUrl: config.apiUrl, storeId: config.storeId, auth,
      fetchImpl: fetcher as typeof fetch, randomId: () => 'test-operation', fingerprint: async value => value,
      journal: { get: async () => null, set: async () => {}, remove: async () => {} } });
    let accountRead: ReturnType<typeof api.me> | undefined;
    auth.subscribe(() => { if (auth.getSnapshot().user?.emailVerified && !accountRead) accountRead = api.me(); });
    const verification = auth.reloadUser();
    await vi.waitFor(() => expect(auth.getSnapshot().user?.emailVerified).toBe(true));
    expect(accountRead).toBeDefined();
    expect(fetcher).not.toHaveBeenCalled();
    expect(current.getIdToken).not.toHaveBeenCalled();
    details.resolve();
    await vi.waitFor(() => expect(current.getIdToken).toHaveBeenCalledExactlyOnceWith(true));
    expect(fetcher).not.toHaveBeenCalled();
    fresh.resolve('fresh-verified-test-token');
    await verification; await accountRead;
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer fresh-verified-test-token' });
    expect(current.getIdToken).not.toHaveBeenCalledWith(false);
  });

  it('reuses one verification refresh for repeated reloads and token readers of the same member', async () => {
    const current = user('member-a'); const fresh = deferred<string>();
    current.getIdToken.mockImplementation(force => force ? fresh.promise : Promise.resolve('stale-test-token'));
    const auth = adapter(current);
    const firstReload = auth.reloadUser(); const secondReload = auth.reloadUser();
    const firstRead = auth.getIdToken(); const secondRead = auth.getIdToken(true);
    await vi.waitFor(() => expect(current.getIdToken).toHaveBeenCalledExactlyOnceWith(true));
    expect(sdk.reload).toHaveBeenCalledOnce();
    fresh.resolve('shared-fresh-test-token');
    await Promise.all([firstReload, secondReload]);
    expect(await Promise.all([firstRead, secondRead])).toEqual(['shared-fresh-test-token', 'shared-fresh-test-token']);
    expect(current.getIdToken).toHaveBeenCalledOnce();
  });

  it('publishes a different member immediately and never returns the previous member token after switching', async () => {
    const first = user('member-a'); const next = user('member-b'); const fresh = deferred<string>();
    first.getIdToken.mockImplementation(force => force ? fresh.promise : Promise.resolve('a-old-test-token'));
    const auth = adapter(first);
    const verification = auth.reloadUser(); const oldRead = auth.getIdToken();
    const verificationResult = verification.then(() => null, error => error);
    const oldReadResult = oldRead.then(value => value, error => error);
    await vi.waitFor(() => expect(first.getIdToken).toHaveBeenCalledWith(true));
    sdk.auth.currentUser = next; sdk.publish();
    expect(auth.getSnapshot().user?.uid).toBe(next.uid);
    expect(await auth.getIdToken()).toBe('member-b-cached-test-token');
    fresh.resolve('a-fresh-test-token');
    expect(await verificationResult).toBeInstanceOf(Error);
    expect(await oldReadResult).toBeInstanceOf(Error);
    expect(auth.getSnapshot().user?.uid).toBe(next.uid);
  });

  it('completion of an old member reload cannot clear the new member token barrier', async () => {
    const first = user('member-a'); const next = user('member-b');
    const freshFirst = deferred<string>(); const freshNext = deferred<string>();
    first.getIdToken.mockImplementation(force => force ? freshFirst.promise : Promise.resolve('a-old-test-token'));
    next.getIdToken.mockImplementation(force => force ? freshNext.promise : Promise.resolve('b-old-test-token'));
    const auth = adapter(first);
    const firstReload = auth.reloadUser().then(() => null, error => error);
    await vi.waitFor(() => expect(first.getIdToken).toHaveBeenCalledWith(true));
    sdk.auth.currentUser = next; sdk.publish();
    const nextReload = auth.reloadUser();
    await vi.waitFor(() => expect(next.getIdToken).toHaveBeenCalledExactlyOnceWith(true));
    freshFirst.resolve('a-fresh-test-token');
    expect(await firstReload).toBeInstanceOf(Error);
    const nextRead = auth.getIdToken();
    expect(next.getIdToken).toHaveBeenCalledExactlyOnceWith(true);
    freshNext.resolve('b-fresh-test-token');
    await nextReload;
    expect(await nextRead).toBe('b-fresh-test-token');
  });

  it('a failed forced verification refresh reports a friendly error and retries a fresh token on the next API read', async () => {
    const current = user('member-a'); let forceCalls = 0;
    current.getIdToken.mockImplementation(async force => {
      if (!force) return 'old-unverified-test-token';
      forceCalls++;
      if (forceCalls === 1) throw { code: 'auth/network-request-failed' };
      return 'fresh-verified-test-token';
    });
    sdk.reload.mockImplementation(async target => { target.emailVerified = true; sdk.publish(); });
    const auth = adapter(current);
    await expect(auth.reloadUser()).rejects.toThrow('通信できません。インターネット接続を確認してください。');
    expect(auth.getSnapshot().user?.emailVerified).toBe(true);
    expect(await auth.getIdToken()).toBe('fresh-verified-test-token');
    expect(current.getIdToken.mock.calls).toEqual([[true], [true]]);
  });
});
