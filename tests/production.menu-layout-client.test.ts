import { describe, expect, it, vi } from 'vitest';
import { createCommerceClient } from '../src/production/commerceClient';
import type { CommerceTransport } from '../src/production/commerceClient';
import { createProductionApi, type RequestJournal } from '../src/production/apiClient';
import type { AuthPort, AuthSnapshot } from '../src/production/ports';
import type { SaveMenuLayout } from '../shared/menuLayout';

const layout = { ready: true, version: 4, unassignedColumns: 2, sections: [] };
const input: SaveMenuLayout = { expectedVersion: 4, unassignedColumns: 3, sections: [] };

describe('menu layout transport', () => {
  it('keeps the public menu readable without authentication and sends staff operations privately', async () => {
    const request = vi.fn(async () => layout);
    const api = createCommerceClient(request as CommerceTransport);
    await expect(api.getMenuLayout!()).resolves.toEqual(layout);
    await api.getMenuLayout!(true);
    await api.saveMenuLayout!(input);
    expect(request.mock.calls).toEqual([
      ['/commerce/menu-layout', 'GET', undefined, true],
      ['/commerce/staff/menu-layout', 'GET', undefined, false],
      ['/commerce/staff/menu-layout', 'PUT', input],
    ]);
  });

  it('falls back only for a missing old-server endpoint and preserves authorization/conflict/network errors', async () => {
    const missing = createCommerceClient(vi.fn().mockRejectedValue({ status: 404 }));
    await expect(missing.getMenuLayout!()).resolves.toEqual({ ready: false, version: 0, unassignedColumns: 2, sections: [] });
    for (const cause of [{ status: 401 }, { status: 403 }, { status: 409 }, { status: 503 }, new Error('offline')]) {
      const api = createCommerceClient(vi.fn().mockRejectedValue(cause));
      await expect(api.getMenuLayout!(true)).rejects.toBe(cause);
      await expect(api.saveMenuLayout!(input)).rejects.toBe(cause);
    }
  });

  it('reuses the same operation after a lost save response and discards late staff reads after account change', async () => {
    let snapshot: AuthSnapshot = { loading: false, user: { uid: 'staff-a', email: 'staff@example.test', emailVerified: true } };
    const auth: AuthPort = { getSnapshot: () => snapshot, subscribe: () => () => {}, getIdToken: async () => 'fixture-token',
      signIn: async () => {}, signUp: async () => {}, signOut: async () => {}, sendVerification: async () => {}, reloadUser: async () => {},
      resetPassword: async () => {}, reauthenticate: async () => {} };
    const values = new Map<string, string>();
    const journal: RequestJournal = { get: async key => values.get(key) ?? null, set: async (key, value) => { values.set(key, value); }, remove: async key => { values.delete(key); } };
    const keys: unknown[] = []; let failSave = true; let readDone: (response: Response) => void = () => {};
    const options = { baseUrl: 'https://api.example.test', storeId: 'tamaya', auth, journal,
      randomId: () => 'menu-operation-fixture', fingerprint: async (text: string) => text,
      fetchImpl: vi.fn(async (_url, request) => {
        if (request?.method === 'PUT') {
          keys.push((request.headers as Record<string, string>)['Idempotency-Key']);
          if (failSave) { failSave = false; throw new Error('response lost after commit'); }
          return new Response(JSON.stringify(layout), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Promise<Response>(resolve => { readDone = resolve; });
      }) as typeof fetch,
    };
    await expect(createProductionApi(options).commerce!.saveMenuLayout!(input)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await expect(createProductionApi(options).commerce!.saveMenuLayout!(input)).resolves.toEqual(layout);
    expect(keys).toEqual(['menu-operation-fixture', 'menu-operation-fixture']);
    const pending = createProductionApi(options).commerce!.getMenuLayout!(true);
    await vi.waitFor(() => expect(options.fetchImpl).toHaveBeenCalledTimes(3));
    snapshot = { ...snapshot, user: { ...snapshot.user!, uid: 'staff-b' } };
    readDone(new Response(JSON.stringify(layout), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await expect(pending).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
  });
});
