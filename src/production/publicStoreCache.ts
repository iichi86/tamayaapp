import type { StoreInfo } from '../../shared/contracts';
import { isStoreCalendarRegular } from '../../shared/storeCalendar';

export interface PublicStoreCache {
  read(): Promise<StoreInfo | null>;
  write(store: StoreInfo): Promise<void>;
}
interface CacheStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove?(key: string): Promise<void>;
}
interface CacheOptions {
  baseUrl: string;
  storeId: string;
  storage: CacheStorage;
  now?(): number;
}
export const PUBLIC_STORE_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_CHARACTERS = 40_000;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, limit = 2000): value is string => typeof value === 'string' && value.length <= limit;
const nullableText = (value: unknown, limit = 2000): value is string | null => value === null || text(value, limit);
const integer = (value: unknown, minimum = 0, maximum = 100_000_000): value is number => Number.isSafeInteger(value) && Number(value) >= minimum && Number(value) <= maximum;
const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 200 && value.every(item => text(item));
const publicUrl = (value: unknown): value is string | null => {
  if (value === null) return true;
  if (!text(value)) return false;
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password; }
  catch { return false; }
};

/** Project only public store fields; an API response's extra private fields are never persisted. */
export function publicStoreSnapshot(value: unknown, expectedStoreId: string): StoreInfo | null {
  if (!isObject(value) || value.id !== expectedStoreId || !text(value.id, 128)
    || !text(value.name, 200) || !value.name.trim() || !text(value.area)
    || !nullableText(value.address) || !nullableText(value.phone, 80) || !nullableText(value.hours)
    || !nullableText(value.informationSource) || !Array.isArray(value.products) || value.products.length > 200
    || !value.products.every(product => isObject(product) && text(product.id, 128) && text(product.name, 200))
    || !isObject(value.operator) || !text(value.operator.name, 200) || !text(value.operator.phone, 80) || !nullableText(value.operator.email, 254)
    || !isObject(value.reward) || !isObject(value.legal)
    || (value.businessHours !== undefined && !isStoreCalendarRegular(value.businessHours))) return null;
  const reward = value.reward, legal = value.legal;
  if (!text(reward.version, 128) || !integer(reward.stampsRequired, 1, 10_000) || !integer(reward.validityDays, 1, 3650)
    || reward.dailyLimit !== 1 || reward.timeZone !== 'Asia/Tokyo' || !integer(reward.minimumPurchaseYen)
    || !integer(reward.redemptionMinimumPurchaseYen) || !stringList(reward.eligibleProducts)
    || !nullableText(reward.combinationRule) || typeof reward.operationsEnabled !== 'boolean'
    || (reward.stampEligibleProducts !== undefined && !stringList(reward.stampEligibleProducts))
    || !text(legal.termsVersion, 128) || !text(legal.privacyVersion, 128)
    || !text(legal.termsText, MAX_CHARACTERS) || !text(legal.privacyText, MAX_CHARACTERS) || !text(legal.supportText, MAX_CHARACTERS)
    || !publicUrl(legal.privacyUrl) || !publicUrl(legal.supportUrl)) return null;
  let benefit: StoreInfo['reward']['benefit'] = null;
  if (reward.benefit !== null) {
    if (!isObject(reward.benefit) || !text(reward.benefit.label, 2000)) return null;
    if (reward.benefit.kind === 'item') benefit = { kind: 'item', label: reward.benefit.label };
    else if ((reward.benefit.kind === 'yen' || reward.benefit.kind === 'percent') && integer(reward.benefit.value)) {
      benefit = { kind: reward.benefit.kind, value: reward.benefit.value, label: reward.benefit.label };
    } else return null;
  }
  let signupReward: StoreInfo['signupReward'];
  if (value.signupReward !== undefined) {
    const policy = value.signupReward;
    if (!isObject(policy) || typeof policy.enabled !== 'boolean' || !text(policy.version, 128) || !policy.version.trim()) return null;
    signupReward = { enabled: policy.enabled, version: policy.version };
  }
  return {
    id: value.id, name: value.name, area: value.area, address: value.address, phone: value.phone,
    hours: value.hours, informationSource: value.informationSource,
    ...(isStoreCalendarRegular(value.businessHours) ? { businessHours: { opensAt: value.businessHours.opensAt,
      closesAt: value.businessHours.closesAt, closedWeekdays: [...value.businessHours.closedWeekdays] } } : {}),
    products: value.products.map(product => ({ id: (product as { id: string }).id, name: (product as { name: string }).name })),
    operator: { name: value.operator.name, phone: value.operator.phone, email: value.operator.email },
    ...(signupReward ? { signupReward } : {}),
    reward: {
      version: reward.version, stampsRequired: reward.stampsRequired, validityDays: reward.validityDays,
      dailyLimit: 1, timeZone: 'Asia/Tokyo', benefit, minimumPurchaseYen: reward.minimumPurchaseYen,
      redemptionMinimumPurchaseYen: reward.redemptionMinimumPurchaseYen, eligibleProducts: [...reward.eligibleProducts],
      combinationRule: reward.combinationRule, operationsEnabled: reward.operationsEnabled,
      ...(reward.stampEligibleProducts ? { stampEligibleProducts: [...reward.stampEligibleProducts as string[]] } : {}),
    },
    legal: {
      termsVersion: legal.termsVersion, privacyVersion: legal.privacyVersion, termsText: legal.termsText,
      privacyText: legal.privacyText, supportText: legal.supportText, privacyUrl: legal.privacyUrl, supportUrl: legal.supportUrl,
    },
  };
}

export function publicStoreCacheKey(baseUrl: string, storeId: string): string {
  const url = new URL(baseUrl);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !storeId || storeId.length > 128) {
    throw new Error('公開店舗キャッシュの保存先が無効です。');
  }
  return `tamaya.public-store.v1:${encodeURIComponent(url.href.replace(/\/$/, ''))}:${encodeURIComponent(storeId)}`;
}

/** The cache is a best-effort public display aid; it is never a source of authorization or consent. */
export function createPublicStoreCache(options: CacheOptions): PublicStoreCache {
  const key = publicStoreCacheKey(options.baseUrl, options.storeId);
  const now = options.now ?? Date.now;
  const remove = async () => { try { await options.storage.remove?.(key); } catch { /* Display cache only. */ } };
  return {
    async read() {
      try {
        const raw = await options.storage.get(key);
        if (raw === null) return null;
        if (raw.length > MAX_CHARACTERS) { await remove(); return null; }
        const record: unknown = JSON.parse(raw);
        const current = now();
        if (!isObject(record) || record.schemaVersion !== 1 || record.scope !== key || !Number.isSafeInteger(current) || current < 0
          || !Number.isSafeInteger(record.savedAt) || Number(record.savedAt) < 0 || Number(record.savedAt) > current
          || current - Number(record.savedAt) > PUBLIC_STORE_CACHE_MAX_AGE_MS) { await remove(); return null; }
        const store = publicStoreSnapshot(record.store, options.storeId);
        if (!store) await remove();
        return store;
      } catch { return null; }
    },
    async write(value) {
      try {
        const store = publicStoreSnapshot(value, options.storeId);
        const savedAt = now();
        if (!store || !Number.isSafeInteger(savedAt) || savedAt < 0) return;
        const raw = JSON.stringify({ schemaVersion: 1, scope: key, savedAt, store });
        if (raw.length <= MAX_CHARACTERS) await options.storage.set(key, raw);
      } catch { /* Cache failure must not turn a successful server response into an error. */ }
    },
  };
}
