import type { PickupChatMessage, PickupChatPage } from '../../shared/commerce';

export interface ReservationChatHistory {
  messages: PickupChatMessage[];
  nextCursor: string | null;
  loaded: boolean;
}

export const emptyReservationChat = (): ReservationChatHistory => ({ messages: [], nextCursor: null, loaded: false });

/** Never render another reservation's text, including an accidentally mixed server page. */
export function mergeReservationMessages(previous: PickupChatMessage[], incoming: PickupChatMessage[], reservationId: string): PickupChatMessage[] {
  const messages = new Map<string, PickupChatMessage>();
  for (const message of [...previous, ...incoming]) {
    if (!message || message.reservationId !== reservationId || typeof message.id !== 'string'
      || !Number.isSafeInteger(message.sequence) || message.sequence < 1
      || !['customer', 'staff'].includes(message.senderRole) || typeof message.text !== 'string') continue;
    messages.set(message.id, message);
  }
  return [...messages.values()].sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id));
}

/** Retain already-loaded older pages while polling; restart pagination after a missed full page. */
export function applyReservationChatPage(previous: ReservationChatHistory, page: PickupChatPage, reservationId: string, older = false): ReservationChatHistory {
  const incoming = mergeReservationMessages([], page.messages, reservationId);
  const hasOverlap = incoming.some(message => previous.messages.some(old => old.id === message.id));
  const reset = !previous.loaded || !page.canSend || (!older && (!incoming.length || (incoming.length >= 50 && !hasOverlap)));
  return {
    messages: mergeReservationMessages(reset ? [] : previous.messages, incoming, reservationId),
    nextCursor: reset || older ? page.nextCursor : previous.nextCursor,
    loaded: true,
  };
}

export function chatSenderLabel(role: PickupChatMessage['senderRole'], staffView: boolean): string {
  return role === 'staff' ? 'お店' : staffView ? 'お客様' : 'あなた';
}
