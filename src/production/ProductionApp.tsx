import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator, AppState, BackHandler, Keyboard, Linking, Modal, Platform, Pressable, ScrollView,
  StyleSheet, Text, TextInput, View, useWindowDimensions,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import QRCode from 'react-native-qrcode-svg';
import Svg, { Path } from 'react-native-svg';
import type {
  AccountSnapshot, MemberPresentation, ServerMember, ServerNotice, StoreInfo,
} from '../../shared/contracts';
import { Button, Card, Heading, Muted, Tag, styles, theme } from '../ui';
import type { AuthPort, ProductionApi } from './ports';
import { ProductionStaffScreen } from './ProductionStaffScreen';
import { isCurrentMemberPresentation, memberPresentationRefreshDelay } from './memberPresentation';
import { WagashiTabIcon, type WagashiTabKind } from '../components/WagashiTabIcon';
import type { PublicStoreCache } from './publicStoreCache';
import { StampCollection } from './StampCollection';
import { PASSWORD_REQUIREMENT_TEXT, meetsPasswordMinimum } from './passwordPolicy';
import { CommerceCustomerScreen } from './CommerceCustomerScreen';
import { PushNotificationSettings } from './PushNotificationSettings';
import { WebAppInstallCard } from './WebAppInstallCard';
import { usePushNotifications } from './usePushNotifications';
import { reservationNotificationIntent, type NotificationTarget } from './pushNotificationCore';
import { PasswordField } from './PasswordField';
import { BirthdayRewardCard } from './BirthdayRewardCard';
import { RewardTicket } from './RewardTicket';
import { isNonExpiringSignupCoupon, rewardTicketCondition, rewardTicketDeadline, rewardTicketStatus } from './rewardTicketPresentation';
import { StampCelebration } from './StampCelebration';
import { useStampCelebration } from './useStampCelebration';
import { BackButton } from '../components/BackButton';
import { HomeNoticePreview } from './HomeNoticePreview';
import { StoreCalendar } from './StoreCalendar';
import { usePullToRefresh } from './usePullToRefresh';
import { ScreenNavigationBoundary, ScreenNavigationProvider, ScreenScrollProvider, useRestorableScrollView, useScreenBack, useScreenNavigation, useScreenScroll, type ScreenBackAction } from './ScreenNavigation';

const tabs = ['ホーム', '会員証', 'メニューリスト', '特典', 'お店'] as const;
const tabIllustrations: WagashiTabKind[] = ['home', 'member', 'pickup', 'rewards', 'shop'];
type Tab = typeof tabs[number];
type LegalPage = 'terms' | 'privacy' | 'support';
type MemberQrRecord = { uid: string; memberId: string; data: MemberPresentation };
const labels = { available: '未使用', used: '使用済み', expired: '期限切れ' };
const date = (value: string) => new Date(value).toLocaleString('ja-JP', {
  timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});
function errorText(error: unknown) {
  return error instanceof Error ? error.message : '情報を取得できませんでした。少し待ってから、もう一度お試しください。';
}
function isUnauthorized(error: unknown) {
  const status = typeof error === 'object' && error !== null && 'status' in error ? Number(error.status) : 0;
  return [401, 403, 410].includes(status);
}
function Field({ label, value, onChange, secure = false, email = false, editable = true, maxLength = secure ? undefined : 254 }: {
  label: string; value: string; onChange: (value: string) => void; secure?: boolean; email?: boolean; editable?: boolean; maxLength?: number;
}) {
  if (secure) return <PasswordField label={label} value={value} onChange={onChange} editable={editable} maxLength={maxLength} />;
  return <View style={s.field}>
    <Text style={styles.label}>{label}</Text>
    <TextInput accessibilityLabel={label} value={value} onChangeText={onChange} editable={editable}
      style={styles.input} secureTextEntry={secure} autoCapitalize={email || secure ? 'none' : 'sentences'}
      autoCorrect={!email && !secure} keyboardType={email ? 'email-address' : 'default'}
      textContentType={email ? 'emailAddress' : secure ? 'password' : 'nickname'} maxLength={maxLength} />
  </View>;
}
function Consent({ checked, onChange, onLegal }: { checked: boolean; onChange: (value: boolean) => void; onLegal: (page: LegalPage) => void }) {
  return <View style={{ gap: 10 }}>
    <Button label="利用規約を読む" variant="ghost" onPress={() => onLegal('terms')} />
    <Button label="プライバシーポリシーを読む" variant="ghost" onPress={() => onLegal('privacy')} />
    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked }}
      accessibilityLabel="利用規約とプライバシーポリシーに同意する" onPress={() => onChange(!checked)} style={s.checkRow}>
      <View style={[s.check, checked && { backgroundColor: theme.green }]}><Text style={s.checkText}>{checked ? '✓' : ''}</Text></View>
      <Text style={[styles.body, { flex: 1 }]}>利用規約とプライバシーポリシーを確認し、同意します</Text>
    </Pressable>
  </View>;
}
function Progress({ member, store, compact = false, animationKey }: { member: ServerMember; store: StoreInfo; compact?: boolean; animationKey?: string | null }) {
  const required = store.reward.stampsRequired;
  return <View style={{ gap: 18 }}>
    <View style={s.progressRow}>
      <View><Text style={styles.label}>ご来店スタンプ</Text><Text style={[s.count, compact && s.compactCount]}>{member.stamps}<Text style={s.unit}> / {required} 個</Text></Text></View>
      <View><Muted>次の特典まで</Muted><Text style={[s.remaining, compact && s.compactRemaining]}>あと {Math.max(0, required - member.stamps)} 個</Text></View>
    </View>
    <StampCollection required={required} collected={member.stamps} animationKey={animationKey} />
  </View>;
}
function RuleNote({ store }: { store: StoreInfo }) {
  const policy = store.reward;
  return <View style={s.rule}>
    <Text style={styles.label}>ご来店特典について</Text>
    <Muted>ご来店1回につき1スタンプ。同じ日の付与は日本時間で1回までです。</Muted>
    {policy.minimumPurchaseYen > 0 && <Muted>1回のお会計が{policy.minimumPurchaseYen.toLocaleString('ja-JP')}円以上の場合に、スタンプの対象となります。</Muted>}
    <Muted>{policy.stampsRequired}個で{policy.benefit?.label ?? 'ご来店特典'}を発行し、{policy.stampsRequired}個を消費します。有効期間は発行から{policy.validityDays}日間です。</Muted>
    {policy.redemptionMinimumPurchaseYen > 0 ? <Muted>特典の利用には、1回のお会計が{policy.redemptionMinimumPurchaseYen.toLocaleString('ja-JP')}円以上必要です。</Muted>
      : <Muted>特典の交換時に追加の購入は必要ありません。</Muted>}
    <Muted>スタンプ対象商品：{(policy.stampEligibleProducts ?? policy.eligibleProducts).join('・')}</Muted>
    <Muted>特典で交換できる商品：{policy.eligibleProducts.join('・')}</Muted>
    {policy.combinationRule && <Muted>併用条件：{policy.combinationRule}</Muted>}
    {!policy.operationsEnabled && <Text style={s.warning}>特典内容の確認中のため、スタンプ付与と特典利用は開始していません。</Text>}
    <Muted>スタンプ付与・特典の使用は店頭スタッフが確認して行います。</Muted>
  </View>;
}
function Notices({ notices, error }: { notices: ServerNotice[]; error?: string | null }) {
  return <Card><Heading>お知らせ</Heading>{error && <Muted>最新のお知らせを確認できませんでした。</Muted>}{notices.length ? notices.map((notice) => <View key={notice.id} style={s.listItem}>
    <Text style={styles.label}>{notice.title}</Text><Muted>{notice.body}</Muted><Muted>{date(notice.updatedAt)}</Muted>
  </View>) : !error && <Muted>現在、新しいお知らせはありません。</Muted>}</Card>;
}
function useScopedMutation(scope: string | null) {
  const epoch = useRef({ scope, token: Symbol() });
  if (epoch.current.scope !== scope) epoch.current = { scope, token: Symbol() };
  const token = epoch.current.token;
  const current = useRef<{ token: symbol; busy: boolean } | null>(null);
  const [record, setRecord] = useState<{ token: symbol; busy: boolean } | null>(null);
  const onBusyChange = useCallback((busy: boolean) => {
    if (!scope || epoch.current.token !== token) return;
    const next = { token, busy }; current.current = next; setRecord(next);
  }, [scope, token]);
  useLayoutEffect(() => { if (!scope) { current.current = null; setRecord(null); } }, [scope]);
  const isPending = useCallback(() => !!(epoch.current.scope && current.current?.token === epoch.current.token && current.current.busy), []);
  return { pending: !!(scope && record?.token === token && record.busy), isPending, onBusyChange };
}
function Sheet({ visible, onBack, onClose, onDismiss, title, pageKey, scopeKey, disabled = false, refreshing = false, onRefresh, children }: {
  visible: boolean; onBack: () => void; onClose: () => void; onDismiss: () => void; title: string; pageKey: string; scopeKey: string; disabled?: boolean;
  refreshing?: boolean; onRefresh?(): void; children: React.ReactNode;
}) {
  const scroll = useRestorableScrollView(scopeKey);
  const pullToRefresh = usePullToRefresh({ refreshing, enabled: visible && !disabled && !!onRefresh,
    onRefresh: () => onRefresh?.(), isAtTop: () => scroll.controller.capture() <= 0 });
  const positions = useRef(new Map<string, number>());
  useLayoutEffect(() => { positions.current.clear(); }, [scopeKey]);
  useLayoutEffect(() => {
    if (visible) scroll.controller.restore(positions.current.get(pageKey) ?? 0);
  }, [visible, pageKey, scopeKey, scroll.controller]);
  return <Modal visible={visible} transparent animationType="fade" onRequestClose={onBack} onDismiss={onDismiss}>
    <View style={s.overlay}><SafeAreaView style={s.sheet}>
      <View testID="sheet-header" style={s.sheetHeader}>
        <BackButton testID="sheet-back-button" disabled={disabled} hint="今いる欄の最初の画面を開きます" onPress={() => { Keyboard.dismiss(); onBack(); }} />
        <View style={{ flex: 1 }}><Heading style={s.sheetHeading}>{title}</Heading></View>
      </View>
      <ScreenScrollProvider controller={scroll.controller}>
        <ScrollView testID="sheet-scroll" ref={scroll.ref} style={{ flexShrink: 1 }} {...pullToRefresh} alwaysBounceVertical
          onScroll={(event) => { scroll.onScroll(event); if (visible) positions.current.set(pageKey, Math.max(0, event.nativeEvent.contentOffset.y)); }}
          onContentSizeChange={scroll.onContentSizeChange} scrollEventThrottle={16}
          contentContainerStyle={{ gap: 18, padding: 22 }} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets>
          {children}<Button label="閉じる" variant="secondary" disabled={disabled} onPress={onClose} />
        </ScrollView>
      </ScreenScrollProvider>
    </SafeAreaView></View>
  </Modal>;
}

function Authentication({ auth, busy, run, onLegal, legalReady, resetToRootKey }: {
  auth: AuthPort; busy: boolean; run: (operation: () => Promise<unknown>, success?: string) => Promise<void>; onLegal: (page: LegalPage) => void; legalReady: boolean;
  resetToRootKey: number;
}) {
  const [mode, setMode] = useState<'login' | 'signup' | 'reset'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [agreed, setAgreed] = useState(false);
  const scroll = useScreenScroll();
  const returnToLogin = () => { if (!busy) { setMode('login'); scroll?.restore(0); } };
  const previousReset = useRef(resetToRootKey);
  useLayoutEffect(() => {
    if (busy || previousReset.current === resetToRootKey) return;
    previousReset.current = resetToRootKey;
    setMode('login'); scroll?.restore(0);
  }, [resetToRootKey, busy, scroll]);
  useScreenBack({ active: mode !== 'login', onBack: returnToLogin, disabled: busy, label: 'ログイン画面に戻る', priority: 40 });
  const chooseMode = (next: typeof mode) => {
    if (busy) return;
    setMode(next); scroll?.restore(0);
  };
  return <Card>
    <Heading>{mode === 'signup' ? '会員登録をはじめる' : mode === 'reset' ? 'パスワードを再設定' : '会員ログイン'}</Heading>
    <Muted>{mode === 'signup' ? 'メールアドレスで登録します。メールの確認後にニックネームを登録すると、会員証を使えます。' : mode === 'reset' ? '登録したメールアドレスを入力してください。再設定の案内を送信します。' : '機種変更した場合も、同じメールアドレスとパスワードで会員証を引き継げます。'}</Muted>
    <Field label="メールアドレス" email value={email} onChange={setEmail} editable={!busy} />
    {mode !== 'reset' && <Field key={mode} label="パスワード" secure value={password} onChange={setPassword} editable={!busy} />}
    {mode === 'signup' && <><Muted>{PASSWORD_REQUIREMENT_TEXT}</Muted><Consent checked={agreed} onChange={setAgreed} onLegal={onLegal} /></>}
    {mode === 'signup' && !legalReady && <Muted>利用規約の最新版を確認してから登録できます。</Muted>}
    <Button label={mode === 'signup' ? '確認メールを送って登録する' : mode === 'reset' ? '再設定メールを送る' : 'ログインする'}
      disabled={busy || !email.trim() || (mode !== 'reset' && !password) || (mode === 'signup' && (!legalReady || !agreed || !meetsPasswordMinimum(password)))}
      loading={busy} onPress={() => {
        if (mode === 'reset') void run(() => auth.resetPassword(email.trim()), '該当するアカウントがある場合は、再設定メールを送信します。受信箱と迷惑メールをご確認ください。');
        else if (mode === 'signup') void run(async () => { await auth.signUp(email.trim(), password); await auth.sendVerification(); setPassword(''); }, '確認メールを送信しました。メール内のリンクを開いてから、このアプリに戻ってください。');
        else void run(async () => { await auth.signIn(email.trim(), password); setPassword(''); });
      }} />
    {mode === 'login' ? <><Button label="はじめての方：会員登録" variant="secondary" disabled={busy} onPress={() => chooseMode('signup')} /><Button label="パスワードを忘れた方" variant="ghost" disabled={busy} onPress={() => chooseMode('reset')} /></>
      : <Button label="ログイン画面に戻る" variant="secondary" disabled={busy} onPress={returnToLogin} />}
  </Card>;
}

interface ProductionAppProps { api: ProductionApi; auth: AuthPort; publicStoreCache?: PublicStoreCache; initialStore?: StoreInfo; notificationScope?: string }
export function ProductionApp({ api, auth, publicStoreCache, initialStore, notificationScope }: ProductionAppProps) {
  return <SafeAreaProvider><Main api={api} auth={auth} publicStoreCache={publicStoreCache} initialStore={initialStore} notificationScope={notificationScope} /></SafeAreaProvider>;
}
function Main({ api, auth, publicStoreCache, initialStore, notificationScope }: ProductionAppProps) {
  const session = useSyncExternalStore(auth.subscribe, auth.getSnapshot, auth.getSnapshot);
  const [store, setStore] = useState<StoreInfo | null>(initialStore ?? null);
  const [cachedStoreShown, setCachedStoreShown] = useState(false);
  const [notices, setNotices] = useState<ServerNotice[]>([]);
  const removedNotices = useRef({ api, ids: new Set<string>() });
  if (removedNotices.current.api !== api) removedNotices.current = { api, ids: new Set<string>() };
  const [noticesLoading, setNoticesLoading] = useState(false);
  const [noticeView, setNoticeView] = useState<{ id: string | null } | null>(null);
  const noticeReads = useRef<{ api: ProductionApi; promise: Promise<void> } | null>(null);
  const noticeRefreshQueued = useRef(false);
  const noticeApi = useRef(api); noticeApi.current = api;
  const noticeAlive = useRef(true);
  useEffect(() => { noticeAlive.current = true; return () => { noticeAlive.current = false; noticeRefreshQueued.current = false; }; }, []);
  const refreshNotices = useCallback(async (afterCurrent = false): Promise<void> => {
    if (noticeReads.current?.api === api) {
      if (afterCurrent) noticeRefreshQueued.current = true;
      return noticeReads.current.promise;
    }
    setNoticesLoading(true);
    const current = () => noticeAlive.current && noticeApi.current === api;
    const promise = Promise.resolve().then(() => api.notices()).then(value => {
      if (current()) { setNotices(value.filter(item => !removedNotices.current.ids.has(item.id))); setNoticesFailure(null); }
    }).catch((error: unknown) => { if (current()) setNoticesFailure(errorText(error)); }).finally(() => {
      if (noticeReads.current?.promise !== promise) return;
      noticeReads.current = null;
      if (!current()) return;
      setNoticesLoading(false);
      if (noticeRefreshQueued.current) { noticeRefreshQueued.current = false; void refreshNotices(); }
    });
    noticeReads.current = { api, promise };
    return promise;
  }, [api]);
  const [accountRecord, setAccountRecord] = useState<{ uid: string; data: AccountSnapshot } | null>(null);
  const [tab, setTab] = useState<Tab>('ホーム');
  const currentTab = useRef(tab); currentTab.current = tab;
  const [tabRootKeys, setTabRootKeys] = useState<Partial<Record<Tab, number>>>({});
  const [staffRootKey, setStaffRootKey] = useState(0);
  const [staffReaderResumeKey, setStaffReaderResumeKey] = useState(0);
  // A closing native modal still owns keyboard focus until onDismiss.
  const [sheetPresented, setSheetPresented] = useState(false);
  const tabPositions = useRef(new Map<Tab, number>());
  const selectedTab = useRef<React.ComponentRef<typeof Pressable>>(null);
  const pendingSheetRoot = useRef<Tab | null>(null);
  const [menuVisited, setMenuVisited] = useState(false);
  const [staffMode, setStaffMode] = useState<false | 'contents' | 'scanner'>(false);
  const [commerceRefreshKey, setCommerceRefreshKey] = useState(0);
  const [staffCommerceRequested, setStaffCommerceRequested] = useState(false);
  const [pendingPushOpenUid, setPendingPushOpenUid] = useState<string | null>(null);
  const [queuedPushOpen, setQueuedPushOpen] = useState<{ uid: string; target: NotificationTarget } | null>(null);
  const [requestedReservationId, setRequestedReservationId] = useState<string | null>(null);
  const [requestedChatReservationId, setRequestedChatReservationId] = useState<string | null>(null);
  const onRequestedReservationHandled = useCallback(() => {
    setRequestedReservationId(null); setRequestedChatReservationId(null);
  }, []);
  const [loading, setLoading] = useState(!initialStore);
  const [storeFresh, setStoreFresh] = useState(false);
  const [storeUpdating, setStoreUpdating] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [storeFailure, setStoreFailure] = useState<string | null>(null);
  const [noticesFailure, setNoticesFailure] = useState<string | null>(null);
  const [accountFailure, setAccountFailure] = useState<string | null>(null);
  // A public-news refresh must never insert a banner above a presented QR.
  const failure = accountFailure ?? storeFailure;
  const [accountStatus, setAccountStatus] = useState<{ uid: string; state: 'loading' | 'ready' | 'failed' } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState(false);
  const [legal, setLegal] = useState<LegalPage | null>(null);
  const [couponId, setCouponId] = useState<string | null>(null);
  const [nickname, setNickname] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteConfirmation, setDeleteConfirmation] = useState('');
  const [qrRecord, setQrRecord] = useState<MemberQrRecord | null>(null);
  const qrRecordRef = useRef<MemberQrRecord | null>(null);
  const publishQrRecord = useCallback((value: MemberQrRecord | null) => {
    qrRecordRef.current = value;
    setQrRecord(value);
  }, []);
  const [qrFailure, setQrFailure] = useState<string | null>(null);
  const [qrRetry, setQrRetry] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [appActive, setAppActive] = useState(AppState.currentState !== 'background' && AppState.currentState !== 'inactive');
  const requestVersion = useRef(0);
  const publicReadVersion = useRef(0);
  const refreshCount = useRef(0);
  const actionLock = useRef(false);
  const qrVersion = useRef(0);
  const pendingMemberReads = useRef(new Map<string, number>());
  const serverStoreReceived = useRef(false);
  const user = session.user;
  const mainScroll = useRestorableScrollView(`${user?.uid ?? 'public'}:${user?.emailVerified ? 'verified' : 'unverified'}`);
  const contentScroll = mainScroll.ref;
  // A changed Firebase session must never render another account's cached data, even for one frame.
  const account = user?.emailVerified && user.uid === accountRecord?.uid ? accountRecord?.data ?? null : null;
  const member = account?.member ?? null;
  const staffVisible = !!(staffMode && account?.staff?.active && store && storeFresh);
  // A camera request belongs only to the staff entry that initiated it. A role
  // change or other later remount must not start another scan.
  useLayoutEffect(() => {
    if (staffVisible && staffMode === 'scanner') setStaffMode('contents');
  }, [staffVisible, staffMode]);
  const staffScope = staffVisible && account?.staff ? `${account.staff.uid}:${account.staff.role}` : null;
  const staffMutation = useScopedMutation(staffScope);
  const customerMutation = useScopedMutation(!staffVisible && tab === 'メニューリスト' && user?.emailVerified ? `${user.uid}:customer-menu:${member ? 'member' : 'visitor'}` : null);
  const pendingPullRefresh = useRef<{ uid: string | null } | null>(null);
  const navigation = useScreenNavigation(`${user?.uid ?? 'public'}:${user?.emailVerified ? 'verified' : 'unverified'}:${staffVisible ? `staff:${account?.staff?.role}` : tab}`);
  const backAction = useRef<ScreenBackAction | null>(null);
  const qr = user?.emailVerified && qrRecord?.uid === user.uid && qrRecord.memberId === member?.id ? qrRecord.data : null;
  const coupon = member?.coupons.find((item) => item.id === couponId) ?? null;
  const embeddedQrKey = account?.memberPresentation
    ? `${account.memberPresentation.qr}:${account.memberPresentation.expiresAt}` : null;
  const accountPending = session.loading || !!(user?.emailVerified && (accountStatus?.uid !== user.uid || accountStatus.state === 'loading'));
  const waitingForAccountQr = !qr && accountPending;
  const qrScreen = tab === 'ホーム' || tab === '会員証';
  const celebration = useStampCelebration({
    accountKey: user?.emailVerified ? user.uid : null, member,
    required: store?.reward.stampsRequired ?? 5, active: appActive && !staffMode && qrScreen,
  });
  const { width } = useWindowDimensions();
  const navigateTab = useCallback((next: Tab) => {
    Keyboard.dismiss();
    const previous = currentTab.current;
    if (next === 'メニューリスト') setMenuVisited(true);
    if (next === previous) { mainScroll.controller.restore(0); return; }
    tabPositions.current.set(previous, mainScroll.controller.capture());
    setTab(next);
  }, [mainScroll.controller]);
  useLayoutEffect(() => {
    if (!staffVisible) mainScroll.controller.restore(tabPositions.current.get(tab) ?? 0);
  }, [tab, staffVisible, mainScroll.controller]);
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      const action = backAction.current;
      if (!action) return false;
      if (!action.disabled) { Keyboard.dismiss(); action.onBack(); }
      return true;
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => { setAgreed(false); }, [store?.legal.termsVersion, store?.legal.privacyVersion]);

  useEffect(() => {
    let active = true;
    void publicStoreCache?.read().then((cached) => {
      if (active && cached && !serverStoreReceived.current) {
        setStore(cached); setCachedStoreShown(true); setLoading(false);
      }
    }).catch(() => { /* A display cache must never block startup. */ });
    return () => { active = false; };
  }, [publicStoreCache]);

  const refresh = useCallback(async (options?: { memberOnly?: boolean; quiet?: boolean }) => {
    const version = ++requestVersion.current;
    // reloadUser can publish a newly verified session while an existing button
    // handler still holds the previous render's refresh callback.
    const readUser = auth.getSnapshot().user;
    const identityKey = readUser?.uid ?? null;
    const isCurrent = () => version === requestVersion.current && (auth.getSnapshot().user?.uid ?? null) === identityKey;
    const publicVersion = options?.memberOnly ? publicReadVersion.current : ++publicReadVersion.current;
    const isPublicCurrent = () => publicVersion === publicReadVersion.current;
    if (!options?.quiet) { refreshCount.current++; setRefreshing(true); }
    if (identityKey && readUser?.emailVerified) setAccountStatus({ uid: identityKey, state: 'loading' });
    // Start all reads together and publish each result immediately. A slow notice
    // response must never hold up an already authenticated member's card.
    const reads: Promise<void>[] = [];
    if (!options?.memberOnly) {
      setStoreUpdating(true);
      reads.push(api.store().then((value) => {
        if (isPublicCurrent()) {
          serverStoreReceived.current = true;
          setStore(value); setStoreFresh(true); setStoreFailure(null); setLoading(false);
          void publicStoreCache?.write(value).catch(() => {});
        }
      })
        .catch((error: unknown) => { if (isPublicCurrent()) setStoreFailure(errorText(error)); })
        .finally(() => { if (isPublicCurrent()) { setLoading(false); setStoreUpdating(false); } }));
      reads.push(refreshNotices(!options?.quiet));
    }
    if (identityKey && readUser?.emailVerified) {
      pendingMemberReads.current.set(identityKey, (pendingMemberReads.current.get(identityKey) ?? 0) + 1);
      reads.push(api.me().then((value) => {
        if (!isCurrent()) return;
        setAccountRecord({ uid: identityKey, data: value });
        setAccountStatus({ uid: identityKey, state: 'ready' });
        setAccountFailure(null);
        if (!value.staff?.active) setStaffMode(false);
        if (!value.member) { qrVersion.current++; publishQrRecord(null); }
        else if (value.memberPresentation && isCurrentMemberPresentation(value.memberPresentation, Date.now())) {
          // The account and its presentation arrive in one authenticated response.
          // No second token verification/DB read is needed just to show the card.
          const current = qrRecordRef.current;
          // A balance response may still contain the previous temporary QR
          // while its dedicated renewal has already returned a newer one.
          const sameMember = current?.uid === identityKey && current.memberId === value.member.id;
          const presentation = sameMember && current.data.expiresAt !== null && value.memberPresentation.expiresAt !== null
            && isCurrentMemberPresentation(current.data, Date.now())
            && Date.parse(current.data.expiresAt) > Date.parse(value.memberPresentation.expiresAt)
            ? current.data : value.memberPresentation;
          if (!current || current.uid !== identityKey || current.memberId !== value.member.id
            || current.data.qr !== presentation.qr || current.data.expiresAt !== presentation.expiresAt
            || current.data.kind !== presentation.kind) qrVersion.current++;
          publishQrRecord({ uid: identityKey, memberId: value.member.id, data: presentation });
          setQrFailure(null);
        }
      }).catch((error: unknown) => {
        if (!isCurrent()) return;
        setAccountStatus({ uid: identityKey, state: 'failed' });
        if (!options?.quiet || isUnauthorized(error)) setAccountFailure(errorText(error));
        if (isUnauthorized(error)) {
          qrVersion.current++; publishQrRecord(null); setAccountRecord(null); setStaffMode(false); setCouponId(null);
        }
      }).finally(() => {
        const remaining = (pendingMemberReads.current.get(identityKey) ?? 1) - 1;
        if (remaining > 0) pendingMemberReads.current.set(identityKey, remaining);
        else pendingMemberReads.current.delete(identityKey);
      }));
    }
    await Promise.all(reads);
    // Quiet background polling keeps the last successful snapshot on transient
    // failure; explicit refresh still reports the failure once in the banner.
    if (!options?.quiet) { refreshCount.current = Math.max(0, refreshCount.current - 1); setRefreshing(refreshCount.current > 0); }
  }, [api, auth, publicStoreCache, user?.uid, user?.emailVerified, publishQrRecord, refreshNotices]);
  const onPushEvent = useCallback((target: NotificationTarget, source: 'received' | 'response') => {
    const current = auth.getSnapshot();
    if (current.loading || !current.user?.emailVerified) return;
    // Own-device diagnostics never open a reservation or refresh customer data.
    if (target.type === 'test') return;
    // A tapped notification may arrive while a booking or chat send is in
    // flight. Keep its intent in memory and open it after the action settles.
    if (source === 'response' && (actionLock.current || backAction.current?.disabled
      || staffMutation.isPending() || customerMutation.isPending())) {
      setQueuedPushOpen({ uid: current.user.uid, target });
      return;
    }
    if (target.type === 'notice') {
      void refreshNotices(true);
      if (source === 'response' && target.noticeId) {
        navigateTab('ホーム'); setStaffMode(false); setPendingPushOpenUid(null); setStaffCommerceRequested(false);
        setRequestedReservationId(null); setRequestedChatReservationId(null);
        setMenu(false); setLegal(null); setDeleting(false); setCouponId(null); setMessage(null);
        setNoticeView({ id: target.noticeId });
      }
      return;
    }
    if (target.type === 'time_sale') {
      void refresh({ quiet: true });
      if (source === 'response') {
        navigateTab('ホーム'); setStaffMode(false); setPendingPushOpenUid(null); setStaffCommerceRequested(false);
        setNoticeView(null);
        setRequestedReservationId(null); setRequestedChatReservationId(null);
      }
      return;
    }
    const intent = reservationNotificationIntent(target);
    if (!intent) return;
    setCommerceRefreshKey(value => value + 1);
    if (!intent.openChat || source === 'response') void refresh({ memberOnly: true, quiet: true });
    if (source === 'response') {
      setRequestedReservationId(intent.reservationId);
      setRequestedChatReservationId(intent.openChat ? intent.reservationId : null);
      setPendingPushOpenUid(current.user.uid);
    }
  }, [auth, refresh, refreshNotices, navigateTab, staffMutation.isPending, customerMutation.isPending]);
  const notifications = usePushNotifications({
    auth, commerce: api.commerce, scope: notificationScope ?? '',
    storeId: store?.id ?? 'tamaya', onEvent: onPushEvent,
  });
  const routeMutationPending = busy || staffMutation.pending || customerMutation.pending || Boolean(navigation.back?.disabled);
  useEffect(() => {
    if (!appActive || staffVisible || (tab !== 'ホーム' && tab !== 'お店')) return;
    const timer = setInterval(() => { void refreshNotices(); }, 30_000);
    return () => clearInterval(timer);
  }, [appActive, staffVisible, tab, refreshNotices]);
  useEffect(() => {
    if (!queuedPushOpen || routeMutationPending) return;
    setQueuedPushOpen(null);
    if (queuedPushOpen.uid === user?.uid) onPushEvent(queuedPushOpen.target, 'response');
  }, [queuedPushOpen, routeMutationPending, user?.uid, onPushEvent]);
  useEffect(() => {
    if (routeMutationPending || !pendingPushOpenUid || pendingPushOpenUid !== user?.uid || accountStatus?.state !== 'ready' || accountStatus.uid !== user.uid) return;
    // A push only opens a screen. Its payload never supplies member data or payment state.
    if (account?.staff?.active) {
      if (!staffVisible) {
        tabPositions.current.set(currentTab.current, mainScroll.controller.capture());
      }
      setStaffCommerceRequested(true); setStaffMode('contents');
    } else { setStaffMode(false); navigateTab('メニューリスト'); }
    setMenu(false); setNoticeView(null); setPendingPushOpenUid(null);
  }, [pendingPushOpenUid, user?.uid, accountStatus, account?.staff?.active, staffVisible, navigateTab, mainScroll.controller, routeMutationPending]);
  useEffect(() => {
    // A tap should reveal the reservation even when this tab was scrolled down.
    // Foreground deliveries refresh quietly without moving a reader's position.
    if (staffMode || tab !== 'メニューリスト' || !(requestedReservationId || requestedChatReservationId)) return;
    mainScroll.controller.restore(0);
  }, [tab, staffMode, requestedReservationId, requestedChatReservationId, commerceRefreshKey]);
  useEffect(() => {
    setAccountRecord(null); setAccountStatus(null); publishQrRecord(null); setQrFailure(null); setCouponId(null); setStaffMode(false); setMenu(false); setNoticeView(null);
    setTabRootKeys({}); setStaffRootKey(0); tabPositions.current.clear(); setMenuVisited(false);
    mainScroll.controller.restore(0);
    // Leave registration, verification and the member-card route in place on login.
    // Only the private pickup session needs to leave its tab when identity changes.
    setTab(current => current === 'メニューリスト' ? 'ホーム' : current);
    setPendingPushOpenUid(null); setQueuedPushOpen(null); setStaffCommerceRequested(false); setRequestedReservationId(null); setRequestedChatReservationId(null);
    setAccountFailure(null);
    setDeleting(false); setDeletePassword(''); setDeleteConfirmation('');
    setNickname(''); setAgreed(false); setLoading(true);
    void refresh();
    return () => { requestVersion.current++; publicReadVersion.current++; qrVersion.current++; };
  }, [refresh]);
  useEffect(() => {
    if (couponId && !coupon) setCouponId(null);
  }, [couponId, coupon]);
  useEffect(() => {
    const listener = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        // Normal getIdToken refreshes expired Firebase tokens; force-reloading
        // Firebase on every focus used to duplicate the startup requests.
        void refresh({ quiet: true });
      } else { qrVersion.current++; publishQrRecord(null); }
      setAppActive(state === 'active');
    });
    return () => listener.remove();
  }, [auth, refresh]);
  useEffect(() => {
    if (!appActive || !user?.emailVerified || !member || staffMode || !['ホーム', '会員証', '特典'].includes(tab)) return;
    // A checkout should reveal the staff-awarded stamp promptly. Never overlap
    // poll requests when a mobile connection takes longer than the interval.
    let inFlight = false;
    const timer = setInterval(() => {
      if (inFlight || (pendingMemberReads.current.get(user.uid) ?? 0) > 0) return;
      inFlight = true;
      void refresh({ memberOnly: true, quiet: true }).finally(() => { inFlight = false; });
    }, qrScreen ? 5_000 : 30_000);
    return () => clearInterval(timer);
  }, [appActive, user?.uid, user?.emailVerified, member?.id, refresh, tab, staffMode, qrScreen]);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    setQrFailure(null);
    if (!qrScreen || !member || staffMode || !user?.emailVerified || !appActive || waitingForAccountQr) return;
    // Navigating between customer tabs must not refetch an unchanged fixed card.
    // Foregrounding and changing account already clear its in-memory record.
    if (qr?.expiresAt === null && isCurrentMemberPresentation(qr, Date.now())) return;
    const uid = user.uid;
    const memberId = member.id;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function updateQr() {
      const version = ++qrVersion.current;
      try {
        const presentation = await api.qr();
        if (!isCurrentMemberPresentation(presentation, Date.now())) throw new Error('会員証を取得できませんでした。もう一度更新してください。');
        if (active && version === qrVersion.current && auth.getSnapshot().user?.uid === uid) {
          publishQrRecord({ uid, memberId, data: presentation }); setQrFailure(null);
          const delay = memberPresentationRefreshDelay(presentation, Date.now());
          if (delay !== null) timer = setTimeout(() => { void updateQr(); }, delay);
        }
      } catch (error) {
        if (active && version === qrVersion.current && auth.getSnapshot().user?.uid === uid) {
          setQrFailure(errorText(error));
          if (isUnauthorized(error)) { publishQrRecord(null); setAccountRecord(null); setAccountStatus({ uid, state: 'failed' }); setStaffMode(false); setCouponId(null); setAccountFailure(errorText(error)); }
          else timer = setTimeout(() => { void updateQr(); }, 30_000);
        }
      }
    }
    if (qr && isCurrentMemberPresentation(qr, Date.now())) {
      const delay = memberPresentationRefreshDelay(qr, Date.now());
      if (delay !== null) timer = setTimeout(() => { void updateQr(); }, delay);
    } else void updateQr();
    return () => { active = false; qrVersion.current++; clearTimeout(timer); };
  }, [api, auth, qrScreen, member?.id, staffMode, user?.uid, user?.emailVerified, appActive, qrRetry, embeddedQrKey, waitingForAccountQr]);
  async function run(operation: () => Promise<unknown>, success?: string) {
    if (actionLock.current) return;
    const actionIdentity = auth.getSnapshot().user?.uid ?? null;
    actionLock.current = true; setBusy(true);
    try { await operation(); if (success) setMessage(success); }
    catch (error) {
      if (isUnauthorized(error) && (auth.getSnapshot().user?.uid ?? null) === actionIdentity) {
        qrVersion.current++; setAccountRecord(null); setStaffMode(false); setCouponId(null); publishQrRecord(null);
        setAccountStatus(actionIdentity ? { uid: actionIdentity, state: 'failed' } : null); setAccountFailure(errorText(error));
      }
      setMessage(errorText(error));
    }
    finally { actionLock.current = false; setBusy(false); }
  }
  async function openLink(url: string) {
    try { await Linking.openURL(url); } catch { setMessage('リンクを開けませんでした。表示された情報をご確認ください。'); }
  }
  const requireLogin = () => { celebration.dismiss(); navigateTab('会員証'); setStaffMode(false); };
  const available = member?.coupons.filter((item) => rewardTicketStatus(item, now) === 'available') ?? [];
  function registration() {
    if (session.loading) return <Card><ActivityIndicator color={theme.green} /><Muted>ログイン状態を確認しています</Muted></Card>;
    if (!user) return <Authentication auth={auth} busy={busy} run={run} onLegal={setLegal} legalReady={storeFresh} resetToRootKey={tabRootKeys[tab] ?? 0} />;
    if (!user.emailVerified) return <Card>
      <Heading>メールアドレスの確認</Heading><Text style={styles.body}>{user.email}</Text>
      <Muted>確認メール内のリンクを開き、この画面に戻って下のボタンを押してください。確認が完了すると、会員登録に進めます。</Muted>
      <Button label="メール確認後、会員登録へ進む" loading={busy} onPress={() => { void run(async () => { await auth.reloadUser(); await refresh(); }); }} />
      <Button label="確認メールを再送する" disabled={busy} variant="secondary" onPress={() => { void run(() => auth.sendVerification(), '確認メールを再送しました。受信箱と迷惑メールをご確認ください。'); }} />
      <Button label="別のアカウントでログインする" disabled={busy} variant="ghost" onPress={() => { void run(() => auth.signOut()); }} />
    </Card>;
    if (accountStatus?.uid !== user.uid || accountStatus.state === 'loading') return <Card><ActivityIndicator color={theme.green} /><Muted>会員情報を読み込んでいます</Muted></Card>;
    if (accountStatus.state === 'failed') return <Card><Heading>会員情報を確認できませんでした</Heading><Muted>時間をおいて、画面を下に引いて更新してください。</Muted></Card>;
    return <Card>
      <Heading>ニックネームを登録</Heading><Muted>お名前の代わりに、店頭でお呼びできるニックネームを登録してください。0スタンプから始まります。</Muted>
      <Field label="ニックネーム" value={nickname} onChange={setNickname} editable={!busy} maxLength={20} />
      <Consent checked={agreed} onChange={setAgreed} onLegal={setLegal} />
      {!storeFresh && <Muted>利用規約の最新版を確認してから登録できます。</Muted>}
      <Button label="会員登録して会員証を表示" disabled={busy || !nickname.trim() || !agreed || !store || !storeFresh} loading={busy} onPress={() => {
        void run(async () => {
          if (!store || !storeFresh) return;
          await api.register({ nickname: nickname.trim(), acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion });
          await refresh(); navigateTab('会員証');
        }, '会員登録が完了しました。');
      }} />
    </Card>;
  }
  function membership() {
    if (!member) return registration();
    return <>
      {memberCard()}
      {stampCelebration()}
      <Card><Heading>スタンプ履歴</Heading>{member.stampHistory.length ? member.stampHistory.map((stamp) => <View key={stamp.id} style={s.listItem}>
        <Text style={styles.body}>ご来店　＋1スタンプ</Text><Muted>{date(stamp.createdAt)}</Muted>
      </View>) : <Muted>まだ付与履歴はありません。ご来店時に会員証をご提示ください。</Muted>}</Card>
      {store && <RuleNote store={store} />}
    </>;
  }
  function memberCard(compact = false) {
    if (!member) return null;
    const qrIsCurrent = appActive && qr && isCurrentMemberPresentation(qr, now);
    return <Card testID={compact ? 'home-member-card' : 'member-card'} style={compact ? s.homeMemberCard : undefined}>
      <View style={s.memberCardTop}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={s.cardEyebrow}>会員証</Text>
          {!compact && <Text style={s.memberName}>{member.nickname} さん</Text>}
        </View>
        {compact && <Pressable accessibilityRole="button" accessibilityLabel="会員証を大きく表示" onPress={requireLogin} style={s.enlargeCard}>
          <Text style={s.smallLink}>大きく表示</Text>
        </Pressable>}
      </View>
      <View style={[s.qrBox, compact && s.homeQrBox]}>
        {qrIsCurrent ? <View accessible accessibilityRole="image" accessibilityLabel="店頭スタッフ読み取り用の会員QRコード">
          <QRCode value={qr.qr} size={Math.max(140, Math.min(width - 112, 240))} backgroundColor="#FFFFFF" color="#172A20" quietZone={8} />
        </View> : <View style={s.qrPlaceholder}>
          <ActivityIndicator color={theme.green} />
          <Muted>{!appActive ? 'アプリに戻ると会員QRを更新します。' : qrFailure ?? '会員QRを取得しています。しばらくお待ちください。'}</Muted>
          {appActive && <Muted>画面を下に引いて更新できます。</Muted>}
        </View>}
        <Text selectable style={s.memberNumber}>会員番号 {member.number}</Text>
        <Text style={s.qrHint}>お会計の際、このQRをご提示ください</Text>
      </View>
      {compact && <HomeNoticePreview notices={notices} onOpen={notice => openNotice(notice.id)} onViewAll={() => openNotice(null)} />}
      {store && <View style={s.cardProgress}><Progress member={member} store={store} compact={compact}
        animationKey={celebration.event?.kind === 'stamp' ? celebration.event.key : null} /></View>}
      {!compact && <Muted>店頭スタッフがQRを読み取り、来店を確認してからスタンプをお付けします。付与結果は自動更新します。すぐに確認する場合は、画面を下に引いて更新してください。</Muted>}
    </Card>;
  }
  function stampCelebration() {
    return <StampCelebration event={celebration.event} active={appActive && !staffMode && qrScreen}
      onDismiss={celebration.dismiss} onViewRewards={() => navigateTab('特典')} />;
  }
  function couponList() {
    if (!member) return <Card><Heading>特典を確認する</Heading><Muted>会員登録・ログイン後に、獲得した特典を確認できます。</Muted><Button label="会員証を開く" onPress={requireLogin} /></Card>;
    return <><Heading>お持ちの特典</Heading><Muted>使いたいチケットを開き、店頭スタッフにご提示ください。</Muted>
      <View style={s.rewardSummary}><Text style={s.rewardSummaryLabel}>使えるチケット</Text><Text style={s.rewardSummaryCount}>{available.length}<Text style={s.rewardSummaryUnit}> 枚</Text></Text></View>
      {!member.coupons.length && <Card><Heading>これからのお楽しみ</Heading><Muted>スタンプを集めると、ここに特典が届きます。</Muted><Button label="会員証を見る" variant="secondary" onPress={requireLogin} /></Card>}
      {member.coupons.map((item) => <RewardTicket key={item.id} coupon={item} now={now} onPress={() => setCouponId(item.id)} />)}
      {store && user?.emailVerified && api.birthday && <BirthdayRewardCard api={api.birthday} profile={account?.birthday}
        store={store} accountKey={user.uid} onRegistered={() => refresh()} onLegal={setLegal} />}
      {store && <RuleNote store={store} />}
    </>;
  }
  function shopPage() {
    if (!store) return <Card>{loading && <ActivityIndicator color={theme.green} />}<Muted>{loading ? 'お店の情報を読み込んでいます' : 'お店の情報を取得できませんでした。時間をおいて、画面を下に引いて更新してください。'}</Muted></Card>;
    return <><Card><Heading eyebrow={store.area}>{store.name}</Heading>
      {store.address ? <><Text style={styles.label}>住所</Text><Text selectable style={styles.body}>{store.address}</Text><Button label="地図で住所を開く" variant="secondary" onPress={() => { void openLink(`https://maps.apple.com/?q=${encodeURIComponent(`${store.name} ${store.address}`)}`); }} /></> : <Muted>住所は確認後に掲載します。</Muted>}
      {store.phone ? <><Text style={styles.label}>店舗の電話番号</Text><Text selectable style={styles.body}>{store.phone}</Text><Button label="店舗に電話する" variant="secondary" onPress={() => { if (store.phone) void openLink(`tel:${store.phone.replace(/[^+\d]/g, '')}`); }} /></> : <Muted>店舗の電話番号は確認後に掲載します。</Muted>}
      {store.hours && <><Text style={styles.label}>営業時間</Text><Text style={styles.body}>{store.hours}</Text></>}
    </Card>
      {api.calendar && <StoreCalendar api={api.calendar} active={appActive && !staffVisible} refreshKey={commerceRefreshKey} />}
      <Notices notices={notices} error={noticesFailure} /><RuleNote store={store} /><Card><Heading>アプリについて</Heading>
        <Muted>会員サービス運営者：{store.operator.name}</Muted><Muted>会員サービスのお問い合わせ：{store.operator.phone}</Muted>
        <Button label="お問い合わせ・機種変更のご案内" variant="secondary" onPress={() => setLegal('support')} />
        <Button label="利用規約" variant="ghost" onPress={() => setLegal('terms')} /><Button label="プライバシーポリシー" variant="ghost" onPress={() => setLegal('privacy')} />
      </Card></>;
  }
  const legalTitle = legal === 'terms' ? '利用規約' : legal === 'privacy' ? 'プライバシーポリシー' : 'お問い合わせ・会員の復旧';
  const couponStatus = coupon ? rewardTicketStatus(coupon, now) : undefined;
  // Keep one native modal mounted so iOS does not have to present a second modal over the first.
  const openedNotice = noticeView?.id ? notices.find(item => item.id === noticeView.id) ?? null : null;
  const activeSheet = message !== null ? 'message' : legal !== null ? 'legal' : deleting ? 'deletion' : coupon !== null ? 'coupon' : menu ? 'menu' : noticeView !== null ? 'notice' : null;
  useLayoutEffect(() => {
    // Android unmounts its modal immediately and does not emit onDismiss.
    if (activeSheet !== null && Platform.OS !== 'android') setSheetPresented(true);
  }, [activeSheet]);
  const sheetTitle = activeSheet === 'message' ? 'ご案内' : activeSheet === 'legal' ? legalTitle : activeSheet === 'deletion' ? '退会・アカウント削除' : activeSheet === 'coupon' ? '店頭でご提示ください' : activeSheet === 'notice' ? (noticeView?.id ? 'お店からのお知らせ' : 'お知らせ一覧') : 'アカウントと設定';
  function closeSheet() {
    if (routeLocked()) return;
    if (activeSheet === 'message') setMessage(null);
    else if (activeSheet === 'legal') setLegal(null);
    else if (activeSheet === 'deletion') { setDeleting(false); setDeletePassword(''); }
    else if (activeSheet === 'coupon') setCouponId(null);
    else if (activeSheet === 'notice') setNoticeView(null);
    else setMenu(false);
  }
  const headerBack = navigation.back;
  const navigationBusy = busy || staffMutation.pending || customerMutation.pending || Boolean(headerBack?.disabled);
  const routeLocked = () => actionLock.current || backAction.current?.disabled
    || staffMutation.isPending() || customerMutation.isPending();
  function pullRefresh() {
    const uid = auth.getSnapshot().user?.uid ?? null;
    if (routeLocked()) { pendingPullRefresh.current = { uid }; return; }
    pendingPullRefresh.current = null;
    // A general pull must not cancel an already running QR renewal. Retry the
    // separate presentation only when it is missing, expired or has failed.
    if (qrFailure || !qr || !isCurrentMemberPresentation(qr, Date.now())) setQrRetry(value => value + 1);
    setCommerceRefreshKey(value => value + 1);
    void refresh();
    if (notifications.snapshot.test && !['delivered', 'failed'].includes(notifications.snapshot.test.state)) {
      void notifications.controller.refreshTestStatus();
    }
  }
  useEffect(() => {
    const pending = pendingPullRefresh.current;
    if (!pending) return;
    if (pending.uid !== (user?.uid ?? null)) { pendingPullRefresh.current = null; return; }
    if (!navigationBusy && !routeLocked()) pullRefresh();
  }, [navigationBusy, user?.uid, refresh]);
  const pullToRefresh = usePullToRefresh({ refreshing, enabled: !staffVisible && !navigationBusy,
    onRefresh: pullRefresh, isAtTop: () => mainScroll.controller.capture() <= 0 });
  function openNotice(id: string | null) {
    if (routeLocked()) return;
    Keyboard.dismiss(); setNoticeView({ id });
  }
  // Web restores focus to the button that opened the sheet after its fade.
  // That can scroll a lower ticket back into view after the initial reset.
  function finishSheetReturn() {
    if (activeSheet === null) setSheetPresented(false);
    if (staffVisible && !activeSheet) setStaffReaderResumeKey(value => value + 1);
    const target = pendingSheetRoot.current;
    pendingSheetRoot.current = null;
    if (target !== tab || activeSheet || staffVisible) return;
    selectedTab.current?.focus();
    mainScroll.controller.restore(0);
  }
  function returnToSectionRoot() {
    if (routeLocked()) return;
    if (Platform.OS === 'web' && activeSheet && !staffVisible) pendingSheetRoot.current = tab;
    Keyboard.dismiss(); celebration.dismiss();
    setMessage(null); setLegal(null); setDeleting(false); setCouponId(null); setMenu(false); setNoticeView(null);
    setDeletePassword(''); setDeleteConfirmation('');
    onRequestedReservationHandled(); setPendingPushOpenUid(null); setQueuedPushOpen(null); setStaffCommerceRequested(false);
    if (staffVisible) setStaffRootKey(value => value + 1);
    else {
      tabPositions.current.set(tab, 0);
      setTabRootKeys(keys => ({ ...keys, [tab]: (keys[tab] ?? 0) + 1 }));
      mainScroll.controller.restore(0);
    }
  }
  function enterStaff(destination: 'contents' | 'scanner') {
    if (routeLocked() || staffVisible || !account?.staff?.active || !storeFresh || !store) return;
    Keyboard.dismiss(); celebration.dismiss();
    tabPositions.current.set(tab, mainScroll.controller.capture());
    setStaffCommerceRequested(false); setMenu(false);
    setStaffMode(destination);
  }
  function exitStaff() {
    if (routeLocked()) return;
    setStaffMode(false); setStaffCommerceRequested(false); onRequestedReservationHandled(); setMenu(false);
  }
  const showScannerShortcut = !staffVisible && account?.staff?.active && storeFresh && store?.reward.operationsEnabled;
  backAction.current = activeSheet ? { onBack: returnToSectionRoot, disabled: navigationBusy, label: 'この欄の最初に戻る' }
    : headerBack ? { ...headerBack, onBack: returnToSectionRoot, disabled: navigationBusy } : null;
  return <ScreenNavigationProvider controller={navigation}><ScreenScrollProvider controller={mainScroll.controller}>
    <SafeAreaView edges={['top', 'bottom']} style={s.safe}>
    <StatusBar style="dark" /><View style={s.app}>
      <View testID="app-header" style={s.header}>
        {headerBack && <BackButton disabled={navigationBusy} hint="今いる欄の最初の画面を開きます" onPress={returnToSectionRoot} />}
        <View style={{ flex: 1, gap: 1 }}><Text style={[s.brand, showScannerShortcut && width < 390 && s.compactBrand]}>{store?.name ?? 'むさしの玉屋'}</Text><Text style={s.subtitle}>{staffVisible ? '店舗スタッフ' : '会員のひろば'}</Text></View>
        {showScannerShortcut && <Pressable accessibilityRole="button" accessibilityLabel="会員QRコードを読み取る"
          accessibilityHint="選択した読み取り方法で会員QRを読み取ります。読み取りでスタンプを付与します"
          disabled={navigationBusy} accessibilityState={{ disabled: navigationBusy }} onPress={() => enterStaff('scanner')}
          style={({ pressed }) => [s.scannerShortcut, (pressed || navigationBusy) && { opacity: .6 }]}>
          {(width >= 370 || !headerBack) && <Svg width={20} height={20} viewBox="0 0 24 24" pointerEvents="none"
            {...(Platform.OS === 'web' ? { 'aria-hidden': true, focusable: false } : { accessible: false })}>
            <Path d="M3 8V4a1 1 0 0 1 1-1h4m8 0h4a1 1 0 0 1 1 1v4m0 8v4a1 1 0 0 1-1 1h-4m-8 0H4a1 1 0 0 1-1-1v-4M3 12h18" stroke={theme.white} strokeWidth={2} strokeLinecap="round" fill="none" />
          </Svg>}
          <Text style={s.scannerLabel}>QR読取</Text>
        </Pressable>}
        <Pressable accessibilityRole="button" accessibilityLabel="アカウントと設定を開く" accessibilityState={{ disabled: navigationBusy }} disabled={navigationBusy} onPress={() => { if (routeLocked()) return; Keyboard.dismiss(); setMenu(true); setNickname(member?.nickname ?? ''); }} style={[s.menuButton, navigationBusy && { opacity: .4 }]}><Text style={s.link}>設定</Text></Pressable>
      </View>
      {failure && <View testID="refresh-error" style={s.failure} accessibilityRole="alert"><Text style={s.warning}>{failure}</Text><Muted>画面を下に引いて更新できます。</Muted></View>}
      {store && !storeFresh && <View style={s.cacheStatus}><Muted>{storeUpdating ? '店舗情報を更新しています' : cachedStoreShown ? '前回取得した店舗情報を表示しています' : '保存済みの店舗情報を表示しています'}</Muted></View>}
      {staffVisible && account?.staff && store && <ProductionStaffScreen key={`${account.staff.uid}:${account.staff.role}`} api={api} store={store} staff={account.staff} onChanged={refresh} onBusyChange={staffMutation.onBusyChange} onNoticeDeleted={(id) => { removedNotices.current.ids.add(id); setNotices(current => current.filter(notice => notice.id !== id)); }} onBack={exitStaff} onBackToCustomer={exitStaff}
        startWithScanner={staffMode === 'scanner'} scannerCovered={activeSheet !== null || sheetPresented} readerResumeKey={staffReaderResumeKey}
        resetToRootKey={staffRootKey} commerceRequested={staffCommerceRequested} commerceRefreshKey={commerceRefreshKey} requestedReservationId={requestedReservationId} onRequestedReservationHandled={onRequestedReservationHandled} requestedChatReservationId={requestedChatReservationId} onRequestedChatHandled={onRequestedReservationHandled} />}
      <ScrollView testID="customer-scroll" ref={contentScroll} style={{ flex: 1, display: staffVisible ? 'none' : 'flex' }} accessibilityElementsHidden={staffVisible} importantForAccessibility={staffVisible ? 'no-hide-descendants' : 'auto'}
            onScroll={(event) => { if (!staffVisible) { mainScroll.onScroll(event); tabPositions.current.set(tab, Math.max(0, event.nativeEvent.contentOffset.y)); } }}
            onContentSizeChange={mainScroll.onContentSizeChange} scrollEventThrottle={16}
            contentContainerStyle={s.content} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets alwaysBounceVertical {...pullToRefresh}>
            {(menuVisited || tab === 'メニューリスト') && <ScreenNavigationBoundary active={!staffVisible && tab === 'メニューリスト'}><View style={{ display: !staffVisible && tab === 'メニューリスト' ? 'flex' : 'none' }} accessibilityElementsHidden={staffVisible || tab !== 'メニューリスト'} importantForAccessibility={staffVisible || tab !== 'メニューリスト' ? 'no-hide-descendants' : 'auto'}>
              {api.commerce ? <><CommerceCustomerScreen api={api.commerce} accountKey={user?.emailVerified ? user.uid : null} canReserve={!!member} active={!staffVisible && tab === 'メニューリスト'} refreshKey={commerceRefreshKey}
              onRequireLogin={requireLogin} resetToRootKey={tabRootKeys['メニューリスト'] ?? 0} onBusyChange={customerMutation.onBusyChange} requestedReservationId={requestedReservationId} onRequestedReservationHandled={onRequestedReservationHandled} requestedChatReservationId={requestedChatReservationId} onRequestedChatHandled={onRequestedReservationHandled} />
              {user?.emailVerified && member && <PushNotificationSettings controller={notifications.controller} snapshot={notifications.snapshot} />}
            </> : <Card><Heading>メニューリスト</Heading><Muted>ただいま受付の準備中です。時間をおいて、もう一度ご確認ください。</Muted></Card>}
            </View></ScreenNavigationBoundary>}
            {!staffVisible && tab === 'ホーム' && <>
              {member ? <>{memberCard(true)}{stampCelebration()}</>
                : accountPending ? <Card style={s.homeMemberCard}><Heading>会員証</Heading><View style={s.loadingCard}><ActivityIndicator color={theme.green} /><Muted>会員情報を読み込んでいます</Muted></View></Card>
                  : user?.emailVerified && accountStatus?.state === 'failed' ? <Card><Heading>会員情報を確認しています</Heading><Muted>時間をおいて、画面を下に引いて更新してください。</Muted></Card>
                    : <Card style={s.guestWelcome}><Text style={s.welcomeText}>いつものお菓子に、{`\n`}小さなお楽しみを。</Text><Muted>無料の会員登録で、会員QR・来店スタンプ・特典チケットをご利用いただけます。</Muted><Button label="会員登録・ログイン" onPress={requireLogin} /></Card>}
              {!member && <HomeNoticePreview notices={notices} onOpen={notice => openNotice(notice.id)} onViewAll={() => openNotice(null)} />}
              <View style={s.homeRewards}>
                <View style={s.sectionTitleRow}><Heading>クーポン・特典</Heading>{member && <Text style={s.availableCount}>{available.length}<Text style={s.availableCountUnit}> 枚</Text></Text>}</View>
                {accountPending && !member ? <Muted>会員情報の確認後に表示します。</Muted>
                  : available.length ? <RewardTicket coupon={available[0]} now={now} compact onPress={() => setCouponId(available[0].id)} />
                    : <Muted>{member ? 'スタンプが5個たまると、特典チケットが届きます。' : '会員登録後に、獲得したチケットを確認できます。'}</Muted>}
                <Button label="クーポン一覧を見る" onPress={() => navigateTab('特典')} style={s.homeRewardsButton} />
              </View>
              {store && <RuleNote store={store} />}
            </>}
            {!staffVisible && tab === '会員証' && membership()}{!staffVisible && tab === '特典' && couponList()}{!staffVisible && tab === 'お店' && shopPage()}
          </ScrollView>
      {!staffVisible && <View style={s.tabs} accessibilityRole="tablist">{tabs.map((item, index) => <Pressable key={item} ref={item === tab ? selectedTab : undefined} accessibilityRole="tab" aria-selected={item === tab} accessibilityState={{ selected: item === tab, disabled: navigationBusy }} disabled={navigationBusy} accessibilityLabel={item}
        onPress={() => { if (routeLocked()) return; celebration.dismiss(); navigateTab(item); setPendingPushOpenUid(null); onRequestedReservationHandled(); }} style={[s.tab, item === tab && { backgroundColor: theme.pale }, navigationBusy && { opacity: .4 }]}>
        <WagashiTabIcon kind={tabIllustrations[index]} selected={item === tab} size={32} /><Text style={[s.tabLabel, item === tab && { color: theme.green, fontWeight: '700' }]}>{item === 'メニューリスト' ? 'メニュー\nリスト' : item}</Text>
      </Pressable>)}</View>}
    </View>
    <Sheet visible={activeSheet !== null} title={sheetTitle} onBack={returnToSectionRoot} onClose={closeSheet} onDismiss={finishSheetReturn} disabled={navigationBusy}
      refreshing={refreshing} onRefresh={pullRefresh}
      pageKey={activeSheet === 'legal' ? `legal:${legal}` : activeSheet === 'coupon' ? `coupon:${coupon?.id}` : activeSheet === 'notice' ? `notice:${noticeView?.id ?? 'all'}` : activeSheet ?? 'closed'} scopeKey={user?.uid ?? 'public'}>
      {activeSheet === 'menu' && <>
      {account?.staff?.active && (staffVisible
        ? <Button label="お客さんの画面へ" disabled={navigationBusy} variant="secondary" onPress={exitStaff} />
        : <View style={s.field}>
          <Button label="店舗スタッフの画面へ" disabled={navigationBusy || !storeFresh} onPress={() => enterStaff('scanner')} />
          {storeFresh && store?.reward.operationsEnabled && <Muted>会員QRの読み取り画面が開きます。対象のお会計を確認してから読み取ってください。</Muted>}
          <Button label="店舗管理の目次" disabled={navigationBusy || !storeFresh} variant="secondary" onPress={() => enterStaff('contents')} />
          {!storeFresh && <Muted>店舗情報の確認後にスタッフ画面を開けます。</Muted>}
        </View>)}
      <WebAppInstallCard />
      {user ? <>
        <Text style={styles.body}>{user.email}</Text><Muted>{user.emailVerified ? 'メール確認済み' : 'メール未確認'}</Muted><Text selectable style={styles.muted}>ログインID（スタッフ権限の登録用）{`\n`}{user.uid}</Text>
        {member && <><Field label="ニックネームの変更" value={nickname} onChange={setNickname} editable={!busy} maxLength={20} /><Button label="ニックネームを保存" disabled={busy || !nickname.trim()} loading={busy} onPress={() => { void run(async () => { await api.updateNickname(nickname.trim()); await refresh(); }, 'ニックネームを変更しました。'); }} /></>}
        {user.emailVerified && (member || account?.staff?.active) && api.commerce && <PushNotificationSettings controller={notifications.controller} snapshot={notifications.snapshot} />}
        <Button label="ログアウトする" disabled={busy} variant="secondary" onPress={() => { void run(async () => { await notifications.controller.beforeSignOut(); await auth.signOut(); setMenu(false); }); }} />
        <Button label="退会・アカウント削除" disabled={busy} variant="ghost" onPress={() => { setDeletePassword(''); setDeleteConfirmation(''); setDeleting(true); }} />
      </> : <Button label="会員登録・ログインへ" onPress={() => { setMenu(false); requireLogin(); }} />}
      <Button label="お問い合わせ・機種変更" variant="ghost" onPress={() => setLegal('support')} />
      <Button label="利用規約" variant="ghost" onPress={() => setLegal('terms')} /><Button label="プライバシーポリシー" variant="ghost" onPress={() => setLegal('privacy')} />
      </>}
      {activeSheet === 'legal' && <>
      {store && !storeFresh && <Muted>前回取得した内容です。最新版を確認しています。</Muted>}
      <Text selectable style={styles.body}>{!store ? 'お店の情報を読み込んでから、もう一度お試しください。' : legal === 'terms' ? store.legal.termsText : legal === 'privacy' ? store.legal.privacyText : store.legal.supportText}</Text>
      {store && legal === 'support' && <><Text style={styles.label}>会員サービス運営者：{store.operator.name}</Text><Text selectable style={styles.body}>{store.operator.phone}</Text><Button label="会員サービスの窓口に電話する" variant="secondary" onPress={() => { void openLink(`tel:${store.operator.phone.replace(/[^+\d]/g, '')}`); }} /></>}
      </>}
      {activeSheet === 'coupon' && <>
      {coupon && couponStatus && <><Tag tone={couponStatus === 'available' ? 'green' : 'muted'}>{labels[couponStatus]}</Tag><Text style={s.couponTitle}>{coupon.benefit.label}</Text><Text selectable style={styles.body}>特典番号 {coupon.id}</Text>
        {coupon.source === 'birthday' && <Muted>誕生日特典・年1枚、1回限り。誕生月の月末まで使えます。</Muted>}
        {coupon.source === 'signup' && <Muted>会員登録特典・1会員1枚、1回限り使えます。</Muted>}
        <Text style={styles.body}>{isNonExpiringSignupCoupon(coupon) ? '有効期限なし' : `有効期限 ${rewardTicketDeadline(coupon) ?? '期限を確認できません'}`}</Text><Muted>対象商品：{coupon.eligibleProducts.join('・')}</Muted><Muted>併用条件：{coupon.combinationRule}</Muted>
        {coupon.source === 'signup' ? <Muted>{rewardTicketCondition(coupon)}</Muted> : coupon.source === 'birthday' ? <Muted>割引前の税込500円以上のお買い上げ時に300円引き</Muted> : coupon.redemptionMinimumPurchaseYen > 0 ? <Muted>利用時のお会計条件：{coupon.redemptionMinimumPurchaseYen.toLocaleString('ja-JP')}円以上</Muted>
          : <Muted>特典の交換時に追加の購入は必要ありません。</Muted>}
        {couponStatus === 'available' ? <Muted>この画面をスタッフにお見せください。スタッフが会員と特典番号を照合し、使用済みにします。</Muted> : <Muted>この特典は利用できません。</Muted>}
        {coupon.usedAt && <Muted>使用日時 {date(coupon.usedAt)}</Muted>}
      </>}
      </>}
      {activeSheet === 'deletion' && <>
      <Text style={styles.body}>会員情報、スタンプ、特典を削除します。削除した情報は元に戻せません。</Text><Muted>店舗スタッフ・オーナーの権限がある場合は、オーナーによる権限解除を先に行ってください。</Muted>
      <Field label="本人確認のため現在のパスワード" secure value={deletePassword} onChange={setDeletePassword} editable={!busy} />
      <Field label="確認のため「退会する」と入力" value={deleteConfirmation} onChange={setDeleteConfirmation} editable={!busy} maxLength={10} />
      <Button label="確認してアカウントを削除する" disabled={busy || !deletePassword || deleteConfirmation !== '退会する'} loading={busy} onPress={() => {
        void run(async () => {
          await auth.reauthenticate(deletePassword);
          const result = await api.deleteAccount();
          setDeletePassword(''); setDeleting(false); await notifications.controller.beforeSignOut(); await auth.signOut();
          setMessage(result.status === 'completed' ? '退会とアカウント削除が完了しました。' : '削除の受付が完了しました。アカウントの利用を停止し、サーバーで削除を続けます。');
        });
      }} />
      </>}
      {activeSheet === 'message' && <Text accessibilityRole="alert" style={styles.body}>{message}</Text>}
      {activeSheet === 'notice' && <>
        {noticeView?.id ? openedNotice ? <View testID="notice-detail" style={{ gap: 14 }}>
          <Heading>{openedNotice.title}</Heading><Muted>{date(openedNotice.updatedAt)}</Muted>
          <Text selectable style={styles.body}>{openedNotice.body}</Text>
          {noticesFailure && <Muted>最新の情報を確認できませんでした。前回取得した内容を表示しています。</Muted>}
          <Button label="お知らせ一覧を見る" variant="secondary" onPress={() => setNoticeView({ id: null })} />
        </View> : noticesLoading ? <><ActivityIndicator color={theme.green} /><Muted>お知らせを読み込んでいます</Muted></>
          : <Muted>{noticesFailure ? 'お知らせを確認できませんでした。画面を下に引いて更新してください。' : 'このお知らせは掲載を終了したか、現在は表示できません。画面を下に引くと最新の情報を確認できます。'}</Muted>
          : <Notices notices={notices} error={noticesFailure} />}
        {user?.emailVerified && member && api.commerce && <PushNotificationSettings controller={notifications.controller} snapshot={notifications.snapshot} />}
      </>}
    </Sheet>
  </SafeAreaView></ScreenScrollProvider></ScreenNavigationProvider>;
}
const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: theme.cream }, app: { flex: 1, width: '100%', maxWidth: 600, alignSelf: 'center' },
  header: { flexDirection: 'row', gap: 10, paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderColor: theme.line, backgroundColor: theme.white, alignItems: 'center' },
  compactBrand: { fontSize: 16, lineHeight: 23, letterSpacing: 0 },
  scannerShortcut: { minHeight: 44, flexDirection: 'row', gap: 6, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, borderRadius: 22, backgroundColor: theme.green },
  scannerLabel: { fontFamily: theme.bodyFont, fontSize: 15, lineHeight: 22, fontWeight: '700', color: theme.white },
  brand: { fontSize: 20, lineHeight: 28, color: theme.ink, fontWeight: '700', fontFamily: theme.headingFont, letterSpacing: .5, flexShrink: 1 }, subtitle: { fontFamily: theme.bodyFont, fontSize: 11, lineHeight: 17, color: '#6D4C57', letterSpacing: .6 },
  menuButton: { minHeight: 48, minWidth: 48, padding: 9, alignItems: 'center', justifyContent: 'center' }, link: { fontFamily: theme.bodyFont, fontSize: 16, lineHeight: 25, fontWeight: '600', color: theme.green },
  content: { padding: 16, paddingBottom: 30, gap: 20 }, loading: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 18, padding: 24 },
  welcome: { gap: 14, paddingVertical: 16 }, welcomeText: { fontSize: 27, lineHeight: 44, color: theme.ink, fontWeight: '500', fontFamily: theme.headingFont, letterSpacing: 1.6 },
  progressRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 16 }, count: { fontFamily: theme.bodyFont, fontSize: 52, lineHeight: 68, color: theme.green, fontWeight: '600' },
  unit: { fontFamily: theme.bodyFont, fontSize: 17, fontWeight: '400' }, remaining: { fontFamily: theme.bodyFont, fontSize: 23, lineHeight: 35, color: theme.green, fontWeight: '600' },
  compactCount: { fontSize: 34, lineHeight: 44 }, compactRemaining: { fontSize: 20, lineHeight: 30 },
  homeMemberCard: { padding: 18, gap: 12, borderColor: '#E6C7D2', borderRadius: 22 },
  memberCardTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  cardEyebrow: { fontFamily: theme.bodyFont, fontSize: 12, lineHeight: 19, color: theme.green, fontWeight: '700', letterSpacing: 1 },
  enlargeCard: { minWidth: 68, minHeight: 48, paddingHorizontal: 6, alignItems: 'center', justifyContent: 'center', borderRadius: 10, backgroundColor: theme.sakuraSoft },
  smallLink: { fontFamily: theme.bodyFont, fontSize: 12, lineHeight: 20, fontWeight: '600', color: theme.green },
  homeQrBox: { paddingVertical: 8, gap: 7 }, qrPlaceholder: { minHeight: 190, justifyContent: 'center', alignItems: 'center', gap: 12, maxWidth: '100%' },
  memberNumber: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 21, color: theme.ink, textAlign: 'center' },
  qrHint: { fontFamily: theme.bodyFont, fontSize: 12, lineHeight: 20, color: theme.muted, textAlign: 'center' },
  cardProgress: { borderTopWidth: 1, borderColor: theme.line, paddingTop: 14 },
  loadingCard: { minHeight: 240, alignItems: 'center', justifyContent: 'center', gap: 12 },
  guestWelcome: { backgroundColor: theme.sakuraSoft, borderColor: theme.line },
  homeRewards: { gap: 13, paddingVertical: 4 }, sectionTitleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' },
  availableCount: { fontFamily: theme.bodyFont, fontSize: 27, lineHeight: 37, fontWeight: '700', color: theme.green }, availableCountUnit: { fontSize: 14, fontWeight: '500' },
  homeRewardsButton: { borderRadius: 26 },
  rewardSummary: { backgroundColor: theme.sakuraSoft, paddingVertical: 12, paddingHorizontal: 18, borderRadius: 14, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  rewardSummaryLabel: { fontFamily: theme.bodyFont, fontSize: 16, lineHeight: 25, fontWeight: '600', color: theme.green },
  rewardSummaryCount: { fontFamily: theme.bodyFont, fontSize: 30, lineHeight: 40, fontWeight: '700', color: theme.green }, rewardSummaryUnit: { fontSize: 15, fontWeight: '500' },
  stamps: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 }, stamp: { minWidth: 42, minHeight: 42, padding: 7, borderRadius: 23, borderWidth: 1, borderColor: theme.line, alignItems: 'center', justifyContent: 'center' },
  stampText: { fontFamily: theme.bodyFont, fontSize: 18, lineHeight: 27, color: theme.muted }, memberName: { fontFamily: theme.bodyFont, fontSize: 25, lineHeight: 38, color: theme.ink, fontWeight: '600' },
  qrBox: { alignItems: 'center', gap: 12, backgroundColor: '#FFFFFF', paddingVertical: 16 }, rule: { gap: 9, padding: 18, backgroundColor: theme.sakuraSoft, borderColor: theme.line, borderWidth: 1, borderRadius: 14 },
  listItem: { gap: 7, borderTopWidth: 1, borderColor: theme.line, paddingTop: 15 }, couponCard: { minHeight: 130, borderRadius: 18, padding: 21, backgroundColor: theme.white, gap: 12, borderColor: theme.line, borderWidth: 1 },
  couponTitle: { fontFamily: theme.bodyFont, fontSize: 25, lineHeight: 37, color: theme.green, fontWeight: '600' },
  field: { gap: 8 }, checkRow: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8 },
  check: { width: 28, height: 28, borderWidth: 1, borderColor: theme.green, borderRadius: 5, alignItems: 'center', justifyContent: 'center' }, checkText: { fontFamily: theme.bodyFont, color: theme.white, fontWeight: '700', fontSize: 20 },
  overlay: { flex: 1, backgroundColor: '#3E2934BB', justifyContent: 'center', alignItems: 'center', padding: 14 }, sheet: { backgroundColor: theme.cream, maxHeight: '92%', maxWidth: 520, width: '100%', borderRadius: 19, overflow: 'hidden' },
  sheetHeader: { flexShrink: 0, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderColor: theme.line, backgroundColor: theme.white },
  sheetHeading: { fontSize: 18, lineHeight: 27, letterSpacing: .2 },
  tabs: { flexDirection: 'row', padding: 6, paddingTop: 8, borderTopWidth: 1, borderColor: theme.line, backgroundColor: theme.white }, tab: { minWidth: 0, minHeight: 72, paddingVertical: 7, paddingHorizontal: 2, flex: 1, alignItems: 'center', justifyContent: 'flex-start', gap: 3, borderRadius: 12 },
  tabLabel: { minHeight: 44, fontFamily: theme.bodyFont, maxWidth: '100%', flexShrink: 1, fontSize: 14, lineHeight: 22, color: theme.muted, textAlign: 'center' },
  failure: { padding: 15, gap: 10, backgroundColor: '#FFF4E6' }, warning: { fontFamily: theme.bodyFont, fontSize: 15, lineHeight: 25, color: '#815120' },
  cacheStatus: { paddingHorizontal: 20, paddingVertical: 7, backgroundColor: theme.sakuraSoft },
});
