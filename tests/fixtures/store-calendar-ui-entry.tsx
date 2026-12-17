/** Local calendar fixtures use no real accounts, network or store data. */
import React, { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Text, View } from 'react-native';
import { calendarDates, regularCalendarDay, type SaveStoreCalendarDay, type StoreCalendarApi, type StoreCalendarDay, type StoreCalendarMonth } from '../../shared/storeCalendar';
import { StaffBusinessCalendar } from '../../src/production/StaffBusinessCalendar';
import { StoreCalendar } from '../../src/production/StoreCalendar';

const query = new URLSearchParams(location.search);
const clone = <T,>(value: T): T => structuredClone(value);
const reads: { id: number; actor: string; month: string }[] = [];
const writes: { id: number; actor: string; date: string; input: SaveStoreCalendarDay }[] = [];
const pendingReads = new Map<number, () => void>();
const pendingSaves = new Map<number, (result: string) => void>();
const overrides = new Map<string, StoreCalendarDay>();
let holdReads = query.has('hold-read');
let holdSaves = false;
let actor = 'calendar-a';
let busy = false;
const busyEvents: { actor: string; busy: boolean }[] = [];
function monthValue(month: string): StoreCalendarMonth {
  const ready = !query.has('not-ready');
  const regular = query.has('unknown') ? null : { opensAt: '10:00', closesAt: '19:00', closedWeekdays: [1] };
  return { ready, month, timeZone: 'Asia/Tokyo', regular,
    days: ready ? calendarDates(month).map(date => clone(overrides.get(date) ?? regularCalendarDay(date, regular))) : [] };
}
function apiFor(account: string): StoreCalendarApi {
  return {
    getMonth: async month => {
      const id = reads.length + 1; reads.push({ id, actor: account, month });
      if (holdReads) await new Promise<void>(resolve => { pendingReads.set(id, resolve); });
      return monthValue(month);
    },
    saveDay: async (date, input) => {
      const id = writes.length + 1; writes.push({ id, actor: account, date, input: clone(input) });
      const result = holdSaves ? await new Promise<string>(resolve => { pendingSaves.set(id, resolve); }) : 'success';
      if (result === 'failure') throw new Error('確認用の通信失敗です。');
      const regular = monthValue(date.slice(0, 7)).regular;
      const nextVersion = (overrides.get(date)?.version ?? 0) + 1;
      if (result === 'conflict') {
        overrides.set(date, { date, status: 'open', opensAt: '11:00', closesAt: '18:00', note: '別端末で設定されたご案内', source: 'override', version: nextVersion, updatedAt: new Date().toISOString() });
        throw Object.assign(new Error('営業日が変更されています。'), { status: 409, code: 'CALENDAR_CHANGED' });
      }
      const day: StoreCalendarDay = input.status === 'default'
        ? { ...regularCalendarDay(date, regular), version: nextVersion, updatedAt: new Date().toISOString() }
        : { date, status: input.status, opensAt: input.status === 'open' ? input.opensAt ?? null : null, closesAt: input.status === 'open' ? input.closesAt ?? null : null,
          note: input.note, source: 'override', version: nextVersion, updatedAt: new Date().toISOString() };
      overrides.set(date, day); return clone(day);
    },
  };
}
let setActive = (_active: boolean) => {};
let setFrameWidth = (_width: number | null) => {};
let refresh = () => {};
let switchAccount = () => {};
function Fixture() {
  const [active, updateActive] = useState(!query.has('hidden'));
  const [account, updateAccount] = useState(actor);
  const [refreshKey, setRefreshKey] = useState(0);
  const [frameWidth, updateFrameWidth] = useState<number | null>(null);
  const api = useMemo(() => apiFor(account), [account]);
  setActive = updateActive; refresh = () => setRefreshKey(value => value + 1);
  setFrameWidth = updateFrameWidth;
  switchAccount = () => { actor = actor === 'calendar-a' ? 'calendar-b' : 'calendar-a'; busy = false; updateAccount(actor); };
  return <View style={{ maxWidth: 390, width: frameWidth ?? '100%', alignSelf: 'center', padding: 10, gap: 8 }}>
    <Text>営業日の確認用画面</Text>
    {query.has('staff') ? <StaffBusinessCalendar api={api} accountKey={account} active={active} refreshKey={refreshKey} onBusyChange={value => {
      busyEvents.push({ actor: account, busy: value }); if (account === actor) busy = value;
    }} /> : <StoreCalendar api={api} active={active} refreshKey={refreshKey} />}
  </View>;
}
declare global { interface Window { storeCalendarFixture: {
  state(): { reads: typeof reads; writes: typeof writes; busy: boolean; busyEvents: typeof busyEvents; actor: string; pendingReads: number[]; pendingSaves: number[] };
  active(active: boolean): void; refresh(): void; switchAccount(): void; holdSaves(value: boolean): void;
  frameWidth(width: number | null): void;
  releaseRead(id: number): void; releaseSave(id: number, result?: string): void;
} } }
window.storeCalendarFixture = {
  state: () => ({ reads: clone(reads), writes: clone(writes), busy, busyEvents: clone(busyEvents), actor, pendingReads: [...pendingReads.keys()], pendingSaves: [...pendingSaves.keys()] }),
  active: value => setActive(value), refresh: () => refresh(), switchAccount: () => switchAccount(), holdSaves: value => { holdSaves = value; },
  frameWidth: width => setFrameWidth(width),
  releaseRead: id => { const resolve = pendingReads.get(id); pendingReads.delete(id); resolve?.(); },
  releaseSave: (id, result = 'success') => { const resolve = pendingSaves.get(id); pendingSaves.delete(id); resolve?.(result); },
};
createRoot(document.getElementById('root')!).render(<Fixture />);
