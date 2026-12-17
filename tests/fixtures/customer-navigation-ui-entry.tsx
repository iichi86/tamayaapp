/** Disposable navigation-only fixture: fake accounts, transport and contacts. */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ScrollView, Text, View } from 'react-native';
import type { CommerceApi, PickupChatMessage, PickupOffer, PickupReservation } from '../../shared/commerce';
import { CommerceCustomerScreen } from '../../src/production/CommerceCustomerScreen';
import { BackButton } from '../../src/components/BackButton';
import { ScreenNavigationBoundary, ScreenNavigationProvider, ScreenScrollProvider, useRestorableScrollView, useScreenNavigation } from '../../src/production/ScreenNavigation';

const clone = <T,>(value: T): T => structuredClone(value);
const calls: string[] = [];
let parentBusy = false;
const busyEvents: boolean[] = [];
let actor = 'nav-a';
let offerVersion = 1;
let delayOffers = false;
let delayReservations = false;
let delaySend = false;
let failSend = false;
let offerRelease: (() => void) | null = null;
let reservationRelease: (() => void) | null = null;
let sendRelease: (() => void) | null = null;
const offers = (): PickupOffer[] => Array.from({ length: 18 }, (_, index) => ({
  id: `nav-offer-${index}`, name: `確認用のお菓子${index + 1}`, description: '画面の移動だけを確認する架空のお菓子です。',
  priceYen: 300, published: true, version: offerVersion, updatedAt: new Date().toISOString(),
}));
const row = (account: string): PickupReservation => ({
  id: `reservation-${account}`, offerId: 'nav-offer-0', productName: '確認用のお菓子1', quantity: 1, unitPriceYen: 300, totalAmountYen: 300,
  desiredPickupAt: new Date(Date.now() + 86_400_000).toISOString(), customerName: account === 'nav-a' ? '確認者A' : '確認者B',
  customerPhone: account === 'nav-a' ? '09011112222' : '09033334444', note: '', status: 'approved', version: 1,
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), customer: null,
});
const messages = new Map<string, PickupChatMessage[]>();
const unused = async (): Promise<never> => { throw new Error('This fixture never performs this operation.'); };
const api: CommerceApi = {
  getCapabilities: async () => { calls.push('capabilities'); return { schemaReady: true, reservationsEnabled: true, paymentMode: 'in_store', pushEnabled: false,
    chatEnabled: true, unavailableReason: null, pickupLifecycleReady: true, pickupLifecycleVersion: 1, pickupPolicyVersion: '2026-12-10-1' }; },
  listOffers: async () => {
    calls.push('offers');
    if (delayOffers) { delayOffers = false; await new Promise<void>(resolve => { offerRelease = resolve; }); }
    return clone(offers());
  },
  listMyReservations: async () => {
    const account = actor; calls.push(`reservations:${account}`);
    if (delayReservations) { delayReservations = false; await new Promise<void>(resolve => { reservationRelease = resolve; }); }
    const first = row(account);
    return query.has('two') ? [first, { ...first, id: `other-${first.id}`, productName: '別の確認用のお菓子' }] : [first];
  },
  requestReservation: async () => { calls.push('reserve'); throw new Error('Back navigation must never reserve a product.'); },
  listReservationMessages: async id => { calls.push(`chat:${id}`); return { messages: clone(messages.get(id) ?? []), nextCursor: null, canSend: true }; },
  sendReservationMessage: async (id, text) => {
    calls.push(`send:${id}`);
    if (delaySend) { delaySend = false; await new Promise<void>(resolve => { sendRelease = resolve; }); }
    if (failSend) { failSend = false; throw new Error('確認用の送信失敗です。下書きは残ります。'); }
    const value: PickupChatMessage = { id: `message-${calls.length}`, reservationId: id, sequence: (messages.get(id)?.length ?? 0) + 1,
      senderRole: 'customer', text, createdAt: new Date().toISOString() };
    messages.set(id, [...(messages.get(id) ?? []), value]); return clone(value);
  },
  listStaffOffers: async () => [], saveOffer: unused, listStaffReservations: async () => [], decideReservation: unused, collectReservation: unused,
  registerPushDevice: async () => ({ registered: true }), unregisterPushDevice: async () => ({ removed: true }),
  announceTimeSale: unused, queuePushTest: unused, getPushTest: unused,
};
const query = new URLSearchParams(location.search);
let changeActive = (_value: boolean) => {};
let changeAccount = () => {};
let requestChat = (_other = false) => {};
let resetRoot = () => {};
let refresh = () => {};
let state = () => ({ calls: clone(calls), busy: parentBusy, busyEvents: clone(busyEvents), actor, active: !query.has('hidden'), handled: 0, offset: 0, target: null as string | null });

function Fixture() {
  const [account, setAccount] = useState(actor);
  const [active, setActive] = useState(!query.has('hidden'));
  const [refreshKey, setRefreshKey] = useState(0);
  const [target, setTarget] = useState<string | null>(null);
  const [handled, setHandled] = useState(0);
  const [resetToRootKey, setResetToRootKey] = useState(0);
  const navigation = useScreenNavigation(`${account}:${active ? 'menu' : 'other'}`);
  const scroll = useRestorableScrollView(account);
  changeActive = value => setActive(value);
  changeAccount = () => { actor = actor === 'nav-a' ? 'nav-b' : 'nav-a'; setTarget(null); setAccount(actor); };
  requestChat = (other = false) => { setTarget(`${other ? 'other-' : ''}reservation-${actor}`); setRefreshKey(key => key + 1); };
  resetRoot = () => setResetToRootKey(key => key + 1);
  refresh = () => setRefreshKey(key => key + 1);
  state = () => ({ calls: clone(calls), busy: parentBusy, busyEvents: clone(busyEvents), actor, active, handled, offset: scroll.controller.capture(), target });
  return <ScreenNavigationProvider controller={navigation}><ScreenScrollProvider controller={scroll.controller}>
    <View style={{ height: '100%', maxWidth: 390, width: '100%', alignSelf: 'center' }}>
      <View style={{ minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, backgroundColor: '#fff', borderBottomWidth: 1 }}>
        {navigation.back && <BackButton onPress={navigation.back.onBack} disabled={navigation.back.disabled} testID="fixture-back" />}
        <Text>画面の戻り方の確認</Text>
      </View>
      <ScrollView ref={scroll.ref} style={{ flex: 1 }} onScroll={scroll.onScroll} scrollEventThrottle={16} onContentSizeChange={scroll.onContentSizeChange}>
        <ScreenNavigationBoundary active={active}><View style={[{ padding: 16 }, !active && { display: 'none' }]}>
          <CommerceCustomerScreen api={api} accountKey={account} canReserve active={active} refreshKey={refreshKey}
            resetToRootKey={resetToRootKey}
            onBusyChange={value => { parentBusy = value; busyEvents.push(value); }}
            requestedChatReservationId={target} onRequestedChatHandled={() => { setHandled(count => count + 1); setTarget(null); }} />
        </View></ScreenNavigationBoundary>
        {!active && <Text>別のタブの表示</Text>}
      </ScrollView>
    </View>
  </ScreenScrollProvider></ScreenNavigationProvider>;
}
const controls = {
  state: () => state(), active: (value: boolean) => changeActive(value), switchAccount: () => changeAccount(), requestChat: (other = false) => requestChat(other), resetRoot: () => resetRoot(), refresh: () => refresh(),
  delayOfferRead: () => { delayOffers = true; }, releaseOffers: () => { offerVersion++; const release = offerRelease; offerRelease = null; release?.(); },
  delayReservationRead: () => { delayReservations = true; }, releaseReservations: () => { const release = reservationRelease; reservationRelease = null; release?.(); },
  delayMessageSend: () => { delaySend = true; }, releaseSend: () => { const release = sendRelease; sendRelease = null; release?.(); },
  failSend: () => { failSend = true; const release = sendRelease; sendRelease = null; release?.(); },
  pending: () => ({ offers: offerRelease !== null, reservations: reservationRelease !== null, send: sendRelease !== null }),
};
declare global { interface Window { customerNavigationFixture: typeof controls } }
window.customerNavigationFixture = controls;
createRoot(document.getElementById('root')!).render(<Fixture />);
