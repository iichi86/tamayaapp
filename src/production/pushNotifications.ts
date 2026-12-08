import type { PushNotificationPort } from './pushNotificationCore';

/** Browser fallback: native Expo push credentials are never requested on the web. */
export const pushNotifications: PushNotificationPort = {
  supported: false,
  getPermission: async () => 'unsupported',
  requestPermission: async () => 'unsupported',
  getToken: async () => { throw new Error('PUSH_NOT_SUPPORTED'); },
  unregister: async () => undefined,
  listen: () => () => undefined,
  takeLastResponse: async () => null,
};
