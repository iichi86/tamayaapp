import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { BirthdayProfile, StoreInfo } from '../../shared/contracts';
import { Button, Card, Heading, Muted, styles, theme } from '../ui';
import type { ProductionApi } from './ports';

export interface BirthdayRewardCardProps {
  api: NonNullable<ProductionApi['birthday']>;
  profile: BirthdayProfile | undefined;
  store: StoreInfo;
  /** A Firebase UID scopes the form state; it is never sent as an identity claim. */
  accountKey: string;
  onRegistered(): Promise<void>;
  onLegal(page: 'terms' | 'privacy'): void;
}

const MONTHS = Array.from({ length: 12 }, (_, index) => index + 1);
const CONSENT_LABEL = '誕生月の利用について確認し、利用規約とプライバシーポリシーに同意する';

/** Changing accounts discards the selected month, consent, and pending-result state. */
export function BirthdayRewardCard(props: BirthdayRewardCardProps) {
  return <BirthdayRewardSession key={props.accountKey} {...props} />;
}

function BirthdayRewardSession({ api, profile, store, onRegistered, onLegal }: BirthdayRewardCardProps) {
  const [month, setMonth] = useState<number | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [savedMonth, setSavedMonth] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const alive = useRef(true);
  const generation = useRef(0);
  const locked = useRef(false);
  const legalVersion = `${store.legal.termsVersion}:${store.legal.privacyVersion}`;
  const activeLegalVersion = useRef(legalVersion);
  activeLegalVersion.current = legalVersion;

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; generation.current++; };
  }, []);

  useEffect(() => { setAgreed(false); }, [legalVersion]);

  const registeredMonth = profile?.month ?? savedMonth;
  const legalReady = Boolean(store.legal.termsVersion.trim() && store.legal.privacyVersion.trim()
    && store.legal.termsText.trim() && store.legal.privacyText.trim());

  async function refresh() {
    if (locked.current) return;
    locked.current = true;
    const operation = generation.current;
    setBusy(true); setError(null); setMessage(null);
    try {
      await onRegistered();
    } catch {
      if (alive.current && operation === generation.current) setError('最新の特典情報を確認できませんでした。時間をおいて、もう一度お試しください。');
    } finally {
      locked.current = false;
      if (alive.current && operation === generation.current) setBusy(false);
    }
  }

  async function register() {
    if (locked.current || !profile?.ready || registeredMonth !== null || !month || !agreed || !legalReady) return;
    locked.current = true;
    const operation = generation.current;
    const submittedMonth = month;
    const submittedLegalVersion = legalVersion;
    setBusy(true); setError(null); setMessage(null);
    const isCurrent = () => alive.current && operation === generation.current;
    try {
      const account = await api.register({ month: submittedMonth,
        acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion });
      if (!isCurrent()) return;
      if (account.birthday?.ready !== true || account.birthday.month !== submittedMonth) {
        setError('登録結果を確認できませんでした。最新の特典情報を確認してください。');
        return;
      }
      setSavedMonth(submittedMonth); setAgreed(false);
      setMessage(`${submittedMonth}月を誕生月として登録しました。`);
      // Registration has committed. A later refresh failure must not present it as a failed write.
      try { await onRegistered(); }
      catch {
        if (isCurrent()) setMessage(`${submittedMonth}月を誕生月として登録しました。特典の読み込みに時間がかかっています。「特典の最新情報を確認」から再度ご確認ください。`);
      }
    } catch (cause) {
      if (isCurrent()) {
        setError(cause instanceof Error ? cause.message : '誕生月を登録できませんでした。もう一度お試しください。');
        if (activeLegalVersion.current !== submittedLegalVersion) setAgreed(false);
      }
    } finally {
      locked.current = false;
      if (isCurrent()) setBusy(false);
    }
  }

  return <Card testID="birthday-reward-card" style={s.card}>
    <Heading eyebrow="お誕生月だけのお楽しみ">お誕生日特典</Heading>
    <View style={s.benefit}>
      <Text style={s.discount}>300円引き<Text style={s.couponLabel}> クーポン</Text></Text>
      <Text style={s.condition}>割引前の税込500円以上のお買い上げ時に</Text>
      <Muted>誕生月に年1枚・1回限り。誕生月の月末まで使えます。</Muted>
    </View>
    {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    {message && <Text accessibilityRole="alert" style={s.message}>{message}</Text>}
    {!profile?.ready ? <>
      <Text style={styles.label}>誕生日特典は準備中です</Text>
      <Muted>準備が整うと、この画面から誕生月を登録できます。</Muted>
    </> : registeredMonth !== null ? <>
      <View style={s.registered}>
        <Muted>登録した誕生月</Muted>
        <Text style={s.registeredMonth}>{registeredMonth}月</Text>
      </View>
      <Muted>発行されたクーポンは、特典一覧でご確認ください。有効期間は日本時間の誕生月末までです。</Muted>
      <Muted>登録した誕生月の変更は、お店へお問い合わせください。</Muted>
      <Button label="特典の最新情報を確認" variant="secondary" loading={busy} onPress={() => { void refresh(); }} />
    </> : <>
      <View style={s.intro}>
        <Text style={styles.label}>お誕生月を選んでください</Text>
        <Muted>特典の発行に必要な「月」だけを登録します。生まれた年や日の入力はありません。</Muted>
      </View>
      <View style={s.months} accessibilityLabel="誕生月の選択">
        {MONTHS.map(value => <Pressable key={value} accessibilityRole="button" accessibilityLabel={`誕生月を${value}月にする`}
          accessibilityState={{ selected: month === value, disabled: busy }} aria-pressed={month === value} disabled={busy}
          style={[s.month, month === value && s.selectedMonth]} onPress={() => { setMonth(value); setError(null); }}>
          <Text style={[s.monthText, month === value && s.selectedMonthText]}>{value}月</Text>
        </Pressable>)}
      </View>
      <View style={s.notice}>
        <Text style={styles.label}>{month ? `${month}月でお間違いありませんか？` : '登録する前にご確認ください'}</Text>
        <Muted>登録後の変更はお店へお問い合わせください。誕生月は、誕生日特典の発行と利用確認に使用します。</Muted>
      </View>
      <View style={s.links}>
        <Button label="誕生日特典の利用規約を読む" variant="ghost" disabled={busy} onPress={() => onLegal('terms')} />
        <Button label="誕生月のプライバシーポリシーを読む" variant="ghost" disabled={busy} onPress={() => onLegal('privacy')} />
      </View>
      <Pressable accessibilityRole="checkbox" accessibilityLabel={CONSENT_LABEL} accessibilityState={{ checked: agreed, disabled: busy }}
        aria-checked={agreed} disabled={busy} onPress={() => { setAgreed(value => !value); setError(null); }} style={s.consent}>
        <View style={[s.checkbox, agreed && s.checkboxSelected]}><Text style={s.checkmark}>{agreed ? '✓' : ''}</Text></View>
        <Text style={s.consentText}>誕生月の利用について確認し、利用規約とプライバシーポリシーに同意します</Text>
      </Pressable>
      {!legalReady && <Muted>利用規約とプライバシーポリシーを確認できてから、登録をお試しください。</Muted>}
      <Button label={month ? `${month}月を登録する` : '誕生月を登録する'} loading={busy}
        disabled={!month || !agreed || !legalReady || registeredMonth !== null} onPress={() => { void register(); }} />
    </>}
  </Card>;
}

const s = StyleSheet.create({
  card: { padding: 20, gap: 18 },
  benefit: { gap: 7, padding: 16, borderRadius: 14, backgroundColor: theme.pale },
  discount: { fontFamily: theme.bodyFont, fontSize: 29, lineHeight: 42, fontWeight: '700', color: theme.green },
  couponLabel: { fontFamily: theme.bodyFont, fontSize: 16, lineHeight: 27, fontWeight: '600' },
  condition: { fontFamily: theme.bodyFont, fontSize: 15, lineHeight: 25, fontWeight: '600', color: theme.ink },
  intro: { gap: 7 },
  months: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  month: { width: '30%', flexGrow: 1, minWidth: 55, minHeight: 50, paddingVertical: 11, paddingHorizontal: 6, borderRadius: 11, borderWidth: 1, borderColor: theme.line, justifyContent: 'center', alignItems: 'center' },
  selectedMonth: { backgroundColor: theme.pale, borderColor: theme.green },
  monthText: { fontFamily: theme.bodyFont, fontSize: 17, lineHeight: 26, fontWeight: '600', color: theme.ink },
  selectedMonthText: { color: theme.green, fontWeight: '700' },
  notice: { padding: 14, gap: 6, borderRadius: 12, backgroundColor: theme.cream, borderWidth: 1, borderColor: theme.line },
  links: { gap: 8 },
  consent: { flexDirection: 'row', gap: 10, minHeight: 50, alignItems: 'center', paddingVertical: 8 },
  checkbox: { width: 26, height: 26, borderWidth: 1, borderColor: theme.green, borderRadius: 5, justifyContent: 'center', alignItems: 'center' },
  checkboxSelected: { backgroundColor: theme.green },
  checkmark: { fontFamily: theme.bodyFont, color: theme.white, fontSize: 19, lineHeight: 25, fontWeight: '700' },
  consentText: { fontFamily: theme.bodyFont, flex: 1, minWidth: 0, color: theme.ink, fontSize: 15, lineHeight: 25 },
  registered: { gap: 4, paddingVertical: 5 },
  registeredMonth: { fontFamily: theme.bodyFont, fontSize: 25, lineHeight: 38, color: theme.ink, fontWeight: '700' },
  message: { fontFamily: theme.bodyFont, fontSize: 15, lineHeight: 25, color: theme.green },
});
