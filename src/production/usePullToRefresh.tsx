import React, { useCallback, useRef } from 'react';
import { Platform, RefreshControl, type GestureResponderEvent } from 'react-native';
import { theme } from '../ui';

/** Native pull-to-refresh, with the same downward touch gesture on web. */
export function usePullToRefresh({ onRefresh, refreshing, enabled = true, isAtTop }: {
  onRefresh(): void; refreshing: boolean; enabled?: boolean; isAtTop(): boolean;
}) {
  const latest = useRef({ onRefresh, refreshing, enabled, isAtTop });
  latest.current = { onRefresh, refreshing, enabled, isAtTop };
  const gesture = useRef<{ x: number; y: number; distance: number } | null>(null);
  const refresh = useCallback(() => {
    const current = latest.current;
    if (current.enabled && !current.refreshing) current.onRefresh();
  }, []);
  const onTouchStart = useCallback((event: GestureResponderEvent) => {
    const current = latest.current, touches = event.nativeEvent.touches;
    if (!current.enabled || current.refreshing || !current.isAtTop() || touches.length !== 1) { gesture.current = null; return; }
    gesture.current = { x: touches[0].pageX, y: touches[0].pageY, distance: 0 };
  }, []);
  const onTouchMove = useCallback((event: GestureResponderEvent) => {
    const start = gesture.current, touches = event.nativeEvent.touches;
    if (!start || touches.length !== 1) { gesture.current = null; return; }
    const delta = touches[0].pageY - start.y;
    if (delta < -12 || Math.abs(touches[0].pageX - start.x) > 40) { gesture.current = null; return; }
    start.distance = delta;
  }, []);
  const onTouchEnd = useCallback(() => {
    const start = gesture.current; gesture.current = null;
    if (start && start.distance >= 72 && latest.current.isAtTop()) refresh();
  }, [refresh]);
  const onTouchCancel = useCallback(() => { gesture.current = null; }, []);
  return {
    refreshControl: <RefreshControl refreshing={refreshing} enabled={enabled} onRefresh={refresh} tintColor={theme.green} />,
    ...(Platform.OS === 'web' ? { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel } : {}),
  };
}
