import React from 'react';
import { StyleSheet, Text, TextInput, View, type KeyboardTypeOptions } from 'react-native';
import type { PickupReservation } from '../../shared/commerce';
import { Muted, Tag, styles, theme } from '../ui';
import { pickupDateTime, reservationStatusLabel, yen } from './commercePresentation';

export function CommerceField({ label, value, onChange, editable = true, multiline = false, maxLength = 254, keyboardType = 'default', placeholder }: {
  label: string; value: string; onChange(value: string): void; editable?: boolean; multiline?: boolean;
  maxLength?: number; keyboardType?: KeyboardTypeOptions; placeholder?: string;
}) {
  return <View style={{ gap: 7, width: '100%' }}>
    <Text style={styles.label}>{label}</Text>
    <TextInput accessibilityLabel={label} value={value} onChangeText={onChange} editable={editable}
      maxLength={maxLength} multiline={multiline} keyboardType={keyboardType} placeholder={placeholder}
      autoCapitalize="none" autoCorrect={false} style={[styles.input, multiline && { minHeight: 92, textAlignVertical: 'top' }]} />
  </View>;
}

export function ReservationDetails({ reservation, staff = false }: { reservation: PickupReservation; staff?: boolean }) {
  return <View style={{ gap: 9 }}>
    <Tag tone={reservation.status === 'requested' || reservation.status === 'awaiting_payment' ? 'gold'
      : reservation.status === 'paid' ? 'green' : 'muted'}>{reservationStatusLabel(reservation.status)}</Tag>
    <Text style={commerceStyles.productTitle}>{reservation.productName}</Text>
    {staff && reservation.customer && <Text style={styles.body}>{reservation.customer.nickname} さん（会員番号 {reservation.customer.number}）</Text>}
    <Text style={styles.body}>{reservation.quantity}個 ・ 合計 {yen(reservation.totalAmountYen)}（税込）</Text>
    <Muted>受取希望：{pickupDateTime(reservation.desiredPickupAt)}</Muted>
    {reservation.note ? <Muted>ご連絡：{reservation.note}</Muted> : null}
    {reservation.status === 'awaiting_payment' && reservation.paymentExpiresAt && <Muted>支払期限：{pickupDateTime(reservation.paymentExpiresAt)}</Muted>}
    {reservation.status === 'paid' && <Muted>お店でこの画面をご提示ください。</Muted>}
    {reservation.status === 'refund_required' && <Text style={styles.error}>お支払いについて店舗での確認が必要です。取り置き確定として受け取らず、お店へお問い合わせください。</Text>}
  </View>;
}

export const commerceStyles = StyleSheet.create({
  root: { gap: 20, width: '100%' },
  inner: { gap: 14 },
  smallCard: { padding: 18, gap: 15 },
  productTitle: { fontSize: 20, lineHeight: 29, color: theme.ink, fontWeight: '600' },
  price: { fontSize: 21, lineHeight: 30, color: theme.green, fontWeight: '600' },
  message: { fontSize: 15, lineHeight: 25, color: theme.green },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  column: { flexGrow: 1, flexShrink: 1, minWidth: 130 },
  inset: { padding: 16, gap: 13, borderRadius: 14, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.cream },
});
