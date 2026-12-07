/** Isolated browser fixture. Never imported by the application. No real accounts or services. */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { CommerceApi, CommerceCapabilities, PickupOffer, PickupReservation, RequestPickupReservation } from '../../shared/commerce';
import { CommerceCustomerScreen } from '../../src/production/CommerceCustomerScreen';
import { CommerceStaffPanel } from '../../src/production/CommerceStaffPanel';

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const calls: { name: string; input?: unknown }[] = [];
const opened: string[] = [];
let actor = 'customer-a';
let staffAllowed = true;
let checkoutUrl = 'https://checkout.example.test/session/fixture';
let delayNextRead = false;
let pendingRead: (() => void) | null = null;
let nextId = 1;
let checkoutFailure: 422 | 503 | null = null;
const cap: CommerceCapabilities = { schemaReady: true, reservationsEnabled: true, paymentsReady: true, pushEnabled: true, paymentMethods: ['paypay', 'card'], unavailableReason: null };
let offers: PickupOffer[] = [{ id: 'offer-a', name: 'いちご大福', description: '季節のお菓子です。', priceYen: 300, published: true, version: 3, updatedAt: new Date().toISOString() }];
const seed = (id: string, owner: string): PickupReservation & { owner: string } => ({
  id, owner, offerId: 'offer-a', productName: 'いちご大福', unitPriceYen: 300, quantity: 2, totalAmountYen: 600,
  desiredPickupAt: new Date(Date.now() + 120 * 60_000).toISOString(), note: `${owner}だけの連絡`, status: 'requested', version: 1,
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), paymentExpiresAt: null, paidAt: null,
  customer: { nickname: owner === 'customer-a' ? '会員A' : '会員B', number: owner === 'customer-a' ? '000001' : '000002' },
});
let rows = new URLSearchParams(location.search).get('seed') === 'none' ? [] : [seed('order-a', 'customer-a'), seed('order-b', 'customer-b')];
const staffCheck = () => { if (!staffAllowed) throw Object.assign(new Error('スタッフ権限がありません。'), { status: 403, code: 'FORBIDDEN' }); };
const find = (id: string) => { const row = rows.find((item) => item.id === id); if (!row) throw new Error('予約がありません'); return row; };
const api: CommerceApi = {
  getCapabilities: async () => clone(cap),
  listOffers: async () => clone(offers.filter((offer) => offer.published)),
  listMyReservations: async () => {
    const value = clone(rows.filter((row) => row.owner === actor));
    if (delayNextRead) { delayNextRead = false; return new Promise((resolve) => { pendingRead = () => { pendingRead = null; resolve(value); }; }); }
    return value;
  },
  requestReservation: async (input: RequestPickupReservation) => {
    calls.push({ name: 'request', input: clone(input) });
    if (!cap.reservationsEnabled || !cap.paymentsReady) throw new Error('準備中です');
    const offer = offers.find((item) => item.id === input.offerId)!;
    if (offer.version !== input.expectedOfferVersion) throw new Error('商品を更新してください');
    const row = { ...seed(`order-new-${nextId++}`, actor), unitPriceYen: offer.priceYen, quantity: input.quantity, totalAmountYen: input.quantity * offer.priceYen, desiredPickupAt: input.desiredPickupAt, note: input.note };
    rows.push(row); return clone(row);
  },
  checkout: async (id, method) => { calls.push({ name: 'checkout', input: { id, method } }); if (find(id).status !== 'awaiting_payment') throw new Error('まだ支払えません'); if (checkoutFailure) { const status = checkoutFailure; checkoutFailure = null; throw Object.assign(new Error('決済の受付を確認できませんでした。'), { status }); } return { id: 'checkout-fixture', url: checkoutUrl, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() }; },
  listStaffOffers: async () => { staffCheck(); return clone(offers); },
  saveOffer: async (input) => { staffCheck(); calls.push({ name: 'saveOffer', input: clone(input) }); const next = { ...input, id: input.id ?? `offer-${nextId++}`, version: (input.expectedVersion ?? 0) + 1, updatedAt: new Date().toISOString() }; offers = [next, ...offers.filter((item) => item.id !== next.id)]; return clone(next); },
  listStaffReservations: async () => { staffCheck(); return clone(rows); },
  decideReservation: async (id, input) => { staffCheck(); calls.push({ name: 'decision', input: { id, ...clone(input) } }); const row = find(id); if (row.status !== 'requested' || row.version !== input.expectedVersion) throw new Error('状態が変わりました'); row.version++; row.status = input.decision === 'approve' ? 'awaiting_payment' : 'rejected'; row.paymentExpiresAt = row.status === 'awaiting_payment' ? new Date(Date.now() + 30 * 60_000).toISOString() : null; return clone(row); },
  collectReservation: async (id, expectedVersion) => { staffCheck(); calls.push({ name: 'collect', input: { id, expectedVersion } }); const row = find(id); if (row.status !== 'paid' || row.version !== expectedVersion) throw new Error('決済を確認してください'); row.status = 'collected'; row.version++; return clone(row); },
  registerPushDevice: async () => ({ registered: true }),
  unregisterPushDevice: async () => ({ removed: true }),
  announceTimeSale: async (input) => { staffCheck(); calls.push({ name: 'announce', input: clone(input) }); return { id: 'sale-fixture', queued: true, recipients: 3 }; },
};

const controls = {
  state: () => ({ calls: clone(calls), opened: [...opened], pendingRead: Boolean(pendingRead) }),
  approve: (id: string) => { const row = find(id); row.status = 'awaiting_payment'; row.version++; row.paymentExpiresAt = new Date(Date.now() + 30 * 60_000).toISOString(); },
  paid: (id: string) => { const row = find(id); row.status = 'paid'; row.version++; row.paidAt = new Date().toISOString(); },
  disable: () => { cap.reservationsEnabled = false; cap.paymentsReady = false; cap.pushEnabled = false; cap.unavailableReason = '決済・通知は準備中です。'; },
  revokeStaff: () => { staffAllowed = false; },
  unsafeCheckout: () => { checkoutUrl = 'https://user:password@checkout.example.test/session'; },
  failCheckout: (status: 422 | 503) => { checkoutFailure = status; },
  changePrice: () => { offers[0].priceYen = 400; offers[0].version++; },
  delayRead: () => { delayNextRead = true; },
  resolveRead: () => { pendingRead?.(); },
};
(globalThis as unknown as { commerceFixture: typeof controls }).commerceFixture = controls;

function Fixture() {
  const [account, setAccount] = useState(actor);
  const [lost, setLost] = useState(0);
  const staff = new URLSearchParams(location.search).get('view') === 'staff';
  return <div style={{ maxWidth: 700, margin: '0 auto', padding: 16 }}>
    <button data-testid="switch-account" onClick={() => { actor = 'customer-b'; setAccount(actor); }}>テスト会員切替</button>
    <output data-testid="permission-lost">{lost}</output>
    {staff ? <CommerceStaffPanel api={api} accountKey={account} initiallyOpen onPermissionLost={() => setLost((value) => value + 1)} />
      : <CommerceCustomerScreen api={api} accountKey={account} canReserve openCheckout={async (url) => { opened.push(url); }} />}
  </div>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
