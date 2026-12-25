import type { CommerceApi, PushTestCategory, PushTestStatus, WebPushSubscription } from '../../shared/commerce';
import type { AuthPort } from './ports';

export type NotificationPermission = 'unsupported' | 'undetermined' | 'denied' | 'granted';
export interface PushPreferences { bookingUpdates: boolean; marketing: boolean; notices?: boolean }
export interface NotificationTarget {
  type: 'reservation' | 'time_sale' | 'notice' | 'test'; eventId: string; reservationId?: string;
  noticeId?: string; noticeVersion?: number; category?: PushTestCategory;
}
export interface PushNotificationPort {
  readonly kind?: 'native' | 'web';
  readonly supported: boolean;
  getPermission(): Promise<NotificationPermission>;
  requestPermission(): Promise<NotificationPermission>;
  getToken(options?: { webPushPublicKey?: string; storeId?: string; accountKey?: string; scope?: string }): Promise<
    { token: string; platform: 'ios' | 'android' }
    | { platform: 'web'; subscription: WebPushSubscription; bindingId: string }>;
  unregister(): Promise<void>;
  listen(options: { storeId: string; preferences: PushPreferences; accountKey?: string; scope?: string }, listener: (target: NotificationTarget, source: 'received' | 'response') => void): () => void;
  takeLastResponse(storeId: string): Promise<NotificationTarget | null>;
}
export interface PushPreferenceStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}
export interface PushNotificationSnapshot {
  supported: boolean; loading: boolean; busy: boolean; permission: NotificationPermission;
  preferences: PushPreferences; registered: boolean; error: string | null;
  testEnabled: boolean; testBusy: boolean; testChecking: boolean; testError: string | null;
  /** Undefined until a consented registration checks the server capability. */
  noticePushEnabled?: boolean;
  test: (PushTestStatus & { deviceReceipt: 'received' | 'response' | null }) | null;
}
const NONE: PushPreferences = { bookingUpdates: false, marketing: false, notices: false };
const ID = /^[A-Za-z0-9_-]{1,128}$/;
// The server uses e.g. message:<uuid> and reservation:<uuid>:approved:2.
const EVENT_ID = /^[A-Za-z0-9_:-]{1,128}$/;
export function notificationTarget(raw: unknown, storeId: string): NotificationTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  if (data.storeId !== storeId || !['reservation', 'time_sale', 'notice', 'test'].includes(String(data.type))
    || typeof data.eventId !== 'string' || !EVENT_ID.test(data.eventId)) return null;
  if (data.type === 'reservation' && (typeof data.reservationId !== 'string' || !ID.test(data.reservationId))) return null;
  if (data.type === 'notice' && (typeof data.noticeId !== 'string' || !ID.test(data.noticeId))) return null;
  let noticeVersion: number | undefined;
  if (data.type === 'notice' && data.noticeVersion !== undefined) {
    if (typeof data.noticeVersion !== 'number' && (typeof data.noticeVersion !== 'string' || !/^[1-9]\d{0,9}$/.test(data.noticeVersion))) return null;
    noticeVersion = Number(data.noticeVersion);
    if (!Number.isSafeInteger(noticeVersion) || noticeVersion < 1 || noticeVersion > 2_147_483_647) return null;
  }
  if (data.type === 'test' && (!['booking', 'marketing', 'notices'].includes(String(data.category))
    || !/^push-test:[A-Za-z0-9_-]{1,100}$/.test(data.eventId))) return null;
  return { type: data.type as NotificationTarget['type'], eventId: data.eventId,
    ...(data.type === 'reservation' ? { reservationId: data.reservationId as string } : {}),
    ...(data.type === 'notice' ? { noticeId: data.noticeId as string, ...(noticeVersion !== undefined ? { noticeVersion } : {}) } : {}),
    ...(data.type === 'test' ? { category: data.category as PushTestCategory } : {}) };
}
/** Status notices open the reservation, while only message notices open its chat. */
export function reservationNotificationIntent(target: NotificationTarget): { reservationId: string; openChat: boolean } | null {
  if (target.type !== 'reservation' || !target.reservationId) return null;
  return { reservationId: target.reservationId, openChat: target.eventId.startsWith('message:') };
}
export function readPushPreferences(text: string | null): PushPreferences {
  if (!text || text.length > 256) return { ...NONE };
  try {
    const p = JSON.parse(text);
    if (p && typeof p === 'object' && typeof p.bookingUpdates === 'boolean' && typeof p.marketing === 'boolean') {
      return { bookingUpdates: p.bookingUpdates, marketing: p.marketing, notices: p.notices === true };
    }
  } catch { /* Invalid local preferences do not grant consent. */ }
  return { ...NONE };
}
function hasConsent(p: PushPreferences) { return p.bookingUpdates || p.marketing || p.notices === true; }
function categoryConsent(category: PushTestCategory | undefined, p: PushPreferences): boolean {
  return category === 'booking' ? p.bookingUpdates : category === 'marketing' ? p.marketing : category === 'notices' && p.notices === true;
}
export function allowsNotification(target: NotificationTarget, p: PushPreferences) {
  if (target.type === 'test') return categoryConsent(target.category, p);
  if (target.type === 'notice') return p.notices === true;
  return target.type === 'reservation' ? p.bookingUpdates : p.marketing;
}
export function pushTestFailureMessage(code: string | null) {
  if (code === 'DEVICE_NOT_REGISTERED') return '端末の通知登録をやり直してください。';
  if (code === 'EXPO_INVALIDCREDENTIALS') return 'Apple・Google側の通知配信の資格情報を確認してください。';
  if (code === 'recipient_inactive') return '通知の受信設定を確認してください。';
  return 'テスト通知を配信できませんでした。通知設定と配信サービスの設定を確認してください。';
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
  private testGeneration = 0;
  private testMonitoring = false;
  private appActive = true;
  private testPollCount = 0;
  private pendingTestCategory: PushTestCategory | null = null;
  private testTimer?: ReturnType<typeof setTimeout>;
  private testEvents = new Map<string, { category: PushTestCategory; source: 'received' | 'response' }>();
  constructor(private readonly options: {
    auth: AuthPort; commerce?: CommerceApi; scope: string; storeId: string;
    port: PushNotificationPort; storage: PushPreferenceStorage; randomId(): string;
    onEvent?(target: NotificationTarget, source: 'received' | 'response'): void;
  }) {
    this.snapshot = { supported: options.port.supported, loading: true, busy: false,
      permission: options.port.supported ? 'undetermined' : 'unsupported', preferences: { ...NONE }, registered: false, error: null,
      testEnabled: false, testBusy: false, testChecking: false, testError: null, test: null };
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
      if (target.type === 'test' && target.category) {
        const observedSource = this.testEvents.get(target.eventId)?.source === 'response' ? 'response' : source;
        this.testEvents.set(target.eventId, { category: target.category, source: observedSource });
        if (this.testEvents.size > 30) this.testEvents.delete(this.testEvents.keys().next().value!);
        const test = this.snapshot.test;
        if (test && target.eventId === `push-test:${test.id}` && target.category === test.category) {
          this.publish({ test: { ...test, deviceReceipt: observedSource } });
          this.clearTestTimer();
        }
      }
      this.options.onEvent?.(target, source);
    };
    this.unsubscribeEvents = this.options.port.listen({ storeId: this.options.storeId, preferences, accountKey: uid, scope: this.options.scope }, receive);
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
    if (previousUser !== uid) this.resetTest();
    this.sessionKey = nextKey; this.user = uid; const epoch = ++this.epoch;
    this.unsubscribeEvents?.(); this.unsubscribeEvents = undefined; this.seenEvents.clear();
    this.publish({ loading: true, busy: false, registered: false, preferences: { ...NONE }, error: null, testEnabled: false, noticePushEnabled: undefined });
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
      if (!(error instanceof SessionChanged)) this.publish({ loading: false, registered: false,
        error: error instanceof Error && error.message === 'NOTICE_PUSH_NOT_READY'
          ? 'お店のお知らせ通知は配信準備中です。準備が整ってから再試行してください。'
          : '通知設定を確認できませんでした。通信が戻ってから再試行してください。' });
    }
  }
  private async unregisterCurrent(uid: string, epoch: number) {
    const existing = this.installation ?? await this.options.storage.get(this.key('installation'));
    this.assert(epoch, uid);
    if (existing && /^[0-9a-f-]{36}$/i.test(existing)) {
      await this.options.port.unregister();
      this.assert(epoch, uid);
      await this.options.commerce!.unregisterPushDevice(existing);
    }
    this.assert(epoch, uid);
  }
  private async syncRegistration(preferences: PushPreferences, uid: string, epoch: number, ask: boolean,
    webPermission?: Promise<NotificationPermission>) {
    this.assert(epoch, uid);
    const commerce = this.options.commerce!;
    if (!hasConsent(preferences)) {
      await this.unregisterCurrent(uid, epoch);
      this.publish({ registered: false }); return;
    }
    const capabilities = await commerce.getCapabilities();
    this.assert(epoch, uid);
    const noticePushEnabled = capabilities.noticePushEnabled === true;
    const transportReady = this.options.port.kind === 'web' ? capabilities.webPushReady === true : capabilities.pushEnabled;
    this.publish({ testEnabled: transportReady && capabilities.pushTestEnabled === true, noticePushEnabled });
    if (this.options.port.kind !== 'web' && !capabilities.pushEnabled) throw new Error('PUSH_NOT_READY');
    if (this.options.port.kind === 'web' && (capabilities.webPushReady !== true || !capabilities.webPushPublicKey)) {
      await this.unregisterCurrent(uid, epoch);
      throw new Error('WEB_PUSH_NOT_READY');
    }
    if (preferences.notices && !noticePushEnabled && !preferences.bookingUpdates && !preferences.marketing) {
      // All currently supported categories were withdrawn. Preserve the future
      // notice opt-in locally, but do not leave old booking/sale consent active.
      await this.unregisterCurrent(uid, epoch);
      throw new Error('NOTICE_PUSH_NOT_READY');
    }
    let permission = await (webPermission ?? this.options.port.getPermission());
    this.assert(epoch, uid);
    if (ask && this.options.port.kind !== 'web' && permission !== 'granted') permission = await this.options.port.requestPermission();
    this.assert(epoch, uid); this.publish({ permission });
    if (permission !== 'granted') {
      this.publish({ registered: false, error: permission === 'denied' ? '端末の設定で通知を許可してから、再試行してください。' : null }); return;
    }
    const installationId = await this.installationId();
    this.assert(epoch, uid);
    const device = await this.options.port.getToken({ webPushPublicKey: capabilities.webPushPublicKey,
      storeId: this.options.storeId, accountKey: uid, scope: this.options.scope });
    this.assert(epoch, uid);
    // Older APIs reject additional properties. Never break reservation or sale
    // registration while the new announcement capability is not deployed yet.
    const pending = commerce.registerPushDevice({ ...device, installationId,
      bookingUpdates: preferences.bookingUpdates, marketing: preferences.marketing,
      ...(noticePushEnabled ? { notices: preferences.notices === true } : {}) }).then(() => undefined);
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
    const preferences = { bookingUpdates: input.bookingUpdates === true, marketing: input.marketing === true, notices: input.notices === true };
    const testCategory = this.snapshot.test?.category ?? this.pendingTestCategory;
    if (testCategory && !categoryConsent(testCategory, preferences)) this.resetTest();
    this.publish({ preferences, busy: true, registered: false, error: null });
    this.listen(uid, epoch, preferences);
    try {
      // Safari requires the request to begin during the actual switch/button gesture.
      // Starting it after storage or capability reads loses that user activation.
      const webPermission = this.options.port.kind === 'web' && hasConsent(preferences)
        ? this.options.port.requestPermission().catch(() => 'undetermined' as const) : undefined;
      await this.options.storage.set(this.key('preferences', uid), JSON.stringify(preferences));
      this.assert(epoch, uid);
      await this.syncRegistration(preferences, uid, epoch, true, webPermission);
    } catch (error) {
      if (!(error instanceof SessionChanged)) this.publish({ registered: false, error: error instanceof Error && error.message === 'PUSH_NOT_READY'
        ? '通知の配信準備中です。設定が完了すると利用できます。'
        : error instanceof Error && error.message === 'WEB_PUSH_NOT_READY' ? 'Web版の通知は配信準備中です。準備が整ってから再試行してください。'
        : error instanceof Error && error.message === 'NOTICE_PUSH_NOT_READY' ? 'お店のお知らせ通知は配信準備中です。準備が整ってから再試行してください。'
        : '通知を設定できませんでした。通信と端末の設定を確認し、再試行してください。' });
    } finally { if (epoch === this.epoch) this.publish({ busy: false }); }
  }
  refresh = () => this.synchronize(true);
  private clearTestTimer() {
    if (this.testTimer) clearTimeout(this.testTimer);
    this.testTimer = undefined;
  }
  private resetTest() {
    ++this.testGeneration; this.clearTestTimer(); this.testEvents.clear(); this.testPollCount = 0; this.pendingTestCategory = null;
    this.publish({ test: null, testBusy: false, testChecking: false, testError: null });
  }
  private testSessionValid(generation: number, uid: string) {
    const current = this.options.auth.getSnapshot();
    return !this.disposed && generation === this.testGeneration && !current.loading
      && current.user?.uid === uid && current.user.emailVerified;
  }
  private scheduleTestPoll() {
    this.clearTestTimer();
    const test = this.snapshot.test;
    if (!test || test.deviceReceipt || ['delivered', 'failed'].includes(test.state) || this.testPollCount >= 22
      || !this.testMonitoring || !this.appActive || !this.user) return;
    const generation = this.testGeneration; const uid = this.user;
    this.testTimer = setTimeout(() => {
      this.testTimer = undefined;
      if (this.testSessionValid(generation, uid) && this.testMonitoring && this.appActive) void this.pollTest(generation, uid, test.id);
    }, 2000);
  }
  private async pollTest(generation: number, uid: string, id: string) {
    if (this.snapshot.testChecking) return;
    this.publish({ testChecking: true });
    this.testPollCount++;
    try {
      const result = await this.options.commerce!.getPushTest(id);
      if (!this.testSessionValid(generation, uid) || this.snapshot.test?.id !== id) return;
      const current = this.snapshot.test;
      if (result.id !== id || result.category !== current.category) throw new Error('INVALID_TEST_RESPONSE');
      this.publish({ test: { ...result, deviceReceipt: current.deviceReceipt }, testError: null });
    } catch {
      if (!this.testSessionValid(generation, uid)) return;
      this.publish({ testError: '配信状況を確認できませんでした。通知が届いたか、端末で確認してください。' });
    } finally {
      if (this.testSessionValid(generation, uid)) this.publish({ testChecking: false });
    }
    this.scheduleTestPoll();
  }
  setTestMonitoring(active: boolean) {
    this.testMonitoring = active;
    if (active) this.scheduleTestPoll(); else this.clearTestTimer();
  }
  setAppActive(active: boolean) {
    this.appActive = active;
    if (active) this.scheduleTestPoll(); else this.clearTestTimer();
  }
  async refreshTestStatus(): Promise<void> {
    const test = this.snapshot.test; const uid = this.user;
    if (!test || !uid || !this.testMonitoring || !this.appActive || this.snapshot.testBusy
      || !this.testSessionValid(this.testGeneration, uid)) return;
    this.clearTestTimer();
    await this.pollTest(this.testGeneration, uid, test.id);
  }
  /** Sends only to this authenticated account's current installation, never a customer audience. */
  async testNotification(category: PushTestCategory): Promise<void> {
    const current = this.options.auth.getSnapshot(); const uid = current.user?.uid;
    const consent = categoryConsent(category, this.snapshot.preferences);
    if (!uid || current.loading || !current.user?.emailVerified || !consent || !this.snapshot.registered
      || !this.snapshot.testEnabled || (category === 'notices' && this.snapshot.noticePushEnabled !== true) || this.snapshot.testBusy || !this.options.commerce) return;
    const generation = ++this.testGeneration;
    this.clearTestTimer(); this.testPollCount = 0; this.pendingTestCategory = category;
    this.publish({ test: null, testBusy: true, testChecking: false, testError: null });
    try {
      const installationId = await this.installationId();
      if (!this.testSessionValid(generation, uid)) return;
      const result = await this.options.commerce.queuePushTest(installationId, category);
      if (!this.testSessionValid(generation, uid)) return;
      if (!ID.test(result.id) || result.category !== category) throw new Error('INVALID_TEST_RESPONSE');
      const observed = this.testEvents.get(`push-test:${result.id}`);
      this.publish({ test: { ...result, deviceReceipt: observed?.category === category ? observed.source : null } });
      this.scheduleTestPoll();
    } catch {
      if (this.testSessionValid(generation, uid)) this.publish({ testError: 'この端末へのテスト通知を送信できませんでした。通知設定と通信を確認して、再試行してください。' });
    } finally {
      if (this.testSessionValid(generation, uid)) { this.pendingTestCategory = null; this.publish({ testBusy: false }); }
    }
  }
  /** Called while the old identity still exists. Failed network cleanup never prevents logout. */
  async beforeSignOut(): Promise<void> {
    ++this.epoch; this.unsubscribeEvents?.(); this.unsubscribeEvents = undefined;
    this.resetTest();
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
    this.resetTest();
    this.disposed = true; ++this.epoch; this.unsubscribeAuth?.(); this.unsubscribeEvents?.();
    this.unsubscribeAuth = undefined; this.unsubscribeEvents = undefined; this.listeners.clear();
  }
}
