import type { PickupReservation, ReservationStatus } from '../../shared/commerce';

const statusLabels: Record<ReservationStatus, string> = {
  requested: 'お店の確認待ち', approved: '取り置き確定',
  rejected: '今回はお受けできませんでした', cancelled: 'キャンセル済み', expired: '受付期限切れ',
  collected: 'お受け取り済み', awaiting_payment: '店舗にご確認ください', paid: '店舗にご確認ください',
  refund_required: '店舗にご確認ください', refunded: '店舗にご確認ください',
};

export const reservationStatusLabel = (status: ReservationStatus) => statusLabels[status] ?? '状態を確認中';
export const yen = (value: number) => `${value.toLocaleString('ja-JP')}円`;

export function pickupDateTime(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '日時を確認してください';
  return date.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** The store uses Japan time even when a device is set to another time zone. */
export function defaultPickupFields(now = Date.now()): { date: string; time: string } {
  const futureJst = new Date(now + 60 * 60_000 + 9 * 60 * 60_000).toISOString();
  return { date: futureJst.slice(0, 10), time: futureJst.slice(11, 16) };
}

/** Quick choices follow the shop's calendar even when the phone is abroad. */
export function pickupDateChoices(now = Date.now()): { value: string; label: string; detail: string }[] {
  const today = new Date(now + 9 * 60 * 60_000).toISOString().slice(0, 10);
  const midnight = Date.parse(`${today}T00:00:00+09:00`);
  return ['今日', '明日', '明後日'].map((label, offset) => {
    const instant = new Date(midnight + offset * 86_400_000);
    return {
      value: new Date(instant.getTime() + 9 * 60 * 60_000).toISOString().slice(0, 10),
      label,
      detail: instant.toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', weekday: 'short' }),
    };
  });
}

export function parsePickupDateTime(date: string, time: string, now = Date.now()): string {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  const t = /^(\d{2}):(\d{2})$/.exec(time.trim());
  if (!d || !t) throw new Error('受取希望日をYYYY-MM-DD、時刻をHH:mmで入力してください。');
  const [year, month, day, hour, minute] = [Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2])];
  if (year < 2000 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59) throw new Error('受取希望日時を確認してください。');
  const jst = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(jst);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) throw new Error('受取希望日時を確認してください。');
  const timestamp = jst - 9 * 60 * 60_000;
  if (timestamp <= now) throw new Error('これからの受取希望日時を入力してください。');
  return new Date(timestamp).toISOString();
}

export function positiveWholeNumber(input: string, label: string, maximum: number): number {
  const normalized = input.trim().replace(/[０-９]/g, (character) => String(character.charCodeAt(0) - 0xff10));
  if (!/^\d+$/.test(normalized)) throw new Error(`${label}は整数で入力してください。`);
  const value = Number(normalized);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`${label}は1〜${maximum.toLocaleString('ja-JP')}で入力してください。`);
  return value;
}

export function mergeReservation(rows: PickupReservation[], next: PickupReservation): PickupReservation[] {
  const previous = rows.find((row) => row.id === next.id);
  if (previous && previous.version > next.version) return rows;
  return [next, ...rows.filter((row) => row.id !== next.id)].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function isCommerceAccessError(cause: unknown): boolean {
  const error = cause as { status?: number; code?: string } | null;
  return Boolean(error && ([401, 403, 410].includes(error.status ?? 0)
    || ['FORBIDDEN', 'UNAUTHENTICATED', 'ACCOUNT_CHANGED', 'ACCOUNT_DELETING'].includes(error.code ?? '')));
}
