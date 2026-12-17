import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Keyboard, Pressable, StyleSheet, Text, View } from 'react-native';
import type { CommerceApi, CommerceCapabilities, PickupOffer, PickupReservation, SavePickupOffer, TimeSaleInput, PickupStaffDashboard, StaffReservationFilter } from '../../shared/commerce';
import type { MenuLayout, SaveMenuLayout } from '../../shared/menuLayout';
import { Button, Card, Heading, Muted, styles, theme } from '../ui';
import { CommerceField, ReservationDetails, commerceStyles } from './CommerceUi';
import { isCommerceAccessError, mergeReservation, positiveWholeNumber, pickupDateTime, reservationStatusLabel } from './commercePresentation';
import { ReservationChat } from './ReservationChat';
import { StaffManagementContents } from './StaffManagementContents';
import { PickupIllustration } from './PickupIllustration';
import { BackButton } from '../components/BackButton';
import { useScreenBack, useScreenScroll } from './ScreenNavigation';
import { MenuProductGrid } from './MenuProductGrid';
import { StaffMenuLayoutEditor } from './StaffMenuLayoutEditor';


function mergeRows(current: PickupReservation[], incoming: PickupReservation[]) {
  const rows = new Map(current.map(row => [row.id, row]));
  for (const row of incoming) {
    const previous = rows.get(row.id);
    if (!previous || previous.version <= row.version) rows.set(row.id, row);
  }
  return [...rows.values()];
}

export type CommerceStaffSection = 'contents' | 'requests' | 'products' | 'sale';

export interface CommerceStaffPanelProps {
  api: CommerceApi;
  accountKey: string;
  initiallyOpen?: boolean;
  initialSection?: CommerceStaffSection;
  initialReservationFilter?: StaffReservationFilter;
  onBackToContents?: () => void;
  onChanged?: () => void | Promise<void>;
  /** Synchronous mutation state, including a pending child chat send. */
  onBusyChange?: (busy: boolean) => void;
  refreshKey?: number;
  /** Lets the parent immediately disable its other staff tools after an access failure. */
  onPermissionLost?: (cause: unknown) => void;
  requestedChatReservationId?: string | null;
  onRequestedChatHandled?: () => void;
  requestedReservationId?: string | null;
  onRequestedReservationHandled?: () => void;
}

export function CommerceStaffPanel(props: CommerceStaffPanelProps) {
  return <StaffCommerceSession key={props.accountKey} {...props} />;
}

/** Kept collapsed by default so extra management reads never block the normal staff startup. */
function StaffCommerceSession({ api, accountKey, initiallyOpen = false, initialSection = 'contents', initialReservationFilter = 'all', onBackToContents, onChanged, onBusyChange, refreshKey = 0, onPermissionLost, requestedChatReservationId = null, onRequestedChatHandled, requestedReservationId = null, onRequestedReservationHandled }: CommerceStaffPanelProps) {
  const rawRequestedId = requestedReservationId ?? requestedChatReservationId;
  const rawTargetKey = rawRequestedId ? `${rawRequestedId}:${Boolean(requestedChatReservationId)}` : null;
  const previousTargetKey = useRef(rawTargetKey);
  const dismissedTargetKey = useRef<string | null>(null);
  if (previousTargetKey.current !== rawTargetKey) { previousTargetKey.current = rawTargetKey; dismissedTargetKey.current = null; }
  const rawTargetKeyRef = useRef(rawTargetKey); rawTargetKeyRef.current = rawTargetKey;
  const requestedId = rawTargetKey !== null && dismissedTargetKey.current === rawTargetKey ? null : rawRequestedId;
  const [open, setOpen] = useState(initiallyOpen);
  const [section, setSection] = useState<CommerceStaffSection>(initialSection);
  const [filter, setFilter] = useState<StaffReservationFilter>(initialReservationFilter);
  const [capabilities, setCapabilities] = useState<CommerceCapabilities | null>(null);
  const [offers, setOffers] = useState<PickupOffer[]>([]);
  const [menuLayout, setMenuLayout] = useState<MenuLayout | null>(null);
  const [menuLayoutFailure, setMenuLayoutFailure] = useState<string | null>(null);
  const [menuLayoutEditing, setMenuLayoutEditing] = useState(false);
  const [menuLayoutConflict, setMenuLayoutConflict] = useState(false);
  const [menuReadKey, setMenuReadKey] = useState(0);
  const [reservations, setReservations] = useState<PickupReservation[]>([]);
  const [dashboard, setDashboard] = useState<PickupStaffDashboard | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const [clockOffset, setClockOffset] = useState(0);
  const [clock, setClock] = useState(Date.now());
  const [expandedIds, setExpandedIds] = useState<string[]>([]);
  const [resumeReservation, setResumeReservation] = useState<PickupReservation | null>(null);
  const loadedPages = useRef(1);
  const filterRef = useRef(filter); filterRef.current = filter;
  const focusedRef = useRef<string | null>(null);
  const foreground = useRef(AppState.currentState === 'active');
  const [editing, setEditing] = useState<PickupOffer | 'new' | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [price, setPrice] = useState('');
  const [published, setPublished] = useState(false);
  const [saleTitle, setSaleTitle] = useState('タイムセールのお知らせ');
  const [saleBody, setSaleBody] = useState('');
  const [salePreview, setSalePreview] = useState<TimeSaleInput | null>(null);
  const [loading, setLoading] = useState(false);
  const [operationBusy, setBusy] = useState(false);
  const [chatBusy, setChatBusy] = useState(false);
  const busy = operationBusy || chatBusy;
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [openChatId, setOpenChatId] = useState<string | null>(null);
  const [focusedReservationId, setFocusedReservationId] = useState<string | null>(null);
  const requestedChat = useRef({ id: requestedId, openChat: Boolean(requestedChatReservationId), handled: onRequestedReservationHandled ?? onRequestedChatHandled });
  requestedChat.current = { id: requestedId, openChat: Boolean(requestedChatReservationId), handled: onRequestedReservationHandled ?? onRequestedChatHandled };
  const alive = useRef(true);
  const generation = useRef(0);
  const menuMutationEpoch = useRef(0);
  const lock = useRef(false);
  const chatLock = useRef(false);
  const busyCallback = useRef(onBusyChange); busyCallback.current = onBusyChange;
  const refreshPending = useRef(false);
  const permissionCallback = useRef(onPermissionLost);
  permissionCallback.current = onPermissionLost;
  const scroll = useScreenScroll();
  const productReturnPosition = useRef(0);
  const saleReturnPosition = useRef(0);
  const resumeReturnPosition = useRef(0);
  const sectionPositions = useRef<Partial<Record<CommerceStaffSection, number>>>({});
  const detailPositions = useRef(new Map<string, number>());
  const productDrafts = useRef(new Map<string, { version: number | null; name: string; description: string; price: string; published: boolean }>());

  function consumeRequestedTarget() {
    const target = requestedChat.current;
    if (!target.id) return;
    dismissedTargetKey.current = rawTargetKeyRef.current;
    requestedChat.current = { ...target, id: null, openChat: false };
    target.handled?.();
  }

  function onChatSendingChange(sending: boolean) {
    const completed = chatLock.current && !sending;
    chatLock.current = sending;
    if (sending) { generation.current++; menuMutationEpoch.current++; refreshPending.current = true; }
    busyCallback.current?.(lock.current || sending);
    if (!alive.current) return;
    setChatBusy(sending);
    if (sending) setLoading(false);
    else {
      if (completed) setMenuReadKey(value => value + 1);
      if (!lock.current && refreshPending.current) { refreshPending.current = false; void refresh(); }
    }
  }

  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; }; }, []);

  const report = useCallback((cause: unknown) => {
    if (!alive.current) return;
    setError(cause instanceof Error ? cause.message : '店舗の取り置き情報を確認できませんでした。もう一度更新してください。');
    if (isCommerceAccessError(cause)) {
      generation.current++; menuMutationEpoch.current++;
      setLoading(false);
      setBlocked(true); setOffers([]); setMenuLayout(null); setMenuLayoutEditing(false); setReservations([]); setDashboard(null); setNextCursor(null); setTotal(0); setEditing(null); setSalePreview(null); setResumeReservation(null); setExpandedIds([]);
      setOpenChatId(null);
      consumeRequestedTarget(); focusedRef.current = null;
      setFocusedReservationId(null);
      productDrafts.current.clear(); detailPositions.current.clear();
      permissionCallback.current?.(cause);
    }
  }, []);

  const refresh = useCallback(async () => {
    if (lock.current || chatLock.current) { refreshPending.current = true; return; }
    const version = ++generation.current;
    const requestedAtStart = requestedChat.current.id;
    const queryFilter = requestedAtStart ? 'all' : filter;
    const isCurrent = () => alive.current && generation.current === version;
    setLoading(true); setError(null);
    try {
      const cap = await api.getCapabilities();
      if (!isCurrent()) return;
      setCapabilities(cap);
      if (cap.chatEnabled !== true) setOpenChatId(null);
      if (!cap.schemaReady) { setOffers([]); setReservations([]); setDashboard(null); setNextCursor(null); setTotal(0); setOpenChatId(null); return; }
      let products: PickupOffer[];
      let rows: PickupReservation[];
      let cursor: string | null = null;
      if (cap.pickupLifecycleReady === true && cap.pickupLifecycleVersion === 1 && api.getStaffReservationsPage && api.getStaffDashboard) {
        const [first, summary, currentProducts] = await Promise.all([api.getStaffReservationsPage({ filter: queryFilter }), api.getStaffDashboard(), api.listStaffOffers()]);
        products = currentProducts;
        if (!isCurrent()) return;
        rows = first.reservations; cursor = first.nextCursor;
        for (let page = 1; page < loadedPages.current && cursor; page++) {
          const more = await api.getStaffReservationsPage({ filter: queryFilter, cursor });
          if (!isCurrent()) return;
          rows = mergeRows(rows, more.reservations); cursor = more.nextCursor;
        }
        setDashboard(summary); setTotal(first.total); setClockOffset(Date.parse(first.now) - Date.now()); setClock(Date.now());
      } else {
        [rows, products] = await Promise.all([api.listStaffReservations(), api.listStaffOffers()]);
        if (!isCurrent()) return;
        setDashboard(null); setTotal(rows.length);
      }
      if (!isCurrent()) return;
      const target = requestedAtStart ?? focusedRef.current;
      if (target && !rows.some(row => row.id === target) && api.getStaffReservation) {
        try {
          const detail = await api.getStaffReservation(target);
          if (!isCurrent()) return;
          if (detail.id === target) rows = mergeRows(rows, [detail]);
        } catch (cause) {
          if (isCommerceAccessError(cause)) throw cause;
          if (!(typeof cause === 'object' && cause !== null && 'status' in cause && cause.status === 404)) throw cause;
          // Unknown/foreign targets cannot open a thread or displace a valid list.
        }
      }
      if (!isCurrent()) return;
      setOffers(products); setReservations(rows); setNextCursor(cursor); setBlocked(false);
      setResumeReservation(current => current && rows.some(row => row.id === current.id && row.version === current.version) ? current : null);
      setOpenChatId(current => current && rows.some(row => row.id === current) ? current : null);
      setFocusedReservationId(current => current && rows.some(row => row.id === current) ? current : null);
      if (requestedAtStart && requestedChat.current.id === requestedAtStart) {
        setSection('requests'); setFilter('all');
        const owned = rows.some(row => row.id === requestedAtStart);
        focusedRef.current = owned ? requestedAtStart : null;
        setFocusedReservationId(owned ? requestedAtStart : null);
        setOpenChatId(requestedChat.current.openChat && cap.chatEnabled === true && owned ? requestedAtStart : null);
        if (owned) setExpandedIds(current => [...new Set([...current, requestedAtStart])]);
        requestedChat.current.handled?.();
      }
    } catch (cause) { if (isCurrent()) report(cause); }
    finally { if (isCurrent()) setLoading(false); }
  }, [api, report, filter]);

  // The catalog layout is independent of bookings and never blocks their reads.
  useEffect(() => {
    if (!open || section !== 'products' || blocked || busy || !api.getMenuLayout) return;
    let current = true;
    const epoch = menuMutationEpoch.current;
    const isCurrent = () => current && alive.current && menuMutationEpoch.current === epoch && !lock.current && !chatLock.current;
    void api.getMenuLayout(true).then(value => {
      if (!isCurrent()) return;
      setMenuLayout(value); setMenuLayoutFailure(null);
    }).catch(cause => {
      if (!isCurrent()) return;
      if (isCommerceAccessError(cause)) report(cause);
      else setMenuLayoutFailure('メニューの表示設定を確認できませんでした。画面を下に引いて、もう一度確認してください。');
    });
    return () => { current = false; };
  }, [api, open, section, blocked, busy, refreshKey, menuReadKey, report]);

  useEffect(() => {
    if (requestedId && !lock.current && !chatLock.current) {
      rememberProductDraft();
      loadedPages.current = 1; setOpen(true); setSection('requests'); setFilter('all'); setOpenChatId(null); focusedRef.current = null; setFocusedReservationId(null); setResumeReservation(null);
      setEditing(null); setMenuLayoutEditing(false); setSalePreview(null); scroll?.restore(0);
    }
  }, [requestedId, busy]);
  const previousRefresh = useRef<{ run: typeof refresh; key: number; target: string | null; open: boolean } | null>(null);
  useEffect(() => {
    const previous = previousRefresh.current;
    previousRefresh.current = { run: refresh, key: refreshKey, target: requestedId, open };
    if (open && (!previous || !previous.open || previous.run !== refresh || previous.key !== refreshKey
      || (requestedId && previous.target !== requestedId))) void refresh();
  }, [open, refresh, refreshKey, requestedId]);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      foreground.current = state === 'active';
      if (foreground.current && open && !lock.current) { setClock(Date.now()); void refresh(); }
    });
    const timer = setInterval(() => {
      if (!foreground.current || !open) return;
      setClock(Date.now());
      if (capabilities?.pickupLifecycleReady === true && !lock.current && section !== 'products' && section !== 'sale') void refresh();
    }, 30_000);
    return () => { subscription.remove(); clearInterval(timer); };
  }, [open, refresh, capabilities?.pickupLifecycleReady, section]);
  focusedRef.current = focusedReservationId;

  async function loadMore() {
    if (loading || lock.current || chatLock.current || !nextCursor || !api.getStaffReservationsPage) return;
    const version = ++generation.current, currentFilter = filter, cursor = nextCursor;
    setLoading(true); setError(null);
    try {
      const page = await api.getStaffReservationsPage({ filter: currentFilter, cursor });
      if (!alive.current || generation.current !== version || filterRef.current !== currentFilter) return;
      loadedPages.current++;
      setReservations(current => mergeRows(current, page.reservations)); setNextCursor(page.nextCursor); setTotal(page.total);
      setClockOffset(Date.parse(page.now) - Date.now()); setClock(Date.now());
    } catch (cause) {
      if (alive.current && generation.current === version) {
        if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'INVALID_RESERVATION_CURSOR') {
          loadedPages.current = 1; setNextCursor(null); await refresh();
        } else report(cause);
      }
    }
    finally { if (alive.current && generation.current === version) setLoading(false); }
  }

  function afterReservationChange() {
    try { void Promise.resolve(onChanged?.()).catch(() => {}); } catch { /* Saved reservation remains committed. */ }
    if (capabilities?.pickupLifecycleReady === true) refreshPending.current = true;
  }

  async function pause(reservation: PickupReservation, paused: boolean, confirmImmediateCancel = false) {
    if (!api.setReservationAutoCancelPaused) return;
    let updated: PickupReservation;
    try {
      updated = await api.setReservationAutoCancelPaused(reservation.id, { expectedVersion: reservation.version, paused,
        ...(!paused && confirmImmediateCancel ? { confirmImmediateCancel: true } : {}) });
    } catch (cause) {
      if (typeof cause === 'object' && cause !== null && 'status' in cause && cause.status === 409) {
        setResumeReservation(null); refreshPending.current = true;
      }
      throw cause;
    }
    if (!alive.current) return;
    setResumeReservation(null); setReservations(current => mergeReservation(current, updated));
    setMessage(updated.lifecycle?.autoCancelledAt ? '受取時刻から30分を過ぎたため、この取り置きは自動キャンセルされています。'
      : !['requested', 'approved'].includes(updated.status) ? '取り置きの最新状態を確認しました。'
      : updated.lifecycle?.autoCancelPaused ? '自動キャンセル停止中です。お客様との連絡後、お渡し状況を確認してください。'
      : '自動キャンセルは現在再開されています。最新の受取状況をご確認ください。');
    afterReservationChange();
  }

  async function run(work: () => Promise<void>) {
    if (lock.current || chatLock.current || blocked) return;
    lock.current = true; generation.current++; menuMutationEpoch.current++;
    busyCallback.current?.(true);
    setBusy(true); setLoading(false); setError(null); setMessage(null);
    try { await work(); }
    catch (cause) { report(cause); }
    finally {
      lock.current = false;
      busyCallback.current?.(chatLock.current);
      if (alive.current) {
        setBusy(false); setMenuReadKey(value => value + 1);
        if (refreshPending.current) { refreshPending.current = false; void refresh(); }
      }
    }
  }

  function rememberProductDraft() {
    if (!editing) return;
    productDrafts.current.set(editing === 'new' ? 'new' : editing.id, {
      version: editing === 'new' ? null : editing.version, name, description, price, published,
    });
  }

  function closeProductEditor() {
    if (lock.current || chatLock.current || busy) return;
    rememberProductDraft(); setEditing(null); setError(null);
    scroll?.restore(productReturnPosition.current);
  }

  function edit(offer: PickupOffer | 'new') {
    if (lock.current || chatLock.current || busy || blocked) return;
    rememberProductDraft();
    productReturnPosition.current = scroll?.capture() ?? 0;
    const previous = productDrafts.current.get(offer === 'new' ? 'new' : offer.id);
    const draft = previous?.version === (offer === 'new' ? null : offer.version) ? previous : null;
    setEditing(offer);
    setMenuLayoutEditing(false);
    setName(draft?.name ?? (offer === 'new' ? '' : offer.name));
    setDescription(draft?.description ?? (offer === 'new' ? '' : offer.description));
    setPrice(draft?.price ?? (offer === 'new' ? '' : String(offer.priceYen)));
    setPublished(draft?.published ?? (offer === 'new' ? false : offer.published));
    setError(null); setMessage(null);
    scroll?.restore(0);
  }

  async function save(input?: SavePickupOffer) {
    if (!editing && !input) return;
    const draft = input ?? {
      ...(editing !== 'new' && editing ? { id: editing.id, expectedVersion: editing.version } : {}),
      name: name.trim(), description: description.trim(), priceYen: positiveWholeNumber(price, '税込単価', 100_000_000), published,
    };
    if (!draft.name) throw new Error('商品名を入力してください。');
    const saved = await api.saveOffer(draft);
    if (!alive.current) return;
    setOffers((current) => [saved, ...current.filter((offer) => offer.id !== saved.id)]);
    if (input) rememberProductDraft();
    else productDrafts.current.delete(editing === 'new' ? 'new' : editing!.id);
    setEditing(null);
    if (!input) scroll?.restore(productReturnPosition.current);
    setMessage(saved.published ? capabilities?.reservationsEnabled ? '商品を保存し、お客様に公開しました。' : '商品を公開設定で保存しました。取り置き受付は準備中です。' : '商品を下書きとして保存しました。');
  }

  async function saveMenuLayout(input: SaveMenuLayout) {
    if (!api.saveMenuLayout || !menuLayout?.ready) return;
    try {
      const saved = await api.saveMenuLayout(input);
      if (!alive.current) return;
      setMenuLayout(saved); setMenuLayoutConflict(false); setMenuLayoutEditing(false);
      scroll?.restore(productReturnPosition.current);
      setMessage('分類・並び順・表示列数を保存しました。お客様と店舗の一覧に反映されます。');
    } catch (cause) {
      if (alive.current && typeof cause === 'object' && cause !== null && 'status' in cause && cause.status === 409) setMenuLayoutConflict(true);
      throw cause;
    }
  }

  async function decide(reservation: PickupReservation, decision: 'approve' | 'reject') {
    const updated = await api.decideReservation(reservation.id, { decision, expectedVersion: reservation.version });
    if (!alive.current) return;
    setReservations((current) => mergeReservation(current, updated));
    setMessage(updated.status === 'approved' ? '取り置きを承認し、確定しました。お支払いは受取時に店頭でお願いします。'
      : updated.status === 'rejected' ? '取り置きの依頼をお断りしました。' : `取り置きの最新状態：${reservationStatusLabel(updated.status)}。内容をご確認ください。`);
    afterReservationChange();
  }

  async function collect(reservation: PickupReservation) {
    const updated = await api.collectReservation(reservation.id, reservation.version);
    if (!alive.current) return;
    setReservations((current) => mergeReservation(current, updated));
    setMessage(updated.status === 'collected' ? 'お受け取り済みにしました。' : `取り置きの最新状態：${reservationStatusLabel(updated.status)}。内容をご確認ください。`);
    afterReservationChange();
  }

  async function announce() {
    if (!salePreview || capabilities?.pushEnabled !== true) return;
    const result = await api.announceTimeSale(salePreview);
    if (!alive.current) return;
    setSalePreview(null); setSaleBody('');
    setMessage(result.queued ? `通知の配信を受け付けました（対象${result.recipients}人）。` : '案内を受け付けました。現在、通知の配信対象はいません。');
    try { await onChanged?.(); } catch { /* The accepted announcement must not be presented as an uncommitted write. */ }
  }

  const canEdit = capabilities?.schemaReady === true && !blocked && !busy;
  const canDecide = canEdit && capabilities?.reservationsEnabled === true && capabilities.paymentMode === 'in_store';
  const now = clock + clockOffset;
  const operational = capabilities?.pickupLifecycleReady === true && capabilities.pickupLifecycleVersion === 1 && Boolean(api.getStaffReservationsPage);
  const japanDate = dashboard?.japanDate ?? new Date(now + 9 * 60 * 60_000).toISOString().slice(0, 10);
  const active = (row: PickupReservation) => ['requested', 'approved'].includes(row.status);
  const matches = (row: PickupReservation) => filter === 'all' || (filter === 'history' ? !active(row)
    : filter === 'today' ? active(row) && new Date(Date.parse(row.desiredPickupAt) + 9 * 60 * 60_000).toISOString().slice(0, 10) === japanDate
    : filter === 'overdue' ? active(row) && Date.parse(row.desiredPickupAt) <= now
    : filter === 'held' ? active(row) && row.lifecycle?.autoCancelPaused === true : row.status === filter);
  const priority = (row: PickupReservation) => row.status === 'requested' ? 0 : row.status === 'approved' ? 1 : 2;
  const chronological = ['today', 'overdue', 'held'].includes(filter);
  const ordered = [...reservations].sort((a, b) => {
    const group = chronological ? 0 : priority(a) - priority(b);
    if (group) return group;
    const order = chronological || active(a) ? a.desiredPickupAt.localeCompare(b.desiredPickupAt) : b.updatedAt.localeCompare(a.updatedAt);
    return order || a.id.localeCompare(b.id);
  });
  const filtered = ordered.filter(matches);
  const focused = ordered.find(row => row.id === focusedReservationId);
  const visible = focused ? [focused, ...filtered.filter(row => row.id !== focused.id)] : filtered;
  const filters: { key: StaffReservationFilter; label: string; count: number }[] = [
    ...(operational ? [
      { key: 'today' as const, label: '今日のお渡し', count: dashboard?.counts.today ?? 0 },
      { key: 'overdue' as const, label: '受取時刻超過', count: dashboard?.counts.overdue ?? 0 },
      { key: 'held' as const, label: '停止中', count: dashboard?.counts.held ?? 0 },
    ] : []),
    { key: 'all', label: 'すべて', count: dashboard?.counts.all ?? reservations.length },
    { key: 'requested', label: '確認待ち', count: dashboard?.counts.requested ?? reservations.filter(row => row.status === 'requested').length },
    { key: 'approved', label: '確定済み', count: dashboard?.counts.approved ?? reservations.filter(row => row.status === 'approved').length },
    { key: 'history', label: '終了した依頼', count: dashboard?.counts.history ?? reservations.filter(row => !active(row)).length },
  ];
  const sectionTitle = section === 'products' ? 'メニューリスト' : section === 'requests'
    ? filter === 'today' ? '今日のお渡し一覧' : filter === 'overdue' ? '受取時刻を過ぎた取り置き' : filter === 'held' ? '自動キャンセル停止中の取り置き' : 'お客様からの取り置き依頼'
    : 'タイムセール配信';
  const returnToContents = () => {
    if (lock.current || chatLock.current || busy) return;
    Keyboard.dismiss();
    consumeRequestedTarget(); focusedRef.current = null;
    rememberProductDraft();
    sectionPositions.current = {}; detailPositions.current.clear();
    loadedPages.current = 1;
    setFilter('all'); setExpandedIds([]);
    setSection('contents'); setFocusedReservationId(null); setOpenChatId(null); setEditing(null); setMenuLayoutEditing(false); setSalePreview(null); setResumeReservation(null);
    setError(null); setMessage(null);
    scroll?.restore(0);
    onBackToContents?.();
  };

  function openSection(next: CommerceStaffSection) {
    if (lock.current || chatLock.current || busy || blocked) return;
    consumeRequestedTarget(); focusedRef.current = null;
    rememberProductDraft(); sectionPositions.current[section] = scroll?.capture() ?? 0;
    setSection(next); setEditing(null); setMenuLayoutEditing(false); setOpenChatId(null); setFocusedReservationId(null); setSalePreview(null); setResumeReservation(null);
    setError(null); setMessage(null); scroll?.restore(sectionPositions.current[next] ?? 0);
  }

  function closeResume() {
    if (lock.current || chatLock.current || busy) return;
    setResumeReservation(null); scroll?.restore(resumeReturnPosition.current);
  }

  function closeSalePreview() {
    if (lock.current || chatLock.current || busy) return;
    setSalePreview(null); scroll?.restore(saleReturnPosition.current);
  }

  function backWithinPanel() {
    returnToContents();
  }

  const canReturnToContents = open && !blocked && section !== 'contents';
  const hasNavigation = useScreenBack({ active: canReturnToContents, onBack: backWithinPanel, disabled: busy,
    label: '店舗管理の最初の画面に戻る', priority: 30 });

  return <Card style={commerceStyles.smallCard}>
    {!hasNavigation && canReturnToContents && <BackButton onPress={backWithinPanel} disabled={busy} />}
    {!open && <><Heading>メニューと取り置きの管理</Heading><Muted>お菓子の追加・編集と、お客様へのお返事は別の画面で行えます。</Muted></>}
    {!initiallyOpen && <Button label={open ? '管理を閉じる' : '管理を開く'} variant="secondary" disabled={busy} onPress={() => {
      if (lock.current || chatLock.current) return;
      if (open) { generation.current++; setLoading(false); setOpenChatId(null); setFocusedReservationId(null); }
      setOpen((value) => !value);
    }} />}
    {open && <View style={commerceStyles.root}>
      {section !== 'contents' && <View style={s.workspaceHeader}>
        <Button label="目次へ戻る" variant="ghost" disabled={busy} onPress={returnToContents} />
        <Text style={s.breadcrumb}>店舗の管理 ／ {sectionTitle}</Text>
      </View>}
      {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
      {message && <Text accessibilityRole="alert" style={commerceStyles.message}>{message}</Text>}
      {capabilities && !capabilities.schemaReady && <Muted>{capabilities.unavailableReason ?? '取り置き管理は準備中です。'}</Muted>}
      {capabilities?.schemaReady && !blocked && <>
        {!capabilities.reservationsEnabled && <Muted>{capabilities.unavailableReason ?? 'お客様からの取り置き受付は準備中です。'}</Muted>}
        {section === 'contents' && <StaffManagementContents disabled={busy} entries={[
          { key: 'products', title: 'メニューリスト', description: 'お菓子の追加・編集、価格や公開状況の変更', badge: `公開中 ${offers.filter(offer => offer.published).length}品` },
          { key: 'requests', title: 'お客様からの取り置き依頼', description: 'お申し込み内容の確認・受付可否のお返事・チャット', illustration: 'pending', badge: `確認待ち ${dashboard?.counts.requested ?? reservations.filter(row => row.status === 'requested').length}件` },
          { key: 'sale', title: 'タイムセール配信', description: '通知を希望するお客様へのお知らせ' },
        ] as const} onSelect={openSection} />}
        {section === 'requests' && <View style={commerceStyles.inner}>
        <View style={s.listHeading}><PickupIllustration kind={filter === 'today' ? 'today' : filter === 'overdue' ? 'overdue' : filter === 'held' ? 'held' : 'pending'} />
          <View style={{ flex: 1, minWidth: 0 }}><Heading>{sectionTitle}</Heading></View>
        </View>
        <Muted>{filter === 'today' ? '今日の未完了の取り置きを、受取時刻の早い順に表示します。お渡し後は完了にしてください。'
          : '内容を確認して、受付の可否をお返事してください。お客様への通知でも結果が伝わります。'}</Muted>
        {operational && <Muted>日本時間 {japanDate} ／ 表示 {filtered.length}件・全{total}件</Muted>}
        <View style={s.filters}>
          {filters.map(item => <Pressable key={item.key} accessibilityRole="button"
            aria-pressed={filter === item.key}
            accessibilityLabel={`${item.label} ${item.count}件`} accessibilityState={{ selected: filter === item.key, disabled: busy }}
            disabled={busy} onPress={() => { if (lock.current || chatLock.current) return; consumeRequestedTarget(); focusedRef.current = null; loadedPages.current = 1; setFilter(item.key); setFocusedReservationId(null); setOpenChatId(null); setResumeReservation(null); }} style={[s.filter, filter === item.key && s.filterSelected]}>
            <Text style={[s.filterLabel, filter === item.key && s.sectionLabelSelected]}>{item.label} {item.count}</Text>
          </Pressable>)}
        </View>
        {!visible.length && <View style={commerceStyles.inset}><Muted>{ordered.length ? 'この条件に当てはまる依頼はありません。' : '現在、取り置きの依頼はありません。'}</Muted></View>}
        {ordered.length > 0 && capabilities.chatEnabled !== true && <Muted>取り置きのチャットは準備中です。</Muted>}
        {visible.map((reservation) => {
          const isActive = active(reservation);
          const overdue = isActive && Date.parse(reservation.desiredPickupAt) <= now;
          const held = isActive && reservation.lifecycle?.autoCancelPaused === true;
          const deadline = reservation.lifecycle ? Date.parse(reservation.lifecycle.autoCancelAt) : null;
          const elapsed = isActive && deadline !== null && !held && deadline <= now;
          const compact = operational && !expandedIds.includes(reservation.id) && reservation.id !== focusedReservationId && reservation.status !== 'requested';
          return <View key={reservation.id} testID={`staff-reservation-${reservation.id}`} style={[commerceStyles.inset, overdue && s.overdueCard, held && s.heldCard]}>
          {reservation.id === focusedReservationId && <Text style={styles.label}>通知のお取り置き</Text>}
          {compact ? <View style={{ gap: 9 }}>
            <Text style={styles.label}>{reservationStatusLabel(reservation.status)}</Text>
            <Text style={commerceStyles.productTitle}>{reservation.productName}・{reservation.quantity}個</Text>
            <Text style={s.pickupTime}>{pickupDateTime(reservation.desiredPickupAt)}</Text>
            <Text style={styles.body}>{reservation.customerName || reservation.customer?.nickname || '連絡先をご確認ください'}</Text>
          </View> : <ReservationDetails reservation={reservation} staff />}
          {operational && reservation.status !== 'requested' && <Button label={compact ? '予約の詳細を開く' : '予約の詳細をたたむ'} variant="ghost" disabled={busy}
            onPress={() => {
              if (lock.current || chatLock.current || busy) return;
              if (compact) detailPositions.current.set(reservation.id, scroll?.capture() ?? 0);
              setExpandedIds(current => compact ? [...new Set([...current, reservation.id])] : current.filter(id => id !== reservation.id));
              if (!compact) {
                if (focusedRef.current === reservation.id) { consumeRequestedTarget(); focusedRef.current = null; }
                detailPositions.current.delete(reservation.id);
                setFocusedReservationId(current => current === reservation.id ? null : current); setOpenChatId(current => current === reservation.id ? null : current);
              }
            }} />}
          {held ? <View style={s.operationalNotice}><PickupIllustration kind="held" size={34} /><Text style={s.operationalText}>自動キャンセル停止中。お客様との連絡後、お渡し状況を確認してください。</Text></View>
            : overdue ? <View style={s.operationalNotice}><PickupIllustration kind="overdue" size={34} /><Text style={s.overdueText}>{elapsed ? '受取時刻から30分を過ぎています。画面を下に引いて最新状態を確認してください。' : '受取時刻を過ぎています。お客様との連絡状況をご確認ください。'}</Text></View> : null}
          {reservation.lifecycle && isActive && !held && deadline !== null && !elapsed && <Muted>自動キャンセルまであと{Math.max(1, Math.ceil((deadline - now) / 60_000))}分 ／ {pickupDateTime(reservation.lifecycle.autoCancelAt)}まで</Muted>}
          <ReservationChat api={api} accountKey={accountKey} reservationId={reservation.id} staffView
            enabled={capabilities.chatEnabled === true} open={openChatId === reservation.id} disabled={busy || blocked}
            onBackToRoot={returnToContents}
            onSendingChange={onChatSendingChange} isNavigationBlocked={() => lock.current || chatLock.current || blocked}
            onToggle={() => {
              if (lock.current || chatLock.current || blocked) return;
              if (openChatId !== reservation.id && operational && reservation.status !== 'requested' && !expandedIds.includes(reservation.id)) detailPositions.current.set(reservation.id, scroll?.capture() ?? 0);
              setOpenChatId(current => current === reservation.id ? null : reservation.id); setExpandedIds(current => [...new Set([...current, reservation.id])]);
            }}
            refreshKey={refreshKey} onPermissionLost={report} />
          {reservation.status === 'requested' && <>
            <Button label="取り置きを承認する" disabled={!canDecide || elapsed} onPress={() => { void run(() => decide(reservation, 'approve')); }} />
            <Button label="今回はお断りする" variant="secondary" disabled={!canDecide || elapsed} onPress={() => { void run(() => decide(reservation, 'reject')); }} />
          </>}
          {reservation.status === 'approved' && capabilities.paymentMode === 'in_store' && <Button label="お渡し完了にする" disabled={busy || elapsed} onPress={() => { void run(() => collect(reservation)); }} />}
          {operational && isActive && reservation.lifecycle && api.setReservationAutoCancelPaused && <>
            {!held ? <Button label="自動キャンセルを停止" variant="secondary" disabled={busy || elapsed}
              onPress={() => { void run(() => pause(reservation, true)); }} />
              : <Button label="自動キャンセル再開の確認へ" variant="ghost" disabled={busy}
                onPress={() => { if (lock.current || chatLock.current || busy) return; resumeReturnPosition.current = scroll?.capture() ?? 0; setResumeReservation(reservation); setError(null); }} />}
            {resumeReservation?.id === reservation.id && <View style={s.resumeNotice}>
              <Heading>自動キャンセルを再開しますか？</Heading>
              <Muted>{deadline !== null && deadline <= now
                ? '受取時刻から30分を過ぎているため、再開すると、この取り置きはすぐに自動キャンセルされます。お客様との連絡内容を確認してください。'
                : '停止を解除すると、受取時刻の30分後に自動キャンセルされます。お客様との連絡内容を確認してください。'}</Muted>
              <Button label={deadline !== null && deadline <= now ? '再開して自動キャンセルする' : '自動キャンセルを再開する'} disabled={busy}
                onPress={() => { void run(() => pause(resumeReservation, false, deadline !== null && deadline <= now)); }} />
              <Button label="停止を続ける" variant="secondary" disabled={busy} onPress={closeResume} />
            </View>}
          </>}
        </View>; })}
        {operational && nextCursor && <Button label="取り置きをさらに表示" variant="secondary" disabled={busy || loading} loading={loading} onPress={() => { void loadMore(); }} />}

        </View>}

        {section === 'products' && <View style={commerceStyles.inner}>
        <Heading>メニューリスト</Heading>
        <Muted>お菓子を種類ごとにまとめて、見やすい並び方にできます。取り置きのお返事は別の画面で行います。</Muted>
        {menuLayoutFailure && <Text accessibilityRole="alert" style={styles.error}>{menuLayoutFailure}</Text>}
        {menuLayoutEditing && menuLayout?.ready ? <StaffMenuLayoutEditor layout={menuLayout} offers={offers} busy={busy} conflict={menuLayoutConflict}
          onConflictReset={() => setMenuLayoutConflict(false)} onSave={input => run(() => saveMenuLayout(input))}
          onCancel={() => { if (lock.current || chatLock.current || busy) return; setMenuLayoutEditing(false); setError(null); scroll?.restore(productReturnPosition.current); }} /> : <>
        <Button label="お菓子を追加する" variant="secondary" disabled={!canEdit} onPress={() => edit('new')} />
        <Button label="分類・並び方を編集" variant="secondary" disabled={!canEdit || !menuLayout?.ready || !api.saveMenuLayout}
          onPress={() => { if (lock.current || chatLock.current || busy || !menuLayout?.ready) return; rememberProductDraft(); productReturnPosition.current = scroll?.capture() ?? 0; setEditing(null); setMenuLayoutConflict(false); setMenuLayoutEditing(true); setError(null); setMessage(null); scroll?.restore(0); }} />
        {menuLayout && !menuLayout.ready && <Muted>分類の編集は準備中です。商品は横2列で表示しています。</Muted>}
        {editing && <View style={commerceStyles.inset}>
          <CommerceField label="商品名" value={name} onChange={setName} maxLength={80} editable={!busy} />
          <CommerceField label="商品の説明" value={description} onChange={setDescription} maxLength={1000} multiline editable={!busy} />
          <CommerceField label="税込単価（円）" value={price} onChange={setPrice} keyboardType="number-pad" maxLength={9} placeholder="300" editable={!busy} />
          <Button label={published ? 'お客様に公開：オン' : 'お客様に公開：オフ'} variant="secondary" disabled={busy} onPress={() => setPublished((value) => !value)} />
          <Button label="商品を保存する" disabled={busy || !name.trim() || !price.trim()} loading={busy} onPress={() => { void run(() => save()); }} />
          <Button label="編集を閉じる" variant="ghost" disabled={busy} onPress={closeProductEditor} />
        </View>}
        <MenuProductGrid offers={offers} layout={menuLayout} staffView disabled={!canEdit} onSelect={offer => edit(offer)}
          onTogglePublished={offer => { void run(() => save({ id: offer.id, expectedVersion: offer.version, name: offer.name, description: offer.description, priceYen: offer.priceYen, published: !offer.published })); }} />
        </>}
        </View>}

        {section === 'sale' && <View style={commerceStyles.inner}>
        <Heading>タイムセールのお知らせ</Heading>
        <Muted>通知を希望しているお客様へ配信します。送信後も、端末の状態によって通知が表示されない場合があります。</Muted>
        {!capabilities.pushEnabled && <Muted>プッシュ通知の接続準備が完了すると配信できます。</Muted>}
        {salePreview ? <View style={commerceStyles.inset}>
          <Text style={styles.label}>配信内容の確認</Text>
          <Text style={commerceStyles.productTitle}>{salePreview.title}</Text><Text style={styles.body}>{salePreview.body}</Text>
          <Button label="この内容で配信する" disabled={busy || !capabilities.pushEnabled} loading={busy} onPress={() => { void run(announce); }} />
          <Button label="内容を修正する" variant="ghost" disabled={busy} onPress={closeSalePreview} />
        </View> : <View style={commerceStyles.inner}>
          <CommerceField label="タイムセールのタイトル" value={saleTitle} onChange={setSaleTitle} maxLength={80} editable={!busy && capabilities.pushEnabled} />
          <CommerceField label="タイムセールの案内文" value={saleBody} onChange={setSaleBody} maxLength={1000} multiline editable={!busy && capabilities.pushEnabled} />
          <Button label="タイムセールの実施案内を確認" disabled={busy || !capabilities.pushEnabled || !saleTitle.trim() || !saleBody.trim()}
            onPress={() => { saleReturnPosition.current = scroll?.capture() ?? 0; setSalePreview({ title: saleTitle.trim(), body: saleBody.trim() }); }} />
        </View>}
        </View>}
      </>}
    </View>}
  </Card>;
}

const s = StyleSheet.create({
  listHeading: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  pickupTime: { fontFamily: theme.bodyFont, fontSize: 19, lineHeight: 29, fontWeight: '700', color: theme.ink },
  overdueCard: { borderColor: '#C17C81', borderWidth: 1.5 },
  heldCard: { borderColor: '#AD91A2', borderWidth: 1.5 },
  operationalNotice: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  operationalText: { flex: 1, minWidth: 0, fontFamily: theme.bodyFont, color: theme.green, fontSize: 14, lineHeight: 23, fontWeight: '600' },
  overdueText: { flex: 1, minWidth: 0, fontFamily: theme.bodyFont, color: '#A34350', fontSize: 14, lineHeight: 23, fontWeight: '600' },
  resumeNotice: { gap: 12, padding: 14, borderWidth: 1, borderColor: '#C17C81', borderRadius: 12, backgroundColor: '#FFF7F5' },
  workspaceHeader: { gap: 9 },
  breadcrumb: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 22, color: theme.muted },
  sectionLabelSelected: { color: theme.green, fontWeight: '700' },
  filters: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  filter: { minHeight: 48, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 22, borderWidth: 1, borderColor: theme.line, alignItems: 'center', justifyContent: 'center' },
  filterSelected: { backgroundColor: theme.pale, borderColor: theme.green },
  filterLabel: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 20, color: theme.muted, fontWeight: '600' },
});
