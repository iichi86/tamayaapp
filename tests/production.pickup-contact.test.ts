import { describe, expect, it } from 'vitest';
import { normalizePickupName, normalizePickupPhone } from '../shared/pickupContact';

describe('pickup contact input', () => {
  it('accepts a personal name without changing the account nickname or letter forms', () => {
    expect(normalizePickupName('  山田 花子  ')).toBe('山田 花子');
    expect(normalizePickupName('Anne-Marie O’Neil')).toBe('Anne-Marie O’Neil');
    expect(normalizePickupName('あ'.repeat(80))).toHaveLength(80);
    for (const value of ['', '　 ', 'あ'.repeat(81), '山田\n花子', '山田\u0000花子', null, 123]) {
      expect(normalizePickupName(value)).toBeNull();
    }
  });
  it.each(['09012345678', '090-1234-5678', '０９０－１２３４－５６７８', '090（1234）5678', '090 1234 5678', '090ー1234ー5678'])('normalizes a pasted or formatted phone number: %s', value => {
    expect(normalizePickupPhone(value)).toBe('09012345678');
  });
  it('accepts domestic fixed-line numbers and international numbers with a country prefix', () => {
    expect(normalizePickupPhone('03-1234-5678')).toBe('0312345678');
    expect(normalizePickupPhone('0120-123-456')).toBe('0120123456');
    expect(normalizePickupPhone('+81 90 1234 5678')).toBe('+819012345678');
    expect(normalizePickupPhone('+44 20 7946 0018')).toBe('+442079460018');
  });
  it.each(['', '090', '090123456', '090123456789', '1234567890', '+0123456789', '++819012345678', '+81901234567890123', 'tel:09012345678', '09012345678<script>', '090abc12345678', '090#1234*5678', '0'.repeat(65), null, 9012345678])('rejects an incomplete or unsafe phone value: %j', value => {
    expect(normalizePickupPhone(value)).toBeNull();
  });
});
