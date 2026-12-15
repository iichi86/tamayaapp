import { describe, expect, it } from 'vitest';
import { calendarDateLabel, calendarDayHours, calendarMonthCells, calendarMonthWeeks, calendarMonthLabel, calendarStatusLabel } from '../src/production/storeCalendarPresentation';

describe('business calendar presentation', () => {
  it('aligns real dates under Sunday through Saturday without showing adjacent month dates', () => {
    const cells = calendarMonthCells('2026-12');
    expect(cells.slice(0, 3)).toEqual([null, null, '2026-12-01']);
    expect(cells.length % 7).toBe(0);
    expect(cells.filter(Boolean)).toHaveLength(31);
    expect(cells.filter(Boolean).at(-1)).toBe('2026-12-31');
    expect(cells.every(date => date === null || date.startsWith('2026-12-'))).toBe(true);
  });
  it('keeps leap day and a four-week February on the right weekday', () => {
    const leap = calendarMonthCells('2028-02');
    expect(leap.indexOf('2028-02-29') % 7).toBe(2);
    expect(leap.filter(Boolean)).toHaveLength(29);
    const short = calendarMonthCells('2026-02');
    expect(short).toHaveLength(28);
    expect(short[0]).toBe('2026-02-01');
  });
  it('builds complete seven-day weeks for every month shape, keeping blanks in their weekday columns', () => {
    for (const year of [2026, 2027, 2028]) for (let number = 1; number <= 12; number++) {
      const month = `${year}-${String(number).padStart(2, '0')}`;
      const weeks = calendarMonthWeeks(month);
      expect(weeks.length).toBeGreaterThanOrEqual(4);
      expect(weeks.length).toBeLessThanOrEqual(6);
      expect(weeks.flat()).toEqual(calendarMonthCells(month));
      for (const week of weeks) {
        expect(week).toHaveLength(7);
        week.forEach((date, column) => {
          if (date) expect(new Date(`${date}T00:00:00.000Z`).getUTCDay()).toBe(column);
        });
      }
    }
    expect(calendarMonthWeeks('2026-12')[2][2]).toBe('2026-12-15');
    expect(calendarMonthWeeks('2027-12')[2][3]).toBe('2027-12-15');
  });
  it('does not normalize invalid dates or malformed month input into a different calendar', () => {
    for (const value of ['', '2026-13', '2026-00', '2026-2', '2026/12', '2026-12-01']) {
      expect(calendarMonthCells(value)).toEqual([]); expect(calendarMonthWeeks(value)).toEqual([]); expect(calendarMonthLabel(value)).toBe('');
    }
    for (const value of ['2026-02-29', '2026-04-31', '2026-12-32', '2026-1-1']) expect(calendarDateLabel(value)).toBe('');
  });
  it('labels the shop date without shifting it through a phone timezone or daylight-saving boundary', () => {
    expect(calendarMonthLabel('2027-01')).toBe('2027年1月');
    expect(calendarDateLabel('2027-01-01')).toBe('2027年1月1日（金）');
    expect(calendarDateLabel('2028-02-29')).toBe('2028年2月29日（火）');
    expect(calendarDateLabel('2026-03-08')).toBe('2026年3月8日（日）');
    expect(calendarDateLabel('2026-12-15')).toBe('2026年12月15日（火）');
    expect(calendarDateLabel('2027-12-15')).toBe('2027年12月15日（水）');
  });
  it('never labels an unknown day as open or shows old hours on a closed day', () => {
    expect(calendarStatusLabel({ status: 'unknown' })).toBe('未設定');
    expect(calendarDayHours({ status: 'unknown', opensAt: '10:00', closesAt: '19:00' })).toBeNull();
    expect(calendarDayHours({ status: 'closed', opensAt: '10:00', closesAt: '19:00' })).toBeNull();
    expect(calendarDayHours({ status: 'open', opensAt: null, closesAt: '19:00' })).toBeNull();
    expect(calendarDayHours({ status: 'open', opensAt: '10:00', closesAt: '19:00' })).toBe('10:00〜19:00');
  });
});
