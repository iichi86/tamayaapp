import { describe, expect, it } from 'vitest';
import { createHidScanBuffer, HID_SCAN_FRAME_TIMEOUT_MS, HID_SCAN_MAX_LENGTH, isHidMemberQr } from '../src/production/hidScanInput';

const first = 'tamaya-member:v2.cGF5bG9hZA.c2lnbmF0dXJl';
const second = 'tamaya-member:v1.b3RoZXI.c2lnbmF0dXJl';

describe('HID member QR framing', () => {
  it.each(['\n', '\r', '\r\n'])('requires the scanner delimiter %j and tolerates fragmented input', delimiter => {
    const input = createHidScanBuffer();
    expect(input.append(first.slice(0, 10), 100)).toEqual([]);
    expect(input.append(first.slice(10), 400)).toEqual([]);
    expect(input.append(delimiter, 450)).toEqual([{ kind: 'scan', qr: first }]);
    expect(input.append('\r\n', 460)).toEqual([]);
  });

  it('does not depend on a fast burst of keyboard events', () => {
    const input = createHidScanBuffer();
    for (const [index, character] of [...first].entries()) expect(input.append(character, index * 400)).toEqual([]);
    expect(input.append('\n', first.length * 400)).toEqual([{ kind: 'scan', qr: first }]);
  });

  it.each(['https://example.test/pay', ' member', first + ' ', ' ' + first,
    first.replace(':v2.', ':v3.'), first + '\t', first + 'あ', 'tamaya-member:v2..sig'])('rejects non-membership or altered data %j', value => {
    const input = createHidScanBuffer();
    expect(input.append(value + '\n', 100)).toEqual([{ kind: 'invalid' }]);
  });

  it('rejects an oversized frame through its delimiter and accepts a fresh later frame', () => {
    const input = createHidScanBuffer();
    expect(input.append('x'.repeat(HID_SCAN_MAX_LENGTH + 1), 100)).toEqual([]);
    expect(input.append(first + '\n', 200)).toEqual([{ kind: 'invalid' }]);
    expect(input.append(second + '\n', 300)).toEqual([{ kind: 'scan', qr: second }]);
  });

  it('also rejects an overflow delivered all at once', () => {
    expect(createHidScanBuffer().append('x'.repeat(HID_SCAN_MAX_LENGTH + 1) + first + '\n'))
      .toEqual([{ kind: 'invalid' }]);
  });

  it('rejects a frame that expires while waiting for Enter', () => {
    const input = createHidScanBuffer();
    input.append(first, 100);
    expect(input.append('\n', 101 + HID_SCAN_FRAME_TIMEOUT_MS)).toEqual([{ kind: 'invalid' }]);
  });

  it('discards a late fragment through its delimiter instead of accepting its valid-looking suffix', () => {
    const input = createHidScanBuffer();
    input.append('old', 100);
    expect(input.append(first, 101 + HID_SCAN_FRAME_TIMEOUT_MS)).toEqual([]);
    expect(input.append('\n', 102 + HID_SCAN_FRAME_TIMEOUT_MS)).toEqual([{ kind: 'invalid' }]);
    expect(input.append(second + '\n', 103 + HID_SCAN_FRAME_TIMEOUT_MS)).toEqual([{ kind: 'scan', qr: second }]);
  });

  it('erases partial or overflowed frames on a pause, blur or account change', () => {
    const input = createHidScanBuffer();
    input.append(first.slice(0, 12), 100);
    input.reset();
    expect(input.append(first.slice(12) + '\n', 200)).toEqual([{ kind: 'invalid' }]);
    input.append('x'.repeat(HID_SCAN_MAX_LENGTH + 1), 300);
    input.reset();
    expect(input.append(second + '\n', 400)).toEqual([{ kind: 'scan', qr: second }]);
  });

  it('separates symbols in a batch without treating the CRLF half as a new symbol', () => {
    expect(createHidScanBuffer().append(first + '\r\n' + second + '\r\n'))
      .toEqual([{ kind: 'scan', qr: first }, { kind: 'scan', qr: second }]);
  });

  it('accepts the exact maximum length and rejects one character over it', () => {
    const value = 'tamaya-member:v2.' + 'a'.repeat(HID_SCAN_MAX_LENGTH - 'tamaya-member:v2.'.length - 2) + '.s';
    expect(value.length).toBe(HID_SCAN_MAX_LENGTH);
    expect(isHidMemberQr(value)).toBe(true);
    expect(isHidMemberQr(value + 's')).toBe(false);
    expect(createHidScanBuffer().append(value + '\n')).toEqual([{ kind: 'scan', qr: value }]);
  });
});
