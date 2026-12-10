import type { CommerceCapabilities, PickupReservation, ReservationStatus } from '../../shared/commerce';
import { PICKUP_LIFECYCLE_VERSION, PICKUP_POLICY_VERSION } from '../../shared/commerce';

const statusLabels: Record<ReservationStatus, string> = {
  requested: 'お店の確認待ち', approved: '取り置き確定',
  rejected: '今回はお受けできませんでした', cancelled: 'キャンセル済み', expired: '受付期限切れ',
  collected: 'お受け取り済み', awaiting_payment: '店舗にご確認ください', paid: '店舗にご確認ください',
  refund_required: '店舗にご確認ください', refunded: '店舗にご確認ください',
};

export const reservationStatusLabel = (status: ReservationStatus) => statusLabels[status] ?? '状態を確認中';
export const yen = (value: number) => `${value.toLocaleString('ja-JP')}円`;

/** Missing lifecycle capability is an older server, not consent to a new rule. */
export function pickupPolicyState(capabilities: CommerceCapabilities | null): {
  kind: 'legacy' | 'ready' | 'unavailable'; version: string | null;
} {
  if (capabilities?.pickupLifecycleReady !== true) return { kind: 'legacy', version: null };
  const version = capabilities.pickupPolicyVersion;
  if (capabilities.pickupLifecycleVersion !== PICKUP_LIFECYCLE_VERSION || version !== PICKUP_POLICY_VERSION) return { kind: 'unavailable', version: null };
  return { kind: 'ready', version };
}

/** Server status remains authoritative. A phone clock never cancels a booking. */
export function pickupCancellationNotice(reservation: PickupReservation, staff = false): {
  kind: 'deadline' | 'held' | 'cancelled'; title: string; body: string; deadline: string | null;
} | null {
  const lifecycle = reservation.lifecycle;
  if (!lifecycle || lifecycle.policyVersion !== PICKUP_POLICY_VERSION) return null;
  if (reservation.status === 'cancelled' && lifecycle.autoCancelledAt) return {
    kind: 'cancelled', title: '自動キャンセル済み',
    body: staff ? '受取時刻から30分を過ぎたため、自動キャンセルになりました。お客様との連絡内容を確認してください。'
      : '受取時刻を30分過ぎたため、自動キャンセルされました。ご不明な点はチャットやお電話でお店へご相談ください。', deadline: null,
  };
  if (!['requested', 'approved'].includes(reservation.status)) return null;
  if (lifecycle.autoCancelPaused) return {
    kind: 'held', title: '自動キャンセル停止中',
    body: staff ? reservation.status === 'requested'
      ? '自動キャンセルを停止しています。この依頼はまだ未承認です。受付可否のお返事を確認してください。'
      : '自動キャンセル停止中です。お客様との連絡後、お渡し状況を確認してください。'
      : reservation.status === 'requested'
      ? 'お店が自動キャンセルを止めています。取り置きの確定には、お店の承認が必要です。'
      : 'お店が自動キャンセルを止め、取り置きを継続しています。受取日時のご相談はチャットやお電話でお願いします。',
    deadline: null,
  };
  return {
    kind: 'deadline', title: '自動キャンセル予定',
    body: staff ? '受取希望時刻の30分後に自動キャンセルされます。お客様から連絡がある場合は「自動キャンセルを停止」を押してください。'
      : '受取希望時刻から30分後に自動キャンセルされます。遅れる場合はお店へご連絡ください。メッセージの送信だけでは自動キャンセルは止まりません。',
    deadline: Number.isFinite(Date.parse(lifecycle.autoCancelAt)) ? pickupDateTime(lifecycle.autoCancelAt) : null,
  };
}

/** An uncertain retry may return an already completed or cancelled booking. */
export function pickupRequestResultMessage(reservation: PickupReservation): string {
  if (reservation.status === 'requested') return 'お店へ取り置きを依頼しました。お店の承認後に確定します。お支払いは受取時に店頭でお願いします。';
  if (reservation.status === 'approved') return 'このお取り置きは確定しています。最新の申込状況をご確認ください。';
  if (reservation.status === 'collected') return 'このお取り置きはお受け取り済みです。最新の申込状況をご確認ください。';
  if (reservation.status === 'cancelled') return reservation.lifecycle?.autoCancelledAt
    ? 'このお取り置きは自動キャンセルされています。最新の申込状況をご確認ください。'
    : 'このお取り置きはキャンセルされています。最新の申込状況をご確認ください。';
  if (reservation.status === 'expired') return 'この取り置き依頼は受付期限を過ぎています。最新の申込状況をご確認ください。';
  if (reservation.status === 'rejected') return 'この取り置き依頼について、お店からお受けできない旨の返答があります。最新の申込状況をご確認ください。';
  return '取り置きの最新状況を確認しました。詳しくはお店へご確認ください。';
}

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
