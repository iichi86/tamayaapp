import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { CommerceApi, PickupStaffDashboard } from '../../shared/commerce';
import { isCommerceAccessError } from './commercePresentation';

/** The server supplies all counts. A UID change hides the previous result immediately. */
export function usePickupDashboard({ api, accountKey, enabled = true, refreshKey = 0, onPermissionLost }: {
  api?: CommerceApi; accountKey: string; enabled?: boolean; refreshKey?: number;
  onPermissionLost?(cause: unknown): void;
}) {
  const [record, setRecord] = useState<{ key: string; data: PickupStaffDashboard | null; ready: boolean; error: string | null } | null>(null);
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const scope = `${accountKey}:${enabled ? 'active' : 'inactive'}`;
  const currentScope = useRef(scope); currentScope.current = scope;
  const generation = useRef(0);
  const alive = useRef(true);
  const callback = useRef(onPermissionLost); callback.current = onPermissionLost;
  const running = useRef<string | null>(null);
  const pendingRefresh = useRef<string | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; }; }, []);

  const refresh = useCallback(async () => {
    if (!enabled || !api?.getStaffDashboard) return;
    if (running.current === scope) { pendingRefresh.current = scope; return; }
    const version = ++generation.current;
    running.current = scope; setLoadingKey(scope);
    const isCurrent = () => alive.current && generation.current === version && currentScope.current === scope;
    try {
      const cap = await api.getCapabilities();
      if (!isCurrent()) return;
      if (cap.pickupLifecycleReady !== true || cap.pickupLifecycleVersion !== 1) {
        setRecord({ key: scope, data: null, ready: false, error: null }); return;
      }
      const data = await api.getStaffDashboard();
      if (isCurrent()) setRecord({ key: scope, data, ready: true, error: null });
    } catch (cause) {
      if (!isCurrent()) return;
      if (isCommerceAccessError(cause)) {
        pendingRefresh.current = null; setRecord(null); callback.current?.(cause);
      } else {
        setRecord(previous => ({ key: scope, data: previous?.key === scope ? previous.data : null,
          ready: previous?.key === scope ? previous.ready : false,
          error: '取り置きの最新件数を確認できませんでした。もう一度更新してください。' }));
      }
    } finally {
      if (running.current === scope) running.current = null;
      if (isCurrent()) {
        setLoadingKey(null);
        if (pendingRefresh.current === scope) { pendingRefresh.current = null; void refresh(); }
      } else if (pendingRefresh.current === scope) pendingRefresh.current = null;
    }
  }, [api, scope, enabled]);

  useEffect(() => { void refresh(); }, [refresh, refreshKey]);
  useEffect(() => {
    if (!enabled) return;
    let active = AppState.currentState === 'active';
    const subscription = AppState.addEventListener('change', next => {
      active = next === 'active'; if (active) void refresh();
    });
    const timer = setInterval(() => { if (active) void refresh(); }, 30_000);
    return () => { subscription.remove(); clearInterval(timer); };
  }, [refresh, enabled]);
  const current = record?.key === scope ? record : null;
  return { dashboard: current?.data ?? null, ready: current?.ready ?? false, error: current?.error ?? null,
    loading: loadingKey === scope, refresh };
}
