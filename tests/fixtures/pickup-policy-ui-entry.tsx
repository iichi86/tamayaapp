/** Offline customer pickup-policy fixture. Invented contacts; no auth, DB, or push calls. */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { View } from 'react-native';
import type { CommerceApi, CommerceCapabilities, PickupOffer, PickupReservation, RequestPickupReservation } from '../../shared/commerce';
import { CommerceCustomerScreen } from '../../src/production/CommerceCustomerScreen';

const query = new URLSearchParams(location.search);
const clone = <T,>(input: T): T => JSON.parse(JSON.stringify(input));
const offer: PickupOffer = { id: 'offer-policy', name: 'いちご大福', description: '試験用の商品です。', priceYen: 300, published: true, version: 1, updatedAt: '2026-12-10T00:00:00Z' };
let policyVersion = '2026-12-10-1';
let account = 'policy-member-a';
let failRequest = false;
let replayCancelled = false;
const calls: RequestPickupReservation[] = [];
const reservations = new Map<string, PickupReservation[]>();
const booking = (input: RequestPickupReservation): PickupReservation => ({
  id: 'policy-reservation-' + calls.length, offerId: input.offerId, productName: offer.name,
  unitPriceYen: 300, quantity: input.quantity, totalAmountYen: input.quantity * 300,
  desiredPickupAt: input.desiredPickupAt, note: input.note, customerName: input.customerName, customerPhone: input.customerPhone,
  status: 'requested', version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), customer: null,
  ...(input.acceptedPickupPolicyVersion ? { lifecycle: { policyVersion: input.acceptedPickupPolicyVersion,
    autoCancelAt: new Date(Date.parse(input.desiredPickupAt) + 30 * 60_000).toISOString(), autoCancelPaused: false, autoCancelPausedAt: null, autoCancelledAt: null } } : {}),
});
function capabilities(): CommerceCapabilities {
  return { schemaReady: true, reservationsEnabled: true, paymentMode: 'in_store', pushEnabled: true, chatEnabled: true, unavailableReason: null,
    ...(query.has('legacy') ? {} : { pickupLifecycleReady: true, pickupLifecycleVersion: query.has('future') ? 2 : 1,
      ...(query.has('missingPolicy') ? {} : { pickupPolicyVersion: policyVersion }) }),
  };
}
const api: CommerceApi = {
  getCapabilities: async () => clone(capabilities()), listOffers: async () => [clone(offer)],
  listMyReservations: async () => clone(reservations.get(account) ?? []),
  requestReservation: async input => {
    calls.push(clone(input));
    if (failRequest) { failRequest = false; throw new Error('通信を確認できませんでした。同じ内容で再試行できます。'); }
    const row = booking(input);
    if (replayCancelled) {
      replayCancelled = false; row.status = 'cancelled';
      if (row.lifecycle) row.lifecycle.autoCancelledAt = new Date().toISOString();
    }
    reservations.set(account, [...(reservations.get(account) ?? []), row]); return clone(row);
  },
  listStaffOffers: async () => [], saveOffer: async () => { throw new Error('unused'); }, listStaffReservations: async () => [],
  decideReservation: async () => { throw new Error('unused'); }, collectReservation: async () => { throw new Error('unused'); },
  listReservationMessages: async () => ({ messages: [], nextCursor: null, canSend: true }),
  sendReservationMessage: async () => { throw new Error('unused'); },
  registerPushDevice: async () => ({ registered: true }), unregisterPushDevice: async () => ({ removed: true }),
  announceTimeSale: async () => ({ id: 'unused', queued: false, recipients: 0 }),
  queuePushTest: async () => { throw new Error('unused'); }, getPushTest: async () => { throw new Error('unused'); },
};
let refresh = () => {};
let switchAccount = () => {};
function Fixture() {
  const [key, setKey] = useState(account);
  const [revision, setRevision] = useState(0);
  refresh = () => setRevision(value => value + 1);
  switchAccount = () => { account = account === 'policy-member-a' ? 'policy-member-b' : 'policy-member-a'; setKey(account); };
  return <View style={{ maxWidth: 480, width: '100%', alignSelf: 'center', padding: 16 }}>
    <CommerceCustomerScreen api={api} accountKey={key} canReserve refreshKey={revision} />
  </View>;
}
const fixture = {
  state: () => ({ calls: clone(calls), account }),
  changePolicy: () => { policyVersion = '2026-12-11-1'; refresh(); },
  switchAccount: () => switchAccount(),
  failNextRequest: () => { failRequest = true; },
  replayNextRequestAsCancelled: () => { replayCancelled = true; },
  seedLifecycle: (state: 'paused' | 'cancelled' | 'legacy') => {
    const now = new Date();
    const row = booking({ offerId: offer.id, expectedOfferVersion: 1, quantity: 2,
      desiredPickupAt: new Date(now.getTime() + 60 * 60_000).toISOString(), note: '', customerName: '試験用のお客様', customerPhone: '09012345678',
      ...(state === 'legacy' ? {} : { acceptedPickupPolicyVersion: policyVersion }) });
    row.status = state === 'cancelled' ? 'cancelled' : 'approved';
    if (row.lifecycle) {
      row.lifecycle.autoCancelPaused = state === 'paused';
      row.lifecycle.autoCancelPausedAt = state === 'paused' ? now.toISOString() : null;
      row.lifecycle.autoCancelledAt = state === 'cancelled' ? now.toISOString() : null;
    }
    reservations.set(account, [row]); refresh();
  },
};
declare global { interface Window { pickupPolicyFixture: typeof fixture } }
window.pickupPolicyFixture = fixture;
createRoot(document.getElementById('root')!).render(<Fixture />);
