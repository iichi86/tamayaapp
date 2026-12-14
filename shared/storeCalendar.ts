/** Public store hours. Calendar edits never alter pickup reservations. */
export const CALENDAR_PAST_MONTHS = 12;
export const CALENDAR_FUTURE_MONTHS = 24;
export interface StoreCalendarRegular {
  opensAt: string;
  closesAt: string;
  /** JavaScript weekday numbers: Sunday=0, Monday=1. */
  closedWeekdays: number[];
}
export interface StoreCalendarDay {
  date: string;
  status: 'open' | 'closed' | 'unknown';
  opensAt: string | null;
  closesAt: string | null;
  note: string;
  source: 'regular' | 'override';
  version: number;
  updatedAt: string | null;
}
export interface StoreCalendarMonth {
  ready: boolean;
  month: string;
  timeZone: 'Asia/Tokyo';
  regular: StoreCalendarRegular | null;
  days: StoreCalendarDay[];
}
export interface SaveStoreCalendarDay {
  expectedVersion: number;
  status: 'default' | 'open' | 'closed';
  opensAt?: string | null;
  closesAt?: string | null;
  note: string;
}
export interface StoreCalendarApi {
  getMonth(month: string): Promise<StoreCalendarMonth>;
  saveDay(date: string, input: SaveStoreCalendarDay): Promise<StoreCalendarDay>;
}

export function isCalendarMonth(value: unknown): value is string {
  return typeof value === 'string' && /^(?:19|[2-9][0-9])[0-9]{2}-(?:0[1-9]|1[0-2])$/.test(value);
}
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^(?:19|[2-9][0-9])[0-9]{2}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
export function japanCalendarDate(now: Date | number = Date.now()): string {
  const date = new Date(Number(now) + 9 * 60 * 60 * 1000);
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid calendar clock');
  return date.toISOString().slice(0, 10);
}
export function currentCalendarMonth(now: Date | number = Date.now()): string {
  return japanCalendarDate(now).slice(0, 7);
}
export function shiftCalendarMonth(month: string, delta: number): string {
  if (!isCalendarMonth(month) || !Number.isSafeInteger(delta)) throw new Error('Invalid calendar month');
  const [year, number] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, number - 1 + delta, 1));
  const result = date.toISOString().slice(0, 7);
  if (!isCalendarMonth(result)) throw new Error('Invalid calendar month');
  return result;
}
export function calendarDates(month: string): string[] {
  if (!isCalendarMonth(month)) throw new Error('Invalid calendar month');
  const [year, number] = month.split('-').map(Number);
  const length = new Date(Date.UTC(year, number, 0)).getUTCDate();
  return Array.from({ length }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`);
}
export function isStoreCalendarRegular(value: unknown): value is StoreCalendarRegular {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Partial<StoreCalendarRegular>;
  const time = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
  return typeof row.opensAt === 'string' && time.test(row.opensAt)
    && typeof row.closesAt === 'string' && time.test(row.closesAt) && row.opensAt < row.closesAt
    && Array.isArray(row.closedWeekdays) && row.closedWeekdays.length <= 7
    && row.closedWeekdays.every(day => Number.isInteger(day) && day >= 0 && day <= 6)
    && new Set(row.closedWeekdays).size === row.closedWeekdays.length;
}
export function regularCalendarDay(date: string, regular: StoreCalendarRegular | null): StoreCalendarDay {
  if (!isCalendarDate(date)) throw new Error('Invalid calendar date');
  const weekday = new Date(date + 'T00:00:00.000Z').getUTCDay();
  const status = !regular ? 'unknown' : regular.closedWeekdays.includes(weekday) ? 'closed' : 'open';
  return { date, status, opensAt: status === 'open' ? regular!.opensAt : null,
    closesAt: status === 'open' ? regular!.closesAt : null, note: '', source: 'regular', version: 0, updatedAt: null };
}
