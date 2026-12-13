import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Keyboard, StyleSheet, Text, View } from 'react-native';
import type { CommerceApi } from '../../shared/commerce';
import { Button, Muted, styles, theme } from '../ui';
import { CommerceField } from './CommerceUi';
import { isCommerceAccessError, pickupDateTime } from './commercePresentation';
import { applyReservationChatPage, chatSenderLabel, emptyReservationChat, mergeReservationMessages } from './reservationChatPresentation';
import { useScreenBack, useScreenScroll } from './ScreenNavigation';

export interface ReservationChatProps {
  api: CommerceApi;
  accountKey: string;
  reservationId: string;
  staffView?: boolean;
  enabled: boolean;
  active?: boolean;
  disabled?: boolean;
  /** Synchronous parent guard shared by sibling chats and route controls. */
  isNavigationBlocked?: () => boolean;
  /** Called in the same event as acquiring/releasing the send lock. */
  onSendingChange?: (sending: boolean) => void;
  /** The fixed screen-level Back returns to the current tab/workspace root. */
  onBackToRoot?: () => void;
  open: boolean;
  onToggle(): void;
  refreshKey?: number;
  onPermissionLost?: (cause: unknown) => void;
}

/** Closing removes private message state; account/reservation changes isolate locks too. */
export function ReservationChat(props: ReservationChatProps) {
  if (!props.enabled) return null;
  return <ReservationChatScope key={`${props.accountKey}:${props.reservationId}:${props.staffView ? 'staff' : 'customer'}`} {...props} />;
}

function ReservationChatScope({ open, onToggle, active = true, disabled = false, isNavigationBlocked, onSendingChange, onBackToRoot, ...props }: ReservationChatProps) {
  const mutation = useRef(false);
  const [sending, setSending] = useState(false);
  const scroll = useScreenScroll();
  const returnY = useRef(0);
  const wasOpen = useRef(false);
  const openRef = useRef(open); openRef.current = open;
  useEffect(() => {
    if (open && !wasOpen.current) returnY.current = scroll?.capture() ?? 0;
    wasOpen.current = open;
  }, [open, scroll]);
  const close = () => {
    if (!active || disabled || isNavigationBlocked?.() || mutation.current || !openRef.current) return;
    openRef.current = false;
    Keyboard.dismiss();
    onToggle();
    scroll?.restore(returnY.current);
  };
  const show = () => {
    if (!active || disabled || isNavigationBlocked?.() || mutation.current || openRef.current) return;
    openRef.current = true;
    returnY.current = scroll?.capture() ?? 0;
    onToggle();
  };
  const backToRoot = () => {
    if (!active || disabled || isNavigationBlocked?.() || mutation.current || !openRef.current) return;
    if (onBackToRoot) { Keyboard.dismiss(); onBackToRoot(); }
    else close();
  };
  useScreenBack({ active: active && open, onBack: backToRoot, disabled: disabled || sending,
    label: onBackToRoot ? 'この欄の最初の画面に戻る' : '取り置きの内容に戻る', priority: 80 });
  return <View style={s.root}>
    <Button label={open ? 'チャットを閉じる' : props.staffView ? 'お客様とのチャット' : 'お店とのチャット'}
      variant="secondary" disabled={!active || disabled || sending} onPress={open ? close : show} />
    {open && <ReservationChatSession {...props} active={active} disabled={disabled} isNavigationBlocked={isNavigationBlocked} mutation={mutation}
      onSendingChange={value => { setSending(value); onSendingChange?.(value); }} />}
  </View>;
}

interface ChatSessionProps extends Omit<ReservationChatProps, 'enabled' | 'open' | 'onToggle'> {
  mutation: { current: boolean };
  onSendingChange: (sending: boolean) => void;
}
function ReservationChatSession({ api, reservationId, staffView = false, refreshKey = 0, onPermissionLost, active = true, disabled = false, isNavigationBlocked, mutation, onSendingChange }: ChatSessionProps) {
  const [history, setHistory] = useState(emptyReservationChat);
  const historyRef = useRef(history);
  const [draft, setDraft] = useState('');
  const [canSend, setCanSend] = useState<boolean | null>(null);
  const [reading, setReading] = useState(false);
  const [quietRead, setQuietRead] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [appActive, setAppActive] = useState(AppState.currentState == null || AppState.currentState === 'active');
  const activeRef = useRef(active && appActive); activeRef.current = active && appActive;
  const visible = useRef(active); visible.current = active;
  const alive = useRef(true);
  const epoch = useRef(0);
  const readToken = useRef<number | null>(null);
  const blocked = useRef(false);
  const queuedLatest = useRef<boolean | null>(null);
  const callback = useRef(onPermissionLost);
  callback.current = onPermissionLost;

  const accessLost = useCallback((cause: unknown) => {
    const status = (cause as { status?: number } | null)?.status;
    if (!isCommerceAccessError(cause) && status !== 404) return false;
    blocked.current = true; epoch.current++; readToken.current = null; queuedLatest.current = null;
    const empty = emptyReservationChat(); historyRef.current = empty;
    setHistory(empty); setDraft(''); setCanSend(false); setReading(false); setLoadingOlder(false);
    callback.current?.(cause);
    return true;
  }, []);

  const loadPage = useCallback(async (older = false, quiet = false): Promise<void> => {
    if (!alive.current || !activeRef.current || blocked.current) return;
    if (mutation.current || readToken.current !== null) {
      if (!older) queuedLatest.current = queuedLatest.current === null ? quiet : queuedLatest.current && quiet;
      return;
    }
    const before = older ? historyRef.current.nextCursor : undefined;
    if (older && !before) return;
    const token = ++epoch.current; readToken.current = token; queuedLatest.current = null;
    setReading(true); setLoadingOlder(older); setQuietRead(quiet);
    if (!quiet) setError(null);
    const isCurrent = () => alive.current && activeRef.current && epoch.current === token && !blocked.current;
    try {
      const page = await api.listReservationMessages(reservationId, staffView, before ?? undefined);
      if (!isCurrent()) return;
      const next = applyReservationChatPage(historyRef.current, page, reservationId, older);
      historyRef.current = next; setHistory(next); setCanSend(page.canSend);
    } catch (cause) {
      if (!isCurrent()) return;
      if (accessLost(cause) || !quiet) {
        if (alive.current) setError(cause instanceof Error ? cause.message : 'メッセージを読み込めませんでした。もう一度更新してください。');
      }
    } finally {
      if (readToken.current === token) {
        readToken.current = null;
        if (alive.current) { setReading(false); setLoadingOlder(false); }
        const queued = queuedLatest.current; queuedLatest.current = null;
        if (queued !== null && alive.current && activeRef.current && !blocked.current && !mutation.current) void loadPage(false, queued);
      }
    }
  }, [api, reservationId, staffView, accessLost]);

  useEffect(() => {
    alive.current = true;
    const subscription = AppState.addEventListener('change', state => {
      const foreground = state === 'active'; activeRef.current = foreground && visible.current;
      if (!foreground) {
        epoch.current++; readToken.current = null; queuedLatest.current = null;
        setReading(false); setLoadingOlder(false);
      }
      setAppActive(foreground);
    });
    return () => { alive.current = false; epoch.current++; readToken.current = null; queuedLatest.current = null; subscription.remove(); };
  }, []);

  useEffect(() => {
    if (!appActive || !active) {
      epoch.current++; readToken.current = null; queuedLatest.current = null;
      setReading(false); setLoadingOlder(false);
      return;
    }
    void loadPage(false, historyRef.current.loaded);
    const timer = setInterval(() => { void loadPage(false, true); }, 10_000);
    return () => clearInterval(timer);
  }, [appActive, active, loadPage]);

  const previousRefreshKey = useRef(refreshKey);
  useEffect(() => {
    if (previousRefreshKey.current === refreshKey) return;
    previousRefreshKey.current = refreshKey;
    if (activeRef.current) void loadPage(false, true);
  }, [refreshKey, loadPage]);

  async function send() {
    const text = draft.trim();
    if (!text || text.length > 1000 || canSend !== true || disabled || isNavigationBlocked?.() || mutation.current || blocked.current || !activeRef.current) return;
    mutation.current = true; epoch.current++; readToken.current = null; queuedLatest.current = null;
    setReading(false); setLoadingOlder(false); setSending(true); onSendingChange(true); setError(null);
    try {
      const message = await api.sendReservationMessage(reservationId, text, staffView);
      if (!alive.current || blocked.current) return;
      if (message.reservationId !== reservationId) throw new Error('送信結果を確認できませんでした。内容を残しています。最新の状態に更新してください。');
      const next = { ...historyRef.current, messages: mergeReservationMessages(historyRef.current.messages, [message], reservationId), loaded: true };
      historyRef.current = next; setHistory(next); setDraft('');
    } catch (cause) {
      if (!alive.current) return;
      const code = (cause as { code?: string } | null)?.code;
      if (code === 'CHAT_CLOSED') setCanSend(false);
      else accessLost(cause);
      if (alive.current) setError(cause instanceof Error ? cause.message : 'メッセージを送信できませんでした。内容を残しています。時間をおいて再試行してください。');
    } finally {
      mutation.current = false;
      onSendingChange(false);
      if (alive.current) {
        setSending(false);
        if (activeRef.current && !blocked.current) void loadPage(false, true);
      }
    }
  }

  return <View style={s.session}>
    <Muted>受取日時などの変更は、お店の返答をご確認ください。メッセージを送るだけでは予約内容は変わりません。</Muted>
    <Button label="チャットを更新" variant="ghost" loading={reading && !loadingOlder && !quietRead} disabled={!active || disabled || reading || sending || blocked.current}
      onPress={() => { void loadPage(); }} />
    {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    {history.nextCursor && <Button label="以前のメッセージを読む" variant="secondary" loading={loadingOlder}
      disabled={!active || disabled || reading || sending || blocked.current} onPress={() => { void loadPage(true); }} />}
    {!history.messages.length && history.loaded && <Muted>まだメッセージはありません。</Muted>}
    {history.messages.map(message => <View key={message.id} style={[s.message, message.senderRole === 'staff' && s.storeMessage]}>
      <View style={s.meta}><Text style={s.sender}>{chatSenderLabel(message.senderRole, staffView)}</Text><Text style={s.time}>{pickupDateTime(message.createdAt)}</Text></View>
      <Text selectable style={[styles.body, s.messageText]}>{message.text}</Text>
    </View>)}
    {canSend === false && <Muted>この取り置きのメッセージ受付期間は終了しました。</Muted>}
    <CommerceField label="メッセージ" value={draft} onChange={setDraft} multiline maxLength={1000} editable={active && !disabled && !sending && canSend === true && !blocked.current} />
    <Muted>{draft.length} / 1000文字</Muted>
    <Button label="送信する" loading={sending} disabled={disabled || sending || canSend !== true || !draft.trim() || !activeRef.current || blocked.current}
      onPress={() => { void send(); }} />
  </View>;
}

const s = StyleSheet.create({
  root: { gap: 12, width: '100%', minWidth: 0 },
  session: { gap: 12, width: '100%', minWidth: 0 },
  message: { padding: 13, gap: 7, width: '100%', minWidth: 0, borderRadius: 12, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.white },
  storeMessage: { backgroundColor: theme.pale },
  meta: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  sender: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 19, color: theme.green, fontWeight: '600' },
  time: { fontFamily: theme.bodyFont, fontSize: 12, lineHeight: 19, color: theme.muted },
  messageText: { flexShrink: 1, minWidth: 0, maxWidth: '100%' },
});
