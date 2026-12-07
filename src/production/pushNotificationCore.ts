import type { CommerceApi } from '../../shared/commerce';
import type { AuthPort } from './ports';

export type NotificationPermission = 'unsupported' | 'undetermined' | 'denied' | 'granted';
export interface PushPreferences { bookingUpdates: boolean; marketing: boolean }
export interface NotificationTarget { type: 'reservation' | 'time_sale'; eventId: string; reservationId?: string }
export interface PushNotificationPort {
  readonly supported: boolean;
  getPermission(): Promise<NotificationPermission>;
  requestPermission(): Promise<NotificationPermission>;
  getToken(): Promise<{ token: string; platform: 'ios' | 'android' }>;
  unregister(): Promise<void>;
  listen(options: { storeId: string; preferences: PushPreferences }, listener: (target: NotificationTarget, source: 'received' | 'response') => void): () => void;
  takeLastResponse(storeId: string): Promise<NotificationTarget | null>;
}
export interface PushPreferenceStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}
export interface PushNotificationSnapshot {
  supported: boolean; loading: boolean; busy: boolean; permission: NotificationPermission;
  preferences: PushPreferences; registered: boolean; error: string | null;
}
const NONE: PushPreferences = { bookingUpdates: false, marketing: false };
const ID = /^[A-Za-z0-9_-]{1,128}$/;
// The server uses e.g. message:<uuid> and reservation:<uuid>:approved:2.
const EVENT_ID = /^[A-Za-z0-9_:-]{1,128}$/;
export function notificationTarget(raw: unknown, storeId: string): NotificationTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  if (data.storeId !== storeId || !['reservation', 'time_sale'].includes(String(data.type))
    || typeof data.eventId !== 'string' || !EVENT_ID.test(data.eventId)) return null;
  if (data.type === 'reservation' && (typeof data.reservationId !== 'string' || !ID.test(data.reservationId))) return null;
  return { type: data.type as NotificationTarget['type'], eventId: data.eventId,
    ...(data.type === 'reservation' ? { reservationId: data.reservationId as string } : {}) };
}
export function readPushPreferences(text: string | null): PushPreferences {
  if (!text || text.length > 256) return { ...NONE };
  try {
    const p = JSON.parse(text);
    if (p && typeof p === 'object' && typeof p.bookingUpdates === 'boolean' && typeof p.marketing === 'boolean') {
      return { bookingUpdates: p.bookingUpdates, marketing: p.marketing };
    }
  } catch { /* Invalid local preferences do not grant consent. */ }
  return { ...NONE };
}
function hasConsent(p: PushPreferences) { return p.bookingUpdates || p.marketing; }
export function allowsNotification(target: NotificationTarget, p: PushPreferences) {
  return target.type === 'reservation' ? p.bookingUpdates : p.marketing;
}
class SessionChanged extends Error {}
export class PushNotificationController {
  private snapshot: PushNotificationSnapshot;
  private listeners = new Set<() => void>();
  private unsubscribeAuth?: () => void;
  private unsubscribeEvents?: () => void;
  private sessionKey: string | null = null;
  private epoch = 0;
  private seenEvents = new Set<string>();
  private user: string | null = null;
  private installation: string | null = null;
  private registration: Promise<void> | null = null;
  private disposed = false;
  private signingOutUid: string | null = null;
  constructor(private readonly options: {
    auth: AuthPort; commerce?: CommerceApi; scope: string; storeId: string;
    port: PushNotificationPort; storage: PushPreferenceStorage; randomId(): string;
    onEvent?(target: NotificationTarget, source: 'received' | 'response'): void;
  }) {
    this.snapshot = { supported: options.port.supported, loading: true, busy: false,
      permission: options.port.supported ? 'undetermined' : 'unsupported', preferences: { ...NONE }, registered: false, error: null };
  }
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private publish(patch: Partial<PushNotificationSnapshot>) {
    if (this.disposed) return;
    this.snapshot = { ...this.snapshot, ...patch }; this.listeners.forEach(listener => listener());
  }
  private key(kind: string, uid?: string) {
    return 'tamaya.push.' + kind + '.v1.' + encodeURIComponent(this.options.scope) + (uid ? '.' + encodeURIComponent(uid) : '');
  }
  private assert(epoch: number, uid: string) {
    const current = this.options.auth.getSnapshot();
    if (this.disposed || epoch !== this.epoch || current.loading || current.user?.uid !== uid || !current.user.emailVerified) throw new SessionChanged();
  }
  private async installationId() {
    if (this.installation) return this.installation;
    const key = this.key('installation');
    const old = await this.options.storage.get(key);
    this.installation = old && /^[0-9a-f-]{36}$/i.test(old) ? old : this.options.randomId();
    if (!/^[0-9a-f-]{36}$/i.test(this.installation)) throw new Error('INVALID_INSTALLATION');
    if (this.installation !== old) await this.options.storage.set(key, this.installation);
    return this.installation;
  }
  private listen(uid: string, epoch: number, preferences: PushPreferences) {
    this.unsubscribeEvents?.(); this.unsubscribeEvents = undefined;
    if (!hasConsent(preferences)) return;
    const receive = (target: NotificationTarget, source: 'received' | 'response') => {
      try { this.assert(epoch, uid); } catch { return; }
      if (!allowsNotification(target, this.snapshot.preferences)) return;
      const event = source + ':' + target.eventId;
      if (this.seenEvents.has(event)) return;
      this.seenEvents.add(event);
      if (this.seenEvents.size > 100) this.seenEvents.delete(this.seenEvents.values().next().value!);
      this.options.onEvent?.(target, source);
    };
    this.unsubscribeEvents = this.options.port.listen({ storeId: this.options.storeId, preferences }, receive);
    void this.options.port.takeLastResponse(this.options.storeId).then(target => {
      if (target) receive(target, 'response');
    }).catch(() => { /* An unreadable notification does not affect login. */ });
  }
  start() {
    this.disposed = false;
    this.sessionKey = null;
    this.unsubscribeAuth?.();
    this.unsubscribeAuth = this.options.auth.subscribe(() => { void this.synchronize(); });
    void this.synchronize();
    return () => this.dispose();
  }
  async synchronize(force = false): Promise<void> {
    const current = this.options.auth.getSnapshot();
    if (current.loading) return;
    const uid = current.user?.emailVerified ? current.user.uid : null;
    if (uid && uid === this.signingOutUid) return;
    if (uid !== this.signingOutUid) this.signingOutUid = null;
    const nextKey = uid ?? '';
    if (this.snapshot.busy && nextKey === this.sessionKey) return;
    if (!force && nextKey === this.sessionKey) return;
    const previousUser = this.user;
    this.sessionKey = nextKey; this.user = uid; const epoch = ++this.epoch;
    this.unsubscribeEvents?.(); this.unsubscribeEvents = undefined; this.seenEvents.clear();
    this.publish({ loading: true, busy: false, registered: false, preferences: { ...NONE }, error: null });
    const nativeCleanup = previousUser && previousUser !== uid
      ? this.options.port.unregister().catch(() => undefined) : Promise.resolve();
    if (!uid || !this.options.scope || !this.options.commerce || !this.options.port.supported) {
      this.publish({ loading: false, busy: false }); await nativeCleanup; return;
    }
    try {
      await nativeCleanup;
      this.assert(epoch, uid);
      const preferences = readPushPreferences(await this.options.storage.get(this.key('preferences', uid)));
      this.assert(epoch, uid);
      this.publish({ preferences, loading: false });
      this.listen(uid, epoch, preferences);
      await this.syncRegistration(preferences, uid, epoch, false);
    } catch (error) {
      if (!(error instanceof SessionChanged)) this.publish({ loading: false, registered: false, error: '通知設定を確認できませんでした。通信が戻ってから再試行してください。' });
    }
  }
  private async syncRegistration(preferences: PushPreferences, uid: string, epoch: number, ask: boolean) {
    this.assert(epoch, uid);
    const commerce = this.options.commerce!;
    if (!hasConsent(preferences)) {
      const existing = this.installation ?? await this.options.storage.get(this.key('installation'));
      this.assert(epoch, uid);
      if (existing && /^[0-9a-f-]{36}$/i.test(existing)) {
        await this.options.port.unregister();
        this.assert(epoch, uid);
        await commerce.unregisterPushDevice(existing);
      }
      this.assert(epoch, uid);
      this.publish({ registered: false }); return;
    }
    const capabilities = await commerce.getCapabilities();
    this.assert(epoch, uid);
    if (!capabilities.pushEnabled) throw new Error('PUSH_NOT_READY');
    let permission = await this.options.port.getPermission();
    this.assert(epoch, uid);
    if (ask && permission !== 'granted') permission = await this.options.port.requestPermission();
    this.assert(epoch, uid); this.publish({ permission });
    if (permission !== 'granted') {
      this.publish({ registered: false, error: permission === 'denied' ? '端末の設定で通知を許可してから、再試行してください。' : null }); return;
    }
    const installationId = await this.installationId();
    this.assert(epoch, uid);
    const device = await this.options.port.getToken();
    this.assert(epoch, uid);
    const pending = commerce.registerPushDevice({ ...device, installationId, ...preferences }).then(() => undefined);
    this.registration = pending;
    try { await pending; } finally { if (this.registration === pending) this.registration = null; }
    this.assert(epoch, uid); this.publish({ registered: true, error: null });
  }
  async updatePreferences(input: PushPreferences): Promise<void> {
    const current = this.options.auth.getSnapshot();
    const uid = current.user?.emailVerified ? current.user.uid : null;
    if (!uid || current.loading || this.snapshot.busy || !this.options.port.supported || !this.options.commerce || !this.options.scope) return;
    this.signingOutUid = null;
    const epoch = ++this.epoch;
    const preferences = { bookingUpdates: input.bookingUpdates === true, marketing: input.marketing === true };
    this.publish({ preferences, busy: true, registered: false, error: null });
    this.listen(uid, epoch, preferences);
    try {
      await this.options.storage.set(this.key('preferences', uid), JSON.stringify(preferences));
      this.assert(epoch, uid);
      await this.syncRegistration(preferences, uid, epoch, true);
    } catch (error) {
      if (!(error instanceof SessionChanged)) this.publish({ registered: false, error: error instanceof Error && error.message === 'PUSH_NOT_READY'
        ? '通知の配信準備中です。設定が完了すると利用できます。'
        : '通知を設定できませんでした。通信と端末の設定を確認し、再試行してください。' });
    } finally { if (epoch === this.epoch) this.publish({ busy: false }); }
  }
  refresh = () => this.synchronize(true);
  /** Called while the old identity still exists. Failed network cleanup never prevents logout. */
  async beforeSignOut(): Promise<void> {
    ++this.epoch; this.unsubscribeEvents?.(); this.unsubscribeEvents = undefined;
    const uid = this.user; this.user = null; this.sessionKey = null;
    this.signingOutUid = uid;
    this.publish({ registered: false, busy: false, preferences: { ...NONE }, error: null });
    const stopNative = this.options.port.unregister().catch(() => undefined);
    const cleanup = (async () => {
      if (this.registration) { try { await this.registration; } catch { /* Delete after a failed/unknown registration as well. */ } }
      const installation = this.installation ?? await this.options.storage.get(this.key('installation'));
      if (uid && this.options.auth.getSnapshot().user?.uid === uid && installation && this.options.commerce) {
        await this.options.commerce.unregisterPushDevice(installation);
      }
    })().catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([Promise.all([stopNative, cleanup]), new Promise<void>(resolve => { timer = setTimeout(resolve, 4000); })]); }
    finally { if (timer) clearTimeout(timer); }
  }
  dispose() {
    this.disposed = true; ++this.epoch; this.unsubscribeAuth?.(); this.unsubscribeEvents?.();
    this.unsubscribeAuth = undefined; this.unsubscribeEvents = undefined; this.listeners.clear();
  }
}
