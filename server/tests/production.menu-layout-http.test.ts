import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoreInfo } from '../../shared/contracts.js';
import type { MenuLayout, SaveMenuLayout } from '../../shared/menuLayout.js';
import { createProductionApp } from '../src/production/app.js';
import type { CommerceRuntimeOptions } from '../src/production/commerceRoutes.js';
import type { ProductionDatabasePort, ProductionIdentity, ProductionMutation, ProductionVerifier } from '../src/production/types.js';
import { DomainError } from '../src/types.js';

// Isolated HTTP contract checks. The fake repository has distinct public and
// staff projections; disposable PostgreSQL tests cover persistence and replay.
const actor: ProductionIdentity = { uid: 'menu-fixture-staff', projectId: 'menu-fixture-project', emailVerified: true, authTime: 1_800_000_000 };
const offerId = '11111111-1111-4111-8111-111111111111';
const draftOfferId = '22222222-2222-4222-8222-222222222222';
const sectionId = '33333333-3333-4333-8333-333333333333';
const base = '/v1/stores/tamaya/commerce';
const publicPath = base + '/menu-layout';
const staffPath = base + '/staff/menu-layout';
const headers = { authorization: 'Bearer menu-fixture-token', 'idempotency-key': 'menu-fixture-operation-001' };
const unavailable: MenuLayout = { ready: false, version: 0, unassignedColumns: 2, sections: [] };
const publicLayout: MenuLayout = { ready: true, version: 3, unassignedColumns: 2, sections: [
  { id: sectionId, title: '季節のお菓子', description: '店頭でお渡しするお菓子です。', columns: 3, offerIds: [offerId] },
] };
const staffLayout: MenuLayout = { ...publicLayout, sections: [{ ...publicLayout.sections[0], offerIds: [offerId, draftOfferId] }] };
const payload: SaveMenuLayout = { expectedVersion: 3, unassignedColumns: 1, sections: [{ ...staffLayout.sections[0], columns: 2 }] };
const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

async function setup(input: { staff?: boolean; runtime?: boolean; legacy?: boolean; menuReady?: boolean; actor?: ProductionIdentity } = {}) {
  const db: ProductionDatabasePort = {
    getStore: vi.fn(async () => ({ id: 'tamaya', name: 'メニュー検証店' } as StoreInfo)),
    amountlessStampReady: vi.fn(async () => true), getMe: vi.fn(async () => ({ member: null, staff: null })),
    getStaff: vi.fn(async () => input.staff === false ? null : { uid: actor.uid, role: 'staff' as const, active: true }),
    register: vi.fn(), updateNickname: vi.fn(), getMember: vi.fn(), listMembers: vi.fn(async () => []),
    grantStamp: vi.fn(), grantVisitStamp: vi.fn(), redeemCoupon: vi.fn(),
    listNotices: vi.fn(async () => []), saveNotice: vi.fn(), deleteNotice: vi.fn(), stats: vi.fn(),
    listStaff: vi.fn(async () => []), setStaff: vi.fn(), audit: vi.fn(async () => []), requestDeletion: vi.fn(),
    pendingDeletions: vi.fn(async () => []), deletionStatus: vi.fn(async () => 'completed' as const), completeDeletion: vi.fn(), close: vi.fn(),
  };
  const menu = {
    menuLayoutSchemaReady: vi.fn(async () => input.menuReady !== false),
    getMenuLayout: vi.fn(async (_store: string, _actor?: ProductionIdentity, staffView = false): Promise<MenuLayout> => staffView ? staffLayout : publicLayout),
    saveMenuLayout: vi.fn(async (_store: string, value: SaveMenuLayout, _mutation: ProductionMutation): Promise<MenuLayout> => ({
      ready: true, version: value.expectedVersion + 1, unassignedColumns: value.unassignedColumns, sections: value.sections,
    })),
  };
  const commerceDb = {
    schemaReady: vi.fn(async () => true), chatSchemaReady: vi.fn(async () => true),
    listOffers: vi.fn(async () => []), saveOffer: vi.fn(), requestReservation: vi.fn(), listReservations: vi.fn(async () => []),
    decideReservation: vi.fn(), collectReservation: vi.fn(), listReservationMessages: vi.fn(), sendReservationMessage: vi.fn(),
    registerPushDevice: vi.fn(), unregisterPushDevice: vi.fn(), announceTimeSale: vi.fn(), queuePushTest: vi.fn(), getPushTest: vi.fn(),
    ...(input.legacy ? {} : menu),
  } satisfies CommerceRuntimeOptions['db'];
  const verifier: ProductionVerifier = { verify: vi.fn(async () => input.actor ?? actor), deleteUser: vi.fn(), verifyStaffUid: vi.fn() };
  const app = await createProductionApp({ db, verifier, storeId: 'tamaya', projectId: actor.projectId,
    qrSecret: 'menu-fixture-qr-secret-at-least-thirty-two-characters', allowedOrigins: [],
    commerce: input.runtime === false ? undefined : { db: commerceDb, reservationsEnabled: true, pushEnabled: false },
  });
  apps.push(app);
  return { app, db, menu, commerceDb, verifier };
}

describe('menu layout HTTP access and rollout contract', () => {
  it('reads only the public projection without requiring or consulting an identity', async () => {
    const { app, menu, verifier } = await setup();
    const response = await app.inject({ url: publicPath });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(publicLayout);
    expect(response.body).not.toContain(draftOfferId);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(verifier.verify).not.toHaveBeenCalled();
    expect(menu.getMenuLayout).toHaveBeenCalledOnce();
    expect(menu.getMenuLayout.mock.calls[0][0]).toBe('tamaya');
    expect(menu.getMenuLayout.mock.calls[0][1]).toBeUndefined();
    expect(menu.getMenuLayout.mock.calls[0][2] ?? false).toBe(false);
  });

  it('uses authenticated staff identity to read the editable projection', async () => {
    const { app, menu } = await setup();
    const response = await app.inject({ url: staffPath, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(staffLayout);
    expect(menu.getMenuLayout).toHaveBeenCalledExactlyOnceWith('tamaya', actor, true);
  });

  it.each(['GET', 'PUT'] as const)('requires authentication and active staff before %s', async method => {
    const { app, menu } = await setup({ staff: false });
    const missing = await app.inject({ method, url: staffPath, ...(method === 'PUT' ? { payload } : {}) });
    expect(missing.statusCode).toBe(401);
    const forbidden = await app.inject({ method, url: staffPath, headers, ...(method === 'PUT' ? { payload } : {}) });
    expect(forbidden.statusCode).toBe(403);
    expect(menu.getMenuLayout).not.toHaveBeenCalled();
    expect(menu.saveMenuLayout).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...actor, projectId: 'another-project' }, 401],
    [{ ...actor, emailVerified: false }, 403],
  ] as const)('rejects an identity outside the configured verified project: %j', async (identity, status) => {
    const { app, menu } = await setup({ actor: identity });
    for (const method of ['GET', 'PUT'] as const) {
      const response = await app.inject({ method, url: staffPath, headers, ...(method === 'PUT' ? { payload } : {}) });
      expect(response.statusCode).toBe(status);
    }
    expect(menu.getMenuLayout).not.toHaveBeenCalled();
    expect(menu.saveMenuLayout).not.toHaveBeenCalled();
  });

  it('does not let a path select another store for public or staff access', async () => {
    const { app, menu } = await setup();
    for (const [method, path] of [['GET', publicPath], ['GET', staffPath], ['PUT', staffPath]] as const) {
      const response = await app.inject({ method, url: path.replace('/stores/tamaya/', '/stores/foreign/'), headers,
        ...(method === 'PUT' ? { payload } : {}) });
      expect(response.statusCode).toBe(404);
    }
    expect(menu.getMenuLayout).not.toHaveBeenCalled();
    expect(menu.saveMenuLayout).not.toHaveBeenCalled();
  });

  it.each([{ runtime: false }, { legacy: true }, { menuReady: false }])('keeps the public calendar-independent menu usable during a staged rollout: %j', async input => {
    const { app, menu } = await setup(input);
    const response = await app.inject({ url: publicPath });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(unavailable);
    expect(menu.getMenuLayout).not.toHaveBeenCalled();
    expect((await app.inject({ url: base + '/capabilities' })).json().menuLayoutReady).toBe(false);
    const health = await app.inject({ url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().features).toMatchObject({ menuLayoutVersion: 1, menuLayoutReady: false });
  });

  it.each([{ runtime: false }, { legacy: true }, { menuReady: false }])('returns a read-only fallback to staff and keeps saves closed before migration 10: %j', async input => {
    const { app, menu } = await setup(input);
    expect((await app.inject({ url: staffPath, headers })).json()).toEqual(unavailable);
    const response = await app.inject({ method: 'PUT', url: staffPath, headers, payload });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('MENU_LAYOUT_NOT_READY');
    expect(menu.saveMenuLayout).not.toHaveBeenCalled();
  });

  it('reports menu readiness independently of payment and push configuration', async () => {
    const { app } = await setup();
    expect((await app.inject({ url: base + '/capabilities' })).json()).toMatchObject({ menuLayoutReady: true, pushEnabled: false, paymentMode: 'in_store' });
    expect((await app.inject({ url: '/health' })).json().features).toMatchObject({ menuLayoutVersion: 1, menuLayoutReady: true });
  });
});

describe('menu layout HTTP validated saves', () => {
  it('passes only the versioned layout and existing authenticated mutation to the repository', async () => {
    const { app, menu } = await setup();
    const response = await app.inject({ method: 'PUT', url: staffPath, headers, payload });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ready: true, version: 4, unassignedColumns: 1, sections: payload.sections });
    expect(menu.saveMenuLayout).toHaveBeenCalledExactlyOnceWith('tamaya', payload, {
      actor, idempotencyKey: headers['idempotency-key'], fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('requires a normal idempotency key before saving', async () => {
    const { app, menu } = await setup();
    for (const key of [undefined, 'bad key', 'short']) {
      const response = await app.inject({ method: 'PUT', url: staffPath,
        headers: { authorization: headers.authorization, ...(key ? { 'idempotency-key': key } : {}) }, payload });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    }
    expect(menu.saveMenuLayout).not.toHaveBeenCalled();
  });

  it.each([
    { ...payload, actorUid: 'forged-staff' },
    { ...payload, storeId: 'foreign' },
    { ...payload, expectedVersion: -1 },
    { ...payload, expectedVersion: 1.5 },
    { ...payload, expectedVersion: '3' },
    { ...payload, unassignedColumns: 4 },
    { ...payload, sections: [{ ...payload.sections[0], columns: 0 }] },
    { ...payload, sections: [{ ...payload.sections[0], id: 'not-a-uuid' }] },
    { ...payload, sections: [{ ...payload.sections[0], title: '' }] },
    { ...payload, sections: [{ ...payload.sections[0], title: '菓'.repeat(81) }] },
    { ...payload, sections: [{ ...payload.sections[0], description: '説'.repeat(301) }] },
    { ...payload, sections: [{ ...payload.sections[0], offerIds: ['not-an-offer-uuid'] }] },
    { ...payload, sections: [{ ...payload.sections[0], published: true }] },
    { unassignedColumns: 2, sections: [] },
    { expectedVersion: 0, sections: [] },
    { expectedVersion: 0, unassignedColumns: 2 },
    { ...payload, sections: Array.from({ length: 101 }, () => payload.sections[0]) },
  ])('rejects forged, oversized or invalid layout input before mutation: %j', async invalid => {
    const { app, menu } = await setup();
    const response = await app.inject({ method: 'PUT', url: staffPath, headers, payload: invalid });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('INVALID_REQUEST');
    expect(menu.saveMenuLayout).not.toHaveBeenCalled();
  });

  it('accepts the full supported number of product placements beyond the global 32KB default', async () => {
    const { app, menu } = await setup();
    const offerIds = Array.from({ length: 1000 }, (_, index) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`);
    const value = { ...payload, sections: [{ ...payload.sections[0], offerIds }] };
    expect(Buffer.byteLength(JSON.stringify(value))).toBeGreaterThan(32 * 1024);
    const response = await app.inject({ method: 'PUT', url: staffPath, headers, payload: value });
    expect(response.statusCode).toBe(200);
    expect(menu.saveMenuLayout).toHaveBeenCalledOnce();
  });

  it('preserves a repository conflict as a recoverable version conflict', async () => {
    const { app, menu } = await setup();
    menu.saveMenuLayout.mockRejectedValueOnce(new DomainError('MENU_LAYOUT_CHANGED', 409, 'メニューの分類が変更されています。'));
    const response = await app.inject({ method: 'PUT', url: staffPath, headers, payload });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatchObject({ code: 'MENU_LAYOUT_CHANGED' });
  });
});
