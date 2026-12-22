import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Text, View } from 'react-native';
import type { ServerCoupon } from '../../shared/contracts';
import { RewardTicket } from '../../src/production/RewardTicket';

const now = Date.parse('2026-12-12T03:00:00Z');
const stamp: ServerCoupon = { id: 'stamp-ticket', issuedAt: '2026-12-12T00:00:00Z', expiresAt: '2027-03-12T00:00:00Z', usedAt: null,
  status: 'available', benefit: { kind: 'item', label: 'ランダムの生菓子おひとつ（当日の商品からスタッフが選びます）' },
  eligibleProducts: ['生菓子'], combinationRule: '併用可', policyVersion: 'test-only', redemptionMinimumPurchaseYen: 0, source: 'stamp' };
const birthday: ServerCoupon = { ...stamp, id: 'birthday-ticket', source: 'birthday', birthdayYear: 2026,
  expiresAt: '2026-12-31T15:00:00Z', benefit: { kind: 'yen', value: 300, label: 'お誕生日300円引き' }, redemptionMinimumPurchaseYen: 500 };
const used: ServerCoupon = { ...stamp, id: 'used-ticket', status: 'used', usedAt: '2026-12-12T01:00:00Z' };
const signup: ServerCoupon = { ...stamp, id: 'signup-ticket', source: 'signup', expiresAt: null,
  benefit: { kind: 'yen', value: 100, label: '会員登録100円引きチケット' }, redemptionMinimumPurchaseYen: 500 };
const expired: ServerCoupon = { ...birthday, id: 'expired-ticket', expiresAt: '2026-12-01T15:00:00Z' };

function Fixture() {
  const [selected, setSelected] = useState('');
  return <View style={{ padding: 20, gap: 20, backgroundColor: '#FFFFFF' }}>
    <Text accessibilityRole="header">特典チケットの表示確認</Text>
    <RewardTicket coupon={stamp} now={now} onPress={() => setSelected(stamp.id)} />
    <RewardTicket coupon={birthday} now={now} compact onPress={() => setSelected(birthday.id)} />
    <RewardTicket coupon={signup} now={now} onPress={() => setSelected(signup.id)} />
    <RewardTicket coupon={used} now={now} onPress={() => setSelected(used.id)} />
    <RewardTicket coupon={expired} now={now} compact onPress={() => setSelected(expired.id)} />
    <Text testID="selected-ticket">{selected}</Text>
  </View>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
