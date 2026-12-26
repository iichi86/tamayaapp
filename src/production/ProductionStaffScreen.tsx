import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AppState, Keyboard, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type {
  MemberSummary, ServerMember, ServerNotice, StaffAccount,
  StaffRole, StoreInfo, StoreStats,
} from '../../shared/contracts';
import { Scanner } from '../screens/Scanner';
import { Button, Card, Heading, Muted, Tag, styles, theme } from '../ui';
import type { ProductionApi } from './ports';
import { scanStaffVisit } from './staffScan';
import { HidScannerInput } from './HidScannerInput';
import { isHidMemberQr } from './hidScanInput';
import { StaffScanReplayGuard } from './staffScanReplayGuard';
import { useStaffReaderPreference, type StaffReaderMode } from './useStaffReaderPreference';
import { CommerceStaffPanel } from './CommerceStaffPanel';
import { StaffManagementContents, type StaffManagementEntry } from './StaffManagementContents';
import { usePickupDashboard } from './usePickupDashboard';
import { BackButton } from '../components/BackButton';
import { ScreenScrollProvider, useRestorableScrollView, useScreenBack } from './ScreenNavigation';
import { StaffBusinessCalendar } from './StaffBusinessCalendar';
import { usePullToRefresh } from './usePullToRefresh';
import { isNonExpiringSignupCoupon, rewardTicketDeadline, rewardTicketStatus } from './rewardTicketPresentation';

interface Props {
  api: ProductionApi;
  store: StoreInfo;
  staff: StaffAccount;
  onChanged: () => Promise<void>;
  onNoticeDeleted?: (id: string) => void;
  onBack: () => void;
  /** Explicit customer-screen shortcuts differ from returning to the entry screen. */
  onBackToCustomer?: () => void;
  /** Includes mutations in the embedded product/booking/chat tools. */
  onBusyChange?: (busy: boolean) => void;
  /** Only a deliberate staff scanner entry can start the preferred reader. */
  startWithScanner?: boolean;
  /** A modal in the parent must stop scanning even if the screen stays mounted. */
  scannerCovered?: boolean;
  /** Resume only after the parent's settings sheet has finished dismissing. */
  readerResumeKey?: number;
  /** A surrounding sheet's Back returns this whole section to its initial screen. */
  resetToRootKey?: number;
  onError?: (message: string) => void;
  commerceRequested?: boolean;
  commerceRefreshKey?: number;
  requestedReservationId?: string | null;
  onRequestedReservationHandled?: () => void;
  requestedChatReservationId?: string | null;
  onRequestedChatHandled?: () => void;
}

type Confirmation =
  | { kind: 'coupon'; couponId: string; nickname: string; label: string }
  | { kind: 'birthdayCoupon'; couponId: string; nickname: string; label: string; expiresAt: string | null }
  | { kind: 'signupCoupon'; couponId: string; nickname: string; label: string; discountYen: number; minimumPurchaseYen: number }
  | { kind: 'staff'; uid: string; role: StaffRole; active: boolean }
  | { kind: 'notice'; noticeId: string; title: string };

type StaffWorkspace = 'contents' | 'members' | 'products' | 'requests' | 'today' | 'overdue' | 'held' | 'sale' | 'notices' | 'calendar' | 'owner';
const workspaceTitles: Record<Exclude<StaffWorkspace, 'contents'>, string> = {
  members: '会員証・スタンプ', products: 'メニューリスト', requests: 'お客様からの取り置き依頼',
  sale: 'タイムセール配信', notices: 'お知らせ', calendar: '営業日カレンダー', owner: 'スタッフ管理',
  today: '今日のお渡し一覧', overdue: '受取時刻を過ぎた取り置き', held: '自動キャンセル停止中の取り置き',
};

function isAccessError(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null) return false;
  const code = 'code' in cause ? String(cause.code) : '';
  const status = 'status' in cause ? Number(cause.status) : 0;
  return status === 401 || status === 403 || status === 410 || ['ACCOUNT_DELETING', 'FORBIDDEN', 'STAFF_REQUIRED', 'OWNER_REQUIRED', 'UNAUTHENTICATED'].includes(code);
}

function dateTime(value: string): string {
  return new Date(value).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
}

function birthdayExpiry(value: string | null): string {
  // Birthday expiry is the first instant of the following month (exclusive).
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return '期限を確認できません';
  return dateTime(new Date(Date.parse(value) - 1).toISOString());
}

/** Customer data and all role decisions come from authenticated server responses. */
export function ProductionStaffScreen({ api, store, staff, onChanged, onNoticeDeleted, onBack, onBackToCustomer, onBusyChange, resetToRootKey = 0, onError, startWithScanner = false, scannerCovered = false, readerResumeKey = 0, commerceRequested = false, commerceRefreshKey = 0, requestedReservationId, onRequestedReservationHandled, requestedChatReservationId, onRequestedChatHandled }: Props) {
  const reservationEntry = Boolean(commerceRequested || requestedReservationId || requestedChatReservationId);
  const scanOnEntry = startWithScanner && !reservationEntry && staff.active && store.reward.operationsEnabled;
  const [workspace, setWorkspace] = useState<StaffWorkspace>(reservationEntry && api.commerce ? 'requests' : scanOnEntry ? 'members' : 'contents');
  const [stats, setStats] = useState<StoreStats | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<MemberSummary[]>([]);
  const [searched, setSearched] = useState(false);
  const [member, setMemberState] = useState<ServerMember | null>(null);
  const [notices, setNotices] = useState<ServerNotice[]>([]);
  const removedNoticeIds = useRef(new Set<string>());
  const [accounts, setAccounts] = useState<StaffAccount[]>([]);
  const [scanner, setScanner] = useState(false);
  const [readerPending, setReaderPending] = useState(scanOnEntry);
  const [hidMode, setHidMode] = useState(false);
  const [hidPaused, setHidPaused] = useState(false);
  const [hidFocused, setHidFocused] = useState(false);
  const [hidResumeKey, setHidResumeKey] = useState(0);
  const readerPreference = useStaffReaderPreference(store.id, staff.uid);
  const replayGuard = useRef(new StaffScanReplayGuard());
  const lastScannedQr = useRef<string | null>(null);
  const [editing, setEditing] = useState<{ id?: string; title: string; body: string; notify: boolean; expectedVersion?: number } | null>(null);
  const [noticePushEnabled, setNoticePushEnabled] = useState(false);
  const [noticeCapabilitiesChecked, setNoticeCapabilitiesChecked] = useState(!api.commerce);
  const [noticeCapabilitiesError, setNoticeCapabilitiesError] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  // Keep the receiver paused through the modal's closing animation.
  const [confirmationPresented, setConfirmationPresented] = useState(false);
  useLayoutEffect(() => {
    if (confirmation !== null && Platform.OS !== 'android') setConfirmationPresented(true);
  }, [confirmation]);
  const [birthdayPurchaseConfirmed, setBirthdayPurchaseConfirmed] = useState(false);
  const [signupPurchaseConfirmed, setSignupPurchaseConfirmed] = useState(false);
  const [newUid, setNewUid] = useState('');
  const [newRole, setNewRole] = useState<StaffRole>('staff');
  const [operationBusy, setBusy] = useState(false);
  const [commerceBusy, setCommerceBusy] = useState(false);
  const [calendarBusy, setCalendarBusy] = useState(false);
  const busy = operationBusy || commerceBusy || calendarBusy;
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [localRefreshKey, setLocalRefreshKey] = useState(0);
  const childRefreshKey = commerceRefreshKey + localRefreshKey;
  const [permissionLost, setPermissionLost] = useState(false);
  const canScan = staff.active && store.reward.operationsEnabled && !permissionLost && !scannerCovered
    && !requestedReservationId && !requestedChatReservationId;
  const hidEnabled = canScan && hidMode && !hidPaused && workspace === 'members' && !confirmation && !confirmationPresented && !editing && !readerPending;
  const acceptingHid = useRef(false);
  useLayoutEffect(() => {
    acceptingHid.current = hidEnabled && !busy;
    return () => { acceptingHid.current = false; };
  }, [hidEnabled, busy]);
  useLayoutEffect(() => {
    if (!readerPending || !readerPreference.mode) return;
    if (scannerCovered) return;
    setReaderPending(false);
    if (!canScan || workspace !== 'members') return;
    setHidMode(readerPreference.mode === 'hid');
    setScanner(readerPreference.mode === 'camera');
  }, [readerPending, readerPreference.mode, canScan, workspace, scannerCovered]);
  const scanning = canScan && scanner && workspace === 'members' && !busy;
  const acceptingScan = useRef(false);
  useLayoutEffect(() => {
    acceptingScan.current = scanning;
    if (scanner && !scanning) setScanner(false);
    return () => { acceptingScan.current = false; };
  }, [scanner, scanning]);
  const lock = useRef(false);
  const commerceLock = useRef(false);
  const calendarLock = useRef(false);
  const busyCallback = useRef(onBusyChange); busyCallback.current = onBusyChange;
  const alive = useRef(true);
  const refreshVersion = useRef(0);
  const staffScroll = useRestorableScrollView(`staff:${staff.uid}`);
  const contentScroll = staffScroll.ref;
  const noticeDrafts = useRef(new Map<string, { updatedAt: string; value: NonNullable<typeof editing> }>());
  const editingBase = useRef('');
  const editingRef = useRef(editing); editingRef.current = editing;
  const handledRequestedRoute = useRef<string | null>(null);
  const handledRootReset = useRef(resetToRootKey);
  const pendingPullRefresh = useRef(false);
  const memberRef = useRef(member); memberRef.current = member;
  const memberReadVersion = useRef(0);
  const setMember = useCallback((value: ServerMember | null) => {
    memberReadVersion.current++;
    memberRef.current = value;
    setMemberState(value);
  }, []);

  useEffect(() => {
    noticeDrafts.current.clear();
  }, [staff.uid]);

  useEffect(() => {
    const targetKey = requestedReservationId || requestedChatReservationId
      ? `${requestedReservationId ?? ''}:${requestedChatReservationId ?? ''}` : null;
    if (!targetKey) { handledRequestedRoute.current = null; return; }
    if (!api.commerce || lock.current || commerceLock.current || calendarLock.current || handledRequestedRoute.current === targetKey) return;
    handledRequestedRoute.current = targetKey;
    const draft = editingRef.current;
    if (draft) noticeDrafts.current.set(draft.id ?? 'new', { updatedAt: editingBase.current, value: { ...draft } });
    setWorkspace('requests');
    setScanner(false); setHidMode(false); setReaderPending(false); setEditing(null); setConfirmation(null);
    setMember(null); setResults([]); setSearched(false); setQuery('');
    setError(null); setMessage(null);
    contentScroll.current?.scrollTo({ y: 0, animated: false });
  }, [api.commerce, requestedReservationId, requestedChatReservationId, commerceRefreshKey, busy]);

  useEffect(() => { setBirthdayPurchaseConfirmed(false); setSignupPurchaseConfirmed(false); }, [confirmation]);

  useLayoutEffect(() => {
    if (handledRootReset.current === resetToRootKey || lock.current || commerceLock.current || calendarLock.current || busy) return;
    handledRootReset.current = resetToRootKey;
    returnToContents();
  }, [resetToRootKey, busy]);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; refreshVersion.current++; memberReadVersion.current++; replayGuard.current.clear(); lastScannedQr.current = null; };
  }, []);

  const reportError = useCallback((cause: unknown) => {
    const text = cause instanceof Error ? cause.message : '操作を完了できませんでした。通信を確認して、もう一度お試しください。';
    if (!alive.current) return;
    setError(text);
    if (isAccessError(cause)) {
      refreshVersion.current++;
      setPermissionLost(true);
      setMember(null);
      setResults([]);
      setAccounts([]);
      setNotices([]);
      setStats(null);
      setConfirmation(null);
      setEditing(null);
      setScanner(false); setHidMode(false); setReaderPending(false);
      noticeDrafts.current.clear();
    }
    onError?.(text);
  }, [onError]);

  const pickup = usePickupDashboard({ api: api.commerce, accountKey: staff.uid, enabled: !permissionLost,
    refreshKey: childRefreshKey, onPermissionLost: reportError });

  const refresh = useCallback(async () => {
    const version = ++refreshVersion.current;
    const isCurrent = () => alive.current && version === refreshVersion.current;
    const requests = [
      api.stats().then((value) => { if (isCurrent()) setStats(value); }),
      api.notices().then((value) => { if (isCurrent()) setNotices(value.filter(notice => !removedNoticeIds.current.has(notice.id))); }),
    ];
    if (staff.role === 'owner') {
      requests.push(api.staffAccounts().then((value) => { if (isCurrent()) setAccounts(value); }));
    }
    const outcomes = await Promise.allSettled(requests);
    if (!isCurrent()) return;
    const failures = outcomes.filter((value): value is PromiseRejectedResult => value.status === 'rejected');
    const failure = failures.find((value) => isAccessError(value.reason)) ?? failures[0];
    if (failure) reportError(failure.reason);
  }, [api, staff.role, reportError]);

  async function pullRefresh() {
    if (permissionLost) return;
    if (lock.current || commerceLock.current || calendarLock.current) { pendingPullRefresh.current = true; return; }
    pendingPullRefresh.current = false;
    setRefreshing(true); setError(null); setLocalRefreshKey(value => value + 1);
    const selectedId = memberRef.current?.id;
    const readVersion = ++memberReadVersion.current;
    const isCurrentMemberRead = () => alive.current && memberReadVersion.current === readVersion
      && memberRef.current?.id === selectedId && !lock.current && !commerceLock.current && !calendarLock.current;
    try {
      await Promise.all([
        refresh(), onChanged(),
        ...(selectedId ? [api.staffMember(selectedId).then(value => {
          if (!isCurrentMemberRead()) return;
          if (value.id !== selectedId) throw new Error('会員情報の取得結果を確認できませんでした。画面を下に引いて更新してください。');
          setMember(value);
        }).catch(cause => { if (isCurrentMemberRead()) throw cause; })] : []),
      ]);
    } catch (cause) { reportError(cause); }
    finally { if (alive.current) setRefreshing(false); }
  }

  useEffect(() => {
    if (!busy && pendingPullRefresh.current) void pullRefresh();
  }, [busy]);

  const previousExternalRefresh = useRef(commerceRefreshKey);
  useEffect(() => {
    if (previousExternalRefresh.current === commerceRefreshKey) return;
    previousExternalRefresh.current = commerceRefreshKey;
    if (lock.current || commerceLock.current || calendarLock.current) { pendingPullRefresh.current = true; return; }
    void refresh().catch(reportError);
  }, [commerceRefreshKey, refresh, reportError]);

  // Publish the mutation result first. A slow notice/statistics refresh must not
  // hold up the next customer or turn a successful award into a failed action.
  function refreshAfterChange() {
    void refresh().catch(reportError);
    void pickup.refresh();
    void onChanged().catch(reportError);
  }

  async function run(operation: () => Promise<void>) {
    if (lock.current || commerceLock.current || calendarLock.current || permissionLost) return;
    // A pre-action member snapshot cannot replace a later stamp/redemption,
    // even when its response arrives after this action has already unlocked.
    memberReadVersion.current++;
    lock.current = true;
    busyCallback.current?.(true);
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await operation();
    } catch (cause) {
      reportError(cause);
    } finally {
      lock.current = false;
      busyCallback.current?.(commerceLock.current || calendarLock.current);
      if (alive.current) setBusy(false);
    }
  }

  useEffect(() => {
    void refresh().catch(reportError);
  }, [refresh, reportError]);

  // Notice push readiness is checked only inside its own workspace. It must
  // never delay the member QR or prevent legacy notice-only publication.
  useEffect(() => {
    if (workspace !== 'notices' || permissionLost) return;
    let current = true;
    if (!api.commerce) {
      setNoticePushEnabled(false); setNoticeCapabilitiesChecked(true); setNoticeCapabilitiesError(false);
      return;
    }
    setNoticeCapabilitiesChecked(false); setNoticeCapabilitiesError(false);
    void api.commerce.getCapabilities().then(capabilities => {
      if (current && alive.current) setNoticePushEnabled(capabilities.noticePushEnabled === true);
    }).catch(cause => {
      if (!current || !alive.current) return;
      setNoticePushEnabled(false); setNoticeCapabilitiesError(true);
      if (isAccessError(cause)) reportError(cause);
    }).finally(() => { if (current && alive.current) setNoticeCapabilitiesChecked(true); });
    return () => { current = false; };
  }, [api.commerce, workspace, permissionLost, reportError, childRefreshKey]);

  async function search() {
    const value = query.trim();
    if (!value) return;
    await run(async () => {
      setScanner(false); setHidMode(false); setReaderPending(false); lastScannedQr.current = null;
      setMember(null);
      setResults([]);
      setSearched(false);
      const found = await api.staffMembers(value);
      if (!alive.current) return;
      setMember(null);
      setResults(found);
      setSearched(true);
    });
  }

  function chooseReader(mode: StaffReaderMode) {
    if (!canScan || busy || lock.current || commerceLock.current || calendarLock.current) return;
    Keyboard.dismiss();
    acceptingScan.current = false; acceptingHid.current = false;
    setReaderPending(false);
    readerPreference.select(mode);
    setMember(null); setQuery(''); setResults([]); setSearched(false);
    lastScannedQr.current = null;
    setError(null); setMessage(null); setConfirmation(null);
    setWorkspace('members'); setScanner(mode === 'camera'); setHidMode(mode === 'hid');
    setHidPaused(false); setHidResumeKey(key => key + 1);
    staffScroll.controller.restore(0);
  }

  function openScanner() { chooseReader(readerPreference.mode ?? 'camera'); }

  function closeScanner() {
    acceptingScan.current = false;
    setScanner(false);
    staffScroll.controller.restore(0);
  }

  function showMemberSearch() {
    if (busy || lock.current || commerceLock.current || calendarLock.current) return;
    acceptingScan.current = false; acceptingHid.current = false;
    setScanner(false); setHidMode(false); setReaderPending(false);
    setMember(null); setQuery(''); setResults([]); setSearched(false);
    lastScannedQr.current = null;
    staffScroll.controller.restore(0);
  }

  function invalidHidFrame() {
    if (!acceptingHid.current || lock.current || commerceLock.current || calendarLock.current || !alive.current) return;
    setMember(null); setResults([]); setSearched(false); lastScannedQr.current = null;
    setMessage(null); setError('会員証以外のQRコードです。お客様の会員QRをもう一度読み取ってください。');
    staffScroll.controller.restore(0);
  }

  async function resolve(raw: string, source: 'camera' | 'hid' = 'camera') {
    if (!(source === 'hid' ? acceptingHid.current : acceptingScan.current) || !alive.current
      || lock.current || commerceLock.current || calendarLock.current
      || (AppState.currentState !== 'active' && AppState.currentState !== null)) return;
    if (source === 'camera') closeScanner();
    // Leave unrelated QR codes (e.g. payment links) on this device. The API
    // still checks the card signature, store, membership and daily limit.
    if (!isHidMemberQr(raw)) {
      setMember(null); lastScannedQr.current = null;
      setError('会員証以外のQRコードです。お客様の会員QRをもう一度読み取ってください。');
      return;
    }
    if (source === 'hid' && !replayGuard.current.begin(raw)) {
      if (lastScannedQr.current !== raw) {
        setMember(null); setResults([]); setSearched(false); lastScannedQr.current = null;
        setMessage(null); setError('直前に読み取った会員QRです。少し待ってから、もう一度読み取ってください。');
      }
      return;
    }
    staffScroll.controller.restore(0);
    try { await run(async () => {
      setMember(null);
      lastScannedQr.current = null;
      setResults([]);
      setSearched(false);
      setConfirmation(null);
      const result = await scanStaffVisit(api, raw);
      if (!alive.current) return;
      setMember(result.member);
      lastScannedQr.current = raw;
      setResults([]);
      setSearched(false);
      setMessage(result.alreadyStamped ? '本日は付与済みです。会員情報と特典をご確認いただけます。'
        : result.coupon ? '1スタンプを付与し、特典を1枚発行しました。' : '1スタンプを付与しました。');
      refreshAfterChange();
    }); } finally {
      if (source === 'hid') replayGuard.current.finish(raw);
    }
  }

  async function grantVisit() {
    const selected = member;
    if (!selected) return;
    await run(async () => {
      const result = await api.grantVisitStamp(selected.id);
      if (!alive.current) return;
      setMember(result.member);
      setMessage(result.coupon ? '1スタンプを付与し、特典を1枚発行しました。' : '1スタンプを付与しました。');
      refreshAfterChange();
    });
  }

  async function confirm() {
    const action = confirmation;
    if (!action) return;
    if (action.kind === 'birthdayCoupon' && (!birthdayPurchaseConfirmed || !api.birthday)) return;
    if (action.kind === 'signupCoupon' && (!signupPurchaseConfirmed || !api.signupReward)) return;
    await run(async () => {
      // The API client preserves the request ID on uncertain network outcomes.
      if (action.kind === 'birthdayCoupon') {
        const result = await api.birthday!.redeem(action.couponId, true);
        if (!alive.current) return;
        setMember(result.member);
        setMessage('お誕生日300円クーポンを使用済みにしました。');
      } else if (action.kind === 'signupCoupon') {
        const result = await api.signupReward!.redeem(action.couponId, true);
        if (!alive.current) return;
        setMember(result.member);
        setMessage('会員登録100円引きチケットを使用済みにしました。');
      } else if (action.kind === 'coupon') {
        const result = await api.redeemCoupon(action.couponId);
        if (!alive.current) return;
        setMember(result.member);
        setMessage('特典を使用済みにしました。');
      } else if (action.kind === 'staff') {
        await api.setStaffAccount(action.uid, { role: action.role, active: action.active });
        if (!alive.current) return;
        setNewUid('');
        setMessage(action.active ? 'スタッフ権限を保存しました。' : 'スタッフ権限を停止しました。');
      } else {
        await api.deleteNotice(action.noticeId);
        removedNoticeIds.current.add(action.noticeId);
        if (!alive.current) return;
        setNotices((current) => current.filter((notice) => notice.id !== action.noticeId));
        onNoticeDeleted?.(action.noticeId);
        setMessage('お知らせを削除しました。');
      }
      setConfirmation(null);
      refreshAfterChange();
    });
  }

  const disabled = busy || permissionLost;
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const stampedToday = member?.stampHistory.some((stamp) => stamp.japanDate === today);
  const commerceWorkspace = workspace === 'products' || workspace === 'requests' || workspace === 'sale'
    || workspace === 'today' || workspace === 'overdue' || workspace === 'held';
  const pickupCounts = pickup.dashboard?.counts;
  const newPickupTools = Boolean(api.commerce?.getStaffDashboard && api.commerce?.getStaffReservationsPage);
  const contents: StaffManagementEntry<StaffWorkspace>[] = [
    ...(newPickupTools ? [{ key: 'today' as const, title: '今日のお渡し一覧', description: '今日の受取予定を、時刻順ですぐに確認',
      illustration: 'today' as const, badge: pickupCounts ? `今日のお渡し ${pickupCounts.today}件` : pickup.loading ? '件数を確認しています' : '準備中', disabled: !pickup.ready }] : []),
    ...(api.commerce ? [{ key: 'requests' as const, title: 'お客様からの取り置き依頼', description: '申込内容の確認、受付可否のお返事、チャット',
      illustration: 'pending' as const, badge: pickupCounts ? `確認待ち ${pickupCounts.requested}件` : undefined }] : []),
    ...(pickupCounts?.overdue ? [{ key: 'overdue' as const, title: '受取時刻を過ぎた取り置き', description: '日付をまたいだ取り置きも、連絡状況をご確認ください',
      illustration: 'overdue' as const, badge: `受取時刻超過 ${pickupCounts.overdue}件` }] : []),
    ...(pickupCounts?.held ? [{ key: 'held' as const, title: '自動キャンセル停止中の取り置き', description: 'お客様との連絡後に、お渡し状況を確認',
      illustration: 'held' as const, badge: `停止中 ${pickupCounts.held}件` }] : []),
    { key: 'members', title: '会員証・スタンプ', description: '会員QRの読み取り、スタンプ付与、特典の利用' },
    ...(api.commerce ? [
      { key: 'products' as const, title: 'メニューリスト', description: 'お菓子の追加・編集、価格や公開状況の設定' },
      { key: 'sale' as const, title: 'タイムセール配信', description: '希望するお客様へのお知らせ通知' },
    ] : []),
    { key: 'notices', title: 'お知らせ', description: 'アプリに掲載するお知らせの追加・編集・削除' },
    { key: 'calendar', title: '営業日カレンダー', description: '営業日・臨時休業・日ごとの営業時間を設定' },
    ...(staff.role === 'owner' ? [{ key: 'owner' as const, title: 'スタッフ管理', description: 'スタッフ権限の追加・停止' }] : []),
  ];
  function openWorkspace(next: StaffWorkspace) {
    if (lock.current || commerceLock.current || calendarLock.current || disabled || (next === 'owner' && staff.role !== 'owner')) return;
    acceptingScan.current = false; acceptingHid.current = false;
    setWorkspace(next); setScanner(false); setHidMode(false); setReaderPending(false); setEditing(null); setConfirmation(null);
    setError(null); setMessage(null);
    if (next !== 'members') { setMember(null); setResults([]); setSearched(false); setQuery(''); }
    staffScroll.controller.restore(0);
  }

  function closeConfirmation() {
    if (lock.current || commerceLock.current || calendarLock.current || busy) return;
    Keyboard.dismiss();
    setConfirmation(null);
  }

  function openNoticeEditor(notice?: ServerNotice) {
    if (lock.current || commerceLock.current || calendarLock.current || disabled || !noticeCapabilitiesChecked) return;
    const key = notice?.id ?? 'new';
    const previous = noticeDrafts.current.get(key);
    editingBase.current = notice?.updatedAt ?? '';
    setScanner(false); setError(null);
    setEditing(previous?.updatedAt === editingBase.current && previous.value.expectedVersion === notice?.version
      ? { ...previous.value, notify: previous.value.notify && noticePushEnabled }
      : notice ? { id: notice.id, title: notice.title, body: notice.body, notify: false, expectedVersion: notice.version }
        : { title: '', body: '', notify: noticePushEnabled });
  }

  function closeNoticeEditor() {
    if (lock.current || commerceLock.current || calendarLock.current || busy) return;
    Keyboard.dismiss();
    if (editing) noticeDrafts.current.set(editing.id ?? 'new', { updatedAt: editingBase.current, value: { ...editing } });
    setEditing(null);
  }

  function returnToContents() {
    if (lock.current || commerceLock.current || calendarLock.current || busy) return;
    acceptingScan.current = false; acceptingHid.current = false;
    Keyboard.dismiss();
    const draft = editingRef.current;
    if (draft) noticeDrafts.current.set(draft.id ?? 'new', { updatedAt: editingBase.current, value: { ...draft } });
    // Consume the intent before hiding its screen; a delayed read cannot put
    // the same request back on screen after returning to the initial contents.
    handledRequestedRoute.current = requestedReservationId || requestedChatReservationId
      ? `${requestedReservationId ?? ''}:${requestedChatReservationId ?? ''}` : null;
    const handled = requestedReservationId ? onRequestedReservationHandled : onRequestedChatHandled;
    if (requestedReservationId || requestedChatReservationId) handled?.();
    if (requestedChatReservationId && onRequestedChatHandled !== handled) onRequestedChatHandled?.();
    setWorkspace('contents'); setScanner(false); setHidMode(false); setReaderPending(false); setEditing(null); setConfirmation(null);
    setMember(null); setResults([]); setSearched(false); setQuery('');
    setBirthdayPurchaseConfirmed(false); setError(null); setMessage(null);
    staffScroll.controller.restore(0);
  }

  function returnToCustomer() {
    if (lock.current || commerceLock.current || calendarLock.current || busy) return;
    acceptingScan.current = false; acceptingHid.current = false;
    (onBackToCustomer ?? onBack)();
  }

  const onCommerceBusyChange = useCallback((pending: boolean) => {
    commerceLock.current = pending;
    busyCallback.current?.(lock.current || calendarLock.current || pending);
    if (alive.current) setCommerceBusy(pending);
  }, []);

  const onCalendarBusyChange = useCallback((pending: boolean) => {
    calendarLock.current = pending;
    busyCallback.current?.(lock.current || commerceLock.current || pending);
    if (alive.current) setCalendarBusy(pending);
  }, []);

  const canReturnToContents = !permissionLost && (workspace !== 'contents' || scanner || editing !== null || confirmation !== null);
  const hasNavigation = useScreenBack({ active: canReturnToContents, onBack: returnToContents, disabled: busy,
    label: '店舗管理の最初の画面に戻る', priority: confirmation !== null || editing !== null ? 100 : 10 });
  const noticeNeedsRefresh = Boolean(editing?.id && noticePushEnabled
    && (!Number.isSafeInteger(editing.expectedVersion) || (editing.expectedVersion ?? 0) < 1));
  const pullToRefresh = usePullToRefresh({ refreshing, enabled: !disabled,
    onRefresh: () => { void pullRefresh(); }, isAtTop: () => staffScroll.controller.capture() <= 0 });

  return (
    <ScreenScrollProvider controller={staffScroll.controller}>
    <View style={s.screen}>
      {!hasNavigation && canReturnToContents && <View style={s.standaloneHeader}><BackButton onPress={returnToContents} disabled={busy} /><Heading>店舗の管理</Heading></View>}
    <ScrollView
      testID="staff-scroll"
      ref={contentScroll}
      onScroll={staffScroll.onScroll}
      onContentSizeChange={staffScroll.onContentSizeChange}
      scrollEventThrottle={16}
      contentContainerStyle={s.content}
      {...pullToRefresh} alwaysBounceVertical
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
    >
      {workspace !== 'members' && <View style={s.header}>
        <Heading eyebrow={staff.role === 'owner' ? 'オーナー' : 'スタッフ'}>お店の管理</Heading>
        {workspace === 'contents' && !permissionLost && <Button label="会員QRコードを読み取る" disabled={disabled || !canScan} onPress={openScanner} />}
        <Button label="お客さんの画面へ" variant="secondary" onPress={returnToCustomer} disabled={busy} />
      </View>}
      {workspace === 'members' && !permissionLost ? <View style={s.memberActions}>
        <Button label="目次へ戻る" variant="secondary" style={s.memberAction} disabled={disabled} onPress={returnToContents} />
        {scanning || hidMode || readerPending
          ? <Button label="番号で検索" variant="ghost" style={s.memberAction} onPress={showMemberSearch} disabled={disabled} />
          : <Button label="お客さんの画面へ" variant="ghost" style={s.memberAction} onPress={returnToCustomer} disabled={busy} />}
      </View> : workspace !== 'contents' && !commerceWorkspace && !permissionLost && <>
        <Muted>店舗の管理 ／ {workspaceTitles[workspace]}</Muted>
        <Button label="目次へ戻る" variant="secondary" disabled={disabled} onPress={returnToContents} />
      </>}
      {error && <View accessibilityRole="alert" style={s.errorBox}><Text style={styles.error}>{error}</Text></View>}
      {message && <View accessibilityRole="alert" style={s.messageBox}><Text style={styles.body}>{message}</Text></View>}
      {permissionLost ? (
        <Card>
          <Heading>権限を確認してください</Heading>
          <Muted>ログインの有効期限またはスタッフ権限を確認できません。お客さんの画面へ戻り、ログインし直してください。</Muted>
          <Button label="お客さんの画面へ戻る" onPress={returnToCustomer} disabled={busy} />
        </Card>
      ) : (
        <>
          {workspace === 'contents' && <>
            {pickup.error && <View style={s.errorBox}><Muted>{pickup.error}</Muted><Muted>画面を下に引いて更新できます。</Muted></View>}
            <StaffManagementContents entries={contents} onSelect={openWorkspace} disabled={disabled} />
            {pickup.dashboard && <Muted>取り置き件数の確認日時 {dateTime(pickup.dashboard.now)}</Muted>}
          </>}
          {api.commerce && commerceWorkspace && <CommerceStaffPanel key={staff.uid + ':' + workspace} api={api.commerce} accountKey={staff.uid}
            initiallyOpen initialSection={workspace === 'today' || workspace === 'overdue' || workspace === 'held' ? 'requests' : workspace}
            initialReservationFilter={workspace === 'today' || workspace === 'overdue' || workspace === 'held' ? workspace : 'all'}
            onBackToContents={returnToContents} refreshKey={childRefreshKey}
            onBusyChange={onCommerceBusyChange}
            onChanged={async () => { void pickup.refresh(); await onChanged(); }} onPermissionLost={reportError} requestedReservationId={requestedReservationId} onRequestedReservationHandled={onRequestedReservationHandled} requestedChatReservationId={requestedChatReservationId} onRequestedChatHandled={onRequestedChatHandled} />}
          {workspace === 'calendar' && (api.calendar ? <StaffBusinessCalendar api={api.calendar} accountKey={staff.uid} refreshKey={childRefreshKey}
            onBusyChange={onCalendarBusyChange} onPermissionLost={reportError} />
            : <Card><Heading>営業日カレンダー</Heading><Muted>営業日カレンダーは準備中です。</Muted></Card>)}
          {workspace === 'contents' && <>
          <View style={s.metrics}>
            {[
              ['会員数', stats?.members], ['本日の付与', stats?.stampsToday], ['本日の特典利用', stats?.redemptionsToday],
            ].map(([label, value]) => (
              <View style={s.metric} key={String(label)}>
                <Text style={s.metricValue}>{value ?? '—'}</Text>
                <Text style={s.metricLabel}>{label}</Text>
              </View>
            ))}
          </View>
          <Muted>「本日」の件数は日本時間で表示しています。</Muted>
          </>}
          {workspace === 'members' && <>
          {!store.reward.operationsEnabled && (
            <Card>
              <Tag tone="gold">特典条件の確認待ち</Tag>
              <Muted>正式な特典内容・併用条件の設定が完了するまで、スタンプ付与と特典利用を停止しています。</Muted>
            </Card>
          )}
          <View style={s.readerChoices}>
            {(['hid', 'camera'] as const).map(mode => <Pressable key={mode} accessibilityRole="button"
              accessibilityLabel={mode === 'hid' ? '外付けスキャナー' : 'カメラで読み取る'}
              accessibilityState={{ selected: mode === 'hid' ? hidMode : scanning, disabled: disabled || !canScan }}
              disabled={disabled || !canScan} onPress={() => chooseReader(mode)}
              style={[s.readerChoice, (mode === 'hid' ? hidMode : scanning) && s.readerSelected, (disabled || !canScan) && { opacity: .5 }]}>
              <Text style={[s.readerChoiceLabel, (mode === 'hid' ? hidMode : scanning) && { color: theme.white }]}>
                {mode === 'hid' ? '外付けスキャナー' : 'カメラで読み取る'}
              </Text>
            </Pressable>)}
          </View>
          {readerPending && <Muted>読み取り方法を確認しています。</Muted>}
          {hidMode && <>
            <View testID="staff-hid-reader" style={s.scanNotice}>
              <Text accessibilityRole="header" style={s.scanCondition}>
                {busy ? '会員情報を確認しています' : hidFocused && !hidPaused && canScan ? '外付けスキャナーで待機中' : '外付けスキャナーは一時停止中'}
              </Text>
              <Muted>税込{store.reward.minimumPurchaseYen.toLocaleString('ja-JP')}円以上のお会計を確認してから会員QRを読み取ってください。1日1回、1スタンプが付きます。</Muted>
              <Muted>読み取り後も続けて使えます。スキャナーの末尾は「Enter（改行）」に設定してください。</Muted>
              <Button label={hidPaused || !hidFocused ? '読み取りを再開' : '読み取りを一時停止'} variant="secondary" disabled={disabled || !canScan}
                onPress={() => {
                  if (hidPaused || !hidFocused) { setHidPaused(false); setHidResumeKey(key => key + 1); }
                  else { acceptingHid.current = false; setHidPaused(true); }
                }} />
              <HidScannerInput enabled={hidEnabled} busy={busy} resumeKey={hidResumeKey + readerResumeKey}
                onFocusChange={setHidFocused} onScan={raw => { void resolve(raw, 'hid'); }} onInvalid={invalidHidFrame} />
            </View>
          </>}
          {scanning ? <>
            <View style={s.scanNotice}>
              <Text style={s.scanCondition}>税込{store.reward.minimumPurchaseYen.toLocaleString('ja-JP')}円以上のお会計を確認</Text>
              <Muted>読み取ると1スタンプを付与します。1日1回までです。</Muted>
            </View>
            <Scanner autoStart onScan={(raw) => { void resolve(raw); }} onClose={closeScanner} />
          </> : <>
          {!hidMode && !readerPending && <Button label={member ? '次の会員QRを読み取る' : '会員QRコードを読み取る'}
            onPress={openScanner} disabled={disabled || !canScan} />}
          {member && (
            <Card>
              <Tag>確認対象の会員</Tag>
              <Text style={s.memberName}>{member.nickname}さん</Text>
              <Text selectable style={styles.body}>会員番号 {member.number}</Text>
              <Text style={s.balance}>{member.stamps} スタンプ</Text>
              <Muted>{store.reward.minimumPurchaseYen.toLocaleString('ja-JP')}円以上のお会計のある来店1回につき1スタンプ、日本時間で1日1回まで。{store.reward.stampsRequired}スタンプを使って特典を1枚発行します。</Muted>
              <Muted>対象のお会計を確認したら、そのまま付与できます。金額の入力は不要です。</Muted>
              <Button
                label={stampedToday ? '本日は付与済みです' : '1スタンプを付与'}
                disabled={disabled || stampedToday || !store.reward.operationsEnabled}
                onPress={() => { void grantVisit(); }}
              />
              <Text style={s.subheading}>この会員の特典</Text>
              {member.coupons.length === 0 && <Muted>特典はまだありません。</Muted>}
              {member.coupons.map((coupon) => {
                const status = rewardTicketStatus(coupon, Date.now());
                const signupTerms = coupon.source === 'signup' && isNonExpiringSignupCoupon(coupon)
                  && coupon.benefit.kind === 'yen' && Number.isSafeInteger(coupon.benefit.value) && coupon.benefit.value > 0
                  && Number.isSafeInteger(coupon.redemptionMinimumPurchaseYen) && coupon.redemptionMinimumPurchaseYen >= coupon.benefit.value
                  ? { discountYen: coupon.benefit.value, minimumPurchaseYen: coupon.redemptionMinimumPurchaseYen } : null;
                return <View key={coupon.id} style={s.section}>
                  {coupon.source === 'birthday' && <Tag>お誕生日特典</Tag>}
                  {coupon.source === 'signup' && <Tag>会員登録特典</Tag>}
                  <Text style={s.subheading}>{coupon.benefit.label}</Text>
                  <Tag tone={status === 'available' ? 'green' : 'muted'}>
                    {status === 'available' ? '未使用' : status === 'used' ? '使用済み' : '期限切れ'}
                  </Tag>
                  <Text selectable style={styles.muted}>特典番号 {coupon.id}</Text>
                  <Muted>{isNonExpiringSignupCoupon(coupon) ? '有効期限なし' : `有効期限 ${rewardTicketDeadline(coupon) ?? '期限を確認できません'}${coupon.source === 'birthday' ? 'まで（誕生日月限定）' : ''}`}</Muted>
                  <Muted>対象：{coupon.eligibleProducts.join('・')}</Muted>
                  <Muted>併用条件：{coupon.combinationRule}</Muted>
                  {coupon.source === 'signup'
                    ? <><Muted>1会員1枚・1回限り使えます。</Muted>{signupTerms && <Muted>割引前の税込{signupTerms.minimumPurchaseYen.toLocaleString('ja-JP')}円以上のお買い上げで、{signupTerms.discountYen.toLocaleString('ja-JP')}円引きになります。</Muted>}</>
                    : coupon.source === 'birthday'
                    ? <Muted>割引前の税込500円以上のお買い上げで、300円引きになります。</Muted>
                    : coupon.redemptionMinimumPurchaseYen > 0 && <Muted>この特典には{coupon.redemptionMinimumPurchaseYen.toLocaleString('ja-JP')}円以上のお会計条件があります。店舗の管理者へ確認してください。</Muted>}
                  <Button
                    label={status === 'available' ? coupon.source === 'signup' ? '会員登録チケットの使用確認へ' : coupon.source === 'birthday' ? '誕生日クーポンの使用確認へ' : '特典利用の確認へ' : 'この特典は利用できません'}
                    variant="secondary"
                    disabled={disabled || status !== 'available' || !store.reward.operationsEnabled || (coupon.source === 'signup' ? !api.signupReward || !signupTerms : coupon.source === 'birthday' ? !api.birthday : coupon.redemptionMinimumPurchaseYen > 0)}
                    onPress={() => {
                      if (lock.current || commerceLock.current || calendarLock.current || (coupon.source === 'signup' && !signupTerms)) return;
                      acceptingScan.current = false; acceptingHid.current = false;
                      setBirthdayPurchaseConfirmed(false); setSignupPurchaseConfirmed(false);
                      setConfirmation(coupon.source === 'signup' && signupTerms
                        ? { kind: 'signupCoupon', couponId: coupon.id, nickname: member.nickname, label: coupon.benefit.label, ...signupTerms }
                        : coupon.source === 'birthday'
                        ? { kind: 'birthdayCoupon', couponId: coupon.id, nickname: member.nickname, label: coupon.benefit.label, expiresAt: coupon.expiresAt }
                        : { kind: 'coupon', couponId: coupon.id, nickname: member.nickname, label: coupon.benefit.label });
                    }}
                  />
                </View>;
              })}
            </Card>
          )}
          {!hidMode && !readerPending && <Card>
            <Heading>会員を検索</Heading>
            <Text style={styles.label}>会員番号 または ニックネーム</Text>
            <TextInput
              accessibilityLabel="会員番号またはニックネーム"
              value={query}
              onChangeText={setQuery}
              editable={!disabled}
              maxLength={80}
              style={styles.input}
              returnKeyType="search"
              onSubmitEditing={() => { void search(); }}
              placeholder="例：お客さんの会員番号"
            />
            <Button label="会員を検索する" variant="secondary" disabled={disabled || !query.trim()} onPress={() => { void search(); }} />
            <Muted>会員番号は完全一致、ニックネームは入力した文字で検索します。検索結果だけでは付与されません。</Muted>
            {searched && results.length === 0 && <Muted>該当する会員が見つかりません。入力内容をご確認ください。</Muted>}
            {results.map((result) => (
              <View key={result.id} style={s.section}>
                <Text style={s.subheading}>{result.nickname}さん</Text>
                <Muted>会員番号 {result.number}</Muted>
                <Button label={`${result.nickname}さんの会員情報を開く`} variant="secondary" disabled={disabled} onPress={() => {
                  void run(async () => {
                    setMember(null);
                    setConfirmation(null);
                    const selected = await api.staffMember(result.id);
                    if (alive.current) { setMember(selected); staffScroll.controller.restore(0); }
                  });
                }} />
              </View>
            ))}
          </Card>}
          </>}
          </>}
          {workspace === 'notices' && <Card>
            <Heading>お知らせ</Heading>
            <Muted>掲載したお知らせは、お客様のホームから確認できます。</Muted>
            {!noticeCapabilitiesChecked ? <Muted>お知らせ通知の準備状況を確認しています。</Muted>
              : !noticePushEnabled && <Muted>{noticeCapabilitiesError ? '通知の設定を確認できませんでした。通知なしで掲載できます。' : 'お知らせのプッシュ通知は準備中です。通知なしで掲載できます。'}</Muted>}
            <Button label="お知らせを追加" variant="secondary" disabled={disabled || !noticeCapabilitiesChecked} onPress={() => openNoticeEditor()} />
            {notices.length === 0 && <Muted>公開中のお知らせはありません。</Muted>}
            {notices.map((notice) => (
              <View key={notice.id} style={s.section}>
                <Text style={s.subheading}>{notice.title}</Text>
                <Text style={styles.body}>{notice.body}</Text>
                <Muted>更新 {dateTime(notice.updatedAt)}</Muted>
                <Button label={`「${notice.title}」を編集`} variant="ghost" disabled={disabled || !noticeCapabilitiesChecked} onPress={() => openNoticeEditor(notice)} />
                <Button label={`「${notice.title}」を削除`} variant="ghost" disabled={disabled} onPress={() => { setScanner(false); setConfirmation({ kind: 'notice', noticeId: notice.id, title: notice.title }); }} />
              </View>
            ))}
          </Card>}
          {workspace === 'owner' && staff.role === 'owner' && (
            <>
              <Card>
                <Heading>スタッフ権限の管理</Heading>
                <Muted>追加する人が同じアプリで登録・メール確認を済ませた後、アカウント画面に表示される本人のUIDを入力してください。</Muted>
                <Text style={styles.label}>追加するスタッフのUID</Text>
                <TextInput
                  accessibilityLabel="追加するスタッフのUID"
                  value={newUid}
                  onChangeText={setNewUid}
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!disabled}
                  maxLength={128}
                  style={styles.input}
                />
                <Text style={styles.label}>付与する権限</Text>
                <View style={s.roleChoices}>
                  <Button label={newRole === 'staff' ? 'スタッフ ✓' : 'スタッフ'} variant={newRole === 'staff' ? 'primary' : 'secondary'} disabled={disabled} onPress={() => setNewRole('staff')} />
                  <Button label={newRole === 'owner' ? 'オーナー ✓' : 'オーナー'} variant={newRole === 'owner' ? 'primary' : 'secondary'} disabled={disabled} onPress={() => setNewRole('owner')} />
                </View>
                <Muted>オーナーはスタッフの追加・停止を管理できます。必要な人だけに付与してください。</Muted>
                <Button label="権限を追加する確認へ" disabled={disabled || !newUid.trim()} onPress={() => setConfirmation({ kind: 'staff', uid: newUid.trim(), role: newRole, active: true })} />
                {accounts.map((account) => (
                  <View key={account.uid} style={s.section}>
                    <Text selectable style={s.uid}>UID {account.uid}</Text>
                    <Tag tone={account.active ? 'green' : 'muted'}>{account.role === 'owner' ? 'オーナー' : 'スタッフ'}・{account.active ? '有効' : '停止中'}</Tag>
                    {account.uid === staff.uid && <Muted>現在ログインしているあなたのアカウントです。</Muted>}
                    <Button
                      label={account.active ? 'この人のスタッフ権限を停止する' : 'この人のスタッフ権限を再開する'}
                      variant="secondary"
                      disabled={disabled}
                      onPress={() => setConfirmation({ kind: 'staff', uid: account.uid, role: account.role, active: !account.active })}
                    />
                  </View>
                ))}
                <Muted>最後の有効なオーナーは停止できません。先に別のオーナーを追加してください。</Muted>
              </Card>
            </>
          )}
        </>
      )}

      <Modal visible={confirmation !== null} transparent animationType="fade" onRequestClose={returnToContents}
        onDismiss={() => {
          if (confirmation === null) setConfirmationPresented(false);
          if (hidMode) setHidResumeKey(key => key + 1);
        }}>
        <View style={s.overlay}>
          <SafeAreaView style={s.modal}>
            <View style={s.modalHeader}><BackButton onPress={returnToContents} disabled={busy} hint="店舗管理の最初の画面に戻ります" />
              <View style={s.modalTitle}><Heading>{confirmation?.kind === 'signupCoupon' ? '会員登録チケットを使用しますか？' : confirmation?.kind === 'birthdayCoupon' ? '誕生日クーポンを使用しますか？' : confirmation?.kind === 'coupon' ? '特典を使用しますか？' : confirmation?.kind === 'notice' ? 'お知らせを削除しますか？' : '権限を変更しますか？'}</Heading></View>
            </View>
            <ScrollView style={s.modalScroll} keyboardShouldPersistTaps="handled" contentContainerStyle={s.modalContent}>
              {confirmation?.kind === 'coupon' && <>
                <Text style={styles.body}>{confirmation.nickname}さんの「{confirmation.label}」を使用済みにします。対象商品とお客さんの画面の特典番号をご確認ください。</Text>
                <Text selectable style={s.uid}>特典番号 {confirmation.couponId}</Text>
                <Muted>使用済みにすると再利用できません。</Muted>
              </>}
              {confirmation?.kind === 'birthdayCoupon' && <>
                <Tag>お誕生日特典・300円引き</Tag>
                <Text style={styles.body}>{confirmation.nickname}さんの「{confirmation.label}」を使用済みにします。お客さんの画面の特典番号と、お会計をご確認ください。</Text>
                <Text selectable style={s.uid}>特典番号 {confirmation.couponId}</Text>
                <Muted>有効期限 {birthdayExpiry(confirmation.expiresAt)}まで。誕生日月に1回だけ使えます。</Muted>
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityLabel="割引前の税込500円以上のお買い上げを確認しました"
                  accessibilityState={{ checked: birthdayPurchaseConfirmed, disabled }}
                  aria-checked={birthdayPurchaseConfirmed}
                  disabled={disabled}
                  onPress={() => setBirthdayPurchaseConfirmed((current) => !current)}
                  style={[s.purchaseConfirmation, birthdayPurchaseConfirmed && s.purchaseConfirmed]}
                >
                  <View style={[s.checkBox, birthdayPurchaseConfirmed && s.checkedBox]}>
                    <Text style={s.checkMark}>{birthdayPurchaseConfirmed ? '✓' : ''}</Text>
                  </View>
                  <Text style={s.purchaseConfirmationText}>割引前の税込500円以上のお買い上げを確認しました</Text>
                </Pressable>
                <Muted>金額の入力は不要です。使用済みにすると再利用できません。</Muted>
              </>}
              {confirmation?.kind === 'signupCoupon' && <>
                <Tag>会員登録特典・{confirmation.discountYen.toLocaleString('ja-JP')}円引き</Tag>
                <Text style={styles.body}>{confirmation.nickname}さんの「{confirmation.label}」を使用済みにします。お客さんの画面の特典番号と、お会計をご確認ください。</Text>
                <Text selectable style={s.uid}>特典番号 {confirmation.couponId}</Text>
                <Muted>有効期限なし。1会員1枚・1回限り使えます。</Muted>
                <Pressable accessibilityRole="checkbox"
                  accessibilityLabel={`割引前の税込${confirmation.minimumPurchaseYen.toLocaleString('ja-JP')}円以上のお買い上げを確認しました`}
                  accessibilityState={{ checked: signupPurchaseConfirmed, disabled }} aria-checked={signupPurchaseConfirmed} disabled={disabled}
                  onPress={() => { if (!lock.current && !commerceLock.current && !calendarLock.current) setSignupPurchaseConfirmed(current => !current); }}
                  style={[s.purchaseConfirmation, signupPurchaseConfirmed && s.purchaseConfirmed]}>
                  <View style={[s.checkBox, signupPurchaseConfirmed && s.checkedBox]}><Text style={s.checkMark}>{signupPurchaseConfirmed ? '✓' : ''}</Text></View>
                  <Text style={s.purchaseConfirmationText}>割引前の税込{confirmation.minimumPurchaseYen.toLocaleString('ja-JP')}円以上のお買い上げを確認しました</Text>
                </Pressable>
                <Muted>金額の入力は不要です。使用済みにすると再利用できません。</Muted>
              </>}
              {confirmation?.kind === 'staff' && <>
                <Text selectable style={s.uid}>対象UID {confirmation.uid}</Text>
                <Text style={styles.body}>{confirmation.role === 'owner' ? 'オーナー' : 'スタッフ'}権限を{confirmation.active ? '有効にします' : '停止します'}。本人のUIDであることを確認してください。</Text>
              </>}
              {confirmation?.kind === 'notice' && <>
                <Text style={styles.body}>「{confirmation.title}」を削除します。</Text>
                <Muted>お客様向けのお知らせ一覧からも削除されます。</Muted>
              </>}
              <Button label={confirmation?.kind === 'coupon' || confirmation?.kind === 'birthdayCoupon' || confirmation?.kind === 'signupCoupon' ? '確認して使用済みにする' : confirmation?.kind === 'notice' ? '確認してお知らせを削除' : '確認して権限を変更'} loading={busy} disabled={disabled || (confirmation?.kind === 'birthdayCoupon' && (!birthdayPurchaseConfirmed || !api.birthday)) || (confirmation?.kind === 'signupCoupon' && (!signupPurchaseConfirmed || !api.signupReward))} onPress={() => { void confirm(); }} />
              <Button label="キャンセル" variant="secondary" disabled={busy} onPress={closeConfirmation} />
              {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
            </ScrollView>
          </SafeAreaView>
        </View>
      </Modal>

      <Modal visible={editing !== null} transparent animationType="fade" onRequestClose={returnToContents}>
        <View style={s.overlay}>
          <SafeAreaView style={s.modal}>
            <View style={s.modalHeader}><BackButton onPress={returnToContents} disabled={busy} hint="店舗管理の最初の画面に戻ります" />
              <View style={s.modalTitle}><Heading>{editing?.id ? 'お知らせを編集' : 'お知らせを追加'}</Heading></View>
            </View>
            <ScrollView style={s.modalScroll} automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" contentContainerStyle={s.modalContent}>
              <Text style={styles.label}>見出し</Text>
              <TextInput
                accessibilityLabel="お知らせの見出し"
                value={editing?.title ?? ''}
                onChangeText={(title) => setEditing((current) => current ? { ...current, title } : current)}
                editable={!disabled}
                maxLength={80}
                style={styles.input}
              />
              <Text style={styles.label}>本文</Text>
              <TextInput
                accessibilityLabel="お知らせの本文"
                value={editing?.body ?? ''}
                onChangeText={(body) => setEditing((current) => current ? { ...current, body } : current)}
                editable={!disabled}
                multiline
                maxLength={1000}
                style={[styles.input, { minHeight: 150, textAlignVertical: 'top' }]}
              />
              {noticePushEnabled && <>
                <Pressable accessibilityRole="checkbox" accessibilityLabel="お知らせを通知する"
                  accessibilityState={{ checked: editing?.notify === true, disabled: disabled || noticeNeedsRefresh }}
                  aria-checked={editing?.notify === true} disabled={disabled || noticeNeedsRefresh}
                  style={s.purchaseConfirmation} onPress={() => {
                    if (lock.current || commerceLock.current || calendarLock.current) return;
                    setEditing(current => current ? { ...current, notify: !current.notify } : current);
                  }}>
                  <View style={[s.checkBox, editing?.notify && s.checkedBox]}><Text style={s.checkMark}>{editing?.notify ? '✓' : ''}</Text></View>
                  <Text style={s.purchaseConfirmationText}>お知らせを通知する</Text>
                </Pressable>
                <Muted>「お店のお知らせ」を受け取る設定のお客様へ、プッシュ通知を予約します。端末の設定などにより、通知が表示されない場合があります。</Muted>
                <Muted>通知をオフにして保存すると、アプリ内のお知らせ掲載だけを更新します。</Muted>
                {noticeNeedsRefresh && <Muted>掲載するには、いったん編集を閉じて画面を下に引いて更新し、もう一度編集を開いてください。</Muted>}
              </>}
              <Button label={editing?.notify && noticePushEnabled ? '掲載して通知する' : 'お知らせを保存'} loading={busy} disabled={disabled || noticeNeedsRefresh || !editing?.title.trim() || !editing?.body.trim()} onPress={() => {
                const input = editing;
                if (!input || noticeNeedsRefresh) return;
                void run(async () => {
                  const saved = await api.saveNotice({ ...(input.id ? { id: input.id } : {}), title: input.title, body: input.body,
                    ...(noticePushEnabled ? { notify: input.notify, ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}) } : {}) });
                  if (!alive.current) return;
                  setNotices((current) => [saved, ...current.filter((notice) => notice.id !== saved.id)]);
                  noticeDrafts.current.delete(input.id ?? 'new');
                  setEditing(null);
                  setMessage(saved.push?.alreadyNotified ? 'お知らせを公開しました。同じ内容の通知はすでに予約済みです。'
                    : saved.push?.queued ? `お知らせを公開し、${saved.push.recipients}人への通知を予約しました。`
                      : input.notify && noticePushEnabled ? saved.push?.recipients === 0
                        ? 'お知らせを公開しました。通知を受け取る対象のお客様はいませんでした。'
                        : 'お知らせを公開しました。通知の予約状況を確認できませんでした。'
                      : 'お知らせを公開しました。');
                  refreshAfterChange();
                });
              }} />
              <Button label="キャンセル" variant="secondary" disabled={busy} onPress={closeNoticeEditor} />
              {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
            </ScrollView>
          </SafeAreaView>
        </View>
      </Modal>
    </ScrollView>
    </View>
    </ScreenScrollProvider>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1 },
  standaloneHeader: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderColor: theme.line },
  content: { padding: 20, gap: 20, paddingBottom: 48 },
  header: { gap: 16 },
  memberActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  readerChoices: { flexDirection: 'row', gap: 8 },
  readerChoice: { flex: 1, minWidth: 0, minHeight: 44, paddingHorizontal: 8, paddingVertical: 10, borderRadius: 12, borderWidth: 1, borderColor: theme.line, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.white },
  readerSelected: { backgroundColor: theme.green, borderColor: theme.green },
  readerChoiceLabel: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 22, fontWeight: '600', color: theme.green, textAlign: 'center' },
  memberAction: { flex: 1, minWidth: 112, minHeight: 46, paddingVertical: 8, paddingHorizontal: 6 },
  scanNotice: { borderRadius: 14, paddingVertical: 10, paddingHorizontal: 14, gap: 3, backgroundColor: theme.sakuraSoft },
  scanCondition: { fontFamily: theme.bodyFont, fontSize: 17, lineHeight: 25, fontWeight: '700', color: theme.green },
  metrics: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  metric: { flexGrow: 1, flexBasis: 90, minWidth: 80, padding: 12, borderRadius: 12, backgroundColor: theme.white, gap: 8 },
  metricValue: { fontFamily: theme.bodyFont, fontSize: 28, lineHeight: 38, fontWeight: '700', color: theme.green },
  metricLabel: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 23, color: theme.muted },
  memberName: { fontFamily: theme.bodyFont, fontSize: 24, lineHeight: 36, color: theme.ink, fontWeight: '700' },
  balance: { fontFamily: theme.bodyFont, fontSize: 25, lineHeight: 38, color: theme.green, fontWeight: '700' },
  subheading: { fontFamily: theme.bodyFont, fontSize: 18, lineHeight: 29, color: theme.ink, fontWeight: '600' },
  section: { paddingTop: 16, gap: 12, borderTopWidth: 1, borderColor: theme.line },
  uid: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 24, color: theme.muted, flexShrink: 1 },
  roleChoices: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  purchaseConfirmation: { minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderRadius: 12, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.white },
  purchaseConfirmed: { backgroundColor: theme.pale, borderColor: theme.green },
  checkBox: { width: 26, height: 26, borderRadius: 6, borderWidth: 1, borderColor: theme.muted, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.white },
  checkedBox: { backgroundColor: theme.green, borderColor: theme.green },
  checkMark: { fontFamily: theme.bodyFont, fontSize: 18, fontWeight: '700', lineHeight: 24, color: theme.white },
  purchaseConfirmationText: { flex: 1, flexShrink: 1, fontFamily: theme.bodyFont, fontSize: 15, lineHeight: 25, color: theme.ink },
  errorBox: { padding: 16, borderRadius: 12, backgroundColor: '#FFF0EA' },
  messageBox: { padding: 16, borderRadius: 12, backgroundColor: theme.pale },
  overlay: { flex: 1, backgroundColor: '#3E2934BB', justifyContent: 'center', alignItems: 'center', padding: 16 },
  modal: { width: '100%', maxWidth: 500, maxHeight: '92%', backgroundColor: theme.cream, borderRadius: 18, overflow: 'hidden' },
  modalScroll: { flexGrow: 1, flexShrink: 1, minHeight: 0 },
  modalContent: { padding: 22, gap: 18 },
  modalHeader: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16, borderBottomWidth: 1, borderColor: theme.line },
  modalTitle: { flex: 1, minWidth: 0 },
});
