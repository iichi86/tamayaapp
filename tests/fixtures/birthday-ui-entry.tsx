/** Isolated registration fixture: fake transport only; no accounts, DB, or notifications. */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AccountSnapshot, BirthdayProfile, StoreInfo } from '../../shared/contracts';
import { BirthdayRewardCard } from '../../src/production/BirthdayRewardCard';
import type { ProductionApi } from '../../src/production/ports';
import { View } from 'react-native';

const store: StoreInfo = {
  id: 'fixture', name: '試験店', area: '', address: null, phone: null, hours: null, informationSource: null,
  products: [], operator: { name: '試験運営', phone: '', email: null },
  reward: { version: 'fixture', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo',
    benefit: null, minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0, eligibleProducts: [], combinationRule: null, operationsEnabled: true },
  legal: { termsVersion: 'terms-1', privacyVersion: 'privacy-1', termsText: '試験規約', privacyText: '試験方針', supportText: '', privacyUrl: null, supportUrl: null },
};
type Registration = Parameters<NonNullable<ProductionApi['birthday']>['register']>[0];
const calls: { account: string; input: Registration }[] = [];
const refreshed: string[] = [];
const legalOpened: string[] = [];
let activeAccount = 'account-a';
let delayRegistration = false;
let pending: (() => void) | null = null;
let failRefresh = false;
let mismatchResponse = false;
let setAccount: (value: string) => void = () => {};
let setTerms: (value: string) => void = () => {};
const query = new URLSearchParams(location.search);
let profile: BirthdayProfile | undefined = query.has('missing') ? undefined : { ready: !query.has('unready'), month: query.has('registered') ? 3 : null, year: 2026 };
const response = (month: number): AccountSnapshot => ({ member: null, staff: null, birthday: { ready: true, month: mismatchResponse ? 12 : month, year: 2026 } });
const api: NonNullable<ProductionApi['birthday']> = {
  register: async input => {
    calls.push({ account: activeAccount, input: { ...input } });
    if (delayRegistration) {
      delayRegistration = false;
      return new Promise(resolve => { pending = () => { pending = null; resolve(response(input.month)); }; });
    }
    return response(input.month);
  },
  redeem: async () => { throw new Error('The registration card must never redeem a coupon.'); },
};
function Fixture() {
  const [account, changeAccount] = useState(activeAccount);
  const [terms, changeTerms] = useState(store.legal.termsVersion);
  setAccount = value => { activeAccount = value; profile = { ready: true, month: null, year: 2026 }; changeAccount(value); };
  setTerms = changeTerms;
  return <View style={{ maxWidth: 480, padding: 12, gap: 16, alignSelf: 'center', width: '100%' }}>
    <BirthdayRewardCard api={api} profile={profile} accountKey={account} store={{ ...store, legal: { ...store.legal, termsVersion: terms } }}
      onLegal={page => { legalOpened.push(page); }}
      onRegistered={async () => { refreshed.push(account); if (failRefresh) throw new Error('fixture refresh error'); }} />
  </View>;
}
const fixture = {
  state: () => ({ calls, refreshed, legalOpened, pending: Boolean(pending) }),
  delayRegistration: () => { delayRegistration = true; },
  resolve: () => { pending?.(); },
  switchAccount: () => setAccount(activeAccount === 'account-a' ? 'account-b' : 'account-a'),
  changeTerms: () => setTerms('terms-2'),
  failRefresh: (value: boolean) => { failRefresh = value; },
  mismatchResponse: () => { mismatchResponse = true; },
};
declare global { interface Window { birthdayFixture: typeof fixture } }
window.birthdayFixture = fixture;
createRoot(document.getElementById('root')!).render(<Fixture />);
