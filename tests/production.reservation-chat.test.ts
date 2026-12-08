import { describe, expect, it } from 'vitest';
import type { PickupChatMessage, PickupChatPage } from '../shared/commerce';
import { applyReservationChatPage, chatSenderLabel, emptyReservationChat, mergeReservationMessages } from '../src/production/reservationChatPresentation';

const message = (sequence: number, overrides: Partial<PickupChatMessage> = {}): PickupChatMessage => ({
  id: `message-${sequence}`, reservationId: 'reservation-a', sequence, senderRole: 'customer',
  text: `ご連絡${sequence}`, createdAt: '2026-12-07T05:00:00Z', ...overrides,
});
const page = (messages: PickupChatMessage[], nextCursor: string | null = null, canSend = true): PickupChatPage => ({ messages, nextCursor, canSend });

describe('private reservation chat presentation', () => {
  it('merges older, latest and retried messages once in server sequence order', () => {
    expect(mergeReservationMessages([message(3), message(5)], [message(4), message(2), message(3)], 'reservation-a').map(row => row.sequence)).toEqual([2, 3, 4, 5]);
  });
  it('never adds text from another reservation or an invalid sender record to the current thread', () => {
    const result = mergeReservationMessages([], [message(1), message(2, { reservationId: 'other-private-reservation' }), message(3, { senderRole: 'owner' as 'staff' }), message(4, { sequence: NaN })], 'reservation-a');
    expect(result).toEqual([message(1)]);
  });
  it('retains the older-history cursor and already-loaded text while polling an overlapping latest page', () => {
    const previous = { messages: [message(1), message(2), message(3)], nextCursor: 'before-1', loaded: true };
    const result = applyReservationChatPage(previous, page([message(3), message(4)], 'before-3'), 'reservation-a');
    expect(result.messages.map(row => row.sequence)).toEqual([1, 2, 3, 4]);
    expect(result.nextCursor).toBe('before-1');
  });
  it('updates pagination from an older page and finishes it without losing the newest text', () => {
    const previous = { messages: [message(3), message(4)], nextCursor: 'before-3', loaded: true };
    const result = applyReservationChatPage(previous, page([message(1), message(2)]), 'reservation-a', true);
    expect(result.messages.map(row => row.sequence)).toEqual([1, 2, 3, 4]);
    expect(result.nextCursor).toBeNull();
  });
  it('restarts from a full unseen latest page so an offline gap can be fetched using its cursor', () => {
    const previous = { messages: [message(1), message(2)], nextCursor: null, loaded: true };
    const fresh = Array.from({ length: 50 }, (_, index) => message(index + 101));
    const result = applyReservationChatPage(previous, page(fresh, 'before-101'), 'reservation-a');
    expect(result.messages).toEqual(fresh);
    expect(result.nextCursor).toBe('before-101');
  });
  it('clears cached server text when the retention window closes or an authoritative page is empty', () => {
    const previous = { messages: [message(1)], nextCursor: 'old-cursor', loaded: true };
    expect(applyReservationChatPage(previous, page([], null, false), 'reservation-a')).toEqual({ ...emptyReservationChat(), loaded: true });
    expect(applyReservationChatPage(previous, page([]), 'reservation-a').messages).toEqual([]);
  });
  it('uses the server-supplied role and viewer context rather than a self-declared sender name', () => {
    expect(chatSenderLabel('staff', false)).toBe('お店');
    expect(chatSenderLabel('staff', true)).toBe('お店');
    expect(chatSenderLabel('customer', false)).toBe('あなた');
    expect(chatSenderLabel('customer', true)).toBe('お客様');
  });
});
