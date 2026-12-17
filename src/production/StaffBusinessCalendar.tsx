import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Keyboard, Pressable, StyleSheet, Text, View } from 'react-native';
import { currentCalendarMonth, japanCalendarDate, type SaveStoreCalendarDay, type StoreCalendarApi, type StoreCalendarDay, type StoreCalendarRegular } from '../../shared/storeCalendar';
import { Button, Card, Heading, Muted, styles, theme } from '../ui';
import { CommerceField } from './CommerceUi';
import { CalendarDayDetails, CalendarMonthView, calendarDayAt, storeCalendarStyles, useStoreCalendarMonth } from './StoreCalendar';
import { calendarDateLabel } from './storeCalendarPresentation';

export interface StaffBusinessCalendarProps {
  api: StoreCalendarApi;
  /** Current staff account scopes transient editing state; never a server identity claim. */
  accountKey: string;
  active?: boolean;
  refreshKey?: number;
  onBusyChange?(busy: boolean): void;
  onPermissionLost?(cause: unknown): void;
}
interface CalendarDraft {
  date: string; expectedVersion: number; status: SaveStoreCalendarDay['status']; opensAt: string; closesAt: string; note: string;
}
function draftFor(day: StoreCalendarDay, regular: StoreCalendarRegular | null): CalendarDraft {
  return { date: day.date, expectedVersion: day.version, status: day.source === 'override' && day.status !== 'unknown' ? day.status : 'default',
    opensAt: day.opensAt ?? regular?.opensAt ?? '', closesAt: day.closesAt ?? regular?.closesAt ?? '', note: day.source === 'override' ? day.note : '' };
}
const validTime = (value: string) => /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value);

export function StaffBusinessCalendar(props: StaffBusinessCalendarProps) {
  return <StaffCalendarSession key={props.accountKey} {...props} />;
}

function StaffCalendarSession({ api, active = true, refreshKey = 0, onBusyChange, onPermissionLost }: StaffBusinessCalendarProps) {
  const [month, setMonth] = useState(currentCalendarMonth);
  const [selectedDate, setSelectedDate] = useState(japanCalendarDate);
  const calendar = useStoreCalendarMonth(api, month, active, 0, onPermissionLost);
  const [draft, setDraft] = useState<CalendarDraft | null>(null);
  const draftRef = useRef(draft); draftRef.current = draft;
  const dirty = useRef(false);
  const [saving, setSaving] = useState(false);
  const [conflicted, setConflicted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const lock = useRef(false);
  const pendingRefresh = useRef(false);
  const previousRefreshKey = useRef(refreshKey);
  const conflictedRef = useRef(conflicted); conflictedRef.current = conflicted;
  const alive = useRef(true);
  const visible = useRef(active); visible.current = active;
  const operationVersion = useRef(0);
  const busyCallback = useRef(onBusyChange); busyCallback.current = onBusyChange;
  const accessCallback = useRef(onPermissionLost); accessCallback.current = onPermissionLost;
  const applyDraft = useCallback((day: StoreCalendarDay, regular: StoreCalendarRegular | null) => {
    const next = draftFor(day, regular); draftRef.current = next; setDraft(next); conflictedRef.current = false; setConflicted(false);
  }, []);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; operationVersion.current++; if (lock.current) busyCallback.current?.(false); };
  }, []);
  useEffect(() => {
    if (!calendar.data?.ready || lock.current) return;
    if (draftRef.current?.date !== selectedDate || !dirty.current) applyDraft(calendarDayAt(calendar.data, selectedDate), calendar.data.regular);
  }, [calendar.data, selectedDate, applyDraft]);

  function updateDraft(update: Partial<CalendarDraft>) {
    if (lock.current || !visible.current || !draftRef.current) return;
    const next = { ...draftRef.current, ...update }; dirty.current = true; draftRef.current = next; setDraft(next);
    setError(null); setMessage(null);
  }
  function chooseDate(date: string) {
    if (lock.current || !visible.current || calendar.loading) return;
    Keyboard.dismiss(); dirty.current = false; setSelectedDate(date); setError(null); setMessage(null);
  }
  function chooseMonth(next: string) {
    if (lock.current || !visible.current) return;
    Keyboard.dismiss(); dirty.current = false; draftRef.current = null; setDraft(null);
    const today = japanCalendarDate(); setSelectedDate(today.startsWith(next + '-') ? today : next + '-01');
    setMonth(next); setError(null); setMessage(null); setConflicted(false);
  }
  function reload() {
    if (!visible.current) return;
    if (lock.current) { pendingRefresh.current = true; return; }
    pendingRefresh.current = false;
    // A normal pull keeps the unsaved draft. A conflict reload starts from the
    // newer server version rather than silently rebasing the rejected input.
    if (conflictedRef.current) {
      dirty.current = false; draftRef.current = null; setDraft(null); setConflicted(false);
    }
    setError(null); setMessage(null);
    void calendar.load();
  }
  useEffect(() => {
    if (previousRefreshKey.current === refreshKey) return;
    previousRefreshKey.current = refreshKey;
    reload();
  }, [refreshKey]);
  async function save() {
    const input = draftRef.current;
    if (!input || lock.current || !visible.current || calendar.loading || !calendar.data?.ready || conflicted) return;
    const opensAt = input.opensAt.trim(), closesAt = input.closesAt.trim();
    if (input.status === 'open' && (!validTime(opensAt) || !validTime(closesAt) || opensAt >= closesAt)) {
      setError('開店・閉店時刻を「10:00」の形式で入力し、閉店時刻を開店時刻より後にしてください。'); return;
    }
    lock.current = true; calendar.cancelReads(); setSaving(true); setError(null); setMessage(null);
    busyCallback.current?.(true);
    const operation = ++operationVersion.current;
    const isCurrent = () => alive.current && operationVersion.current === operation;
    const payload: SaveStoreCalendarDay = { expectedVersion: input.expectedVersion, status: input.status,
      note: input.status === 'default' ? '' : input.note.trim(),
      ...(input.status === 'open' ? { opensAt, closesAt } : {}) };
    try {
      const saved = await api.saveDay(input.date, payload);
      if (!isCurrent()) return;
      if (saved.date !== input.date || saved.version < input.expectedVersion) throw new Error('保存結果を確認できませんでした。最新の営業日を確認してください。');
      calendar.replaceDay(saved); dirty.current = false; applyDraft(saved, calendar.data.regular);
      setMessage(`${calendarDateLabel(saved.date)}を保存しました。お客様のカレンダーに反映されます。`);
    } catch (cause) {
      if (!isCurrent()) return;
      const status = (cause as { status?: number } | null)?.status;
      if (status === 409) {
        conflictedRef.current = true; setConflicted(true); setError('ほかの端末で営業日が変更されました。画面を下に引いて最新の内容を読み込んでから、もう一度設定してください。');
      } else setError(cause instanceof Error ? cause.message : '営業日を保存できませんでした。入力内容を残しています。時間をおいて、もう一度お試しください。');
      if (status === 401 || status === 403 || status === 410) accessCallback.current?.(cause);
    } finally {
      lock.current = false;
      if (isCurrent()) {
        setSaving(false); busyCallback.current?.(false);
        if (pendingRefresh.current) reload();
      }
    }
  }
  const currentDraft = draft?.date === selectedDate ? draft : null;
  const disabled = saving || calendar.loading || !active;
  return <Card testID="business-calendar-staff" style={storeCalendarStyles.card}>
    <Heading>営業日を編集</Heading>
    <Muted>日付を選び、営業・休業や時間を設定できます。変更は保存した後にお客様へ表示されます。</Muted>
    {calendar.error && <Text accessibilityRole="alert" style={styles.error}>{calendar.error}</Text>}
    {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    {message && <Text accessibilityRole="alert" style={s.message}>{message}</Text>}
    <CalendarMonthView month={month} data={calendar.data} selectedDate={selectedDate} onSelectDate={chooseDate} onChangeMonth={chooseMonth} disabled={disabled} navigationDisabled={!active || saving} />
    {calendar.data?.ready ? <>
      <CalendarDayDetails day={calendarDayAt(calendar.data, selectedDate)} />
      {currentDraft && <View style={s.editor}>
        <Text accessibilityRole="header" style={s.editorTitle}>{calendarDateLabel(selectedDate)}の設定</Text>
        <View style={s.choices} accessibilityLabel="営業日の設定">
          {([['default', '通常どおり'], ['open', '営業'], ['closed', '休業']] as const).map(([status, label]) => <Pressable key={status}
            accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: currentDraft.status === status, disabled }} aria-pressed={currentDraft.status === status} disabled={disabled}
            style={[s.choice, currentDraft.status === status && s.choiceSelected, disabled && s.disabled]}
            onPress={() => updateDraft({ status, ...(status === 'default' ? { note: '' } : {}) })}>
            <Text style={[s.choiceText, currentDraft.status === status && s.choiceSelectedText]}>{label}</Text>
          </Pressable>)}
        </View>
        {currentDraft.status === 'default' ? <Muted>この日の個別の変更を解除し、基本の営業時間・定休日に戻します。</Muted> : <>
          {currentDraft.status === 'open' && <>
            <CommerceField label="開店時刻" value={currentDraft.opensAt} onChange={opensAt => updateDraft({ opensAt })} editable={!disabled} maxLength={5} placeholder="10:00" hint="24時間表記で入力してください。例：10:00" />
            <CommerceField label="閉店時刻" value={currentDraft.closesAt} onChange={closesAt => updateDraft({ closesAt })} editable={!disabled} maxLength={5} placeholder="19:00" />
          </>}
          <CommerceField label="お客様へのご案内" value={currentDraft.note} onChange={note => updateDraft({ note })} editable={!disabled} maxLength={200} hint="200文字以内で、カレンダーに公開されるご案内を入力してください。例：祝日のため営業します。" />
        </>}
        <Button label="この日を保存" loading={saving} disabled={disabled || conflicted} onPress={() => { void save(); }} />
      </View>}
      <Muted>カレンダーを変更しても、取り置きの承認やキャンセルは自動で行われません。</Muted>
    </> : !calendar.loading && !calendar.error ? <Muted>営業日カレンダーは準備中です。</Muted> : null}
  </Card>;
}

const s = StyleSheet.create({
  editor: { gap: 15, paddingTop: 16, borderTopWidth: 1, borderColor: theme.line },
  editorTitle: { fontFamily: theme.bodyFont, fontSize: 18, lineHeight: 28, color: theme.ink, fontWeight: '600' },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  choice: { flexGrow: 1, minHeight: 48, paddingVertical: 11, paddingHorizontal: 10, borderWidth: 1, borderColor: theme.line, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.white },
  choiceSelected: { backgroundColor: theme.pale, borderColor: theme.green }, choiceText: { fontFamily: theme.bodyFont, fontSize: 15, lineHeight: 24, color: theme.ink }, choiceSelectedText: { color: theme.green, fontWeight: '600' },
  disabled: { opacity: .5 }, message: { fontFamily: theme.bodyFont, fontSize: 16, lineHeight: 27, color: theme.green },
});
