import type { PoolClient } from 'pg';
import type { StoreInfo } from '../../../shared/contracts.js';
import {
  CALENDAR_PAST_MONTHS, CALENDAR_FUTURE_MONTHS, calendarDates, currentCalendarMonth, isCalendarDate, isCalendarMonth,
  isStoreCalendarRegular, regularCalendarDay, shiftCalendarMonth,
  type SaveStoreCalendarDay, type StoreCalendarDay, type StoreCalendarMonth,
} from '../../../shared/storeCalendar.js';
import { DomainError } from '../types.js';

type Connection = Pick<PoolClient, 'query'>;
type CalendarRow = {
  date: string; status: 'default' | 'open' | 'closed'; opens_at: string | null;
  closes_at: string | null; note: string; version: number; updated_at: Date | string;
};
const TIME = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
const fail = (code: string, status: number, message: string): never => { throw new DomainError(code, status, message); };

/** A committed migration marker and its actual table are both required. */
export async function calendarSchemaReady(connection: Connection): Promise<boolean> {
  const result = await connection.query<{ ready: boolean }>(`SELECT
    to_regclass('tamaya.calendar_day_overrides') IS NOT NULL
    AND EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=9)
    AND (SELECT count(*)=8 FROM information_schema.columns
      WHERE table_schema='tamaya' AND table_name='calendar_day_overrides'
      AND column_name IN ('store_id','date','status','opens_at','closes_at','note','version','updated_at')) AS ready`);
  return result.rows[0]?.ready === true;
}

function requireMonth(month: unknown, now: Date): asserts month is string {
  if (!isCalendarMonth(month)) return fail('INVALID_CALENDAR_MONTH', 400, '営業カレンダーの年月を確認してください。');
  const current = currentCalendarMonth(now);
  if (month < shiftCalendarMonth(current, -CALENDAR_PAST_MONTHS) || month > shiftCalendarMonth(current, CALENDAR_FUTURE_MONTHS)) {
    fail('CALENDAR_MONTH_OUT_OF_RANGE', 400, '営業カレンダーは現在の月の12か月前から24か月先まで確認できます。');
  }
}

function regular(store: StoreInfo) {
  const value = store.businessHours;
  return isStoreCalendarRegular(value)
    ? { opensAt: value.opensAt, closesAt: value.closesAt, closedWeekdays: [...value.closedWeekdays] } : null;
}

function viewDay(date: string, store: StoreInfo, row?: CalendarRow): StoreCalendarDay {
  const base = regularCalendarDay(date, regular(store));
  if (!row) return base;
  const version = { version: row.version, updatedAt: new Date(row.updated_at).toISOString() };
  // Keep the last version when a day is reset to its regular schedule. Deleting
  // that row would let an old version-0 editor overwrite a newer staff change.
  if (row.status === 'default') return { ...base, ...version };
  return { date, status: row.status, opensAt: row.opens_at, closesAt: row.closes_at,
    note: row.note, source: 'override', ...version };
}

/** Public monthly read: the caller resolves the configured store first. */
export async function readStoreCalendarMonth(connection: Connection, store: StoreInfo, month: string, now: Date): Promise<StoreCalendarMonth> {
  requireMonth(month, now);
  const baseline = regular(store);
  if (!await calendarSchemaReady(connection)) return { ready: false, month, timeZone: 'Asia/Tokyo', regular: baseline, days: [] };
  const result = await connection.query<CalendarRow>(`SELECT date::text AS date,status,opens_at,closes_at,note,version,updated_at
    FROM tamaya.calendar_day_overrides WHERE store_id=$1 AND date>=$2::date AND date<$3::date ORDER BY date`,
  [store.id, month + '-01', shiftCalendarMonth(month, 1) + '-01']);
  const rows = new Map(result.rows.map(row => [row.date, row]));
  return { ready: true, month, timeZone: 'Asia/Tokyo', regular: baseline,
    days: calendarDates(month).map(date => viewDay(date, store, rows.get(date))) };
}

function normalizeInput(store: StoreInfo, input: SaveStoreCalendarDay) {
  if (!input || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 || input.expectedVersion >= 2_147_483_647
    || !['default', 'open', 'closed'].includes(input.status) || typeof input.note !== 'string') {
    fail('INVALID_CALENDAR_DAY', 400, '営業日の入力内容を確認してください。');
  }
  const note = input.note.trim();
  if ([...note].length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(note)) {
    fail('INVALID_CALENDAR_DAY', 400, '営業日のメモは200文字以内で入力してください。');
  }
  if (input.status === 'default') {
    if (note || input.opensAt != null || input.closesAt != null) fail('INVALID_CALENDAR_DAY', 400, '通常の営業日に戻すときは、個別の営業時間とメモを空にしてください。');
    return { status: input.status, opensAt: null, closesAt: null, note: '' };
  }
  if (input.status === 'closed') {
    if (input.opensAt != null || input.closesAt != null) fail('INVALID_CALENDAR_DAY', 400, '休業日の個別の営業時間は空にしてください。');
    return { status: input.status, opensAt: null, closesAt: null, note };
  }
  const inherit = input.opensAt == null && input.closesAt == null;
  const baseline = regular(store);
  const opensAt = inherit ? baseline?.opensAt : input.opensAt;
  const closesAt = inherit ? baseline?.closesAt : input.closesAt;
  if (typeof opensAt !== 'string' || typeof closesAt !== 'string' || !TIME.test(opensAt) || !TIME.test(closesAt) || opensAt >= closesAt) {
    fail('INVALID_CALENDAR_HOURS', 400, '開店時刻と閉店時刻を00:00〜23:59で入力し、閉店時刻を開店時刻より後にしてください。');
  }
  return { status: input.status, opensAt, closesAt, note };
}

/** Must run inside the existing authenticated, idempotent staff transaction. */
export async function saveStoreCalendarDayInTransaction(connection: Connection, store: StoreInfo, date: string, input: SaveStoreCalendarDay, now: Date): Promise<StoreCalendarDay> {
  if (!isCalendarDate(date)) fail('INVALID_CALENDAR_DATE', 400, '営業日の実在する日付を確認してください。');
  requireMonth(date.slice(0, 7), now);
  const next = normalizeInput(store, input);
  if (!await calendarSchemaReady(connection)) fail('CALENDAR_NOT_READY', 503, '営業カレンダーは現在準備中です。');
  // Serialize different operation IDs editing one day, including its first row.
  await connection.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`calendar-day:${store.id}:${date}`]);
  const previous = (await connection.query<CalendarRow>(`SELECT date::text AS date,status,opens_at,closes_at,note,version,updated_at
    FROM tamaya.calendar_day_overrides WHERE store_id=$1 AND date=$2::date FOR UPDATE`, [store.id, date])).rows[0];
  if ((previous?.version ?? 0) !== input.expectedVersion) fail('CALENDAR_CHANGED', 409, '営業日が更新されています。読み込み直してから保存してください。');
  if (previous && previous.status === next.status && previous.opens_at === next.opensAt && previous.closes_at === next.closesAt && previous.note === next.note) {
    return viewDay(date, store, previous);
  }
  const row = (await connection.query<CalendarRow>(`INSERT INTO tamaya.calendar_day_overrides
    (store_id,date,status,opens_at,closes_at,note,version,updated_at) VALUES($1,$2::date,$3,$4,$5,$6,1,$7)
    ON CONFLICT(store_id,date) DO UPDATE SET status=EXCLUDED.status,opens_at=EXCLUDED.opens_at,
      closes_at=EXCLUDED.closes_at,note=EXCLUDED.note,version=calendar_day_overrides.version+1,updated_at=EXCLUDED.updated_at
    RETURNING date::text AS date,status,opens_at,closes_at,note,version,updated_at`,
  [store.id, date, next.status, next.opensAt, next.closesAt, next.note, now])).rows[0];
  return viewDay(date, store, row);
}
