/** Real staff UI, fake transport only. Never imported by the application. */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import type { ServerMember, ServerNotice, StoreInfo } from '../../shared/contracts';
import type { CommerceApi } from '../../shared/commerce';
import type { ProductionApi } from '../../src/production/ports';
import { ProductionStaffScreen } from '../../src/production/ProductionStaffScreen';
import { BackButton } from '../../src/components/BackButton';
import { ScreenNavigationProvider, useScreenNavigation } from '../../src/production/ScreenNavigation';

const store: StoreInfo = {
  id: 'fixture', name: '試験店', area: '', address: null, phone: null, hours: null, informationSource: null,
  products: [], operator: { name: '試験運営', phone: '', email: null },
  reward: { version: 'fixture', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo',
    benefit: null, minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0, eligibleProducts: [], combinationRule: null, operationsEnabled: true },
  legal: { termsVersion: 'terms-1', privacyVersion: 'privacy-1', termsText: '試験規約', privacyText: '試験方針', supportText: '', privacyUrl: null, supportUrl: null },
};
const query = new URLSearchParams(location.search);
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
let rows: ServerNotice[] = [{ id: 'notice-fixture', title: '既存のお知らせ', body: '編集前の公開文です。', version: query.has('unversioned') ? undefined : 3, updatedAt: '2026-12-14T00:00:00.000Z' }];
const calls: Parameters<ProductionApi['saveNotice']>[0][] = [];
let busy = false, exits = 0, changes = 0, hold = false;
let pending: (() => void) | null = null;
let memberRecord: ServerMember = {
  id: 'member-fixture', number: '000001', nickname: '会員確認用', stamps: 2,
  createdAt: '2026-12-01T00:00:00.000Z', stampHistory: [],
  coupons: [{ id: 'coupon-fixture', issuedAt: '2026-12-01T00:00:00.000Z', expiresAt: '2027-03-01T00:00:00.000Z',
    usedAt: null, status: 'available', benefit: { kind: 'item', label: '確認用の生菓子特典' }, eligibleProducts: ['確認用のお菓子'],
    combinationRule: '併用できます', policyVersion: 'fixture', redemptionMinimumPurchaseYen: 0 }],
};
let holdMemberRead = false, memberReadCount = 0, stampWrites = 0, couponWrites = 0;
let pendingMemberRead: (() => void) | null = null;
const commerce = { getCapabilities: async () => ({ schemaReady: true, reservationsEnabled: false, paymentMode: 'in_store', pushEnabled: true,
  chatEnabled: false, unavailableReason: null, ...(query.has('missing') ? {} : { noticePushEnabled: !query.has('legacy') }) }) } as CommerceApi;
const apiMethods: Partial<ProductionApi> = {
  commerce, stats: async () => ({ members: 1, stampsToday: 0, redemptionsToday: 0 }), notices: async () => clone(rows),
  staffMembers: async () => [{ id: memberRecord.id, number: memberRecord.number, nickname: memberRecord.nickname, stamps: memberRecord.stamps }],
  staffMember: async () => {
    memberReadCount++;
    const snapshot = clone(memberRecord);
    if (holdMemberRead) {
      holdMemberRead = false;
      await new Promise<void>(resolve => { pendingMemberRead = () => { pendingMemberRead = null; resolve(); }; });
    }
    return snapshot;
  },
  grantVisitStamp: async () => {
    stampWrites++;
    memberRecord = { ...memberRecord, stamps: memberRecord.stamps + 1, stampHistory: [
      ...memberRecord.stampHistory, { id: 'stamp-fixture', createdAt: new Date().toISOString(),
        japanDate: new Date(Date.now() + 9 * 60 * 60_000).toISOString().slice(0, 10), purchaseAmountYen: null },
    ] };
    return { member: clone(memberRecord), coupon: null };
  },
  redeemCoupon: async () => {
    couponWrites++;
    const coupon = { ...memberRecord.coupons[0], status: 'used' as const, usedAt: new Date().toISOString() };
    memberRecord = { ...memberRecord, coupons: [coupon] };
    return { member: clone(memberRecord), coupon: clone(coupon) };
  },
  saveNotice: async (input: Parameters<ProductionApi['saveNotice']>[0]) => {
    calls.push(clone(input));
    if (hold) { hold = false; await new Promise<void>(resolve => { pending = () => { pending = null; resolve(); }; }); }
    const previous = rows.find(row => row.id === input.id);
    const saved: ServerNotice = { id: input.id ?? 'notice-created', title: input.title, body: input.body,
      version: (previous?.version ?? 0) + 1, updatedAt: new Date().toISOString(),
      ...(input.notify ? { push: { queued: true, recipients: 3 } } : {}) };
    rows = [saved, ...rows.filter(row => row.id !== saved.id)]; return clone(saved);
  },
};
const api = apiMethods as ProductionApi;
const fixture = {
  state: () => ({ calls: clone(calls), busy, exits, changes, pending: Boolean(pending),
    pendingMemberRead: Boolean(pendingMemberRead), memberReadCount, stampWrites, couponWrites }),
  holdSave: () => { hold = true; }, releaseSave: () => pending?.(),
  restoreVersion: () => { rows[0].version = 3; },
  holdMemberRead: () => { holdMemberRead = true; }, releaseMemberRead: () => pendingMemberRead?.(),
};
declare global { interface Window { staffNoticeFixture: typeof fixture } }
window.staffNoticeFixture = fixture;
function Fixture() {
  const navigation = useScreenNavigation('staff-notice-fixture');
  return <ScreenNavigationProvider controller={navigation}>
    <View style={{ height: '100vh' as never, width: '100%', maxWidth: 480, alignSelf: 'center' }}>
      <View style={{ height: 64, padding: 8 }}>{navigation.back && <BackButton testID="fixture-global-back"
        disabled={navigation.back.disabled} onPress={navigation.back.onBack} />}</View>
      <ProductionStaffScreen api={api} store={store} staff={{ uid: 'staff-fixture', role: 'staff', active: true }}
        onChanged={async () => { changes++; }} onBack={() => { exits++; }} onBusyChange={value => { busy = value; }} />
    </View>
  </ScreenNavigationProvider>;
}
createRoot(document.getElementById('root')!).render(<SafeAreaProvider><Fixture /></SafeAreaProvider>);
