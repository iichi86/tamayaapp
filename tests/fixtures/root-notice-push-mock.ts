/** Build-time fixture alias only. Production never imports this module. */
import type { NotificationTarget, PushNotificationController, PushNotificationSnapshot } from '../../src/production/pushNotificationCore';

let callback: ((target: NotificationTarget, source: 'received' | 'response') => void) | undefined;
const snapshot: PushNotificationSnapshot = {
  supported: false, loading: false, busy: false, permission: 'unsupported', preferences: { bookingUpdates: false, marketing: false, notices: false },
  registered: false, error: null, testEnabled: false, testBusy: false, testChecking: false, testError: null, test: null,
};
const controller = { setTestMonitoring: () => {}, beforeSignOut: async () => {} } as unknown as PushNotificationController;
export function usePushNotifications(options: { onEvent?(target: NotificationTarget, source: 'received' | 'response'): void }) {
  callback = options.onEvent;
  return { controller, snapshot };
}
export function emitFixturePush(target: NotificationTarget, source: 'received' | 'response') { callback?.(target, source); }
