import { describe, expect, it } from 'vitest';
import { StaffScanReplayGuard } from '../src/production/staffScanReplayGuard';

describe('continuous staff reader replay guard', () => {
  it('drops repeated and different input until a slow operation finishes, then accepts the next customer immediately', () => {
    let now = 0;
    const guard = new StaffScanReplayGuard(() => now);
    expect(guard.begin('customer-a')).toBe(true);
    now = 20_000;
    expect(guard.begin('customer-a')).toBe(false);
    expect(guard.begin('customer-b')).toBe(false);
    guard.finish('customer-a');
    expect(guard.begin('customer-a')).toBe(false);
    expect(guard.begin('customer-b')).toBe(true);
    guard.finish('customer-b');
    expect(guard.begin('customer-a')).toBe(false);
    now = 23_000;
    expect(guard.begin('customer-a')).toBe(true);
  });

  it('retains a separate replay window for the previous customer after another customer is read', () => {
    let now = 0;
    const guard = new StaffScanReplayGuard(() => now);
    guard.begin('a'); guard.finish('a');
    now = 1_000;
    guard.begin('b'); guard.finish('b');
    expect(guard.begin('a')).toBe(false);
    now = 3_000;
    expect(guard.begin('a')).toBe(true);
    guard.finish('a');
    expect(guard.begin('b')).toBe(false);
    now = 6_000;
    expect(guard.begin('a')).toBe(true);
  });

  it('ignores late settlements from an obsolete operation and discards all local frames when the screen leaves', () => {
    const guard = new StaffScanReplayGuard();
    guard.begin('a');
    guard.finish('b');
    expect(guard.begin('b')).toBe(false);
    guard.clear();
    expect(guard.begin('b')).toBe(true);
    guard.finish('a');
    expect(guard.begin('c')).toBe(false);
    guard.finish('b');
    expect(guard.begin('c')).toBe(true);
  });
});
