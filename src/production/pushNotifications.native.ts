import Constants from 'expo-constants';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { allowsNotification, notificationTarget, type NotificationPermission, type PushNotificationPort, type PushPreferences } from './pushNotificationCore';

type ForegroundFilter = { storeId: string; preferences: PushPreferences };
const filters = new Set<ForegroundFilter>();
function allowed(data: unknown) {
  for (const filter of filters) {
    const target = notificationTarget(data, filter.storeId);
    if (target && allowsNotification(target, filter.preferences)) return true;
  }
  return false;
}
Notifications.setNotificationHandler({
  handleNotification: async notification => {
    const show = allowed(notification.request.content.data);
    return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
  },
});
function permission(value: Notifications.NotificationPermissionsStatus): NotificationPermission {
  return value.granted || value.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL
    || value.ios?.status === Notifications.IosAuthorizationStatus.EPHEMERAL
    ? 'granted' : value.status === 'denied' ? 'denied' : 'undetermined';
}
const supported = Device.isDevice && ['ios', 'android'].includes(Platform.OS);
async function channels() {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync('reservations', {
    name: 'お取り置きの連絡', importance: Notifications.AndroidImportance.HIGH, sound: 'default',
  });
  await Notifications.setNotificationChannelAsync('time-sales', {
    name: 'タイムセールのお知らせ', importance: Notifications.AndroidImportance.DEFAULT, sound: 'default',
  });
  await Notifications.setNotificationChannelAsync('store-notices', {
    name: 'お店のお知らせ', importance: Notifications.AndroidImportance.DEFAULT, sound: 'default',
  });
}
export const pushNotifications: PushNotificationPort = {
  supported,
  getPermission: async () => supported ? permission(await Notifications.getPermissionsAsync()) : 'unsupported',
  requestPermission: async () => {
    if (!supported) return 'unsupported';
    await channels();
    return permission(await Notifications.requestPermissionsAsync({
      ios: { allowAlert: true, allowBadge: false, allowSound: true },
    }));
  },
  getToken: async () => {
    if (!supported || !['ios', 'android'].includes(Platform.OS)) throw new Error('PUSH_NOT_SUPPORTED');
    const projectId = Constants.easConfig?.projectId ?? Constants.expoConfig?.extra?.eas?.projectId;
    if (typeof projectId !== 'string' || !/^[0-9a-f-]{36}$/i.test(projectId)) throw new Error('PUSH_SETUP_REQUIRED');
    await channels();
    const response = await Notifications.getExpoPushTokenAsync({ projectId });
    if (!/^(?:ExpoPushToken|ExponentPushToken)\[[A-Za-z0-9_-]{8,256}\]$/.test(response.data)
      && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(response.data)) throw new Error('PUSH_SETUP_REQUIRED');
    return { token: response.data, platform: Platform.OS as 'ios' | 'android' };
  },
  unregister: async () => {
    if (supported) {
      await Notifications.unregisterForNotificationsAsync();
      await Notifications.dismissAllNotificationsAsync();
      await Notifications.clearLastNotificationResponseAsync();
    }
  },
  listen: (options, listener) => {
    const filter = { storeId: options.storeId, preferences: { ...options.preferences } }; filters.add(filter);
    const receive = Notifications.addNotificationReceivedListener(notification => {
      const target = notificationTarget(notification.request.content.data, options.storeId);
      if (target && allowsNotification(target, options.preferences)) listener(target, 'received');
    });
    const response = Notifications.addNotificationResponseReceivedListener(event => {
      const target = notificationTarget(event.notification.request.content.data, options.storeId);
      if (target && allowsNotification(target, options.preferences)) listener(target, 'response');
    });
    return () => { filters.delete(filter); receive.remove(); response.remove(); };
  },
  takeLastResponse: async storeId => {
    const response = await Notifications.getLastNotificationResponseAsync();
    if (!response) return null;
    const target = notificationTarget(response.notification.request.content.data, storeId);
    await Notifications.clearLastNotificationResponseAsync();
    return target;
  },
};
