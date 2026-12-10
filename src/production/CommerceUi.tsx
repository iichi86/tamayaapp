import React from 'react';
import { StyleSheet, Text, TextInput, View, type KeyboardTypeOptions } from 'react-native';
import type { PickupReservation } from '../../shared/commerce';
import { Muted, styles, theme } from '../ui';
import { pickupCancellationNotice, pickupDateTime, reservationStatusLabel, yen } from './commercePresentation';
import { PickupIllustration } from './PickupIllustration';

export function CommerceField({ label, displayLabel, hint, value, onChange, editable = true, multiline = false, maxLength = 254, keyboardType = 'default', placeholder }: {
  label: string; value: string; onChange(value: string): void; editable?: boolean; multiline?: boolean;
  displayLabel?: string; hint?: string; maxLength?: number; keyboardType?: KeyboardTypeOptions; placeholder?: string;
}) {
  return <View style={{ gap: 7, width: '100%' }}>
    <Text style={styles.label}>{displayLabel ?? label}</Text>
    <TextInput accessibilityLabel={label} value={value} onChangeText={onChange} editable={editable}
      maxLength={maxLength} multiline={multiline} keyboardType={keyboardType} placeholder={placeholder}
      autoCapitalize="none" autoCorrect={false} style={[styles.input, multiline && { minHeight: 92, textAlignVertical: 'top' }]} />
    {hint && <Muted style={commerceStyles.hint}>{hint}</Muted>}
  </View>;
}

export function ReservationDetails({ reservation, staff = false }: { reservation: PickupReservation; staff?: boolean }) {
  const approved = reservation.status === 'approved';
  const declined = reservation.status === 'rejected';
  const cancellation = pickupCancellationNotice(reservation, staff);
  const explanation = reservation.status === 'requested'
    ? staff ? 'お名前・商品・日時を確認し、受付できるかお返事してください。' : 'まだ確定していません。お店からの返答をお待ちください。'
    : approved ? staff ? 'お取り置きは確定済みです。商品をお渡ししたら完了にしてください。' : 'お取り置きできます。受取希望日時にお店へお越しください。'
    : declined ? '今回のご依頼はお受けできませんでした。ご不明な点はチャットでご相談ください。'
    : reservation.status === 'collected' ? '商品のお渡しが完了しています。'
    : reservation.status === 'expired' ? '確定前に受取希望日時を過ぎたご依頼です。必要な場合はお店へご相談ください。'
    : reservation.status === 'cancelled' ? cancellation?.kind === 'cancelled' ? cancellation.body : 'このお取り置きはキャンセルされています。' : '詳しい状況はお店へご確認ください。';
  return <View style={commerceStyles.details}>
    <View style={[commerceStyles.statusBanner, !['requested', 'approved', 'rejected'].includes(reservation.status) && commerceStyles.statusPast, approved && commerceStyles.statusApproved, declined && commerceStyles.statusDeclined]}>
      <Text style={[commerceStyles.statusTitle, declined && { color: theme.danger }]}>{cancellation?.kind === 'cancelled' ? cancellation.title : reservationStatusLabel(reservation.status)}</Text>
      <Text style={commerceStyles.statusExplanation}>{explanation}</Text>
    </View>
    {cancellation && cancellation.kind !== 'cancelled' && <View style={[commerceStyles.lifecycleNotice, cancellation.kind === 'held' && commerceStyles.lifecycleHeld]}>
      <View style={commerceStyles.noticeHeading}><PickupIllustration kind={cancellation.kind === 'held' ? 'held' : 'today'} size={32} /><Text style={[commerceStyles.lifecycleTitle, { flex: 1 }]}>{cancellation.title}</Text></View>
      {cancellation.deadline && <Text style={commerceStyles.lifecycleDeadline}>{cancellation.deadline}</Text>}
      <Text style={commerceStyles.lifecycleBody}>{cancellation.body}</Text>
    </View>}
    <Text style={commerceStyles.productTitle}>{reservation.productName}</Text>
    <View style={commerceStyles.pickupSummary}>
      <Text style={styles.label}>受取希望日時</Text>
      <Text style={commerceStyles.pickupTime}>{pickupDateTime(reservation.desiredPickupAt)}</Text>
      <Text style={styles.body}>{reservation.quantity}個 ・ 合計 {yen(reservation.totalAmountYen)}（税込）</Text>
    </View>
    {staff && reservation.customer && <Text style={styles.body}>{reservation.customer.nickname} さん（会員番号 {reservation.customer.number}）</Text>}
    <Text selectable style={styles.body}>お名前：{reservation.customerName || '連絡先未登録'}</Text>
    <Text selectable style={styles.body}>電話番号：{reservation.customerPhone || '連絡先未登録'}</Text>
    {reservation.note ? <Muted>ご連絡：{reservation.note}</Muted> : null}
    {approved && <Muted>お受け取りの際にこの画面をご提示ください。お支払いは店頭でお願いします。</Muted>}
  </View>;
}

export const commerceStyles = StyleSheet.create({
  root: { gap: 20, width: '100%', minWidth: 0 },
  inner: { gap: 14 },
  smallCard: { padding: 18, gap: 15 },
  productTitle: { fontFamily: theme.bodyFont, fontSize: 20, lineHeight: 30, color: theme.ink, fontWeight: '700', flexShrink: 1 },
  price: { fontFamily: theme.bodyFont, fontSize: 23, lineHeight: 34, color: theme.green, fontWeight: '700', flexShrink: 1 },
  message: { fontFamily: theme.bodyFont, fontSize: 16, lineHeight: 27, color: theme.green },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  column: { flexGrow: 1, flexShrink: 1, minWidth: 130 },
  inset: { padding: 16, gap: 13, borderRadius: 14, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.cream },
  hint: { fontSize: 13, lineHeight: 22 },
  details: { gap: 15, minWidth: 0, width: '100%' },
  statusBanner: { padding: 14, gap: 6, borderRadius: 12, backgroundColor: '#F6EFE2', borderLeftWidth: 4, borderLeftColor: theme.gold },
  statusApproved: { backgroundColor: theme.pale, borderLeftColor: theme.green },
  statusDeclined: { backgroundColor: '#FAEDEF', borderLeftColor: theme.danger },
  statusPast: { backgroundColor: '#F2EDEF', borderLeftColor: theme.muted },
  statusTitle: { fontFamily: theme.bodyFont, fontSize: 17, lineHeight: 27, color: theme.ink, fontWeight: '700' },
  statusExplanation: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 24, color: theme.ink },
  pickupSummary: { paddingVertical: 12, gap: 4, borderTopWidth: 1, borderBottomWidth: 1, borderColor: theme.line },
  pickupTime: { fontFamily: theme.bodyFont, fontSize: 19, lineHeight: 30, fontWeight: '600', color: theme.ink },
  intro: { gap: 8 },
  paymentNote: { fontFamily: theme.bodyFont, alignSelf: 'flex-start', color: theme.green, backgroundColor: theme.pale, paddingVertical: 5, paddingHorizontal: 12, borderRadius: 8, fontWeight: '600', fontSize: 14, lineHeight: 23 },
  segments: { flexDirection: 'row', gap: 5, padding: 5, borderRadius: 14, backgroundColor: '#F3E8ED' },
  segment: { flex: 1, minWidth: 0, minHeight: 50, paddingHorizontal: 7, paddingVertical: 11, justifyContent: 'center', alignItems: 'center', borderRadius: 10 },
  segmentSelected: { backgroundColor: theme.white },
  segmentText: { fontFamily: theme.bodyFont, fontSize: 15, lineHeight: 24, fontWeight: '600', color: theme.muted, textAlign: 'center' },
  segmentTextSelected: { color: theme.green },
  stepHeader: { gap: 5, marginBottom: 3 },
  stepLabel: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 22, fontWeight: '700', color: theme.green },
  formGroup: { gap: 15, paddingTop: 18, borderTopWidth: 1, borderColor: theme.line },
  dateChoices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  dateChoice: { flexGrow: 1, minWidth: 62, minHeight: 64, alignItems: 'center', justifyContent: 'center', paddingVertical: 9, paddingHorizontal: 7, borderRadius: 10, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.white, gap: 2 },
  dateChoiceSelected: { borderColor: theme.green, backgroundColor: theme.pale },
  dateChoiceText: { fontFamily: theme.bodyFont, fontSize: 15, lineHeight: 24, fontWeight: '600', color: theme.ink },
  dateChoiceDetail: { fontFamily: theme.bodyFont, fontSize: 12, lineHeight: 20, color: theme.muted },
  quantityRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  quantityButton: { minWidth: 48, minHeight: 54, paddingHorizontal: 10, paddingVertical: 10 },
  quantityInput: { flex: 1, minWidth: 0, textAlign: 'center', fontWeight: '600' },
  total: { padding: 16, borderRadius: 12, gap: 4, backgroundColor: theme.pale },
  totalRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 },
  notice: { padding: 14, gap: 6, borderRadius: 12, backgroundColor: '#F6EFE2' },
  sectionTitle: { fontFamily: theme.bodyFont, fontSize: 18, lineHeight: 29, fontWeight: '700', color: theme.ink },
  compactButton: { minHeight: 48, paddingVertical: 8, paddingHorizontal: 12, alignSelf: 'flex-end' },
  policyNotice: { padding: 16, gap: 16, borderRadius: 14, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.pale },
  policyStep: { gap: 5, paddingTop: 10, borderTopWidth: 1, borderColor: theme.line },
  policyStepTime: { fontFamily: theme.bodyFont, fontSize: 15, lineHeight: 25, color: theme.green, fontWeight: '700' },
  policyConsent: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8 },
  policyCheck: { width: 26, height: 26, borderWidth: 1, borderColor: theme.green, borderRadius: 5, alignItems: 'center', justifyContent: 'center' },
  policyCheckSelected: { backgroundColor: theme.green },
  policyCheckmark: { fontFamily: theme.bodyFont, color: theme.white, fontWeight: '700', fontSize: 19, lineHeight: 25 },
  policyConsentText: { fontFamily: theme.bodyFont, flex: 1, minWidth: 0, fontSize: 15, lineHeight: 25, color: theme.ink },
  lifecycleNotice: { padding: 14, gap: 6, borderRadius: 12, borderWidth: 1, borderColor: theme.line, backgroundColor: '#F6EFE2' },
  lifecycleHeld: { backgroundColor: theme.pale, borderColor: theme.green },
  lifecycleTitle: { fontFamily: theme.bodyFont, color: theme.green, fontSize: 15, lineHeight: 25, fontWeight: '700' },
  lifecycleDeadline: { fontFamily: theme.bodyFont, color: theme.ink, fontSize: 17, lineHeight: 27, fontWeight: '600' },
  lifecycleBody: { fontFamily: theme.bodyFont, color: theme.ink, fontSize: 14, lineHeight: 24 },
  noticeHeading: { flexDirection: 'row', alignItems: 'center', gap: 10 },
});
