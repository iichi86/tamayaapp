/** Actual staff UI with invented members and an in-memory transport only. */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Modal, Platform, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { ProductionStaffScreen } from '../../src/production/ProductionStaffScreen';
import { ScreenNavigationProvider, useScreenNavigation } from '../../src/production/ScreenNavigation';
import { BackButton } from '../../src/components/BackButton';
import { Button } from '../../src/ui';
import type { ProductionApi } from '../../src/production/ports';
import type { ServerCoupon, ServerMember, StaffAccount, StoreInfo } from '../../shared/contracts';

const query = new URLSearchParams(location.search);
const native = query.has('native');
if (native) Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
const clone = <T,>(value: T): T => structuredClone(value);
const store: StoreInfo = {
  id: 'fixture', name: '外付け読取の確認専用店舗', area: '', address: null, phone: null, hours: null, informationSource: null,
  products: [], operator: { name: '確認用運営', phone: '', email: null },
  reward: { version: 'fixture', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo',
    benefit: { kind: 'item', label: '確認用の生菓子' }, minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0,
    eligibleProducts: ['生菓子'], combinationRule: '確認用', operationsEnabled: true },
  legal: { termsVersion: 'fixture', privacyVersion: 'fixture', termsText: '', privacyText: '', supportText: '', privacyUrl: null, supportUrl: null },
};
const raw = {
  a: 'tamaya-member:v2.bWVtYmVyLWE.c2lnbmF0dXJlLWE',
  b: 'tamaya-member:v2.bWVtYmVyLWI.c2lnbmF0dXJlLWI',
  temporaryA: 'tamaya-member:v1.bWVtYmVyLWE.c2lnbmF0dXJlLXJvdGF0ZWQ',
};
const memberFor = (id: 'a' | 'b', index: number): ServerMember => ({
  id: `hid-member-${id}`, number: `HID00000${index + 1}`, nickname: index ? '次のお客様' : '最初のお客様', stamps: 0,
  createdAt: '2026-12-26T00:00:00Z', stampHistory: [],
  coupons: [{ id: `signup-hid-${id}`, source: 'signup', issuedAt: '2026-12-26T00:00:00Z', expiresAt: null,
    status: 'available', usedAt: null, benefit: { kind: 'yen', value: 100, label: '会員登録100円引きチケット' },
    eligibleProducts: ['店頭の商品'], combinationRule: '確認用', policyVersion: 'signup-v1', redemptionMinimumPurchaseYen: 500 } satisfies ServerCoupon],
});
const members = { a: memberFor('a', 0), b: memberFor('b', 1) };
const scans: string[] = [], reads: string[] = [], redeems: { couponId: string; confirmed: boolean }[] = [];
let held = false, release: (() => void) | null = null, busy = false;
let failNext: null | 'network' | 'forbidden' = null;
let coverage = (_value: boolean) => {}, active = (_value: boolean) => {}, operations = (_value: boolean) => {}, unmount = () => {};
const api = {
  stats: async () => ({ members: 2, stampsToday: 0, redemptionsToday: 0 }), notices: async () => [],
  staffMembers: async (query: string) => { reads.push(query); return Object.values(clone(members)); },
  staffMember: async (id: string) => clone(Object.values(members).find(member => member.id === id)!),
  scanAndGrantStamp: async (value: string) => {
    scans.push(value);
    if (held) await new Promise<void>(resolve => { release = () => { held = false; release = null; resolve(); }; });
    const failure = failNext; failNext = null;
    if (failure === 'network') throw new Error('確認用の通信失敗');
    if (failure === 'forbidden') throw Object.assign(new Error('確認用のスタッフ権限失効'), { status: 403, code: 'FORBIDDEN' });
    const id = value === raw.b ? 'b' : 'a', member = members[id];
    if (member.stamps) throw Object.assign(new Error('本日は付与済みです'), { status: 409, code: 'ALREADY_STAMPED' });
    member.stamps = 1;
    member.stampHistory = [{ id: `stamp-${id}`, createdAt: new Date().toISOString(), japanDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date()), purchaseAmountYen: 500 }];
    return { member: clone(member), coupon: null };
  },
  resolveQr: async (value: string) => clone(members[value === raw.b ? 'b' : 'a']),
  signupReward: { redeem: async (couponId: string, confirmed: boolean) => {
    redeems.push({ couponId, confirmed });
    const member = Object.values(members).find(member => member.coupons.some(coupon => coupon.id === couponId))!;
    const coupon = member.coupons.find(coupon => coupon.id === couponId)!;
    coupon.status = 'used'; coupon.usedAt = new Date().toISOString();
    return { member: clone(member), coupon: clone(coupon) };
  } },
} as unknown as ProductionApi;

function Fixture() {
  const navigation = useScreenNavigation('hid-fixture');
  const [covered, setCovered] = useState(query.has('covered')), [enabled, setEnabled] = useState(true), [open, setOpen] = useState(true);
  const [coverPresented, setCoverPresented] = useState(query.has('covered'));
  const [staffActive, setStaffActive] = useState(true);
  const [resumeKey, setResumeKey] = useState(0);
  coverage = value => { if (value) setCoverPresented(true); setCovered(value); };
  active = setStaffActive; operations = setEnabled; unmount = () => setOpen(false);
  const staff: StaffAccount = { uid: 'hid-staff', role: 'staff', active: staffActive };
  return <SafeAreaProvider><ScreenNavigationProvider controller={navigation}>
    <View style={{ height: '100vh' as never, width: '100%', maxWidth: 480, alignSelf: 'center' }}>
      <View style={{ height: 60, flexShrink: 0 }}>{navigation.back && <BackButton testID="fixture-hid-back" disabled={navigation.back.disabled} onPress={navigation.back.onBack} />}</View>
      {open && <ProductionStaffScreen api={api} store={{ ...store, reward: { ...store.reward, operationsEnabled: enabled } }} staff={staff}
        startWithScanner={query.has('direct')} scannerCovered={covered || coverPresented} readerResumeKey={resumeKey}
        onChanged={async () => {}} onBack={() => {}} onBusyChange={value => { busy = value; }} />}
    </View>
    <Modal visible={covered} transparent animationType="fade" onDismiss={() => { setCoverPresented(false); setResumeKey(key => key + 1); }}><View testID="fixture-hid-overlay"><Button label="確認用設定を閉じる" onPress={() => setCovered(false)} /></View></Modal>
  </ScreenNavigationProvider></SafeAreaProvider>;
}
const controls = {
  raw,
  state: () => ({ scans: [...scans], reads: [...reads], redeems: [...redeems], members: clone(members), pending: Boolean(release), busy }),
  hold: () => { held = true; }, release: () => release?.(), fail: (value: 'network' | 'forbidden') => { failNext = value; },
  cover: (value: boolean) => coverage(value), staffActive: (value: boolean) => active(value),
  operations: (value: boolean) => operations(value), unmount: () => unmount(),
};
declare global { interface Window { staffHidFixture: typeof controls } }
window.staffHidFixture = controls;
createRoot(document.getElementById('root')!).render(<Fixture />);
