export interface ScreenBackAction {
  onBack(): void;
  disabled?: boolean;
  label?: string;
  priority?: number;
}

interface BackEntry extends ScreenBackAction {
  id: symbol;
  scope: string;
  order: number;
}

/** Ephemeral UI handlers only. Nothing is persisted or sent to the server. */
export function createScreenBackRegistry() {
  let entries: readonly BackEntry[] = [];
  let order = 0;
  const listeners = new Set<() => void>();
  const publish = (next: readonly BackEntry[]) => {
    entries = next;
    listeners.forEach(listener => listener());
  };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => entries,
    register(scope: string, action: ScreenBackAction) {
      const entry: BackEntry = { ...action, scope, id: Symbol('screen-back'), order: ++order };
      publish([...entries, entry]);
      return () => {
        if (entries.some(value => value.id === entry.id)) publish(entries.filter(value => value.id !== entry.id));
      };
    },
    prune(scope: string) {
      const current = entries.filter(entry => entry.scope === scope);
      if (current.length !== entries.length) publish(current);
    },
    select(scope: string, currentScope: () => string): ScreenBackAction | null {
      const entry = entries.filter(value => value.scope === scope).sort((a, b) =>
        (b.priority ?? 0) - (a.priority ?? 0) || b.order - a.order)[0];
      if (!entry) return null;
      return {
        label: entry.label,
        priority: entry.priority,
        disabled: Boolean(entry.disabled),
        onBack: () => {
          // A previous render's header can never call a handler after a tab,
          // account, role or registration has changed.
          if (currentScope() !== scope || !entries.some(value => value.id === entry.id) || entry.disabled) return;
          entry.onBack();
        },
      };
    },
  };
}
