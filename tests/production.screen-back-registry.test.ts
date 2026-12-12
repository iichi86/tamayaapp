import { describe, expect, it, vi } from 'vitest';
import { createScreenBackRegistry } from '../src/production/screenBackRegistry';

describe('screen back registration', () => {
  it('backs out of the deepest active layer before its parent', () => {
    const registry = createScreenBackRegistry();
    const parent = vi.fn(); const detail = vi.fn(); const chat = vi.fn();
    registry.register('member-a:menu', { onBack: parent, priority: 10 });
    registry.register('member-a:menu', { onBack: detail, priority: 30 });
    const closeChat = registry.register('member-a:menu', { onBack: chat, priority: 80 });
    registry.select('member-a:menu', () => 'member-a:menu')!.onBack();
    expect(chat).toHaveBeenCalledTimes(1); expect(detail).not.toHaveBeenCalled();
    closeChat();
    registry.select('member-a:menu', () => 'member-a:menu')!.onBack();
    expect(detail).toHaveBeenCalledTimes(1); expect(parent).not.toHaveBeenCalled();
  });

  it('keeps a busy top layer selected instead of escaping through a parent', () => {
    const registry = createScreenBackRegistry();
    const parent = vi.fn(); const submitting = vi.fn();
    registry.register('member-a:menu', { onBack: parent, priority: 10 });
    registry.register('member-a:menu', { onBack: submitting, priority: 30, disabled: true });
    const back = registry.select('member-a:menu', () => 'member-a:menu')!;
    expect(back.disabled).toBe(true);
    back.onBack();
    expect(parent).not.toHaveBeenCalled(); expect(submitting).not.toHaveBeenCalled();
  });

  it('does not expose another account or tab, even before the old cleanup runs', () => {
    const registry = createScreenBackRegistry(); const previousMember = vi.fn();
    let scope = 'member-a:menu';
    registry.register(scope, { onBack: previousMember });
    const oldHeader = registry.select(scope, () => scope)!;
    scope = 'member-b:menu';
    expect(registry.select(scope, () => scope)).toBeNull();
    oldHeader.onBack();
    scope = 'member-a:rewards';
    oldHeader.onBack();
    expect(previousMember).not.toHaveBeenCalled();
  });

  it('an unmounted handler cannot be invoked by a retained previous header', () => {
    const registry = createScreenBackRegistry(); const old = vi.fn();
    const release = registry.register('scope', { onBack: old });
    const back = registry.select('scope', () => 'scope')!;
    release(); back.onBack();
    expect(old).not.toHaveBeenCalled(); expect(registry.select('scope', () => 'scope')).toBeNull();
  });

  it('an old cleanup is idempotent and cannot remove its replacement', () => {
    const registry = createScreenBackRegistry(); const replacement = vi.fn();
    const release = registry.register('scope', { onBack: vi.fn() });
    release();
    registry.register('scope', { onBack: replacement });
    release();
    registry.select('scope', () => 'scope')!.onBack();
    expect(replacement).toHaveBeenCalledTimes(1);
  });

  it('uses the latest registered peer while preserving the higher layer priority', () => {
    const registry = createScreenBackRegistry(); const recent = vi.fn(); const deep = vi.fn();
    registry.register('scope', { onBack: vi.fn(), priority: 5 });
    registry.register('scope', { onBack: deep, priority: 50 });
    registry.register('scope', { onBack: recent, priority: 5 });
    registry.select('scope', () => 'scope')!.onBack();
    expect(deep).toHaveBeenCalledTimes(1); expect(recent).not.toHaveBeenCalled();
  });

  it('drops previous-scope callbacks while preserving current registrations and stable snapshots', () => {
    const registry = createScreenBackRegistry(); const updates = vi.fn();
    const unsubscribe = registry.subscribe(updates);
    const first = registry.getSnapshot();
    expect(registry.getSnapshot()).toBe(first);
    registry.register('old', { onBack: vi.fn() });
    const current = vi.fn(); registry.register('current', { onBack: current });
    registry.prune('current');
    expect(registry.select('old', () => 'old')).toBeNull();
    registry.select('current', () => 'current')!.onBack();
    expect(current).toHaveBeenCalledTimes(1);
    const before = updates.mock.calls.length;
    registry.prune('current'); expect(updates).toHaveBeenCalledTimes(before);
    unsubscribe(); registry.register('current', { onBack: vi.fn() });
    expect(updates).toHaveBeenCalledTimes(before);
  });
});
