import { allowsNotification, notificationTarget, type NotificationPermission, type PushNotificationPort, type PushPreferences } from './pushNotificationCore';
import { isAppleMobileBrowser, isInstalledWebApp, isWebAppLocation, pwaWorkerRequest, registerPwaWorker, WEB_APP_PATH, WEB_APP_WORKER } from './webApp';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Context = { storeId: string; accountKey: string; scope: string; preferences: PushPreferences; bindingId: string };

export function webPushApplicationKey(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]{87}$/.test(value)) throw new Error('WEB_PUSH_NOT_READY');
  const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  if (bytes.length !== 65 || bytes[0] !== 4) throw new Error('WEB_PUSH_NOT_READY');
  return bytes;
}

/** Standards Web Push only; native builds resolve pushNotifications.native.ts. */
export function createWebPushNotifications(options: { allowLocalTest?: boolean } = {}): PushNotificationPort {
  const available = typeof window !== 'undefined' && isWebAppLocation(window.location, window.isSecureContext, options.allowLocalTest)
    && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
    && typeof window.crypto?.randomUUID === 'function'
    && (!isAppleMobileBrowser() || isInstalledWebApp());
  let context: Context | null = null;
  let lastBinding: string | null = null;
  let generation = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T,>(action: () => Promise<T>): Promise<T> => {
    const pending = queue.then(action, action); queue = pending.catch(() => undefined); return pending;
  };
  const permission = (): NotificationPermission => !available ? 'unsupported'
    : Notification.permission === 'default' ? 'undetermined' : Notification.permission;
  const binding = (storeId: string, accountKey: string, scope: string) => {
    const key = 'tamaya.webpush.binding.v1.' + encodeURIComponent(scope) + '.' + encodeURIComponent(storeId) + '.' + encodeURIComponent(accountKey);
    const previous = window.localStorage.getItem(key);
    if (previous && UUID.test(previous)) return previous;
    const id = window.crypto.randomUUID(); window.localStorage.setItem(key, id); return id;
  };
  const port: PushNotificationPort = {
    kind: 'web', supported: available,
    getPermission: async () => permission(),
    requestPermission: async () => !available ? 'unsupported' : Notification.permission !== 'default' ? permission()
      : (await Notification.requestPermission()) === 'default' ? 'undetermined' : permission(),
    getToken: input => {
      const calledGeneration = generation, calledContext = context;
      return exclusive(async () => {
      if (!available || permission() !== 'granted' || !input?.webPushPublicKey || !input.storeId || !input.accountKey || !input.scope) throw new Error('PUSH_NOT_SUPPORTED');
      const currentGeneration = generation;
      const current = context;
      if (!current || calledGeneration !== generation || calledContext !== current || current.accountKey !== input.accountKey || current.scope !== input.scope || current.storeId !== input.storeId) throw new Error('WEB_PUSH_SESSION_CHANGED');
      const applicationServerKey = webPushApplicationKey(input.webPushPublicKey);
      const registration = await registerPwaWorker(options);
      if (generation !== currentGeneration || context !== current) throw new Error('WEB_PUSH_SESSION_CHANGED');
      const subscription = await registration.pushManager.getSubscription()
        ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
      if (generation !== currentGeneration || context !== current) { await subscription.unsubscribe(); throw new Error('WEB_PUSH_SESSION_CHANGED'); }
      const value = subscription.toJSON();
      if (typeof value.endpoint !== 'string' || typeof value.keys?.p256dh !== 'string' || typeof value.keys.auth !== 'string') throw new Error('WEB_PUSH_NOT_READY');
      await pwaWorkerRequest(registration, { type: 'TAMAYA_WEB_PUSH_BINDING', action: 'set', bindingId: current.bindingId,
        storeId: current.storeId, preferences: current.preferences });
      if (generation !== currentGeneration || context !== current) { await subscription.unsubscribe(); throw new Error('WEB_PUSH_SESSION_CHANGED'); }
      return { platform: 'web' as const, bindingId: current.bindingId, subscription: { endpoint: value.endpoint,
        expirationTime: value.expirationTime ?? null, keys: { p256dh: value.keys.p256dh, auth: value.keys.auth } } };
      });
    },
    unregister: () => {
      const previousBinding = lastBinding;
      ++generation; context = null;
      return exclusive(async () => {
      if (!available) return;
      const registration = await navigator.serviceWorker.getRegistration(WEB_APP_PATH);
      if (!registration) return;
      const oldBinding = previousBinding ?? await pwaWorkerRequest(registration, { type: 'TAMAYA_WEB_PUSH_BINDING', action: 'read' });
      const cleared = await pwaWorkerRequest(registration, { type: 'TAMAYA_WEB_PUSH_BINDING', action: 'clear', bindingId: oldBinding });
      if (cleared === true) {
        const subscription = await registration.pushManager.getSubscription();
        if (subscription) await subscription.unsubscribe();
        const shown = await registration.getNotifications(); shown.forEach(notification => notification.close());
      }
      });
    },
    listen: (input, listener) => {
      ++generation;
      if (!available || !input.accountKey || !input.scope) return () => undefined;
      let bindingId: string;
      try { bindingId = binding(input.storeId, input.accountKey, input.scope); } catch { context = null; return () => undefined; }
      const current: Context = { ...input, accountKey: input.accountKey, scope: input.scope,
        preferences: { bookingUpdates: input.preferences.bookingUpdates, marketing: input.preferences.marketing, notices: input.preferences.notices === true }, bindingId };
      lastBinding = bindingId;
      context = current;
      const message = (event: MessageEvent) => {
        if (context !== current || event.data?.type !== 'TAMAYA_WEB_PUSH_EVENT' || event.data.bindingId !== current.bindingId) return;
        const source = event.source as ServiceWorker | null;
        if (!source || typeof source.scriptURL !== 'string') return;
        const script = new URL(source.scriptURL);
        if (script.origin !== window.location.origin || script.pathname !== WEB_APP_WORKER) return;
        const target = notificationTarget(event.data.data, current.storeId);
        if (target && allowsNotification(target, current.preferences) && ['received', 'response'].includes(event.data.source)) {
          listener(target, event.data.source as 'received' | 'response');
        }
      };
      navigator.serviceWorker.addEventListener('message', message);
      return () => { navigator.serviceWorker.removeEventListener('message', message); if (context === current) { ++generation; context = null; } };
    },
    takeLastResponse: async storeId => {
      const current = context;
      if (!available || !current || current.storeId !== storeId) return null;
      const registration = await registerPwaWorker(options);
      const raw = await pwaWorkerRequest(registration, { type: 'TAMAYA_WEB_PUSH_LAST_RESPONSE', storeId, bindingId: current.bindingId });
      if (context !== current) return null;
      const target = notificationTarget(raw, storeId);
      return target && allowsNotification(target, current.preferences) ? target : null;
    },
  };
  return port;
}
export const pushNotifications = createWebPushNotifications();
