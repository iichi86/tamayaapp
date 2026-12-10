import { describe, expect, it } from 'vitest';
import { PICKUP_POLICY_VERSION } from '../shared/commerce';
import type { PickupReservation } from '../shared/commerce';
import { defaultPickupFields, isCommerceAccessError, mergeReservation, parsePickupDateTime, pickupCancellationNotice, pickupDateChoices, pickupPolicyState, pickupRequestResultMessage, positiveWholeNumber, reservationStatusLabel } from '../src/production/commercePresentation';

const reservation = (overrides: Partial<PickupReservation> = {}): PickupReservation => ({
  id: 'reservation-a', offerId: 'offer-a', productName: 'いちご大福', unitPriceYen: 300, quantity: 2, totalAmountYen: 600,
  desiredPickupAt: '2026-12-12T03:00:00.000Z', note: '', customerName: 'テストのお客様', customerPhone: '09012345678', status: 'approved', version: 2,
  createdAt: '2026-12-11T01:00:00.000Z', updatedAt: '2026-12-11T01:01:00.000Z',
  customer: null, ...overrides,
});

describe('pickup presentation and boundaries', () => {
  it('interprets entered pickup times in Japan time and validates real calendar dates', () => {
    const before = Date.parse('2028-02-28T00:00:00Z');
    expect(parsePickupDateTime('2028-02-29', '12:30', before)).toBe('2028-02-29T03:30:00.000Z');
    expect(() => parsePickupDateTime('2027-02-29', '12:30', before)).toThrow();
    expect(() => parsePickupDateTime('2028-04-31', '12:30', before)).toThrow();
    expect(() => parsePickupDateTime('2028-03-01', '24:00', before)).toThrow();
    expect(() => parsePickupDateTime('2028-03-01', '12:60', before)).toThrow();
    expect(() => parsePickupDateTime('2028/03/01', '12:00', before)).toThrow();
  });
  it('does not permit a past or exactly-current pickup instant and rolls the default into the next JST day', () => {
    const now = Date.parse('2026-12-07T14:30:00Z');
    expect(defaultPickupFields(now)).toEqual({ date: '2026-12-08', time: '00:30' });
    expect(() => parsePickupDateTime('2026-12-07', '23:30', now)).toThrow('これから');
  });
  it('offers today and the following dates in Japan time across a year boundary', () => {
    const choices = pickupDateChoices(Date.parse('2026-12-31T15:10:00Z'));
    expect(choices.map(choice => choice.value)).toEqual(['2027-01-01', '2027-01-02', '2027-01-03']);
    expect(choices.map(choice => choice.label)).toEqual(['今日', '明日', '明後日']);
    expect(choices[0].detail).toContain('1/1');
  });
  it('keeps quick dates on the store calendar before JST midnight and across leap day', () => {
    expect(pickupDateChoices(Date.parse('2028-02-28T14:59:00Z')).map(choice => choice.value))
      .toEqual(['2028-02-28', '2028-02-29', '2028-03-01']);
  });
  it('accepts whole-number input, including full-width digits, without silently coercing decimals or signs', () => {
    expect(positiveWholeNumber(' １２ ', '数量', 99)).toBe(12);
    for (const value of ['0', '-1', '1.2', '1e2', '100', 'Infinity', '']) expect(() => positiveWholeNumber(value, '数量', 99)).toThrow();
  });
  it('only labels a new approved pickup as confirmed and treats historical payment states as needing staff help', () => {
    expect(reservationStatusLabel('requested')).toBe('お店の確認待ち');
    expect(reservationStatusLabel('approved')).toBe('取り置き確定');
    for (const status of ['awaiting_payment', 'paid', 'refund_required', 'refunded'] as const) expect(reservationStatusLabel(status)).toBe('店舗にご確認ください');
    expect(reservationStatusLabel('expired')).toBe('受付期限切れ');
  });
  it('does not overwrite a newer collected reservation with a stale approval response', () => {
    const collected = reservation({ status: 'collected', version: 4 });
    expect(mergeReservation([collected], reservation({ version: 2 }))).toEqual([collected]);
    expect(mergeReservation([reservation()], collected)[0].status).toBe('collected');
  });
  it('recognizes permission and identity losses for immediate private-view removal', () => {
    expect(isCommerceAccessError({ status: 403 })).toBe(true);
    expect(isCommerceAccessError({ code: 'ACCOUNT_CHANGED' })).toBe(true);
    expect(isCommerceAccessError({ status: 503 })).toBe(false);
  });
  it('requires a known lifecycle API with a current policy version and preserves older servers', () => {
    const capability = { schemaReady: true, reservationsEnabled: true, paymentMode: 'in_store' as const,
      pushEnabled: true, chatEnabled: true, unavailableReason: null };
    expect(pickupPolicyState(capability)).toEqual({ kind: 'legacy', version: null });
    expect(pickupPolicyState({ ...capability, pickupLifecycleReady: false })).toEqual({ kind: 'legacy', version: null });
    expect(pickupPolicyState({ ...capability, pickupLifecycleReady: true, pickupLifecycleVersion: 1, pickupPolicyVersion: PICKUP_POLICY_VERSION }))
      .toEqual({ kind: 'ready', version: PICKUP_POLICY_VERSION });
    for (const variant of [{ pickupLifecycleVersion: 2, pickupPolicyVersion: PICKUP_POLICY_VERSION },
      { pickupLifecycleVersion: 1, pickupPolicyVersion: '' },
      { pickupLifecycleVersion: 1, pickupPolicyVersion: '2026-12-11-1' }, { pickupLifecycleVersion: 1 }]) {
      expect(pickupPolicyState({ ...capability, pickupLifecycleReady: true, ...variant })).toEqual({ kind: 'unavailable', version: null });
    }
  });
  it('describes the current returned booking status after an uncertain request retry', () => {
    expect(pickupRequestResultMessage(reservation({ status: 'requested' }))).toContain('お店へ取り置きを依頼しました');
    for (const status of ['approved', 'collected', 'cancelled', 'expired', 'rejected'] as const) {
      expect(pickupRequestResultMessage(reservation({ status }))).not.toContain('承認後に確定');
    }
    expect(pickupRequestResultMessage(reservation({ status: 'collected' }))).toContain('お受け取り済み');
    expect(pickupRequestResultMessage(reservation({ status: 'cancelled', lifecycle: { policyVersion: PICKUP_POLICY_VERSION,
      autoCancelAt: '2026-12-12T03:30:00Z', autoCancelPaused: false, autoCancelPausedAt: null, autoCancelledAt: '2026-12-12T03:30:00Z' } })))
      .toContain('自動キャンセルされています');
  });
  it('uses staff instructions for cancellation controls without treating a hold as approval', () => {
    const lifecycle = { policyVersion: PICKUP_POLICY_VERSION, autoCancelAt: '2026-12-12T03:30:00Z',
      autoCancelPaused: false, autoCancelPausedAt: null, autoCancelledAt: null };
    expect(pickupCancellationNotice(reservation({ lifecycle }), true)?.body).toContain('「自動キャンセルを停止」を押してください');
    expect(pickupCancellationNotice(reservation({ lifecycle }), true)?.body).not.toContain('お店へご連絡');
    expect(pickupCancellationNotice(reservation({ status: 'requested', lifecycle: { ...lifecycle, autoCancelPaused: true } }), true)?.body)
      .toContain('まだ未承認');
  });
  it('does not apply a new cancellation deadline to a legacy reservation', () => {
    expect(pickupCancellationNotice(reservation())).toBeNull();
    expect(pickupCancellationNotice(reservation({ status: 'expired' }))).toBeNull();
  });
  it('does not describe a future reservation policy using the current 30-minute wording', () => {
    const lifecycle = { policyVersion: '2026-12-11-1', autoCancelAt: '2026-12-12T04:00:00Z',
      autoCancelPaused: false, autoCancelPausedAt: null, autoCancelledAt: null };
    expect(pickupCancellationNotice(reservation({ lifecycle }))).toBeNull();
    expect(pickupCancellationNotice(reservation({ status: 'cancelled', lifecycle: { ...lifecycle, autoCancelledAt: '2026-12-12T04:00:00Z' } }))).toBeNull();
  });
  it('shows a paused unapproved request without claiming the store has approved it', () => {
    const lifecycle = { policyVersion: PICKUP_POLICY_VERSION, autoCancelAt: '2026-12-12T03:30:00.000Z', autoCancelPaused: true,
      autoCancelPausedAt: '2026-12-12T03:10:00.000Z', autoCancelledAt: null };
    const notice = pickupCancellationNotice(reservation({ status: 'requested', lifecycle }));
    expect(notice).toMatchObject({ kind: 'held', title: '自動キャンセル停止中', deadline: null });
    expect(notice?.body).toContain('承認が必要');
    expect(pickupCancellationNotice(reservation({ status: 'collected', lifecycle }))).toBeNull();
    expect(pickupCancellationNotice(reservation({ status: 'rejected', lifecycle }))).toBeNull();
  });
  it('uses server lifecycle state for deadlines and distinguishes automatic from other cancellations', () => {
    const lifecycle = { policyVersion: PICKUP_POLICY_VERSION, autoCancelAt: '2026-12-12T03:30:00.000Z', autoCancelPaused: false,
      autoCancelPausedAt: null, autoCancelledAt: null };
    expect(pickupCancellationNotice(reservation({ lifecycle }))).toMatchObject({ kind: 'deadline', deadline: '2026/12/12 12:30' });
    expect(pickupCancellationNotice(reservation({ status: 'cancelled', lifecycle }))).toBeNull();
    expect(pickupCancellationNotice(reservation({ status: 'cancelled', lifecycle: { ...lifecycle, autoCancelledAt: '2026-12-12T03:30:00Z' } })))
      .toMatchObject({ kind: 'cancelled', title: '自動キャンセル済み', deadline: null });
  });
});
