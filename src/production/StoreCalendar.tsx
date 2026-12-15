import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { CALENDAR_FUTURE_MONTHS, CALENDAR_PAST_MONTHS, currentCalendarMonth, isCalendarDate, japanCalendarDate, regularCalendarDay, shiftCalendarMonth, type StoreCalendarApi, type StoreCalendarDay, type StoreCalendarMonth } from '../../shared/storeCalendar';
import { Button, Card, Heading, Muted, styles, theme } from '../ui';
import { calendarDateLabel, calendarDayHours, calendarMonthWeeks, calendarMonthLabel, calendarStatusLabel } from './storeCalendarPresentation';

/** Public information only. Hidden tabs and stale reads cannot publish a month. */
export function useStoreCalendarMonth(api: StoreCalendarApi, month: string, active: boolean, refreshKey = 0, onPermissionLost?: (cause: unknown) => void) {
  const [record, setRecord] = useState<{ month: string; value: StoreCalendarMonth } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const visible = useRef(active); visible.current = active;
  const version = useRef(0);
  const permissionLost = useRef(onPermissionLost); permissionLost.current = onPermissionLost;
  const load = useCallback(async () => {
    if (!alive.current || !visible.current) return;
    const token = ++version.current;
    const isCurrent = () => alive.current && visible.current && version.current === token;
    setLoading(true); setError(null);
    try {
      const value = await api.getMonth(month);
      if (!isCurrent()) return;
      if (value.month !== month || value.timeZone !== 'Asia/Tokyo' || !Array.isArray(value.days)) throw new Error('営業日の表示を確認できませんでした。もう一度更新してください。');
      setRecord({ month, value });
    } catch (cause) {
      if (!isCurrent()) return;
      setRecord(null);
      setError(cause instanceof Error ? cause.message : '営業日を読み込めませんでした。もう一度更新してください。');
      const status = (cause as { status?: number } | null)?.status;
      if (status === 401 || status === 403 || status === 410) permissionLost.current?.(cause);
    } finally { if (isCurrent()) setLoading(false); }
  }, [api, month]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; version.current++; }; }, []);
  useEffect(() => {
    if (!active) { version.current++; setLoading(false); return; }
    void load();
    return () => { version.current++; };
  }, [active, load, refreshKey]);
  const cancelReads = useCallback(() => { version.current++; setLoading(false); }, []);
  const replaceDay = useCallback((day: StoreCalendarDay) => {
    setRecord(previous => {
      if (!previous || !previous.value.ready || day.date.slice(0, 7) !== previous.month) return previous;
      const existing = previous.value.days.find(item => item.date === day.date);
      if (existing && existing.version > day.version) return previous;
      return { ...previous, value: { ...previous.value, days: [...previous.value.days.filter(item => item.date !== day.date), day].sort((a, b) => a.date.localeCompare(b.date)) } };
    });
  }, []);
  return { data: record?.month === month ? record.value : null, loading, error, load, cancelReads, replaceDay };
}

export function calendarDayAt(data: StoreCalendarMonth | null, date: string): StoreCalendarDay {
  return data?.days.find(item => item.date === date) ?? regularCalendarDay(date, null);
}

function adjacentMonth(month: string, delta: number): string | null {
  try { return shiftCalendarMonth(month, delta); } catch { return null; }
}

export function CalendarMonthView({ month, data, selectedDate, onSelectDate, onChangeMonth, disabled = false, navigationDisabled = disabled }: {
  month: string; data: StoreCalendarMonth | null; selectedDate: string;
  onSelectDate(date: string): void; onChangeMonth(month: string): void; disabled?: boolean; navigationDisabled?: boolean;
}) {
  const today = japanCalendarDate();
  const firstMonth = adjacentMonth(currentCalendarMonth(), -CALENDAR_PAST_MONTHS) ?? currentCalendarMonth();
  const lastMonth = adjacentMonth(currentCalendarMonth(), CALENDAR_FUTURE_MONTHS) ?? currentCalendarMonth();
  const earlier = adjacentMonth(month, -1), later = adjacentMonth(month, 1);
  const previous = earlier && earlier >= firstMonth && earlier <= lastMonth ? earlier : null;
  const next = later && later >= firstMonth && later <= lastMonth ? later : null;
  const weeks = calendarMonthWeeks(month);
  return <View style={s.month}>
    <View style={s.monthHeading}>
      <Pressable accessibilityRole="button" accessibilityLabel="前の月を表示" disabled={navigationDisabled || !previous}
        accessibilityState={{ disabled: navigationDisabled || !previous }} onPress={() => { if (!navigationDisabled && previous) onChangeMonth(previous); }} style={[s.monthButton, (navigationDisabled || !previous) && s.disabled]}><Text style={s.monthArrow}>‹</Text></Pressable>
      <Text accessibilityRole="header" style={s.monthTitle}>{calendarMonthLabel(month)}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="次の月を表示" disabled={navigationDisabled || !next}
        accessibilityState={{ disabled: navigationDisabled || !next }} onPress={() => { if (!navigationDisabled && next) onChangeMonth(next); }} style={[s.monthButton, (navigationDisabled || !next) && s.disabled]}><Text style={s.monthArrow}>›</Text></Pressable>
    </View>
    {month !== currentCalendarMonth() && <Button label="今月を表示" variant="ghost" disabled={navigationDisabled} style={{ minHeight: 48, paddingVertical: 8 }} onPress={() => { if (!navigationDisabled) onChangeMonth(currentCalendarMonth()); }} />}
    {data?.ready && <>
    <View testID="calendar-weekdays" style={s.week}>{['日', '月', '火', '水', '木', '金', '土'].map(day => <Text key={day} style={s.weekday}>{day}</Text>)}</View>
    <View style={s.grid}>
      {/* Explicit seven-cell rows keep native layout rounding from wrapping Saturday. */}
      {weeks.map((week, weekIndex) => <View key={`week-${weekIndex}`} testID={`calendar-week-${weekIndex}`} style={s.weekRow}>{week.map((date, index) => {
        if (!date) return <View key={`empty-${index}`} style={s.cellSpace} />;
        const day = calendarDayAt(data, date), selected = date === selectedDate;
        const hours = calendarDayHours(day);
        return <Pressable key={date} testID={`calendar-day-${date}`} accessible accessibilityRole="button"
          accessibilityLabel={`${calendarDateLabel(date)}、${calendarStatusLabel(day)}${hours ? `、${hours}` : ''}${date === today ? '、今日' : ''}${day.source === 'override' ? '、変更あり' : ''}`}
          accessibilityHint="この日の営業内容を表示します" accessibilityState={{ selected, disabled }} aria-pressed={selected} disabled={disabled}
          onPress={() => { if (!disabled) onSelectDate(date); }}
          style={[s.cell, day.status === 'closed' && s.closedCell, selected && s.selectedCell, disabled && s.disabled]}>
          <View style={[s.dayNumberWrap, date === today && s.todayRing]}><Text maxFontSizeMultiplier={1.5} style={[s.dayNumber, day.status === 'closed' && s.closedText]}>{Number(date.slice(-2))}</Text></View>
          <Text maxFontSizeMultiplier={1.5} style={[s.cellStatus, day.status === 'closed' && s.closedText]}>{day.status === 'open' ? '営' : day.status === 'closed' ? '休' : '未'}</Text>
        </Pressable>;
      })}</View>)}
    </View>
    <View style={s.legend}><Text style={s.legendText}>営：営業</Text><Text style={[s.legendText, s.closedText]}>休：休業</Text><Text style={s.legendText}>未：未設定</Text><Text style={s.legendText}>○：今日</Text></View>
    </>}
  </View>;
}

export function CalendarDayDetails({ day }: { day: StoreCalendarDay }) {
  const hours = calendarDayHours(day);
  return <View testID="calendar-day-details" style={s.dayDetails}>
    <Text style={styles.label}>{calendarDateLabel(day.date)}</Text>
    <View style={s.detailStatusRow}><Text style={[s.detailStatus, day.status === 'closed' && s.closedText]}>{calendarStatusLabel(day)}</Text>{day.source === 'override' ? <Text style={s.changeTag}>この日の変更</Text> : day.status !== 'unknown' ? <Text style={s.changeTag}>基本の予定</Text> : null}</View>
    {hours ? <Text style={styles.body}>{hours}</Text> : day.status === 'unknown' ? <Muted>営業予定はまだ設定されていません。</Muted> : day.status === 'open' ? <Muted>営業時間は店舗へご確認ください。</Muted> : <Muted>この日はお休みです。</Muted>}
    {day.note ? <Text style={styles.body}>{day.note}</Text> : null}
  </View>;
}

export function StoreCalendar({ api, active = true, refreshKey = 0 }: { api: StoreCalendarApi; active?: boolean; refreshKey?: number }) {
  const [month, setMonth] = useState(currentCalendarMonth);
  const [selectedDate, setSelectedDate] = useState(japanCalendarDate);
  const calendar = useStoreCalendarMonth(api, month, active, refreshKey);
  const changeMonth = (next: string) => {
    if (!active) return;
    setMonth(next); const today = japanCalendarDate(); setSelectedDate(today.startsWith(next + '-') ? today : next + '-01');
  };
  return <Card testID="business-calendar-customer" style={s.card}>
    <Heading>営業日カレンダー</Heading>
    <Muted>日付を選ぶと、その日の営業時間やお知らせを確認できます。</Muted>
    {calendar.loading && <View style={s.loading}><ActivityIndicator color={theme.green} /><Muted>営業日を確認しています</Muted></View>}
    {calendar.error && <Text accessibilityRole="alert" style={styles.error}>{calendar.error}</Text>}
    <CalendarMonthView month={month} data={calendar.data} selectedDate={selectedDate} onSelectDate={setSelectedDate} onChangeMonth={changeMonth} disabled={!active || calendar.loading} navigationDisabled={!active} />
    {calendar.data?.ready ? <>
      {isCalendarDate(selectedDate) && <CalendarDayDetails day={calendarDayAt(calendar.data, selectedDate)} />}
      <Muted>表示は日本時間です。臨時の変更もこのカレンダーでご確認ください。</Muted>
    </> : !calendar.loading && !calendar.error ? <Muted>営業日カレンダーは準備中です。営業時間はお店の情報をご確認ください。</Muted> : null}
    <Button label="営業日を更新" variant="secondary" loading={calendar.loading} disabled={!active} onPress={() => { void calendar.load(); }} />
  </Card>;
}

export const storeCalendarStyles = StyleSheet.create({
  card: { padding: 16, gap: 16 },
  month: { gap: 6 }, monthHeading: { flexDirection: 'row', alignItems: 'center', gap: 8, justifyContent: 'space-between' },
  monthButton: { minWidth: 48, minHeight: 48, borderWidth: 1, borderColor: theme.line, borderRadius: 24, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.pale },
  monthArrow: { fontFamily: theme.bodyFont, fontSize: 27, lineHeight: 32, color: theme.green },
  monthTitle: { flexShrink: 1, textAlign: 'center', fontFamily: theme.bodyFont, fontSize: 20, lineHeight: 30, color: theme.ink, fontWeight: '600' },
  week: { flexDirection: 'row', paddingTop: 8 }, weekday: { flex: 1, minWidth: 0, textAlign: 'center', fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 23, color: theme.muted },
  grid: { flexDirection: 'column' }, weekRow: { flexDirection: 'row' }, cellSpace: { flex: 1, minWidth: 0, minHeight: 58, borderWidth: 1, borderColor: 'transparent' },
  cell: { flex: 1, minWidth: 0, minHeight: 58, paddingVertical: 4, borderWidth: 1, borderColor: theme.white, borderRadius: 9, alignItems: 'center', justifyContent: 'center', gap: 1 },
  selectedCell: { borderColor: theme.green, backgroundColor: theme.pale }, closedCell: { backgroundColor: '#FBECEF' },
  dayNumberWrap: { minWidth: 27, minHeight: 27, borderWidth: 1, borderColor: 'transparent', borderRadius: 14, alignItems: 'center', justifyContent: 'center' }, todayRing: { borderColor: theme.green },
  dayNumber: { fontFamily: theme.bodyFont, fontSize: 16, lineHeight: 24, color: theme.ink, fontWeight: '600' },
  cellStatus: { fontFamily: theme.bodyFont, fontSize: 11, lineHeight: 18, color: theme.green }, closedText: { color: theme.danger },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, paddingTop: 8 }, legendText: { fontFamily: theme.bodyFont, fontSize: 12, lineHeight: 21, color: theme.muted },
  dayDetails: { padding: 14, gap: 7, borderWidth: 1, borderColor: theme.line, borderRadius: 12, backgroundColor: theme.cream },
  detailStatusRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }, detailStatus: { fontFamily: theme.bodyFont, fontSize: 21, lineHeight: 31, color: theme.green, fontWeight: '600' },
  changeTag: { fontFamily: theme.bodyFont, fontSize: 12, lineHeight: 20, color: theme.green, paddingHorizontal: 8, paddingVertical: 3, backgroundColor: theme.pale, borderRadius: 6 },
  loading: { flexDirection: 'row', alignItems: 'center', gap: 10 }, disabled: { opacity: .5 },
});
const s = storeCalendarStyles;
