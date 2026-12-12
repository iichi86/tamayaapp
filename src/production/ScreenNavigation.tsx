import React, { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ScrollView, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import { createScreenBackRegistry, type ScreenBackAction } from './screenBackRegistry';

export type { ScreenBackAction } from './screenBackRegistry';

export interface ScreenNavigationController {
  scope: string;
  back: ScreenBackAction | null;
  registerBack(scope: string, action: ScreenBackAction): () => void;
}

interface ScreenNavigationContextValue extends ScreenNavigationController { active: boolean }
const NavigationContext = createContext<ScreenNavigationContextValue | null>(null);

/** The parent renders controller.back in its fixed, non-scrolling header. */
export function useScreenNavigation(scope: string): ScreenNavigationController {
  const [registry] = useState(createScreenBackRegistry);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
  useLayoutEffect(() => { registry.prune(scope); }, [registry, scope]);
  return { scope, back: registry.select(scope, () => currentScope.current), registerBack: registry.register };
}

export function ScreenNavigationProvider({ controller, active = true, children }: {
  controller: ScreenNavigationController; active?: boolean; children: ReactNode;
}) {
  const value = useMemo(() => ({ ...controller, active }), [controller.scope, controller.back, controller.registerBack, active]);
  return <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>;
}

/** A kept-mounted but hidden tab cannot own the visible screen's back button. */
export function ScreenNavigationBoundary({ active, children }: { active: boolean; children: ReactNode }) {
  const parent = useContext(NavigationContext);
  const value = useMemo(() => parent ? { ...parent, active: parent.active && active } : null, [parent, active]);
  return <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>;
}

export interface ScreenBackOptions extends ScreenBackAction { active?: boolean }

/** Latest callbacks are held by reference; typing does not re-register a route. */
export function useScreenBack(options: ScreenBackOptions): boolean {
  const context = useContext(NavigationContext);
  const latest = useRef(options);
  latest.current = options;
  const active = options.active !== false;
  useLayoutEffect(() => {
    if (!context?.active || !active) return;
    return context.registerBack(context.scope, {
      label: options.label,
      disabled: options.disabled,
      priority: options.priority,
      onBack: () => {
        const current = latest.current;
        if (current.active !== false && !current.disabled) current.onBack();
      },
    });
  }, [context?.registerBack, context?.scope, context?.active, active, options.disabled, options.label, options.priority]);
  return context !== null;
}

export interface ScreenScrollController { capture(): number; restore(y: number): void }
const ScrollContext = createContext<ScreenScrollController | null>(null);

export function ScreenScrollProvider({ controller, children }: { controller: ScreenScrollController; children: ReactNode }) {
  return <ScrollContext.Provider value={controller}>{children}</ScrollContext.Provider>;
}

export function useScreenScroll(): ScreenScrollController | null { return useContext(ScrollContext); }

/** Preserve only a numeric position. Forms and member data stay with their screen. */
export function useRestorableScrollView(scopeKey = '') {
  const ref = useRef<React.ComponentRef<typeof ScrollView> | null>(null);
  const offset = useRef(0);
  const pending = useRef<number | null>(null);
  const frame = useRef<ReturnType<typeof requestAnimationFrame> | null>(null);
  const settleFrame = useRef<ReturnType<typeof requestAnimationFrame> | null>(null);
  const mounted = useRef(true);
  const cancel = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    if (settleFrame.current !== null) cancelAnimationFrame(settleFrame.current);
    frame.current = null; settleFrame.current = null;
  }, []);
  const schedule = useCallback(() => {
    cancel();
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      if (!mounted.current || pending.current === null) return;
      const y = pending.current;
      ref.current?.scrollTo({ y, animated: false });
      // A route's new height may reach native layout one frame later. Retry
      // once after that layout, then discard the pending intent so a later
      // message/refresh cannot unexpectedly jump the user back.
      settleFrame.current = requestAnimationFrame(() => {
        settleFrame.current = null;
        if (!mounted.current || pending.current !== y) return;
        ref.current?.scrollTo({ y, animated: false });
        pending.current = null;
      });
    });
  }, [cancel]);
  const restore = useCallback((y: number) => {
    if (!mounted.current || !Number.isFinite(y)) return;
    pending.current = Math.max(0, y);
    schedule();
  }, [schedule]);
  const capture = useCallback(() => offset.current, []);
  const controller = useMemo(() => ({ capture, restore }), [capture, restore]);
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = event.nativeEvent.contentOffset.y;
    if (Number.isFinite(y)) offset.current = Math.max(0, y);
  }, []);
  const onContentSizeChange = useCallback(() => { if (pending.current !== null) schedule(); }, [schedule]);
  useLayoutEffect(() => {
    mounted.current = true;
    cancel(); pending.current = null; offset.current = 0;
    return () => { mounted.current = false; cancel(); pending.current = null; };
  }, [scopeKey, cancel]);
  return { ref, controller, onScroll, onContentSizeChange };
}
