import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { StoreInfo } from '../shared/contracts';
import { createPublicStoreCache, PUBLIC_STORE_CACHE_MAX_AGE_MS, publicStoreCacheKey, publicStoreSnapshot } from '../src/production/publicStoreCache';

const store = () => JSON.parse(readFileSync(new URL('../server/config/tamaya.json', import.meta.url), 'utf8')) as StoreInfo;
const baseUrl = 'https://cache-fixture.example.test';
function setup() {
  let time = Date.parse('2026-11-28T00:00:00Z');
  const values = new Map<string, string>();
  const storage = {
    async get(key: string) { return values.get(key) ?? null; },
    async set(key: string, value: string) { values.set(key, value); },
    async remove(key: string) { values.delete(key); },
  };
  return { values, storage, cache: createPublicStoreCache({ baseUrl, storeId: 'tamaya', storage, now: () => time }), advance(milliseconds: number) { time += milliseconds; } };
}

describe('public store startup cache', () => {
  it('keeps public store display available while rejecting private fields from the saved projection', async () => {
    const { cache, values } = setup();
    const value = { ...store(), member: { uid: 'private-member-marker' }, token: 'private-token-marker', staff: { active: true }, memberPresentation: { qr: 'private-card-marker' } };
    await cache.write(value);
    expect(await cache.read()).toEqual(store());
    const saved = [...values.values()][0];
    expect(saved).not.toMatch(/private-member-marker|private-token-marker|private-card-marker|memberPresentation|"staff"/);
    expect((await cache.read())?.reward.minimumPurchaseYen).toBe(500);
  });

  it('separates API base paths, hosts and stores even if storage returns a different scope', async () => {
    const { cache, values, storage } = setup();
    await cache.write(store());
    const original = [...values.values()][0];
    for (const [otherApi, otherStore] of [[`${baseUrl}/alternate`, 'tamaya'], ['https://other.example.test', 'tamaya'], [baseUrl, 'other-store']]) {
      values.set(publicStoreCacheKey(otherApi, otherStore), original);
      expect(await createPublicStoreCache({ baseUrl: otherApi, storeId: otherStore, storage }).read()).toBeNull();
    }
    expect(publicStoreCacheKey(`${baseUrl}/`, 'tamaya')).toBe(publicStoreCacheKey(baseUrl, 'tamaya'));
    expect(() => publicStoreCacheKey('https://private:credential@example.test', 'tamaya')).toThrow();
    expect(() => publicStoreCacheKey(`${baseUrl}?token=private`, 'tamaya')).toThrow();
  });

  it('expires a saved store and refuses records from a future clock', async () => {
    const { cache, advance } = setup();
    await cache.write(store());
    advance(PUBLIC_STORE_CACHE_MAX_AGE_MS + 1);
    expect(await cache.read()).toBeNull();
    await cache.write(store());
    advance(-1);
    expect(await cache.read()).toBeNull();
  });

  it('ignores malformed, incompatible, huge or incomplete cached data', async () => {
    const { cache, values } = setup();
    const key = publicStoreCacheKey(baseUrl, 'tamaya');
    for (const raw of ['{broken', JSON.stringify({ schemaVersion: 99, scope: key, store: store() }), 'x'.repeat(40_001)]) {
      values.set(key, raw);
      expect(await cache.read()).toBeNull();
    }
    await cache.write(store());
    const valid = JSON.parse(values.get(key)!);
    values.set(key, JSON.stringify({ ...valid, store: { ...valid.store, legal: {} } }));
    expect(await cache.read()).toBeNull();
    await cache.write({ ...store(), id: 'other-store' });
    expect(await cache.read()).toBeNull();
  });

  it('never lets storage failures reject a successful server read or delay the display with a cache error', async () => {
    const fail = async () => { throw new Error('storage unavailable'); };
    const cache = createPublicStoreCache({ baseUrl, storeId: 'tamaya', storage: { get: fail, set: fail, remove: fail } });
    expect(await cache.read()).toBeNull();
    await expect(cache.write(store())).resolves.toBeUndefined();
  });

  it('rejects executable URLs and invalid reward counters while preserving real server snapshots', () => {
    const value = store();
    expect(publicStoreSnapshot(value, 'tamaya')).toEqual(value);
    expect(publicStoreSnapshot({ ...value, legal: { ...value.legal, privacyUrl: 'javascript:alert(1)' } }, 'tamaya')).toBeNull();
    expect(publicStoreSnapshot({ ...value, reward: { ...value.reward, stampsRequired: 0 } }, 'tamaya')).toBeNull();
    expect(publicStoreSnapshot({ ...value, reward: { ...value.reward, minimumPurchaseYen: -1 } }, 'tamaya')).toBeNull();
  });

  it('keeps legacy caches valid and projects only validated public regular hours', () => {
    const value = store();
    const { businessHours, ...legacy } = value;
    expect(publicStoreSnapshot(legacy, 'tamaya')).toEqual(legacy);
    expect(publicStoreSnapshot({ ...value, businessHours: { ...businessHours, token: 'private-hours-marker' } }, 'tamaya')).toEqual(value);
    for (const hours of [null, { opensAt: '19:00', closesAt: '10:00', closedWeekdays: [1] },
      { opensAt: '10:00', closesAt: '19:00', closedWeekdays: [8] }]) {
      expect(publicStoreSnapshot({ ...value, businessHours: hours }, 'tamaya')).toBeNull();
    }
  });

  it('round-trips the optional signup policy without retaining extra private fields or enabling a stopped program', async () => {
    const { cache, values } = setup();
    const { signupReward: _policy, ...legacy } = store();
    await cache.write(legacy);
    expect(await cache.read()).toEqual(legacy);
    expect(await cache.read()).not.toHaveProperty('signupReward');
    for (const enabled of [true, false]) {
      const signupReward = { enabled, version: 'signup-v1' };
      const withPrivateField = { ...legacy, signupReward: { ...signupReward, memberId: 'private-signup-marker' } };
      await cache.write(withPrivateField);
      expect((await cache.read())?.signupReward).toEqual(signupReward);
      expect([...values.values()][0]).not.toContain('private-signup-marker');
    }
  });

  it('rejects malformed signup policy cache records rather than treating them as enabled or dropping their configuration', async () => {
    const { cache, values } = setup();
    const key = publicStoreCacheKey(baseUrl, 'tamaya');
    await cache.write(store());
    const valid = JSON.parse(values.get(key)!);
    for (const signupReward of [null, [], {}, { enabled: true }, { version: 'signup-v1' },
      { enabled: 'true', version: 'signup-v1' }, { enabled: 1, version: 'signup-v1' },
      { enabled: true, version: null }, { enabled: true, version: 1 }, { enabled: true, version: '' },
      { enabled: true, version: '   ' }, { enabled: false, version: 'v'.repeat(129) }]) {
      values.set(key, JSON.stringify({ ...valid, store: { ...valid.store, signupReward } }));
      expect(await cache.read()).toBeNull();
      expect(values.has(key)).toBe(false);
    }
  });
});
