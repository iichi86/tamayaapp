import { describe, expect, it } from 'vitest';
import type { CommerceCapabilities, PickupReservation } from '../shared/commerce';
import { canPayReservation, checkoutNavigationUrl, defaultPickupFields, isCommerceAccessError, mergeReservation, parsePickupDateTime, positiveWholeNumber, reservationStatusLabel } from '../src/production/commercePresentation';

const capabilities: CommerceCapabilities = { schemaReady: true, reservationsEnabled: true, paymentsReady: true, pushEnabled: false, paymentMethods: ['card', 'paypay'], unavailableReason: null };
const reservation = (overrides: Partial<PickupReservation> = {}): PickupReservation => ({
  id: 'reservation-a', offerId: 'offer-a', productName: 'いちご大福', unitPriceYen: 300, quantity: 2, totalAmountYen: 600,
  desiredPickupAt: '2026-12-12T03:00:00.000Z', note: '', status: 'awaiting_payment', version: 2,
  createdAt: '2026-12-11T01:00:00.000Z', updatedAt: '2026-12-11T01:01:00.000Z',
  paymentExpiresAt: '2026-12-11T01:31:00.000Z', paidAt: null, customer: null, ...overrides,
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
  it('accepts whole-number input, including full-width digits, without silently coercing decimals or signs', () => {
    expect(positiveWholeNumber(' １２ ', '数量', 99)).toBe(12);
    for (const value of ['0', '-1', '1.2', '1e2', '100', 'Infinity', '']) expect(() => positiveWholeNumber(value, '数量', 99)).toThrow();
  });
  it('only offers payment after approval and before the server deadline when the real payment capability is ready', () => {
    const now = Date.parse('2026-12-11T01:10:00Z');
    expect(canPayReservation(reservation(), capabilities, now)).toBe(true);
    for (const status of ['requested', 'paid', 'rejected', 'refunded', 'refund_required', 'collected'] as const) {
      expect(canPayReservation(reservation({ status }), capabilities, now)).toBe(false);
    }
    expect(canPayReservation(reservation(), { ...capabilities, paymentsReady: false }, now)).toBe(false);
    expect(canPayReservation(reservation(), { ...capabilities, reservationsEnabled: false }, now)).toBe(false);
    expect(canPayReservation(reservation(), { ...capabilities, paymentMethods: [] }, now)).toBe(false);
    expect(canPayReservation(reservation({ paymentExpiresAt: '2026-12-11T01:10:00Z' }), capabilities, now)).toBe(false);
    expect(canPayReservation(reservation({ paymentExpiresAt: 'not-a-date' }), capabilities, now)).toBe(false);
    expect(canPayReservation(reservation({ totalAmountYen: 0 }), capabilities, now)).toBe(false);
  });
  it('rejects browser-return and credential-bearing navigation tricks instead of treating them as payment', () => {
    expect(checkoutNavigationUrl({ id: 'one', url: 'https://checkout.example.test/session/one', expiresAt: '' })).toBe('https://checkout.example.test/session/one');
    for (const url of ['javascript:alert(1)', 'http://checkout.example.test', '//checkout.example.test', 'https://user:password@checkout.example.test', 'https://checkout.example.test:8080/session']) {
      expect(() => checkoutNavigationUrl({ id: 'one', url, expiresAt: '' })).toThrow();
    }
    expect(reservationStatusLabel('awaiting_payment')).not.toContain('決済済み');
    expect(reservationStatusLabel('refund_required')).not.toContain('確定');
    expect(reservationStatusLabel('refunded')).toBe('返金済み');
  });
  it('does not overwrite a newer paid reservation with a stale approval response', () => {
    const paid = reservation({ status: 'paid', version: 4 });
    expect(mergeReservation([paid], reservation({ version: 2 }))).toEqual([paid]);
    expect(mergeReservation([paid], reservation({ status: 'collected', version: 5 }))[0].status).toBe('collected');
  });
  it('recognizes permission and identity losses for immediate private-view removal', () => {
    expect(isCommerceAccessError({ status: 403 })).toBe(true);
    expect(isCommerceAccessError({ code: 'ACCOUNT_CHANGED' })).toBe(true);
    expect(isCommerceAccessError({ status: 503 })).toBe(false);
  });
});
