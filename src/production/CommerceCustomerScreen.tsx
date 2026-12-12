import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, Text, TextInput, View } from 'react-native';
import type { CommerceApi, CommerceCapabilities, PickupOffer, PickupReservation } from '../../shared/commerce';
import { normalizePickupName, normalizePickupPhone } from '../../shared/pickupContact';
import { Button, Card, Heading, Muted, styles } from '../ui';
import { CommerceField, ReservationDetails, commerceStyles } from './CommerceUi';
import { defaultPickupFields, isCommerceAccessError, mergeReservation, parsePickupDateTime, pickupDateChoices, pickupPolicyState, pickupRequestResultMessage, positiveWholeNumber, yen } from './commercePresentation';
import { ReservationChat } from './ReservationChat';
import { PickupIllustration } from './PickupIllustration';
import { useScreenBack, useScreenScroll } from './ScreenNavigation';
import { BackButton } from '../components/BackButton';

export interface CommerceCustomerScreenProps {
  api: CommerceApi;
  /** Current Firebase UID, or null. Used only for state isolation, never as a server identity claim. */
  accountKey: string | null;
  canReserve: boolean;
  /** Kept-alive tabs pause private reads and navigation while not displayed. */
  active?: boolean;
  /** Synchronous aggregate lock for surrounding navigation controls. */
  onBusyChange?: (busy: boolean) => void;
  onRequireLogin?: () => void;
  onBack?: () => void;
  /** Increment when a relevant push arrives while this screen is already open. */
  refreshKey?: number;
  requestedReservationId?: string | null;
  onRequestedReservationHandled?: () => void;
  requestedChatReservationId?: string | null;
  onRequestedChatHandled?: () => void;
}

/** Content component: its parent supplies the screen/sheet and scrolling. */
export function CommerceCustomerScreen(props: CommerceCustomerScreenProps) {
  return <CommerceCustomerSession key={`${props.accountKey ?? 'public'}:${props.canReserve ? 'member' : 'visitor'}`} {...props} />;
}

function CommerceCustomerSession({ api, accountKey, canReserve, active = true, onBusyChange, onRequireLogin, onBack, refreshKey = 0, requestedReservationId = null, onRequestedReservationHandled, requestedChatReservationId = null, onRequestedChatHandled }: CommerceCustomerScreenProps) {
  const [capabilities, setCapabilities] = useState<CommerceCapabilities | null>(null);
  const [offers, setOffers] = useState<PickupOffer[]>([]);
  const [section, setSection] = useState<'products' | 'reservations'>(requestedReservationId || requestedChatReservationId ? 'reservations' : 'products');
  const [privateRows, setPrivateRows] = useState<{ key: string | null; rows: PickupReservation[] }>({ key: null, rows: [] });
  const [selected, setSelected] = useState<PickupOffer | null>(null);
  const selectedRef = useRef<PickupOffer | null>(null);
  selectedRef.current = selected;
  const [quantity, setQuantity] = useState('1');
  const initial = useRef(defaultPickupFields());
  const [pickupDate, setPickupDate] = useState(initial.current.date);
  const [pickupTime, setPickupTime] = useState(initial.current.time);
  const [note, setNote] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [acceptedPolicyVersion, setAcceptedPolicyVersion] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [bookingBusy, setBusy] = useState(false);
  const [chatBusy, setChatBusy] = useState(false);
  const busy = bookingBusy || chatBusy;
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [openChatId, setOpenChatId] = useState<string | null>(null);
  const [focusedReservationId, setFocusedReservationId] = useState<string | null>(requestedReservationId ?? requestedChatReservationId);
  const cancelledTarget = useRef<string | null>(null);
  const targetSignature = JSON.stringify([refreshKey, requestedReservationId, requestedChatReservationId]);
  const targetSignatureRef = useRef(targetSignature); targetSignatureRef.current = targetSignature;
  const targetAllowed = cancelledTarget.current !== targetSignature;
  const requestedReservation = useRef({ id: requestedReservationId, handled: onRequestedReservationHandled });
  requestedReservation.current = { id: targetAllowed ? requestedReservationId : null, handled: onRequestedReservationHandled };
  const requestedChat = useRef({ id: requestedChatReservationId, handled: onRequestedChatHandled });
  requestedChat.current = { id: targetAllowed ? requestedChatReservationId : null, handled: onRequestedChatHandled };
  const cancelNotificationNavigation = useCallback(() => {
    const handled = requestedReservation.current.id ? requestedReservation.current.handled
      : requestedChat.current.id ? requestedChat.current.handled : undefined;
    cancelledTarget.current = targetSignatureRef.current;
    requestedReservation.current.id = null; requestedChat.current.id = null;
    handled?.();
  }, []);
  const alive = useRef(true);
  const generation = useRef(0);
  const lock = useRef(false);
  const chatMutation = useRef(false);
  const busyListener = useRef(onBusyChange); busyListener.current = onBusyChange;
  const refreshPending = useRef(false);
  const visible = useRef(active); visible.current = active;
  const scroll = useScreenScroll();
  const productListY = useRef(0);
  const focusedListY = useRef(0);
  const reservationReturn = useRef<{ offerId: string | null; y: number } | null>(null);
  const pendingTop = useRef(false);
  // Drafts stay in this account-scoped component only, never persistent storage.
  const drafts = useRef(new Map<string, { quantity: string; pickupDate: string; pickupTime: string; note: string; customerName: string; customerPhone: string }>());
  const currentScope = useRef('');
  const scope = `${accountKey ?? 'public'}:${canReserve ? 'member' : 'visitor'}`;
  currentScope.current = scope;
  const rows = canReserve && accountKey && privateRows.key === accountKey ? privateRows.rows : [];
  const pickupPolicy = pickupPolicyState(capabilities);
  const policyVersion = pickupPolicy.version;
  const policyAgreed = policyVersion !== null && acceptedPolicyVersion === policyVersion;

  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; busyListener.current?.(false); }; }, []);
  useEffect(() => { setAcceptedPolicyVersion(null); }, [policyVersion]);

  const clearSelection = useCallback(() => {
    if (selectedRef.current) drafts.current.delete(selectedRef.current.id);
    selectedRef.current = null;
    setSelected(null); setCustomerName(''); setCustomerPhone(''); setNote(''); setQuantity('1'); setAcceptedPolicyVersion(null);
  }, []);

  const report = useCallback((cause: unknown) => {
    if (!alive.current) return;
    setError(cause instanceof Error ? cause.message : '取り置きの情報を確認できませんでした。もう一度更新してください。');
    if (isCommerceAccessError(cause)) {
      drafts.current.clear(); reservationReturn.current = null;
      setPrivateRows({ key: null, rows: [] });
      setOpenChatId(null); setFocusedReservationId(null);
      clearSelection();
    }
  }, [clearSelection]);

  const refresh = useCallback(async () => {
    if (!visible.current) return;
    if (lock.current || chatMutation.current) { refreshPending.current = true; return; }
    const version = ++generation.current;
    const scopeAtStart = scope;
    const requestedReservationAtStart = requestedReservation.current.id;
    const requestedChatAtStart = requestedChat.current.id;
    const requestedAtStart = requestedReservationAtStart ?? requestedChatAtStart;
    const isCurrent = () => alive.current && visible.current && generation.current === version && currentScope.current === scopeAtStart;
    setLoading(true);
    setError(null);
    try {
      const cap = await api.getCapabilities();
      if (!isCurrent()) return;
      setCapabilities(cap);
      if (cap.chatEnabled !== true) setOpenChatId(null);
      if (!cap.schemaReady) { setOffers([]); setPrivateRows({ key: accountKey, rows: [] }); setOpenChatId(null); return; }
      const reads: Promise<void>[] = [api.listOffers().then((value) => {
        if (!isCurrent()) return;
        const publicOffers = value.filter((offer) => offer.published);
        setOffers(publicOffers);
        const previous = selectedRef.current;
        if (previous) {
          const latest = publicOffers.find((offer) => offer.id === previous.id);
          if (!latest) { clearSelection(); setMessage('この商品の受付は終了しました。商品一覧をご確認ください。'); }
          else if (latest.version !== previous.version) { selectedRef.current = latest; setSelected(latest); setMessage('商品情報を更新しました。価格と内容をご確認ください。'); }
        }
      })];
      if (canReserve && accountKey) reads.push(api.listMyReservations().then((value) => {
        if (!isCurrent()) return;
        setPrivateRows({ key: accountKey, rows: value });
        setOpenChatId(current => current && value.some(row => row.id === current) ? current : null);
        if (requestedAtStart && (requestedReservation.current.id ?? requestedChat.current.id) === requestedAtStart) {
          setSection('reservations'); clearSelection();
          focusedListY.current = 0;
          setFocusedReservationId(value.some(row => row.id === requestedAtStart) ? requestedAtStart : null);
          setOpenChatId(cap.chatEnabled === true && requestedChat.current.id === requestedAtStart
            && value.some(row => row.id === requestedAtStart) ? requestedAtStart : null);
          const handled = requestedReservationAtStart ? requestedReservation.current.handled : requestedChat.current.handled;
          cancelledTarget.current = targetSignatureRef.current;
          requestedReservation.current.id = null; requestedChat.current.id = null;
          handled?.();
        }
      }));
      const outcomes = await Promise.allSettled(reads);
      if (!isCurrent()) return;
      const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
      if (failed) report(failed.reason);
    } catch (cause) { if (isCurrent()) report(cause); }
    finally { if (isCurrent()) setLoading(false); }
  }, [api, accountKey, canReserve, scope, report, clearSelection]);

  const previousRefresh = useRef<{ run: typeof refresh; key: number; reservation: string | null; chat: string | null; active: boolean } | null>(null);
  useEffect(() => {
    const previous = previousRefresh.current;
    previousRefresh.current = { run: refresh, key: refreshKey, reservation: requestedReservationId, chat: requestedChatReservationId, active };
    if (!active) {
      generation.current++; setLoading(false);
      // Leaving a pending notification cancels its navigation intent. A target
      // first delivered to an already hidden tab is deferred until activation.
      if (previous?.active) cancelNotificationNavigation();
      return;
    }
    if (pendingTop.current) { pendingTop.current = false; scroll?.restore(0); }
    // Consuming a notification target must not perform another read or reopen a closed thread.
    if (!previous || !previous.active || previous.run !== refresh || previous.key !== refreshKey
      || (requestedReservationId && previous.reservation !== requestedReservationId)
      || (requestedChatReservationId && previous.chat !== requestedChatReservationId)) void refresh();
  }, [active, refresh, refreshKey, requestedReservationId, requestedChatReservationId, scroll, cancelNotificationNavigation]);

  useEffect(() => {
    if (!active) return;
    const subscription = AppState.addEventListener('change', (state) => { if (state === 'active' && visible.current) void refresh(); });
    return () => subscription.remove();
  }, [active, refresh]);

  async function run(work: () => Promise<void>) {
    if (lock.current || chatMutation.current || !visible.current) return;
    lock.current = true;
    busyListener.current?.(true);
    generation.current++;
    setLoading(false);
    setBusy(true); setError(null); setMessage(null);
    const operationScope = currentScope.current;
    try { await work(); }
    catch (cause) { if (alive.current && currentScope.current === operationScope) report(cause); }
    finally {
      lock.current = false;
      if (alive.current) {
        busyListener.current?.(chatMutation.current);
        setBusy(false);
        if (refreshPending.current) { refreshPending.current = false; void refresh(); }
      }
    }
  }

  const chatSendingChanged = (sending: boolean) => {
    // The ref gates same-event section/sibling handlers before React commits.
    chatMutation.current = sending;
    if (!alive.current) return;
    busyListener.current?.(lock.current || sending);
    setChatBusy(sending);
    if (sending) {
      // A prior refresh may otherwise replace this chat while its POST runs.
      if (loading) refreshPending.current = true;
      generation.current++; setLoading(false);
    } else if (refreshPending.current) {
      refreshPending.current = false;
      void refresh();
    }
  };

  async function requestReservation() {
    if (!selected || !accountKey || !canReserve || chatMutation.current || !visible.current) return;
    if (pickupPolicy.kind === 'unavailable') throw new Error('取り置きの受付ルールを確認できません。最新状態に更新して、もう一度ご確認ください。');
    if (policyVersion && !policyAgreed) throw new Error('受取時刻30分後の自動キャンセルについて確認し、同意してください。');
    if (!customerName.trim()) throw new Error('お名前を入力してください。');
    const normalizedName = normalizePickupName(customerName);
    if (!normalizedName) throw new Error('お名前は80文字以内で入力してください。');
    if (!customerPhone.trim()) throw new Error('電話番号を入力してください。');
    const normalizedPhone = normalizePickupPhone(customerPhone);
    if (!normalizedPhone) throw new Error('電話番号を確認してください（例：090-1234-5678）。');
    const key = accountKey;
    const requested = await api.requestReservation({
      offerId: selected.id, expectedOfferVersion: selected.version,
      quantity: positiveWholeNumber(quantity, '数量', 99),
      desiredPickupAt: parsePickupDateTime(pickupDate, pickupTime), note: note.trim(),
      customerName: normalizedName, customerPhone: normalizedPhone,
      ...(policyVersion ? { acceptedPickupPolicyVersion: policyVersion } : {}),
    });
    if (!alive.current || currentScope.current !== scope) return;
    setPrivateRows((current) => ({ key, rows: mergeReservation(current.key === key ? current.rows : [], requested) }));
    clearSelection();
    setFocusedReservationId(null);
    setSection('reservations');
    reservationReturn.current = null;
    if (visible.current) scroll?.restore(0); else pendingTop.current = true;
    setMessage(pickupRequestResultMessage(requested));
  }

  const canRequest = capabilities?.schemaReady && capabilities.reservationsEnabled && capabilities.paymentMode === 'in_store'
    && pickupPolicy.kind !== 'unavailable';
  let quantityValue: number | null = null;
  try { quantityValue = positiveWholeNumber(quantity, '数量', 99); } catch { /* Keep invalid drafts editable. */ }
  const total = selected && quantityValue !== null ? selected.priceYen * quantityValue : null;
  const activeCount = rows.filter(row => ['requested', 'approved'].includes(row.status)).length;
  const focusedReservation = rows.find(row => row.id === focusedReservationId);
  const activeRows = rows.filter(row => row.id !== focusedReservationId && ['requested', 'approved'].includes(row.status));
  const pastRows = rows.filter(row => row.id !== focusedReservationId && !['requested', 'approved'].includes(row.status));
  const dates = pickupDateChoices();
  const rememberDraft = () => {
    if (!selected) return;
    drafts.current.delete(selected.id);
    drafts.current.set(selected.id, { quantity, pickupDate, pickupTime, note, customerName, customerPhone });
    // Bound the ephemeral drafts even if a large catalogue is browsed.
    while (drafts.current.size > 20) drafts.current.delete(drafts.current.keys().next().value!);
  };
  const showOffer = (offer: PickupOffer) => {
    const saved = drafts.current.get(offer.id);
    const fields = defaultPickupFields();
    selectedRef.current = offer; setSelected(offer); setQuantity(saved?.quantity ?? '1');
    setPickupDate(saved?.pickupDate ?? fields.date); setPickupTime(saved?.pickupTime ?? fields.time);
    setNote(saved?.note ?? ''); setCustomerName(saved?.customerName ?? ''); setCustomerPhone(saved?.customerPhone ?? '');
    // Returning to a form retains the draft, but requires a fresh acknowledgement.
    setAcceptedPolicyVersion(null); setError(null); setMessage(null);
  };
  const backToProducts = () => {
    if (lock.current || chatMutation.current || !visible.current) return;
    cancelNotificationNavigation(); rememberDraft(); selectedRef.current = null; setSelected(null); setAcceptedPolicyVersion(null); setError(null); setMessage(null);
    scroll?.restore(productListY.current);
  };
  const chooseOffer = (offer: PickupOffer) => {
    if (lock.current || chatMutation.current || !visible.current) return;
    if (!canReserve) { onRequireLogin?.(); return; }
    cancelNotificationNavigation();
    productListY.current = scroll?.capture() ?? 0;
    showOffer(offer); scroll?.restore(0);
  };
  const chooseSection = (next: typeof section) => {
    if (lock.current || chatMutation.current || !visible.current) return;
    cancelNotificationNavigation();
    if (next === section && selected) { backToProducts(); return; }
    if (next === section) return;
    if (section === 'products') {
      reservationReturn.current = { offerId: selected?.id ?? null, y: scroll?.capture() ?? 0 };
      rememberDraft();
    } else reservationReturn.current = null;
    selectedRef.current = null; setSelected(null); setAcceptedPolicyVersion(null); setOpenChatId(null); setFocusedReservationId(null);
    setError(null); setMessage(null); setSection(next); scroll?.restore(next === 'products' ? productListY.current : 0);
  };
  const goBack = () => {
    if (lock.current || chatMutation.current || !visible.current) return;
    cancelNotificationNavigation();
    if (selected) { backToProducts(); return; }
    if (focusedReservationId) {
      setOpenChatId(null); setFocusedReservationId(null); scroll?.restore(focusedListY.current); return;
    }
    if (section === 'reservations') {
      const previous = reservationReturn.current; reservationReturn.current = null;
      const offer = previous?.offerId ? offers.find(item => item.id === previous.offerId) : null;
      setOpenChatId(null); setSection('products'); setError(null); setMessage(null);
      if (offer) showOffer(offer); else { selectedRef.current = null; setSelected(null); }
      scroll?.restore(offer ? previous!.y : previous?.y ?? productListY.current);
      return;
    }
    onBack?.();
  };
  const hasBack = Boolean(selected || focusedReservationId || section === 'reservations' || onBack);
  const backLabel = selected ? '商品一覧に戻る' : focusedReservationId ? '申込状況の一覧に戻る' : '商品を選ぶ画面に戻る';
  const providedNavigation = useScreenBack({ active: active && hasBack, onBack: goBack, disabled: busy,
    label: backLabel, priority: selected ? 30 : focusedReservationId ? 25 : 20 });
  const reservationCard = (reservation: PickupReservation) => <Card key={reservation.id} testID={`pickup-reservation-${reservation.id}`} style={commerceStyles.smallCard}>
    <ReservationDetails reservation={reservation} />
    {accountKey && <ReservationChat api={api} accountKey={accountKey} reservationId={reservation.id}
      enabled={capabilities?.chatEnabled === true} active={active} disabled={busy} open={openChatId === reservation.id}
      isNavigationBlocked={() => lock.current || chatMutation.current || !visible.current} onSendingChange={chatSendingChanged}
      onToggle={() => { if (lock.current || chatMutation.current || !visible.current) return; cancelNotificationNavigation(); setOpenChatId(current => current === reservation.id ? null : reservation.id); }}
      refreshKey={refreshKey} onPermissionLost={report} />}
  </Card>;
  return <View style={commerceStyles.root}>
    {!providedNavigation && active && hasBack && <View style={{ alignSelf: 'flex-start' }}><BackButton onPress={goBack} disabled={busy} hint={backLabel} /></View>}
    <View style={commerceStyles.intro}>
      <Heading>メニューリスト</Heading>
      <Text style={styles.body}>お好きなお菓子を、来店前に。</Text>
      <Muted>商品を選んで申し込み、お店からの返答をお待ちください。</Muted>
      <Text style={commerceStyles.paymentNote}>お支払いは受取時に店頭で</Text>
    </View>
    <View style={commerceStyles.segments} accessibilityLabel="メニューと申込状況の切り替え">
      {([['products', '商品を選ぶ'], ['reservations', '申込状況']] as const).map(([value, label]) => <Pressable key={value}
        accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: section === value, disabled: busy }} aria-pressed={section === value} disabled={busy}
        style={[commerceStyles.segment, section === value && commerceStyles.segmentSelected]} onPress={() => chooseSection(value)}>
        <Text style={[commerceStyles.segmentText, section === value && commerceStyles.segmentTextSelected]}>{label}{value === 'reservations' && activeCount > 0 ? `（${activeCount}）` : ''}</Text>
      </Pressable>)}
    </View>
    <Button label="最新状態に更新" variant="ghost" style={commerceStyles.compactButton} loading={loading} disabled={busy} onPress={() => { void refresh(); }} />
    {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    {message && <View style={commerceStyles.total}><Text accessibilityRole="alert" style={commerceStyles.message}>{message}</Text></View>}
    {capabilities && !canRequest && <Card style={commerceStyles.smallCard}><Text style={styles.label}>取り置き受付は準備中です</Text><Muted>{capabilities.unavailableReason ?? '受付の準備が整うまでお待ちください。'}</Muted></Card>}
    {!canReserve && <Card style={commerceStyles.smallCard}><Text style={styles.label}>お申し込みには会員ログインが必要です</Text><Muted>商品はログイン前でもご覧いただけます。</Muted>{onRequireLogin && <Button label="会員ログインへ" variant="secondary" onPress={onRequireLogin} />}</Card>}
    {section === 'products' && (selected ? <Card style={commerceStyles.smallCard}>
      <View style={commerceStyles.stepHeader}><Text style={commerceStyles.stepLabel}>選んだ商品</Text><Heading>{selected.name}</Heading><Text style={commerceStyles.price}>1個 {yen(selected.priceYen)}（税込）</Text>{selected.description ? <Muted>{selected.description}</Muted> : null}</View>
      <View style={commerceStyles.formGroup}>
        <Text accessibilityRole="header" style={commerceStyles.sectionTitle}>1. 数量・受取日時</Text>
        <View style={commerceStyles.inner}>
          <Text style={styles.label}>数量</Text>
          <View style={commerceStyles.quantityRow}>
            <Button label="−" accessibilityLabel="数量を1個減らす" variant="secondary" style={commerceStyles.quantityButton} disabled={busy || quantityValue === null || quantityValue <= 1} onPress={() => { if (quantityValue !== null) setQuantity(String(quantityValue - 1)); }} />
            <TextInput accessibilityLabel="数量" value={quantity} onChangeText={setQuantity} keyboardType="number-pad" maxLength={2} editable={!busy} style={[styles.input, commerceStyles.quantityInput]} />
            <Button label="＋" accessibilityLabel="数量を1個増やす" variant="secondary" style={commerceStyles.quantityButton} disabled={busy || quantityValue === null || quantityValue >= 99} onPress={() => { if (quantityValue !== null) setQuantity(String(quantityValue + 1)); }} />
          </View>
        </View>
        <View style={commerceStyles.dateChoices}>
          {dates.map(date => <Pressable key={date.value} accessibilityRole="button" accessibilityLabel={`受取希望日を${date.label}にする`} accessibilityState={{ selected: pickupDate === date.value, disabled: busy }} aria-pressed={pickupDate === date.value} disabled={busy}
            style={[commerceStyles.dateChoice, pickupDate === date.value && commerceStyles.dateChoiceSelected]} onPress={() => setPickupDate(date.value)}>
            <Text style={commerceStyles.dateChoiceText}>{date.label}</Text><Text style={commerceStyles.dateChoiceDetail}>{date.detail}</Text>
          </Pressable>)}
        </View>
        <CommerceField label="受取希望日（YYYY-MM-DD）" displayLabel="受取希望日" hint="日付は候補から選ぶか、年-月-日の順に直接入力できます。" value={pickupDate} onChange={setPickupDate} placeholder={dates[1].value} maxLength={10} editable={!busy} />
        <CommerceField label="受取希望時刻（HH:mm・日本時間）" displayLabel="受取希望時刻" hint="24時間表示で入力してください（例：15:00）。" value={pickupTime} onChange={setPickupTime} placeholder="15:00" maxLength={5} editable={!busy} />
      </View>
      <View style={commerceStyles.formGroup}>
        <Text accessibilityRole="header" style={commerceStyles.sectionTitle}>2. ご連絡先</Text>
        <CommerceField label="お名前（必須）" value={customerName} onChange={setCustomerName} maxLength={80} editable={!busy} placeholder="お受け取りになる方のお名前" />
        <CommerceField label="電話番号（必須）" value={customerPhone} onChange={setCustomerPhone} keyboardType="phone-pad" placeholder="090-1234-5678" maxLength={64} editable={!busy} />
        <Muted style={commerceStyles.hint}>ご入力の連絡先は、取り置きの確認とご連絡のためにお店が使用します。</Muted>
        <CommerceField label="お店への連絡（任意）" value={note} onChange={setNote} maxLength={500} multiline editable={!busy} placeholder="ご相談があればご記入ください" />
      </View>
      <View style={commerceStyles.formGroup}>
        <Text accessibilityRole="header" style={commerceStyles.sectionTitle}>3. 内容を確認して申し込む</Text>
        <View style={commerceStyles.total}>
          <View style={commerceStyles.totalRow}><Text style={styles.label}>お支払い予定額</Text><Text style={commerceStyles.price}>{total === null ? '数量をご確認ください' : yen(total)}</Text></View>
          <Muted>税込・商品を受け取る際に店頭でお支払い</Muted>
        </View>
        <View style={commerceStyles.notice}><Text style={styles.label}>お店の承認後に確定します</Text><Muted>申し込んだ時点では確定していません。「申込状況」でお店からの返答をご確認ください。</Muted></View>
        {policyVersion && <View style={commerceStyles.policyNotice}>
          <View style={commerceStyles.noticeHeading}><PickupIllustration kind="package" size={36} /><Text style={[commerceStyles.sectionTitle, { flex: 1 }]}>お受け取りのお願い</Text></View>
          <View style={commerceStyles.policyStep}><Text style={commerceStyles.policyStepTime}>受取30分前</Text><Muted>確定した取り置きは、通知をオンにしている場合にお知らせします。</Muted></View>
          <View style={commerceStyles.policyStep}><Text style={commerceStyles.policyStepTime}>受取時刻を過ぎたら</Text><Muted>お受け取り前の確定した取り置きについて、通知でお知らせします。</Muted></View>
          <View style={commerceStyles.policyStep}><Text style={commerceStyles.policyStepTime}>受取時刻の30分後</Text><Text style={styles.body}>お店が停止しない限り、自動キャンセルされます。お店の承認前の依頼にも適用されます。</Text></View>
          <Muted>遅れる場合は、早めにチャットやお電話でお店へご連絡ください。メッセージを送るだけでは自動キャンセルは止まりません。お店からの返答をご確認ください。</Muted>
          <Pressable accessibilityRole="checkbox" accessibilityLabel="受取時刻30分後の自動キャンセルについて確認し、同意する"
            accessibilityState={{ checked: policyAgreed, disabled: busy }} aria-checked={policyAgreed} disabled={busy}
            style={commerceStyles.policyConsent} onPress={() => setAcceptedPolicyVersion(policyAgreed ? null : policyVersion)}>
            <View style={[commerceStyles.policyCheck, policyAgreed && commerceStyles.policyCheckSelected]}><Text style={commerceStyles.policyCheckmark}>{policyAgreed ? '✓' : ''}</Text></View>
            <Text style={commerceStyles.policyConsentText}>受取時刻30分後の自動キャンセルについて確認し、同意します</Text>
          </Pressable>
        </View>}
        {pickupPolicy.kind === 'unavailable' && <Muted>取り置きの受付ルールを確認できません。「最新状態に更新」から、もう一度ご確認ください。</Muted>}
        <Button label="この内容で取り置きを依頼" disabled={busy || !canRequest || !canReserve || Boolean(policyVersion && !policyAgreed)} loading={busy} onPress={() => { void run(requestReservation); }} />
        <Button label="商品一覧に戻る" variant="ghost" disabled={busy} onPress={backToProducts} />
      </View>
    </Card> : <>
      <View style={commerceStyles.intro}><Text accessibilityRole="header" style={commerceStyles.sectionTitle}>お菓子の一覧</Text><Muted>商品を選ぶと、数量と受取希望日時を入力できます。</Muted></View>
      {offers.length ? offers.map((offer) => <Card key={offer.id} style={commerceStyles.smallCard}>
        <Text accessibilityRole="header" style={commerceStyles.productTitle}>{offer.name}</Text>
        {offer.description ? <Text style={styles.body}>{offer.description}</Text> : null}
        <Text style={commerceStyles.price}>{yen(offer.priceYen)}<Text style={styles.muted}> / 個（税込）</Text></Text>
        <Button label={`${offer.name}を選ぶ`} disabled={busy || !canRequest} onPress={() => chooseOffer(offer)} />
      </Card>) : !loading && !error && <Card style={commerceStyles.smallCard}><Text style={styles.label}>現在、取り置きできる商品はありません。</Text><Muted>商品が追加されるまでお待ちください。</Muted></Card>}
      {loading && !offers.length && <Muted>商品を読み込んでいます。</Muted>}
    </>)}
    {section === 'reservations' && canReserve && <><Heading>あなたの取り置き</Heading>
      {!rows.length && !loading && !error && <Card style={commerceStyles.smallCard}><Text style={styles.label}>現在、取り置きの依頼はありません。</Text><Muted>商品を選んで申し込むと、この画面で受付状況を確認できます。</Muted><Button label="取り置きできる商品を見る" variant="secondary" onPress={() => chooseSection('products')} /></Card>}
      {rows.length > 0 && capabilities && capabilities.chatEnabled !== true && <Muted>取り置きのチャットは準備中です。</Muted>}
      {focusedReservation && <><Text style={commerceStyles.sectionTitle}>通知のお取り置き</Text>{reservationCard(focusedReservation)}</>}
      {activeRows.length > 0 && <><Text style={commerceStyles.sectionTitle}>受付中・お受け取り前</Text>{activeRows.map(reservationCard)}</>}
      {pastRows.length > 0 && <><Text style={commerceStyles.sectionTitle}>過去のお取り置き</Text>{pastRows.map(reservationCard)}</>}
    </>}
  </View>;
}
