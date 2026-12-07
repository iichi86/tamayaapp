import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import type { CommerceApi } from '../../shared/commerce';
import type { AuthPort } from './ports';
import { PushNotificationController, type NotificationTarget } from './pushNotificationCore';
import { pushNotifications } from './pushNotifications';

export function usePushNotifications(options: {
  auth: AuthPort; commerce?: CommerceApi; scope: string; storeId: string;
  onEvent?(target: NotificationTarget, source: 'received' | 'response'): void;
}) {
  const event = useRef(options.onEvent); event.current = options.onEvent;
  const controller = useMemo(() => new PushNotificationController({
    auth: options.auth, commerce: options.commerce, scope: options.scope, storeId: options.storeId,
    port: pushNotifications, storage: { get: AsyncStorage.getItem, set: AsyncStorage.setItem },
    randomId: () => Crypto.randomUUID(), onEvent: (target, source) => event.current?.(target, source),
  }), [options.auth, options.commerce, options.scope, options.storeId]);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => controller.start(), [controller]);
  useEffect(() => {
    controller.setAppActive(AppState.currentState === 'active');
    const subscription = AppState.addEventListener('change', state => {
      controller.setAppActive(state === 'active');
      if (state === 'active') void controller.refresh();
    });
    return () => subscription.remove();
  }, [controller]);
  return { controller, snapshot };
}
