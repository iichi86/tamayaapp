import { calendarDates, isCalendarDate, isCalendarMonth, type StoreCalendarDay } from '../../shared/storeCalendar';

export function calendarMonthCells(month: string): (string | null)[] {
  if (!isCalendarMonth(month)) return [];
  const dates = calendarDates(month);
  const leading = new Date(`${dates[0]}T00:00:00.000Z`).getUTCDay();
  const cells: (string | null)[] = [...Array.from({ length: leading }, () => null), ...dates];
  while (cells.length % 7 !== 0) cells.push(null);
  return cells;
}

export function calendarMonthWeeks(month: string): (string | null)[][] {
  const cells = calendarMonthCells(month);
  return Array.from({ length: cells.length / 7 }, (_, index) => cells.slice(index * 7, index * 7 + 7));
}

export function calendarMonthLabel(month: string): string {
  if (!isCalendarMonth(month)) return '';
  const [year, number] = month.split('-').map(Number);
  return `${year}年${number}月`;
}

export function calendarDateLabel(date: string): string {
  if (!isCalendarDate(date)) return '';
  const [year, month, day] = date.split('-').map(Number);
  const weekday = ['日', '月', '火', '水', '木', '金', '土'][new Date(`${date}T00:00:00.000Z`).getUTCDay()];
  return `${year}年${month}月${day}日（${weekday}）`;
}

export function calendarStatusLabel(day: Pick<StoreCalendarDay, 'status'>): string {
  return day.status === 'open' ? '営業' : day.status === 'closed' ? '休業' : '未設定';
}

export function calendarDayHours(day: Pick<StoreCalendarDay, 'status' | 'opensAt' | 'closesAt'>): string | null {
  if (day.status !== 'open' || !day.opensAt || !day.closesAt) return null;
  return `${day.opensAt}〜${day.closesAt}`;
}
