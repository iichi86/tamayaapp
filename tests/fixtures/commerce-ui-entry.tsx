/** Isolated browser fixture. Never imported by the application. No real accounts or services. */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { CommerceApi, CommerceCapabilities, PickupChatMessage, PickupChatPage, PickupOffer, PickupReservation, RequestPickupReservation, StaffReservationFilter, PickupStaffDashboard } from '../../shared/commerce';
import { CommerceCustomerScreen } from '../../src/production/CommerceCustomerScreen';
import { usePickupDashboard } from '../../src/production/usePickupDashboard';
import { StaffManagementContents } from '../../src/production/StaffManagementContents';
import { CommerceStaffPanel, type CommerceStaffSection } from '../../src/production/CommerceStaffPanel';

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const calls: { name: string; input?: unknown }[] = [];
let actor: string | null = 'customer-a';
let staffAllowed = true;
let delayNextRead = false;
let pendingRead: (() => void) | null = null;
let reservationReadsCompleted = 0;
let requestedChatValue: string | null = null;
let requestedChatHandled = 0;
let requestChatTarget: (id: string | null) => void = () => {};
let refreshScreen = () => {};
let requestedReservationValue: string | null = null;
let requestedReservationHandled = 0;
let requestReservationTarget: (id: string | null) => void = () => {};
let nextId = 1;
const parameters = new URLSearchParams(location.search);
let fixtureNow = parameters.has('lifecycle') ? Date.parse('2026-12-10T04:00:00Z') : Date.now();
const cap: CommerceCapabilities = { schemaReady: true, reservationsEnabled: true, paymentMode: 'in_store', pushEnabled: true, chatEnabled: true, unavailableReason: null };
let offers: PickupOffer[] = [{ id: 'offer-a', name: 'いちご大福', description: '季節のお菓子です。', priceYen: 300, published: true, version: 3, updatedAt: new Date().toISOString() }];
const seed = (id: string, owner: string): PickupReservation & { owner: string } => ({
  id, owner, offerId: 'offer-a', productName: 'いちご大福', unitPriceYen: 300, quantity: 2, totalAmountYen: 600,
  desiredPickupAt: new Date(Date.now() + 120 * 60_000).toISOString(), note: `${owner}だけの連絡`, status: 'requested', version: 1,
  customerName: owner === 'customer-a' ? '予約者A' : '予約者B', customerPhone: owner === 'customer-a' ? '09011112222' : '08033334444',
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  customer: { nickname: owner === 'customer-a' ? '会員A' : '会員B', number: owner === 'customer-a' ? '000001' : '000002' },
});
let rows = new URLSearchParams(location.search).get('seed') === 'none' ? [] : [seed('order-a', 'customer-a'), seed('order-b', 'customer-b')];
if (parameters.has('lifecycle')) {
  Object.assign(cap, { pickupLifecycleReady: true, pickupLifecycleVersion: 1, pickupPolicyVersion: '2026-12-10-1' });
  rows.forEach((row, index) => {
    row.desiredPickupAt = new Date(fixtureNow + (index === 0 ? 60 : -20) * 60_000).toISOString();
    row.status = index === 0 ? 'requested' : 'approved';
    Object.assign(row, { lifecycle: { policyVersion: '2026-12-10-1', autoCancelAt: new Date(Date.parse(row.desiredPickupAt) + 30 * 60_000).toISOString(), autoCancelPaused: false, autoCancelPausedAt: null, autoCancelledAt: null } });
  });
}
function active(row: PickupReservation) { return ['requested', 'approved'].includes(row.status); }
const japanDate = (time: number) => new Date(time + 9 * 60 * 60_000).toISOString().slice(0, 10);
function inFilter(row: PickupReservation, filter: StaffReservationFilter) {
  return filter === 'all' || (filter === 'history' ? !active(row) : filter === 'today' ? active(row) && japanDate(Date.parse(row.desiredPickupAt)) === japanDate(fixtureNow)
    : filter === 'overdue' ? active(row) && Date.parse(row.desiredPickupAt) <= fixtureNow : filter === 'held' ? active(row) && row.lifecycle?.autoCancelPaused === true : row.status === filter);
}
function dashboard(): PickupStaffDashboard {
  return { now: new Date(fixtureNow).toISOString(), japanDate: japanDate(fixtureNow), counts: Object.fromEntries(['all', 'requested', 'approved', 'today', 'overdue', 'held', 'history'].map(filter => [filter, rows.filter(row => inFilter(row, filter as StaffReservationFilter)).length])) as PickupStaffDashboard['counts'] };
}
let returnPauseAsCancelled = false;
let delayNextDashboard = false;
let pendingDashboard: (() => void) | null = null;
let refreshDashboard: () => Promise<void> = async () => {};

const staffCheck = () => { if (!staffAllowed) throw Object.assign(new Error('スタッフ権限がありません。'), { status: 403, code: 'FORBIDDEN' }); };
const find = (id: string) => { const row = rows.find((item) => item.id === id); if (!row) throw new Error('予約がありません'); return row; };
const conversations = new Map<string, PickupChatMessage[]>();
const chatPrefixes = new Map<string, number>();
const closedChats = new Set<string>();
let delayNextChatRead = false;
let pendingChatRead: (() => void) | null = null;
let failNextChatRead = false;
let failNextChatSend = false;
let uncertainNextChatSend = false;
let duplicateChatReads = false;
let uncertainReplay: { reservationId: string; text: string; staffView: boolean; message: PickupChatMessage } | null = null;
function message(id: string, sequence: number, text: string, senderRole: 'customer' | 'staff'): PickupChatMessage {
  if (!chatPrefixes.has(id)) chatPrefixes.set(id, chatPrefixes.size + 1);
  return { id: `${Number(chatPrefixes.get(id)).toString(16).padStart(8, '0')}-1111-4111-8111-${String(sequence).padStart(12, '0')}`,
    reservationId: id, sequence, senderRole, text, createdAt: new Date(Date.now() - (100 - sequence) * 1000).toISOString() };
}
function conversation(id: string) {
  if (!conversations.has(id)) conversations.set(id, [message(id, 1, `${id}のお客様だけの連絡`, 'customer'), message(id, 2, `${id}のお店からの返答`, 'staff')]);
  return conversations.get(id)!;
}
function chatCheck(id: string, staffView = false) {
  if (staffView) staffCheck();
  else if (!actor || find(id).owner !== actor) throw Object.assign(new Error('この予約のメッセージを確認できません。'), { status: 403, code: 'FORBIDDEN' });
}
const api: CommerceApi = {
  getCapabilities: async () => clone(cap),
  listOffers: async () => clone(offers.filter((offer) => offer.published)),
  listMyReservations: async () => {
    const value = clone(rows.filter((row) => row.owner === actor));
    if (delayNextRead) { delayNextRead = false; return new Promise((resolve) => { pendingRead = () => { pendingRead = null; reservationReadsCompleted++; resolve(value); }; }); }
    reservationReadsCompleted++;
    return value;
  },
  requestReservation: async (input: RequestPickupReservation) => {
    calls.push({ name: 'request', input: clone(input) });
    if (!actor || !cap.reservationsEnabled) throw new Error('準備中です');
    if (!input.customerName || !input.customerPhone) throw new Error('連絡先を入力してください');
    const offer = offers.find((item) => item.id === input.offerId)!;
    if (offer.version !== input.expectedOfferVersion) throw new Error('商品を更新してください');
    const row = { ...seed(`order-new-${nextId++}`, actor), unitPriceYen: offer.priceYen, quantity: input.quantity, totalAmountYen: input.quantity * offer.priceYen,
      desiredPickupAt: input.desiredPickupAt, note: input.note, customerName: input.customerName, customerPhone: input.customerPhone };
    rows.push(row); return clone(row);
  },
  getStaffDashboard: async () => {
    staffCheck(); calls.push({ name: 'dashboard' }); const value = clone(dashboard());
    if (delayNextDashboard) { delayNextDashboard = false; return new Promise(resolve => { pendingDashboard = () => { pendingDashboard = null; resolve(value); }; }); }
    return value;
  },
  getStaffReservation: async id => {
    staffCheck(); calls.push({ name: 'staffDetail', input: { id } });
    const row = rows.find(item => item.id === id);
    if (!row) throw Object.assign(new Error('予約がありません'), { status: 404 });
    return clone(row);
  },
  getStaffReservationsPage: async input => {
    staffCheck(); calls.push({ name: 'staffPage', input: clone(input) });
    const priority = (row: PickupReservation) => row.status === 'requested' ? 0 : row.status === 'approved' ? 1 : 2;
    const filtered = [...rows].filter(row => inFilter(row, input.filter)).sort((a, b) => (input.filter === 'today' ? 0 : priority(a) - priority(b)) || a.desiredPickupAt.localeCompare(b.desiredPickupAt) || a.id.localeCompare(b.id));
    const start = Number(input.cursor ?? 0), size = Math.max(1, Math.min(100, Number(parameters.get('pageSize') ?? 100)));
    const value = { reservations: clone(filtered.slice(start, start + size)), total: filtered.length, now: new Date(fixtureNow).toISOString(), nextCursor: start + size < filtered.length ? String(start + size) : null };
    if (delayNextRead) { delayNextRead = false; return new Promise(resolve => { pendingRead = () => { pendingRead = null; reservationReadsCompleted++; resolve(value); }; }); }
    reservationReadsCompleted++; return value;
  },
  setReservationAutoCancelPaused: async (id, input) => {
    staffCheck(); calls.push({ name: 'pause', input: { id, ...input } });
    const row = find(id);
    if (!row.lifecycle || !active(row) || row.version !== input.expectedVersion) throw new Error('状態が変わりました');
    if (input.paused && fixtureNow >= Date.parse(row.lifecycle.autoCancelAt)) throw new Error('30分を過ぎています');
    if (!input.paused && fixtureNow >= Date.parse(row.lifecycle.autoCancelAt) && !input.confirmImmediateCancel) throw Object.assign(new Error('再開するとすぐに自動キャンセルされます。最新状態を確認してください。'), { status: 409, code: 'IMMEDIATE_CANCELLATION_CONFIRMATION_REQUIRED' });
    row.version++;
    if (returnPauseAsCancelled || (!input.paused && fixtureNow >= Date.parse(row.lifecycle.autoCancelAt))) {
      row.status = 'cancelled'; row.lifecycle.autoCancelPaused = false; row.lifecycle.autoCancelledAt = new Date(fixtureNow).toISOString(); returnPauseAsCancelled = false;
    } else {
      row.lifecycle.autoCancelPaused = input.paused; row.lifecycle.autoCancelPausedAt = input.paused ? new Date(fixtureNow).toISOString() : null;
    }
    return clone(row);
  },
  listStaffOffers: async () => { staffCheck(); return clone(offers); },
  saveOffer: async (input) => { staffCheck(); calls.push({ name: 'saveOffer', input: clone(input) }); const next = { ...input, id: input.id ?? `offer-${nextId++}`, version: (input.expectedVersion ?? 0) + 1, updatedAt: new Date().toISOString() }; offers = [next, ...offers.filter((item) => item.id !== next.id)]; return clone(next); },
  listStaffReservations: async () => {
    staffCheck(); const value = clone(rows);
    if (delayNextRead) { delayNextRead = false; return new Promise((resolve) => { pendingRead = () => { pendingRead = null; reservationReadsCompleted++; resolve(value); }; }); }
    reservationReadsCompleted++; return value;
  },
  decideReservation: async (id, input) => { staffCheck(); calls.push({ name: 'decision', input: { id, ...clone(input) } }); const row = find(id); if (row.status !== 'requested' || row.version !== input.expectedVersion) throw new Error('状態が変わりました'); row.version++; row.status = input.decision === 'approve' ? 'approved' : 'rejected'; return clone(row); },
  collectReservation: async (id, expectedVersion) => { staffCheck(); calls.push({ name: 'collect', input: { id, expectedVersion } }); const row = find(id); if (row.status !== 'approved' || row.version !== expectedVersion) throw new Error('取り置きの承認を確認してください'); row.status = 'collected'; row.version++; return clone(row); },
  listReservationMessages: async (id, staffView = false, before) => {
    chatCheck(id, staffView); calls.push({ name: 'chatRead', input: { id, staffView, before } });
    if (failNextChatRead) { failNextChatRead = false; throw new Error('バックグラウンドで読めませんでした。'); }
    const all = conversation(id);
    const cutoff = before ? all.find((row) => row.id === before)?.sequence ?? Infinity : Infinity;
    const eligible = all.filter((row) => row.sequence < cutoff);
    const latest = clone(eligible.slice(-50));
    const value: PickupChatPage = { messages: duplicateChatReads ? [...latest, ...latest] : latest,
      nextCursor: eligible.length > 50 ? latest[0].id : null, canSend: !closedChats.has(id) };
    if (delayNextChatRead) { delayNextChatRead = false; return new Promise((resolve) => { pendingChatRead = () => { pendingChatRead = null; resolve(value); }; }); }
    return value;
  },
  sendReservationMessage: async (id, text, staffView = false) => {
    chatCheck(id, staffView); calls.push({ name: 'chatSend', input: { id, text, staffView } });
    if (closedChats.has(id)) throw new Error('メッセージの受付期間が終了しました。');
    if (failNextChatSend) { failNextChatSend = false; throw new Error('メッセージを送信できませんでした。再試行してください。'); }
    if (uncertainReplay && uncertainReplay.reservationId === id && uncertainReplay.text === text && uncertainReplay.staffView === staffView) {
      const existing = uncertainReplay.message; uncertainReplay = null; return clone(existing);
    }
    const all = conversation(id); const next = message(id, (all.at(-1)?.sequence ?? 0) + 1, text, staffView ? 'staff' : 'customer'); all.push(next);
    if (uncertainNextChatSend) { uncertainNextChatSend = false; uncertainReplay = { reservationId: id, text, staffView, message: next };
      throw Object.assign(new Error('送信結果を確認できませんでした。同じ内容で再試行してください。'), { status: 0, code: 'NETWORK_ERROR' }); }
    return clone(next);
  },
  registerPushDevice: async () => ({ registered: true }),
  unregisterPushDevice: async () => ({ removed: true }),
  announceTimeSale: async (input) => { staffCheck(); calls.push({ name: 'announce', input: clone(input) }); return { id: 'sale-fixture', queued: true, recipients: 3 }; },
  queuePushTest: async () => { throw new Error('Native self-test is outside this isolated commerce fixture'); },
  getPushTest: async () => { throw new Error('Native self-test is outside this isolated commerce fixture'); },
};

const controls = {
  state: () => ({ calls: clone(calls), rows: clone(rows), now: fixtureNow, pendingDashboard: Boolean(pendingDashboard), pendingRead: Boolean(pendingRead), pendingChatRead: Boolean(pendingChatRead),
    requestedChatId: requestedChatValue, requestedChatHandled, requestedReservationId: requestedReservationValue, requestedReservationHandled, reservationReadsCompleted, hasCheckoutApi: 'checkout' in api }),
  delayDashboard: () => { delayNextDashboard = true; },
  resolveDashboard: () => { pendingDashboard?.(); },
  refreshDashboard: () => { void refreshDashboard(); },
  refresh: () => refreshScreen(),
  setNow: (timestamp: number) => { fixtureNow = timestamp; },
  pauseReturnsCancelled: () => { returnPauseAsCancelled = true; },
  patchReservation: (id: string, changes: Partial<PickupReservation>) => { Object.assign(find(id), clone(changes)); },
  replaceRows: (next: PickupReservation[]) => { rows = clone(next).map(row => ({ ...row, owner: 'customer-b' })); },
  seedMore: (count: number) => { for (let index = 0; index < count; index++) { const row = seed(`order-more-${String(index).padStart(3, '0')}`, 'customer-b'); row.desiredPickupAt = new Date(fixtureNow + (index + 3) * 60_000).toISOString(); rows.push(row); } },
  approve: (id: string) => { const row = find(id); row.status = 'approved'; row.version++; },
  disable: () => { cap.reservationsEnabled = false; cap.pushEnabled = false; cap.unavailableReason = '取り置き・通知は準備中です。'; },
  disablePush: () => { cap.pushEnabled = false; },
  revokeStaff: () => { staffAllowed = false; },
  legacyPaymentState: (id: string) => { find(id).status = 'awaiting_payment'; Object.assign(cap, { paymentsReady: true, paymentMethods: ['card', 'paypay'] }); },
  legacyCapabilities: () => { delete (cap as Partial<CommerceCapabilities>).paymentMode; Object.assign(cap, { paymentsReady: true, paymentMethods: ['card', 'paypay'] }); },
  changePrice: () => { offers[0].priceYen = 400; offers[0].version++; },
  delayRead: () => { delayNextRead = true; },
  resolveRead: () => { pendingRead?.(); },
  requestChat: (id: string | null) => { requestChatTarget(id); },
  requestReservation: (id: string | null) => { requestReservationTarget(id); },
  disableChat: () => { cap.chatEnabled = false; },
  delayChatRead: () => { delayNextChatRead = true; },
  resolveChatRead: () => { pendingChatRead?.(); },
  failChatRead: () => { failNextChatRead = true; },
  failChatSend: () => { failNextChatSend = true; },
  uncertainChatSend: () => { uncertainNextChatSend = true; },
  duplicateChatReads: () => { duplicateChatReads = true; },
  closeChatWindow: (id: string) => { closedChats.add(id); },
  seedChatHistory: (id: string, count: number) => { conversations.set(id, Array.from({ length: count }, (_, index) => message(id, index + 1,
    `履歴${String(index + 1).padStart(2, '0')}`, index % 2 === 0 ? 'customer' : 'staff'))); },
};
(globalThis as unknown as { commerceFixture: typeof controls }).commerceFixture = controls;

function DashboardProbe({ account, onLost }: { account: string; onLost(): void }) {
  const snapshot = usePickupDashboard({ api, accountKey: account, onPermissionLost: onLost });
  refreshDashboard = snapshot.refresh;
  return <>
    <output data-testid="dashboard-pending">{snapshot.dashboard?.counts.requested ?? '—'}</output>
    <StaffManagementContents entries={[
      { key: 'today', title: '今日のお渡し一覧', description: '今日のお受け取りを確認', illustration: 'today', badge: snapshot.dashboard ? `今日のお渡し ${snapshot.dashboard.counts.today}件` : '件数確認中' },
      { key: 'requests', title: 'お客様からの取り置き依頼', description: 'お申し込みへのお返事', illustration: 'pending', badge: snapshot.dashboard ? `確認待ち ${snapshot.dashboard.counts.requested}件` : '件数確認中' },
    ]} onSelect={() => {}} />
  </>;
}

function Fixture() {
  const [refreshKey, setRefreshKey] = useState(0);
  refreshScreen = () => setRefreshKey(value => value + 1);
  const [account, setAccount] = useState<string | null>(actor);
  const [lost, setLost] = useState(0);
  const [requestedId, setRequestedId] = useState<string | null>(null);
  const [requestedReservationId, setRequestedReservationId] = useState<string | null>(null);
  const [backToContents, setBackToContents] = useState(0);
  requestedChatValue = requestedId;
  requestChatTarget = setRequestedId;
  requestedReservationValue = requestedReservationId;
  requestReservationTarget = setRequestedReservationId;
  const handleRequestedChat = () => { requestedChatHandled++; setRequestedId(null); };
  const handleRequestedReservation = () => { requestedReservationHandled++; setRequestedReservationId(null); setRequestedId(null); };
  const staff = new URLSearchParams(location.search).get('view') === 'staff';
  const initialValue = new URLSearchParams(location.search).get('staffSection');
  const initialSection: CommerceStaffSection = initialValue === 'products' || initialValue === 'requests' || initialValue === 'sale' ? initialValue : 'contents';
  return <div style={{ maxWidth: 700, margin: '0 auto', padding: 16 }}>
    <button data-testid="switch-account" onClick={() => { actor = 'customer-b'; setRequestedId(null); setRequestedReservationId(null); setAccount(actor); }}>テスト会員切替</button>
    <button data-testid="signout" onClick={() => { actor = null; setRequestedId(null); setRequestedReservationId(null); setAccount(null); }}>テストログアウト</button>
    <output data-testid="permission-lost">{lost}</output>
    <output data-testid="back-to-contents">{backToContents}</output>
    {parameters.get('view') === 'dashboard' ? <DashboardProbe account={account ?? 'signed-out'} onLost={() => setLost(value => value + 1)} /> : staff ? <CommerceStaffPanel api={api} refreshKey={refreshKey} accountKey={account ?? 'signed-out'} initiallyOpen initialSection={initialSection}
      initialReservationFilter={(['today', 'overdue', 'held', 'requested', 'approved', 'history'] as const).find(value => value === parameters.get('staffFilter')) ?? 'all'}
      onBackToContents={() => setBackToContents(value => value + 1)} onPermissionLost={() => setLost((value) => value + 1)}
      requestedReservationId={requestedReservationId} onRequestedReservationHandled={requestedReservationId ? handleRequestedReservation : undefined}
      requestedChatReservationId={requestedId} onRequestedChatHandled={handleRequestedChat} />
      : <CommerceCustomerScreen api={api} refreshKey={refreshKey} accountKey={account} canReserve={Boolean(account)}
        requestedReservationId={requestedReservationId} onRequestedReservationHandled={requestedReservationId ? handleRequestedReservation : undefined}
        requestedChatReservationId={requestedId} onRequestedChatHandled={handleRequestedChat} />}
  </div>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
