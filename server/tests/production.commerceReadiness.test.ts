import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { PostgresCommerceDatabase } from '../src/production/commerceDatabase.js';

describe('commerce background work before migration 005', () => {
  it('does not touch missing commerce tables or open transactions when schema is not ready', async () => {
    const query = vi.fn(async (_sql: string) => ({ rows: [{ ready: false }] }));
    const connect = vi.fn(async () => { throw new Error('Must not connect for commerce work'); });
    const db = new PostgresCommerceDatabase({ query, connect } as unknown as Pool);
    expect(await db.claimPushJobs(100, 30)).toEqual([]);
    expect(await db.expirePendingReservations()).toBe(0);
    expect(await db.purgeOldReservationContacts()).toBe(0);
    expect(await db.purgeExpiredReservationMessages()).toBe(0);
    expect(connect).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(4);
    expect(query.mock.calls.every(call => String(call[0]).includes('to_regclass'))).toBe(true);
  });
});
