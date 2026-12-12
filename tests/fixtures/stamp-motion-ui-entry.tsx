/** Local animation fixture; authoritative responses are represented by in-memory samples only. */
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AppState, Text, View } from 'react-native';
import type { ServerCoupon, ServerMember } from '../../shared/contracts';
import { StampCollection } from '../../src/production/StampCollection';
import { StampCelebration } from '../../src/production/StampCelebration';
import { useStampCelebration } from '../../src/production/useStampCelebration';

const query = new URLSearchParams(location.search);
let serial = 0;
function initialMember(id = 'member-a'): ServerMember {
  const count = query.has('four') ? 4 : 0;
  return { id, number: 'TEST-ONLY', nickname: '確認用', stamps: count, createdAt: new Date(Date.now() - 100_000).toISOString(),
    stampHistory: Array.from({ length: count }, (_, i) => ({ id: `initial-${i}`, createdAt: new Date(Date.now() - (i + 1) * 1000).toISOString(), japanDate: '2026-12-12', purchaseAmountYen: null })), coupons: [] };
}
type Model = { account: string | null; member: ServerMember | null; visible: boolean };
let setModel: React.Dispatch<React.SetStateAction<Model>> = () => {};
let setMounted: (value: boolean) => void = () => {};
let lastEvent: string | null = null;
let rewardOpened = 0;
let renderVersion = 0;
let isBackground = false;
const change = (operation: (member: ServerMember) => ServerMember) => setModel(model => ({ ...model, member: model.member ? operation(model.member) : null }));
function award() {
  change(member => {
    const id = `stamp-${++serial}`;
    const now = new Date().toISOString();
    const complete = member.stamps === 4;
    const coupon: ServerCoupon = { id: `coupon-${serial}`, issuedAt: now, expiresAt: new Date(Date.now() + 86400_000).toISOString(), usedAt: null, status: 'available', benefit: { kind: 'item', label: '生菓子おひとつ' }, eligibleProducts: ['対象商品'], combinationRule: '併用可', policyVersion: 'test', redemptionMinimumPurchaseYen: 0 };
    return { ...member, stamps: complete ? 0 : member.stamps + 1, stampHistory: [{ id, createdAt: now, japanDate: '2026-12-12', purchaseAmountYen: null }, ...member.stampHistory], coupons: complete ? [coupon, ...member.coupons] : member.coupons };
  });
}
function Content({ model }: { model: Model }) {
  const [appActive, setAppActive] = useState(true);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => setAppActive(state === 'active'));
    return () => subscription?.remove();
  }, []);
  const active = model.visible && appActive;
  const { event, dismiss } = useStampCelebration({ accountKey: model.account, member: model.member, required: 5, active });
  lastEvent = event?.key ?? null;
  renderVersion++;
  return <View style={{ width: '100%', maxWidth: 390, alignSelf: 'center', gap: 14, padding: 16 }} testID="stamp-fixture-ready">
    <Text>会員QRの表示領域</Text>
    <Text testID="balance">実際の残高 {model.member?.stamps ?? 0}個</Text>
    <StampCollection required={5} collected={model.member?.stamps ?? 0} animationKey={event?.kind === 'stamp' ? event.key : null} />
    <StampCelebration event={event} active={active} onDismiss={dismiss} onViewRewards={() => { rewardOpened++; setModel(value => ({ ...value, visible: false })); }} />
  </View>;
}
function Fixture() {
  const [model, changeModel] = useState<Model>({ account: 'account-a', member: initialMember(), visible: true });
  const [mounted, changeMounted] = useState(true);
  setModel = changeModel; setMounted = changeMounted;
  return mounted ? <Content model={model} /> : <Text testID="unmounted">画面を閉じました</Text>;
}
const fixture = {
  award,
  state: () => ({ lastEvent, rewardOpened, renderVersion }),
  repeat: () => change(member => ({ ...member, stampHistory: [...member.stampHistory], coupons: [...member.coupons] })),
  birthday: () => change(member => ({ ...member, coupons: [{ id: 'birthday', source: 'birthday', birthdayYear: 2026, issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400_000).toISOString(), usedAt: null, status: 'available', benefit: { kind: 'yen', value: 300, label: '300円引き' }, eligibleProducts: [], combinationRule: '併用可', policyVersion: 'test', redemptionMinimumPurchaseYen: 500 }, ...member.coupons] })),
  redeem: () => change(member => ({ ...member, coupons: member.coupons.map(coupon => ({ ...coupon, status: 'used', usedAt: new Date().toISOString() })) })),
  balanceOnly: () => change(member => ({ ...member, stamps: 3 })),
  switchAccount: () => setModel(model => ({ ...model, account: 'account-b', member: initialMember('member-b') })),
  pause: () => setModel(model => ({ ...model, visible: false })),
  resume: () => setModel(model => ({ ...model, visible: true })),
  logout: () => setModel(model => ({ ...model, account: null, member: null })),
  background: () => {
    isBackground = true;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => isBackground ? 'hidden' : 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  },
  foreground: () => { isBackground = false; document.dispatchEvent(new Event('visibilitychange')); },
  unmount: () => setMounted(false),
};
declare global { interface Window { stampFixture: typeof fixture } }
window.stampFixture = fixture;
createRoot(document.getElementById('root')!).render(<Fixture />);
