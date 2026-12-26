/** HID scanners act as keyboards and finish each decoded symbol with Enter. */
export const HID_SCAN_MAX_LENGTH = 2048;
export const HID_SCAN_FRAME_TIMEOUT_MS = 30_000;

export type HidScanFrame = { kind: 'scan'; qr: string } | { kind: 'invalid' };

export function isHidMemberQr(value: string): boolean {
  return value.length <= HID_SCAN_MAX_LENGTH
    && /^tamaya-member:v[12]\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
}

/**
 * Collect fragments without assuming a scanner's character speed. An oversized
 * or expired frame is discarded through its delimiter, so its tail cannot turn
 * into a different member's code. Nothing is persisted or sent here.
 */
export function createHidScanBuffer() {
  let value = '';
  let startedAt: number | null = null;
  let discarded = false;
  const reset = () => { value = ''; startedAt = null; discarded = false; };
  const append = (chunk: string, now = Date.now()): HidScanFrame[] => {
    const frames: HidScanFrame[] = [];
    for (const character of chunk) {
      if (character === '\r' || character === '\n') {
        // CRLF and repeated Enter produce only the frame that preceded them.
        if (value || discarded) {
          const expired = startedAt !== null && now - startedAt > HID_SCAN_FRAME_TIMEOUT_MS;
          frames.push(!discarded && !expired && isHidMemberQr(value)
            ? { kind: 'scan', qr: value } : { kind: 'invalid' });
        }
        reset();
        continue;
      }
      if (startedAt === null) startedAt = now;
      if (now - startedAt > HID_SCAN_FRAME_TIMEOUT_MS || character < ' ' || character > '~') discarded = true;
      if (discarded) continue;
      if (value.length >= HID_SCAN_MAX_LENGTH) { value = ''; discarded = true; }
      else value += character;
    }
    return frames;
  };
  return { append, reset };
}
