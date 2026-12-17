import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { View } from 'react-native';
import type { CommerceApi, PickupOffer } from '../../shared/commerce';
import type { MenuLayout, SaveMenuLayout } from '../../shared/menuLayout';
import { CommerceStaffPanel } from '../../src/production/CommerceStaffPanel';
import { StaffMenuLayoutEditor } from '../../src/production/StaffMenuLayoutEditor';

const first = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
const third = '33333333-3333-4333-8333-333333333333';
const sectionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const copy = <T,>(value: T): T => structuredClone(value);
const offers: PickupOffer[] = [
  { id: first, name: '確認用のお菓子A', description: '商品の説明A', priceYen: 300, published: true, version: 1, updatedAt: '2026-12-15T01:00:00.000Z' },
  { id: second, name: '確認用のお菓子B', description: '商品の説明B', priceYen: 400, published: true, version: 1, updatedAt: '2026-12-15T01:00:00.000Z' },
  { id: third, name: '下書きのお菓子C', description: '非公開の説明', priceYen: 500, published: false, version: 1, updatedAt: '2026-12-15T01:00:00.000Z' },
];
let layout: MenuLayout = { ready: true, version: 1, unassignedColumns: 2, sections: [{ id: sectionId, title: '確認用の分類', description: '分類の説明', columns: 2, offerIds: [first, second] }] };
const metrics = { reads: 0, saves: [] as SaveMenuLayout[], busy: false, busyEvents: [] as boolean[], holds: false, holdReads: false, conflict: false };
let nextSave = 1;
const pending = new Map<number, { input: SaveMenuLayout; resolve(value: MenuLayout): void; reject(cause: unknown): void }>();
const pendingReads = new Map<number, { value: MenuLayout; resolve(value: MenuLayout): void; reject(cause: unknown): void }>();
let refresh = () => {}, switchAccount = () => {};
function apply(input: SaveMenuLayout) {
  layout = { ready: true, version: layout.version + 1, unassignedColumns: input.unassignedColumns, sections: copy(input.sections) };
  return copy(layout);
}
const api = {
  getCapabilities: async () => ({ schemaReady: true, reservationsEnabled: true, paymentMode: 'in_store', pushEnabled: false, chatEnabled: false, menuLayoutReady: true, unavailableReason: null }),
  listStaffOffers: async () => copy(offers), listStaffReservations: async () => [],
  getMenuLayout: async () => {
    const id = ++metrics.reads, value = copy(layout);
    if (!metrics.holdReads) return value;
    return new Promise<MenuLayout>((resolve, reject) => pendingReads.set(id, { value, resolve, reject }));
  },
  saveMenuLayout: async (input: SaveMenuLayout) => {
    metrics.saves.push(copy(input));
    if (metrics.conflict) {
      metrics.conflict = false; layout = { ...copy(layout), version: layout.version + 1, sections: [{ ...copy(layout.sections[0]), title: '別の端末で保存した分類' }] };
      throw Object.assign(new Error('表示設定が変更されています。画面を下に引いて最新の構成を確認してください。'), { status: 409 });
    }
    if (!metrics.holds) return apply(input);
    const id = nextSave++;
    return new Promise<MenuLayout>((resolve, reject) => pending.set(id, { input: copy(input), resolve, reject }));
  },
} as unknown as CommerceApi;

Object.assign(window, { menuLayoutFixture: {
  state: () => ({ ...copy(metrics), layout: copy(layout), pending: [...pending.keys()], pendingReads: [...pendingReads.keys()] }),
  refresh: () => refresh(), switchAccount: () => switchAccount(),
  conflict: () => { metrics.conflict = true; }, hold: (value: boolean) => { metrics.holds = value; },
  holdReads: (value: boolean) => { metrics.holdReads = value; },
  releaseRead: (id: number, fail = false) => {
    const item = pendingReads.get(id); if (!item) throw new Error('Unknown read'); pendingReads.delete(id);
    if (fail) item.reject(new Error('古い読み込みのエラー')); else item.resolve(item.value);
  },
  release: (id: number) => { const item = pending.get(id); if (!item) throw new Error('Unknown save'); pending.delete(id); item.resolve(apply(item.input)); },
} });

function App() {
  const [refreshKey, setRefreshKey] = useState(0), [account, setAccount] = useState('staff-a');
  const current = useRef(account); current.current = account;
  refresh = () => setRefreshKey(value => value + 1);
  switchAccount = () => { metrics.busy = false; setAccount(value => value === 'staff-a' ? 'staff-b' : 'staff-a'); };
  if (new URLSearchParams(location.search).has('direct')) return <View style={{ width: 320, padding: 8 }}><StaffMenuLayoutEditor layout={layout} offers={offers} busy={false}
    onCancel={() => {}} onConflictReset={() => {}} onSave={async input => { metrics.saves.push(copy(input)); throw new Error('Immediate fake transport failure'); }} /></View>;
  return <View style={{ width: 320, padding: 8, gap: 10 }}><CommerceStaffPanel key={account} api={api} accountKey={account} initiallyOpen initialSection="products" refreshKey={refreshKey}
    onBusyChange={value => { if (current.current === account) { metrics.busy = value; metrics.busyEvents.push(value); } }} /></View>;
}
createRoot(document.getElementById('root')!).render(<App />);
