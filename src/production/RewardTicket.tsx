import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { ServerCoupon } from '../../shared/contracts';
import { theme } from '../ui';
import { COUPON_STATUS_LABELS, isNonExpiringSignupCoupon, rewardTicketCondition, rewardTicketDeadline, rewardTicketStatus } from './rewardTicketPresentation';

export interface RewardTicketProps {
  coupon: ServerCoupon;
  now: number;
  onPress(): void;
  compact?: boolean;
}

/** Visible, tappable ticket for an existing server-issued reward. */
export function RewardTicket({ coupon, now, onPress, compact = false }: RewardTicketProps) {
  const status = rewardTicketStatus(coupon, now);
  const usable = status === 'available';
  const deadline = rewardTicketDeadline(coupon);
  const birthday = coupon.source === 'birthday';
  const signup = coupon.source === 'signup';
  const category = signup ? '会員登録特典' : birthday ? 'お誕生日特典' : 'スタンプ特典';
  return <Pressable accessibilityRole="button"
    accessibilityLabel={`${coupon.benefit.label}、${COUPON_STATUS_LABELS[status]}。詳細を開く`}
    accessibilityHint={usable ? 'チケットの有効期限と店頭でのご利用方法を確認できます' : 'このチケットは利用できません。詳細を確認できます'}
    onPress={onPress} testID={`reward-ticket-${coupon.id}`}
    style={({ pressed }) => [s.ticket, !usable && s.inactiveTicket, pressed && s.pressed]}>
    <View style={[s.main, compact && s.compactMain]}>
      <View style={s.topRow}>
        <View style={s.categoryRow}>
          <View accessible={false} style={[s.ticketMark, !usable && s.inactiveMark]}>
            <View style={s.markLine} /><View style={s.markLine} /><View style={s.markLine} />
          </View>
          <Text style={[s.category, !usable && s.inactiveText]}>{category}</Text>
        </View>
        <View style={[s.status, !usable && s.inactiveStatus]}>
          <Text style={[s.statusText, !usable && s.inactiveText]}>{COUPON_STATUS_LABELS[status]}</Text>
        </View>
      </View>
      <Text style={[s.title, compact && s.compactTitle, !usable && s.inactiveText]}>{coupon.benefit.label}</Text>
      <Text style={s.condition}>{rewardTicketCondition(coupon)}</Text>
      {birthday && <Text style={s.detail}>誕生月に年1枚・1回限り</Text>}
      {signup && <Text style={s.detail}>1会員1枚・1回限り</Text>}
    </View>
    <View accessible={false} style={s.perforation}>
      <View style={[s.notch, s.leftNotch, !usable && s.inactiveNotch]} />
      <View style={s.dashes} />
      <View style={[s.notch, s.rightNotch, !usable && s.inactiveNotch]} />
    </View>
    <View style={[s.footer, compact && s.compactFooter]}>
      <View style={s.deadline}>
        {isNonExpiringSignupCoupon(coupon) ? <Text style={s.deadlineText}>有効期限なし</Text> : <>
          <Text style={s.deadlineLabel}>有効期限</Text>
          <Text style={s.deadlineText}>{deadline ?? '期限を確認できません'}</Text>
        </>}
      </View>
      <Text style={[s.open, !usable && s.inactiveText]}>{usable ? '詳細を開く →' : '詳細を確認 →'}</Text>
    </View>
  </Pressable>;
}

const s = StyleSheet.create({
  ticket: { borderRadius: 18, borderWidth: 1, borderColor: '#D998AE', backgroundColor: '#FFFFFF', width: '100%' },
  inactiveTicket: { borderColor: '#D9D4D6', backgroundColor: '#FAF9F9' },
  pressed: { opacity: .78 },
  main: { padding: 20, gap: 12 },
  compactMain: { padding: 16, gap: 9 },
  topRow: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  categoryRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, flexShrink: 1 },
  ticketMark: { width: 27, height: 23, borderWidth: 1.5, borderColor: theme.green, backgroundColor: theme.pale, borderRadius: 5,
    paddingHorizontal: 5, paddingVertical: 4, justifyContent: 'space-between', transform: [{ rotate: '-8deg' }] },
  inactiveMark: { borderColor: '#85767C', backgroundColor: '#ECE8EA' },
  markLine: { height: 1, backgroundColor: '#B87B91', width: '100%' },
  category: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 22, fontWeight: '700', color: theme.green, flexShrink: 1 },
  status: { paddingHorizontal: 10, paddingVertical: 4, backgroundColor: theme.pale, borderRadius: 20 },
  inactiveStatus: { backgroundColor: '#EEE9EB' },
  statusText: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 21, fontWeight: '700', color: theme.green },
  title: { fontFamily: theme.bodyFont, fontSize: 23, lineHeight: 35, fontWeight: '700', color: theme.ink, flexShrink: 1 },
  compactTitle: { fontSize: 20, lineHeight: 30 },
  condition: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 23, color: theme.ink },
  detail: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 21, color: theme.muted },
  perforation: { position: 'relative', height: 16, justifyContent: 'center' },
  dashes: { borderTopWidth: 1, borderStyle: 'dashed', borderColor: '#DEB5C3', marginHorizontal: 14 },
  notch: { position: 'absolute', top: 0, width: 16, height: 16, borderWidth: 1, borderColor: '#D998AE', borderRadius: 8, backgroundColor: theme.cream },
  inactiveNotch: { borderColor: '#D9D4D6' },
  leftNotch: { left: -9 },
  rightNotch: { right: -9 },
  footer: { paddingHorizontal: 20, paddingTop: 5, paddingBottom: 17, flexDirection: 'row', flexWrap: 'wrap', gap: 10,
    justifyContent: 'space-between', alignItems: 'flex-end' },
  compactFooter: { paddingHorizontal: 16, paddingBottom: 14 },
  deadline: { gap: 1, flexShrink: 1 },
  deadlineLabel: { fontFamily: theme.bodyFont, fontSize: 12, lineHeight: 19, color: theme.muted },
  deadlineText: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 23, fontWeight: '600', color: theme.ink },
  open: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 23, fontWeight: '700', color: theme.green, flexShrink: 1 },
  inactiveText: { color: '#75656D' },
});
