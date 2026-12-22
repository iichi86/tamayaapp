/** Real staff coupon UI with fake transport; no accounts or production writes. */
import React, { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import type { ServerCoupon, ServerMember, StoreInfo } from '../../shared/contracts';
import type { ProductionApi } from '../../src/production/ports';
import { ProductionStaffScreen } from '../../src/production/ProductionStaffScreen';
import { BackButton } from '../../src/components/BackButton';
import { ScreenNavigationProvider, useScreenNavigation } from '../../src/production/ScreenNavigation';

const query = new URLSearchParams(location.search);
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const store: StoreInfo = {
  id: 'fixture', name: '登録特典の確認用店舗', area: '', address: null, phone: null, hours: null, informationSource: null,
  products: [], operator: { name: '確認用運営', phone: '', email: null },
  reward: { version: 'fixture', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo',
    benefit: { kind: 'item', label: '生菓子ひとつ' }, minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0,
    eligibleProducts: ['生菓子'], combinationRule: '他の割引と併用できます', operationsEnabled: true },
  legal: { termsVersion: 'fixture', privacyVersion: 'fixture', termsText: '確認用規約', privacyText: '確認用方針', supportText: '', privacyUrl: null, supportUrl: null },
};
const coupon = (account: string): ServerCoupon => ({ id: `signup-${account}`, source: 'signup', issuedAt: '2026-12-22T00:00:00Z', expiresAt: null,
  status: query.has('used') ? 'used' : 'available', usedAt: query.has('used') ? '2026-12-22T00:10:00Z' : null,
  benefit: { kind: 'yen', value: 100, label: '会員登録100円引きチケット' }, eligibleProducts: ['店頭の商品'],
  combinationRule: '他の割引と併用できます', policyVersion: 'signup-v1', redemptionMinimumPurchaseYen: query.has('snapshot') ? 700 : 500 });
const members: Record<string, ServerMember> = Object.fromEntries(['account-a', 'account-b'].map((account, index) => [account, {
  id: `member-${account}`, number: `00000${index + 1}`, nickname: index ? '切替後の会員' : '登録特典の会員', stamps: 0,
  createdAt: '2026-12-22T00:00:00Z', stampHistory: [], coupons: [coupon(account)],
}]));
const writes: { account: string; couponId: string; confirmed: boolean }[] = [];
let busy = false, exits = 0, changes = 0, hold = false, fail = false, holdRead = false;
let pending: (() => void) | null = null, pendingRead: (() => void) | null = null;
let switchAccount: () => void = () => {};
function apiFor(account: string): ProductionApi {
  const methods: Partial<ProductionApi> = {
    stats: async () => ({ members: 2, stampsToday: 0, redemptionsToday: writes.length }), notices: async () => [],
    staffMembers: async () => [{ id: members[account].id, number: members[account].number, nickname: members[account].nickname, stamps: 0 }],
    staffMember: async () => {
      const snapshot = clone(members[account]);
      if (holdRead) { holdRead = false; await new Promise<void>(resolve => { pendingRead = () => { pendingRead = null; resolve(); }; }); }
      return snapshot;
    },
    redeemCoupon: async () => { throw new Error('Signup cannot use the generic redemption endpoint'); },
    birthday: { register: async () => { throw new Error('No birthday registration in this fixture'); }, redeem: async () => { throw new Error('Signup cannot use the birthday endpoint'); } },
    ...(query.has('legacy') ? {} : { signupReward: { redeem: async (couponId: string, confirmed: boolean) => {
      writes.push({ account, couponId, confirmed });
      if (hold) { hold = false; await new Promise<void>(resolve => { pending = () => { pending = null; resolve(); }; }); }
      if (fail) { fail = false; throw Object.assign(new Error('このチケットはほかの端末で使用済みです。'), { status: 409, code: 'COUPON_NOT_AVAILABLE' }); }
      const used: ServerCoupon = { ...members[account].coupons[0], status: 'used', usedAt: new Date().toISOString() };
      members[account] = { ...members[account], coupons: [used] };
      return { member: clone(members[account]), coupon: clone(used) };
    } } }),
  };
  return methods as ProductionApi;
}
function Fixture() {
  const [account, setAccount] = useState('account-a');
  const api = useMemo(() => apiFor(account), [account]);
  const navigation = useScreenNavigation(account);
  switchAccount = () => setAccount(current => current === 'account-a' ? 'account-b' : 'account-a');
  return <ScreenNavigationProvider controller={navigation}><View style={{ height: '100vh' as never, width: '100%', maxWidth: 480, alignSelf: 'center' }}>
    <View style={{ height: 64, padding: 8 }}>{navigation.back && <BackButton testID="fixture-global-back" disabled={navigation.back.disabled} onPress={navigation.back.onBack} />}</View>
    <ProductionStaffScreen key={account} api={api} store={store} staff={{ uid: account, role: 'staff', active: true }}
      onChanged={async () => { changes++; }} onBack={() => { exits++; }} onBusyChange={value => { busy = value; }} />
  </View></ScreenNavigationProvider>;
}
const controls = {
  state: () => ({ writes, busy, exits, changes, pending: Boolean(pending), pendingRead: Boolean(pendingRead) }),
  hold: () => { hold = true; }, release: () => pending?.(), rejectNext: () => { fail = true; },
  holdRead: () => { holdRead = true; }, releaseRead: () => pendingRead?.(), switchAccount: () => switchAccount(),
};
declare global { interface Window { signupRewardFixture: typeof controls } }
window.signupRewardFixture = controls;
createRoot(document.getElementById('root')!).render(<SafeAreaProvider><Fixture /></SafeAreaProvider>);
