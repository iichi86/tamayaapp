/** Real browser/worker/controller with fake subscription and API transport; no live accounts or sends. */
import React, { useEffect, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import type { CommerceApi, RegisterPushDevice } from '../../shared/commerce';
import type { AuthPort, AuthSnapshot } from '../../src/production/ports';
import { PushNotificationController } from '../../src/production/pushNotificationCore';
import { createWebPushNotifications } from '../../src/production/pushNotifications';
import { PushNotificationSettings } from '../../src/production/PushNotificationSettings';
import { WebAppInstallCard } from '../../src/production/WebAppInstallCard';
import { registerPwaWorker } from '../../src/production/webApp';

const query = new URLSearchParams(location.search);
const publicKey = btoa(String.fromCharCode(...Uint8Array.from({ length: 65 }, (_, index) => index === 0 ? 4 : index))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
let permission = query.has('denied') ? 'denied' : query.has('granted') ? 'granted' : 'default';
let permissionCalls = 0, permissionInGesture = false, capabilityCalls = 0, subscriptions = 0, unsubscribed = 0;
let currentSubscription: { unsubscribe(): Promise<boolean>; toJSON(): unknown } | null = null;
const writes: RegisterPushDevice[] = [], removed: string[] = [], events: unknown[] = [];
class FakeNotification {
  static get permission() { return permission; }
  static async requestPermission() { permissionCalls++; permissionInGesture = navigator.userActivation.isActive; permission = 'granted'; return permission; }
}
Object.defineProperty(window, 'Notification', { value: FakeNotification, configurable: true });
Object.defineProperty(ServiceWorkerRegistration.prototype, 'pushManager', { configurable: true, get: () => ({
  getSubscription: async () => currentSubscription,
  subscribe: async () => {
    subscriptions++;
    const created = {
      async unsubscribe() { unsubscribed++; if (currentSubscription === created) currentSubscription = null; return true; },
      toJSON: () => ({ endpoint: `https://fcm.googleapis.com/fcm/send/isolated-browser-${subscriptions}`, expirationTime: null,
        keys: { p256dh: 'isolated-public-subscription-key', auth: 'isolated-auth-subscription-key' } }),
    };
    currentSubscription = created; return created;
  },
}) });
if (query.has('ios')) {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
  Object.defineProperty(navigator, 'platform', { configurable: true, value: 'iPhone' });
}
let authState: AuthSnapshot = { loading: false, user: { uid: 'isolated-member-a', email: 'fictional@example.test', emailVerified: true } };
const authListeners = new Set<() => void>();
const auth = { getSnapshot: () => authState, subscribe: (listener: () => void) => { authListeners.add(listener); return () => { authListeners.delete(listener); }; } } as AuthPort;
const storage = { get: async (key: string) => localStorage.getItem(key), set: async (key: string, value: string) => { localStorage.setItem(key, value); } };
const commerce = {
  getCapabilities: async () => { capabilityCalls++; return { schemaReady: true, reservationsEnabled: true, paymentMode: 'in_store',
    pushEnabled: false, webPushReady: !query.has('unready'), webPushPublicKey: publicKey, webPushVersion: 1,
    pushTestEnabled: true, noticePushEnabled: true, chatEnabled: true, unavailableReason: null }; },
  registerPushDevice: async (value: RegisterPushDevice) => { writes.push(structuredClone(value)); return { registered: true }; },
  unregisterPushDevice: async (value: string) => { removed.push(value); return { removed: true }; },
} as unknown as CommerceApi;
const port = createWebPushNotifications({ allowLocalTest: true });
const controller = new PushNotificationController({ auth, commerce, scope: 'isolated-pwa-ui|tamaya|demo', storeId: 'tamaya', port, storage,
  randomId: () => crypto.randomUUID(), onEvent: (target, source) => events.push({ target, source }) });
void registerPwaWorker({ allowLocalTest: true });
function Fixture() {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => controller.start(), []);
  return <View style={{ width: '100%', maxWidth: 480, marginHorizontal: 'auto', padding: 16, gap: 16 }}>
    <Text>Web版通知の確認</Text><WebAppInstallCard allowLocalTest /><PushNotificationSettings controller={controller} snapshot={snapshot} />
  </View>;
}
async function records() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open('tamaya-web-push-v1', 1); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  try { return await new Promise<unknown>((resolve, reject) => { const tx = db.transaction('state', 'readonly'), request = tx.objectStore('state').get('active'); request.onsuccess = () => resolve(request.result ?? null); request.onerror = () => reject(request.error); }); }
  finally { db.close(); }
}
const controls = {
  state: () => ({ permission, permissionCalls, permissionInGesture, capabilityCalls, subscriptions, unsubscribed, writes, removed, events, snapshot: controller.getSnapshot() }),
  records,
  async switchAccount() {
    await controller.beforeSignOut();
    authState = { loading: false, user: { uid: 'isolated-member-b', email: 'another@example.test', emailVerified: true } };
    authListeners.forEach(listener => listener()); await controller.synchronize(true);
  },
  async staleMessage(bindingId: string) {
    const registration = await registerPwaWorker({ allowLocalTest: true });
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { source: registration.active,
      data: { type: 'TAMAYA_WEB_PUSH_EVENT', bindingId, source: 'response', data: { storeId: 'tamaya', type: 'reservation', eventId: 'message:old', reservationId: 'old-reservation' } } }));
  },
};
declare global { interface Window { webPushFixture: typeof controls } }
window.webPushFixture = controls;
createRoot(document.getElementById('root')!).render(<SafeAreaProvider><Fixture /></SafeAreaProvider>);
