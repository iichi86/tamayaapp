import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Text, View } from 'react-native';
import type { CommerceApi, CommerceCapabilities, PickupOffer, PickupReservation } from '../../shared/commerce';
import { normalizePickupName, normalizePickupPhone } from '../../shared/pickupContact';
import { Button, Card, Heading, Muted, styles } from '../ui';
import { CommerceField, ReservationDetails, commerceStyles } from './CommerceUi';
import { defaultPickupFields, isCommerceAccessError, mergeReservation, parsePickupDateTime, positiveWholeNumber, yen } from './commercePresentation';
import { ReservationChat } from './ReservationChat';

export interface CommerceCustomerScreenProps {
  api: CommerceApi;
  /** Current Firebase UID, or null. Used only for state isolation, never as a server identity claim. */
  accountKey: string | null;
  canReserve: boolean;
  onRequireLogin?: () => void;
  onBack?: () => void;
  /** Increment when a relevant push arrives while this screen is already open. */
  refreshKey?: number;
  requestedChatReservationId?: string | null;
  onRequestedChatHandled?: () => void;
}

/** Content component: its parent supplies the screen/sheet and scrolling. */
export function CommerceCustomerScreen(props: CommerceCustomerScreenProps) {
  return <CommerceCustomerSession key={`${props.accountKey ?? 'public'}:${props.canReserve ? 'member' : 'visitor'}`} {...props} />;
}

function CommerceCustomerSession({ api, accountKey, canReserve, onRequireLogin, onBack, refreshKey = 0, requestedChatReservationId = null, onRequestedChatHandled }: CommerceCustomerScreenProps) {
  const [capabilities, setCapabilities] = useState<CommerceCapabilities | null>(null);
  const [offers, setOffers] = useState<PickupOffer[]>([]);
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
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [openChatId, setOpenChatId] = useState<string | null>(null);
  const requestedChat = useRef({ id: requestedChatReservationId, handled: onRequestedChatHandled });
  requestedChat.current = { id: requestedChatReservationId, handled: onRequestedChatHandled };
  const alive = useRef(true);
  const generation = useRef(0);
  const lock = useRef(false);
  const refreshPending = useRef(false);
  const currentScope = useRef('');
  const scope = `${accountKey ?? 'public'}:${canReserve ? 'member' : 'visitor'}`;
  currentScope.current = scope;
  const rows = canReserve && accountKey && privateRows.key === accountKey ? privateRows.rows : [];

  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; }; }, []);

  const clearSelection = useCallback(() => {
    setSelected(null); setCustomerName(''); setCustomerPhone(''); setNote(''); setQuantity('1');
  }, []);

  const report = useCallback((cause: unknown) => {
    if (!alive.current) return;
    setError(cause instanceof Error ? cause.message : '取り置きの情報を確認できませんでした。もう一度更新してください。');
    if (isCommerceAccessError(cause)) {
      setPrivateRows({ key: null, rows: [] });
      setOpenChatId(null);
      clearSelection();
    }
  }, [clearSelection]);

  const refresh = useCallback(async () => {
    if (lock.current) { refreshPending.current = true; return; }
    const version = ++generation.current;
    const scopeAtStart = scope;
    const requestedAtStart = requestedChat.current.id;
    const isCurrent = () => alive.current && generation.current === version && currentScope.current === scopeAtStart;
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
          else if (latest.version !== previous.version) { setSelected(latest); setMessage('商品情報を更新しました。価格と内容をご確認ください。'); }
        }
      })];
      if (canReserve && accountKey) reads.push(api.listMyReservations().then((value) => {
        if (!isCurrent()) return;
        setPrivateRows({ key: accountKey, rows: value });
        setOpenChatId(current => current && value.some(row => row.id === current) ? current : null);
        if (requestedAtStart && requestedChat.current.id === requestedAtStart) {
          setOpenChatId(cap.chatEnabled === true && value.some(row => row.id === requestedAtStart) ? requestedAtStart : null);
          requestedChat.current.handled?.();
        }
      }));
      const outcomes = await Promise.allSettled(reads);
      if (!isCurrent()) return;
      const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
      if (failed) report(failed.reason);
    } catch (cause) { if (isCurrent()) report(cause); }
    finally { if (isCurrent()) setLoading(false); }
  }, [api, accountKey, canReserve, scope, report, clearSelection]);

  const previousRefresh = useRef<{ run: typeof refresh; key: number; target: string | null } | null>(null);
  useEffect(() => {
    const previous = previousRefresh.current;
    previousRefresh.current = { run: refresh, key: refreshKey, target: requestedChatReservationId };
    // Consuming a notification target must not perform another read or reopen a closed thread.
    if (!previous || previous.run !== refresh || previous.key !== refreshKey
      || (requestedChatReservationId && previous.target !== requestedChatReservationId)) void refresh();
  }, [refresh, refreshKey, requestedChatReservationId]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => { if (state === 'active' && !lock.current) void refresh(); });
    return () => subscription.remove();
  }, [refresh]);

  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    generation.current++;
    setLoading(false);
    setBusy(true); setError(null); setMessage(null);
    const operationScope = currentScope.current;
    try { await work(); }
    catch (cause) { if (alive.current && currentScope.current === operationScope) report(cause); }
    finally {
      lock.current = false;
      if (alive.current) {
        setBusy(false);
        if (refreshPending.current) { refreshPending.current = false; void refresh(); }
      }
    }
  }

  async function requestReservation() {
    if (!selected || !accountKey || !canReserve) return;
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
    });
    if (!alive.current || currentScope.current !== scope) return;
    setPrivateRows((current) => ({ key, rows: mergeReservation(current.key === key ? current.rows : [], requested) }));
    clearSelection();
    setMessage('お店へ取り置きを依頼しました。お店の承認後に確定します。お支払いは受取時に店頭でお願いします。');
  }

  const canRequest = capabilities?.schemaReady && capabilities.reservationsEnabled && capabilities.paymentMode === 'in_store';
  return <View style={commerceStyles.root}>
    <Heading>お取り置き</Heading>
    <Muted>商品・受取希望日時・お名前・電話番号を入力して依頼します。お店が承認すると取り置きが確定します。お支払いは受取時に店頭でお願いします。</Muted>
    {onBack && <Button label="戻る" variant="ghost" onPress={onBack} disabled={busy} />}
    <Button label="最新状態に更新" variant="secondary" loading={loading} disabled={busy} onPress={() => { void refresh(); }} />
    {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    {message && <Text accessibilityRole="alert" style={commerceStyles.message}>{message}</Text>}
    {capabilities && !canRequest && <Card style={commerceStyles.smallCard}><Text style={styles.label}>取り置き受付は準備中です</Text><Muted>{capabilities.unavailableReason ?? '受付の準備が整うまでお待ちください。'}</Muted></Card>}
    {selected ? <Card style={commerceStyles.smallCard}>
      <Heading>{selected.name}</Heading>
      <Text style={commerceStyles.price}>1個 {yen(selected.priceYen)}（税込）</Text>
      {selected.description ? <Muted>{selected.description}</Muted> : null}
      <CommerceField label="お名前（必須）" value={customerName} onChange={setCustomerName} maxLength={80} editable={!busy} />
      <CommerceField label="電話番号（必須）" value={customerPhone} onChange={setCustomerPhone} keyboardType="phone-pad" placeholder="090-1234-5678" maxLength={64} editable={!busy} />
      <CommerceField label="数量" value={quantity} onChange={setQuantity} keyboardType="number-pad" maxLength={2} editable={!busy} />
      <CommerceField label="受取希望日（YYYY-MM-DD）" value={pickupDate} onChange={setPickupDate} placeholder="YYYY-MM-DD" maxLength={10} editable={!busy} />
      <CommerceField label="受取希望時刻（HH:mm・日本時間）" value={pickupTime} onChange={setPickupTime} placeholder="15:00" maxLength={5} editable={!busy} />
      <CommerceField label="お店への連絡（任意）" value={note} onChange={setNote} maxLength={500} multiline editable={!busy} />
      <Muted>お名前・電話番号は、取り置きの確認とご連絡のためにお店が使用します。この依頼だけでは取り置きは確定しません。</Muted>
      <Button label="この内容で取り置きを依頼" disabled={busy || !canRequest || !canReserve} loading={busy} onPress={() => { void run(requestReservation); }} />
      <Button label="商品一覧に戻る" variant="ghost" disabled={busy} onPress={clearSelection} />
    </Card> : <>
      <Heading>取り置きできる商品</Heading>
      {offers.length ? offers.map((offer) => <Card key={offer.id} style={commerceStyles.smallCard}>
        <Text style={commerceStyles.productTitle}>{offer.name}</Text>
        {offer.description ? <Muted>{offer.description}</Muted> : null}
        <Text style={commerceStyles.price}>{yen(offer.priceYen)}（税込）</Text>
        <Button label={`${offer.name}を選ぶ`} disabled={busy || !canRequest} onPress={() => {
          if (!canReserve) { onRequireLogin?.(); return; }
          const fields = defaultPickupFields(); setPickupDate(fields.date); setPickupTime(fields.time); setSelected(offer); setQuantity('1'); setNote(''); setCustomerName(''); setCustomerPhone(''); setError(null); setMessage(null);
        }} />
      </Card>) : !loading && !error && <Muted>現在、取り置きできる商品はありません。</Muted>}
    </>}
    {!canReserve && <Card style={commerceStyles.smallCard}><Muted>取り置きの依頼と履歴の確認には、会員登録・ログインが必要です。</Muted>{onRequireLogin && <Button label="会員ログインへ" variant="secondary" onPress={onRequireLogin} />}</Card>}
    {canReserve && <><Heading>あなたの取り置き</Heading>
      {!rows.length && !loading && !error && <Muted>現在、取り置きの依頼はありません。</Muted>}
      {rows.length > 0 && capabilities && capabilities.chatEnabled !== true && <Muted>取り置きのチャットは準備中です。</Muted>}
      {rows.map((reservation) => <Card key={reservation.id} style={commerceStyles.smallCard}>
        <ReservationDetails reservation={reservation} />
        {accountKey && <ReservationChat api={api} accountKey={accountKey} reservationId={reservation.id}
          enabled={capabilities?.chatEnabled === true} open={openChatId === reservation.id}
          onToggle={() => setOpenChatId(current => current === reservation.id ? null : reservation.id)}
          refreshKey={refreshKey} onPermissionLost={report} />}
      </Card>)}
    </>}
  </View>;
}
