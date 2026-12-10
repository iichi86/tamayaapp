import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import type { CommerceApi, CommerceCapabilities, PickupOffer, PickupReservation, SavePickupOffer, TimeSaleInput } from '../../shared/commerce';
import { Button, Card, Heading, Muted, Tag, styles, theme } from '../ui';
import { CommerceField, ReservationDetails, commerceStyles } from './CommerceUi';
import { isCommerceAccessError, mergeReservation, positiveWholeNumber, yen } from './commercePresentation';
import { ReservationChat } from './ReservationChat';
import { StaffManagementContents } from './StaffManagementContents';

export type CommerceStaffSection = 'contents' | 'requests' | 'products' | 'sale';

export interface CommerceStaffPanelProps {
  api: CommerceApi;
  accountKey: string;
  initiallyOpen?: boolean;
  initialSection?: CommerceStaffSection;
  onBackToContents?: () => void;
  onChanged?: () => void | Promise<void>;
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
function StaffCommerceSession({ api, accountKey, initiallyOpen = false, initialSection = 'contents', onBackToContents, onChanged, refreshKey = 0, onPermissionLost, requestedChatReservationId = null, onRequestedChatHandled, requestedReservationId = null, onRequestedReservationHandled }: CommerceStaffPanelProps) {
  const requestedId = requestedReservationId ?? requestedChatReservationId;
  const [open, setOpen] = useState(initiallyOpen);
  const [section, setSection] = useState<CommerceStaffSection>(initialSection);
  const [filter, setFilter] = useState<'all' | 'requested' | 'approved' | 'history'>('all');
  const [capabilities, setCapabilities] = useState<CommerceCapabilities | null>(null);
  const [offers, setOffers] = useState<PickupOffer[]>([]);
  const [reservations, setReservations] = useState<PickupReservation[]>([]);
  const [editing, setEditing] = useState<PickupOffer | 'new' | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [price, setPrice] = useState('');
  const [published, setPublished] = useState(false);
  const [saleTitle, setSaleTitle] = useState('タイムセールのお知らせ');
  const [saleBody, setSaleBody] = useState('');
  const [salePreview, setSalePreview] = useState<TimeSaleInput | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [openChatId, setOpenChatId] = useState<string | null>(null);
  const [focusedReservationId, setFocusedReservationId] = useState<string | null>(null);
  const requestedChat = useRef({ id: requestedId, openChat: Boolean(requestedChatReservationId), handled: onRequestedReservationHandled ?? onRequestedChatHandled });
  requestedChat.current = { id: requestedId, openChat: Boolean(requestedChatReservationId), handled: onRequestedReservationHandled ?? onRequestedChatHandled };
  const alive = useRef(true);
  const generation = useRef(0);
  const lock = useRef(false);
  const refreshPending = useRef(false);
  const permissionCallback = useRef(onPermissionLost);
  permissionCallback.current = onPermissionLost;

  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; }; }, []);

  const report = useCallback((cause: unknown) => {
    if (!alive.current) return;
    setError(cause instanceof Error ? cause.message : '店舗の取り置き情報を確認できませんでした。もう一度更新してください。');
    if (isCommerceAccessError(cause)) {
      generation.current++;
      setLoading(false);
      setBlocked(true); setOffers([]); setReservations([]); setEditing(null); setSalePreview(null);
      setOpenChatId(null);
      setFocusedReservationId(null);
      permissionCallback.current?.(cause);
    }
  }, []);

  const refresh = useCallback(async () => {
    if (lock.current) { refreshPending.current = true; return; }
    const version = ++generation.current;
    const requestedAtStart = requestedChat.current.id;
    const isCurrent = () => alive.current && generation.current === version;
    setLoading(true); setError(null);
    try {
      const cap = await api.getCapabilities();
      if (!isCurrent()) return;
      setCapabilities(cap);
      if (cap.chatEnabled !== true) setOpenChatId(null);
      if (!cap.schemaReady) { setOffers([]); setReservations([]); setOpenChatId(null); return; }
      const [products, rows] = await Promise.all([api.listStaffOffers(), api.listStaffReservations()]);
      if (!isCurrent()) return;
      setOffers(products); setReservations(rows); setBlocked(false);
      setOpenChatId(current => current && rows.some(row => row.id === current) ? current : null);
      setFocusedReservationId(current => current && rows.some(row => row.id === current) ? current : null);
      if (requestedAtStart && requestedChat.current.id === requestedAtStart) {
        setSection('requests'); setFilter('all');
        setFocusedReservationId(rows.some(row => row.id === requestedAtStart) ? requestedAtStart : null);
        setOpenChatId(requestedChat.current.openChat && cap.chatEnabled === true && rows.some(row => row.id === requestedAtStart) ? requestedAtStart : null);
        requestedChat.current.handled?.();
      }
    } catch (cause) { if (isCurrent()) report(cause); }
    finally { if (isCurrent()) setLoading(false); }
  }, [api, report]);

  useEffect(() => {
    if (requestedId) { setOpen(true); setSection('requests'); setFilter('all'); }
  }, [requestedId]);
  const previousRefresh = useRef<{ run: typeof refresh; key: number; target: string | null; open: boolean } | null>(null);
  useEffect(() => {
    const previous = previousRefresh.current;
    previousRefresh.current = { run: refresh, key: refreshKey, target: requestedId, open };
    if (open && (!previous || !previous.open || previous.run !== refresh || previous.key !== refreshKey
      || (requestedId && previous.target !== requestedId))) void refresh();
  }, [open, refresh, refreshKey, requestedId]);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => { if (state === 'active' && open && !lock.current) void refresh(); });
    return () => subscription.remove();
  }, [open, refresh]);

  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; generation.current++;
    setBusy(true); setLoading(false); setError(null); setMessage(null);
    try { await work(); }
    catch (cause) { report(cause); }
    finally {
      lock.current = false;
      if (alive.current) {
        setBusy(false);
        if (refreshPending.current) { refreshPending.current = false; void refresh(); }
      }
    }
  }

  function edit(offer: PickupOffer | 'new') {
    setEditing(offer);
    setName(offer === 'new' ? '' : offer.name);
    setDescription(offer === 'new' ? '' : offer.description);
    setPrice(offer === 'new' ? '' : String(offer.priceYen));
    setPublished(offer === 'new' ? false : offer.published);
    setError(null); setMessage(null);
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
    setEditing(null);
    setMessage(saved.published ? capabilities?.reservationsEnabled ? '商品を保存し、お客様に公開しました。' : '商品を公開設定で保存しました。取り置き受付は準備中です。' : '商品を下書きとして保存しました。');
  }

  async function decide(reservation: PickupReservation, decision: 'approve' | 'reject') {
    const updated = await api.decideReservation(reservation.id, { decision, expectedVersion: reservation.version });
    if (!alive.current) return;
    setReservations((current) => mergeReservation(current, updated));
    setMessage(decision === 'approve' ? '取り置きを承認し、確定しました。お支払いは受取時に店頭でお願いします。' : '取り置きの依頼をお断りしました。');
  }

  async function collect(reservation: PickupReservation) {
    const updated = await api.collectReservation(reservation.id, reservation.version);
    if (!alive.current) return;
    setReservations((current) => mergeReservation(current, updated));
    setMessage('お受け取り済みにしました。');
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
  const priority = (row: PickupReservation) => row.status === 'requested' ? 0 : row.status === 'approved' ? 1 : 3;
  const ordered = [...reservations].sort((a, b) => priority(a) - priority(b) || a.desiredPickupAt.localeCompare(b.desiredPickupAt));
  const filtered = ordered.filter(row => filter === 'all' || (filter === 'history'
    ? !['requested', 'approved'].includes(row.status) : row.status === filter));
  const focused = filtered.find(row => row.id === focusedReservationId);
  const visible = focused ? [focused, ...filtered.filter(row => row.id !== focused.id)] : filtered;
  const filters = [
    { key: 'all', label: 'すべて', count: reservations.length },
    { key: 'requested', label: '確認待ち', count: reservations.filter(row => row.status === 'requested').length },
    { key: 'approved', label: '確定済み', count: reservations.filter(row => row.status === 'approved').length },
    { key: 'history', label: '終了した依頼', count: reservations.filter(row => !['requested', 'approved'].includes(row.status)).length },
  ] as const;
  const sectionTitle = section === 'products' ? 'メニューリスト' : section === 'requests' ? 'お客様からの取り置き依頼' : 'タイムセール配信';
  const returnToContents = () => {
    if (busy) return;
    setSection('contents'); setFocusedReservationId(null); setOpenChatId(null); setEditing(null); setSalePreview(null);
    setError(null); setMessage(null);
    onBackToContents?.();
  };

  return <Card style={commerceStyles.smallCard}>
    {!open && <><Heading>メニューと取り置きの管理</Heading><Muted>お菓子の追加・編集と、お客様へのお返事は別の画面で行えます。</Muted></>}
    {!initiallyOpen && <Button label={open ? '管理を閉じる' : '管理を開く'} variant="secondary" disabled={busy} onPress={() => {
      if (open) { generation.current++; setLoading(false); setOpenChatId(null); setFocusedReservationId(null); }
      setOpen((value) => !value);
    }} />}
    {open && <View style={commerceStyles.root}>
      {section !== 'contents' && <View style={s.workspaceHeader}>
        <Button label="目次へ戻る" variant="ghost" disabled={busy} onPress={returnToContents} />
        <Text style={s.breadcrumb}>店舗の管理 ／ {sectionTitle}</Text>
      </View>}
      <Button label="取り置き管理を更新" variant="ghost" loading={loading} disabled={busy} onPress={() => { void refresh(); }} />
      {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
      {message && <Text accessibilityRole="alert" style={commerceStyles.message}>{message}</Text>}
      {capabilities && !capabilities.schemaReady && <Muted>{capabilities.unavailableReason ?? '取り置き管理は準備中です。'}</Muted>}
      {capabilities?.schemaReady && !blocked && <>
        {!capabilities.reservationsEnabled && <Muted>{capabilities.unavailableReason ?? 'お客様からの取り置き受付は準備中です。'}</Muted>}
        {section === 'contents' && <StaffManagementContents disabled={busy} entries={[
          { key: 'products', title: 'メニューリスト', description: 'お菓子の追加・編集、価格や公開状況の変更', badge: `公開中 ${offers.filter(offer => offer.published).length}品` },
          { key: 'requests', title: 'お客様からの取り置き依頼', description: 'お申し込み内容の確認・受付可否のお返事・チャット', badge: `確認待ち ${reservations.filter(row => row.status === 'requested').length}件` },
          { key: 'sale', title: 'タイムセール配信', description: '通知を希望するお客様へのお知らせ' },
        ] as const} onSelect={next => { setSection(next); setError(null); setMessage(null); }} />}
        {section === 'requests' && <View style={commerceStyles.inner}>
        <Heading>お客様からの取り置き依頼</Heading>
        <Muted>内容を確認して、受付の可否をお返事してください。お客様への通知でも結果が伝わります。</Muted>
        <View style={s.filters}>
          {filters.map(item => <Pressable key={item.key} accessibilityRole="button"
            aria-pressed={filter === item.key}
            accessibilityLabel={`${item.label} ${item.count}件`} accessibilityState={{ selected: filter === item.key, disabled: busy }}
            disabled={busy} onPress={() => { setFilter(item.key); setFocusedReservationId(null); }} style={[s.filter, filter === item.key && s.filterSelected]}>
            <Text style={[s.filterLabel, filter === item.key && s.sectionLabelSelected]}>{item.label} {item.count}</Text>
          </Pressable>)}
        </View>
        {!visible.length && <View style={commerceStyles.inset}><Muted>{ordered.length ? 'この条件に当てはまる依頼はありません。' : '現在、取り置きの依頼はありません。'}</Muted></View>}
        {ordered.length > 0 && capabilities.chatEnabled !== true && <Muted>取り置きのチャットは準備中です。</Muted>}
        {visible.map((reservation) => <View key={reservation.id} testID={`staff-reservation-${reservation.id}`} style={commerceStyles.inset}>
          {reservation.id === focusedReservationId && <Text style={styles.label}>通知のお取り置き</Text>}
          <ReservationDetails reservation={reservation} staff />
          <ReservationChat api={api} accountKey={accountKey} reservationId={reservation.id} staffView
            enabled={capabilities.chatEnabled === true} open={openChatId === reservation.id}
            onToggle={() => setOpenChatId(current => current === reservation.id ? null : reservation.id)}
            refreshKey={refreshKey} onPermissionLost={report} />
          {reservation.status === 'requested' && <>
            <Button label="取り置きを承認する" disabled={!canDecide} onPress={() => { void run(() => decide(reservation, 'approve')); }} />
            <Button label="今回はお断りする" variant="secondary" disabled={!canDecide} onPress={() => { void run(() => decide(reservation, 'reject')); }} />
          </>}
          {reservation.status === 'approved' && capabilities.paymentMode === 'in_store' && <Button label="お渡し完了にする" disabled={busy} onPress={() => { void run(() => collect(reservation)); }} />}
        </View>)}
        </View>}

        {section === 'products' && <View style={commerceStyles.inner}>
        <Heading>メニューリスト</Heading>
        <Muted>お菓子の名前・説明・税込単価を登録します。ここでは商品の掲載内容だけを編集します。</Muted>
        <Button label="お菓子を追加する" variant="secondary" disabled={!canEdit} onPress={() => edit('new')} />
        {editing && <View style={commerceStyles.inset}>
          <CommerceField label="商品名" value={name} onChange={setName} maxLength={80} editable={!busy} />
          <CommerceField label="商品の説明" value={description} onChange={setDescription} maxLength={1000} multiline editable={!busy} />
          <CommerceField label="税込単価（円）" value={price} onChange={setPrice} keyboardType="number-pad" maxLength={9} placeholder="300" editable={!busy} />
          <Button label={published ? 'お客様に公開：オン' : 'お客様に公開：オフ'} variant="secondary" disabled={busy} onPress={() => setPublished((value) => !value)} />
          <Button label="商品を保存する" disabled={busy || !name.trim() || !price.trim()} loading={busy} onPress={() => { void run(() => save()); }} />
          <Button label="編集を閉じる" variant="ghost" disabled={busy} onPress={() => setEditing(null)} />
        </View>}
        {offers.map((offer) => <View key={offer.id} style={commerceStyles.inset}>
          <Tag tone={offer.published ? 'green' : 'muted'}>{offer.published ? '公開中' : '下書き・非公開'}</Tag>
          <Text style={commerceStyles.productTitle}>{offer.name}</Text>
          {offer.description ? <Muted>{offer.description}</Muted> : null}
          <Text style={styles.body}>{yen(offer.priceYen)}（税込）</Text>
          <Button label={`${offer.name}を編集`} variant="secondary" disabled={!canEdit} onPress={() => edit(offer)} />
          <Button label={offer.published ? `${offer.name}を非公開にする` : `${offer.name}を公開する`} variant="ghost" disabled={!canEdit}
            onPress={() => { void run(() => save({ id: offer.id, expectedVersion: offer.version, name: offer.name, description: offer.description, priceYen: offer.priceYen, published: !offer.published })); }} />
        </View>)}
        </View>}

        {section === 'sale' && <View style={commerceStyles.inner}>
        <Heading>タイムセールのお知らせ</Heading>
        <Muted>通知を希望しているお客様へ配信します。送信後も、端末の状態によって通知が表示されない場合があります。</Muted>
        {!capabilities.pushEnabled && <Muted>プッシュ通知の接続準備が完了すると配信できます。</Muted>}
        {salePreview ? <View style={commerceStyles.inset}>
          <Text style={styles.label}>配信内容の確認</Text>
          <Text style={commerceStyles.productTitle}>{salePreview.title}</Text><Text style={styles.body}>{salePreview.body}</Text>
          <Button label="この内容で配信する" disabled={busy || !capabilities.pushEnabled} loading={busy} onPress={() => { void run(announce); }} />
          <Button label="内容を修正する" variant="ghost" disabled={busy} onPress={() => setSalePreview(null)} />
        </View> : <View style={commerceStyles.inner}>
          <CommerceField label="タイムセールのタイトル" value={saleTitle} onChange={setSaleTitle} maxLength={80} editable={!busy && capabilities.pushEnabled} />
          <CommerceField label="タイムセールの案内文" value={saleBody} onChange={setSaleBody} maxLength={1000} multiline editable={!busy && capabilities.pushEnabled} />
          <Button label="タイムセールの実施案内を確認" disabled={busy || !capabilities.pushEnabled || !saleTitle.trim() || !saleBody.trim()}
            onPress={() => setSalePreview({ title: saleTitle.trim(), body: saleBody.trim() })} />
        </View>}
        </View>}
      </>}
    </View>}
  </Card>;
}

const s = StyleSheet.create({
  workspaceHeader: { gap: 9 },
  breadcrumb: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 22, color: theme.muted },
  sectionLabelSelected: { color: theme.green, fontWeight: '700' },
  filters: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  filter: { minHeight: 44, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 22, borderWidth: 1, borderColor: theme.line, alignItems: 'center', justifyContent: 'center' },
  filterSelected: { backgroundColor: theme.pale, borderColor: theme.green },
  filterLabel: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 20, color: theme.muted, fontWeight: '600' },
});
