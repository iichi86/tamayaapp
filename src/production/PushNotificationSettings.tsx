import React, { useEffect } from 'react';
import { Linking, Pressable, Text, View } from 'react-native';
import { Button, Card, Heading, Muted, styles, theme } from '../ui';
import { pushTestFailureMessage, type PushNotificationController, type PushNotificationSnapshot } from './pushNotificationCore';

export function PushNotificationSettings({ controller, snapshot }: {
  controller: PushNotificationController; snapshot: PushNotificationSnapshot;
}) {
  useEffect(() => { controller.setTestMonitoring(true); return () => controller.setTestMonitoring(false); }, [controller]);
  const toggle = (key: 'bookingUpdates' | 'marketing' | 'notices', label: string) => <Pressable
    accessibilityRole="switch" accessibilityLabel={label}
    accessibilityState={{ checked: snapshot.preferences[key], disabled: snapshot.busy || snapshot.loading }}
    disabled={snapshot.busy || snapshot.loading}
    onPress={() => { void controller.updatePreferences({ ...snapshot.preferences, [key]: !snapshot.preferences[key] }); }}
    style={{ minHeight: 52, paddingVertical: 12, flexDirection: 'row', gap: 12, alignItems: 'center' }}>
    <View style={{ width: 26, height: 26, borderRadius: 6, borderWidth: 1, borderColor: theme.green,
      alignItems: 'center', justifyContent: 'center', backgroundColor: snapshot.preferences[key] ? theme.green : theme.white }}>
      <Text style={{ fontFamily: theme.bodyFont, color: theme.white }}>{snapshot.preferences[key] ? '✓' : ''}</Text>
    </View><Text style={[styles.body, { flex: 1 }]}>{label}</Text>
  </Pressable>;
  return <Card><Heading>通知設定</Heading>
    {!snapshot.supported ? <Muted>プッシュ通知はiPhone・Androidアプリで利用できます。</Muted> : <>
      <Muted>受け取る通知を選べます。お店のお知らせとタイムセールは、それぞれ希望する種類をオンにしてください。</Muted>
      {toggle('bookingUpdates', 'お取り置きの連絡を受け取る')}
      <Muted>取り置きへの返答や、新しいチャットメッセージをお知らせします。</Muted>
      {toggle('notices', 'お店のお知らせを受け取る')}
      <Muted>新しく公開されたお知らせをお届けします。ホーム画面でも確認できます。</Muted>
      {snapshot.noticePushEnabled === false && <Muted>お店のお知らせ通知は配信準備中です。準備が整ってから通知の登録を再試行できます。</Muted>}
      {toggle('marketing', 'タイムセールのお知らせを受け取る')}
      {snapshot.registered && <Muted>この端末の通知設定を保存しました。</Muted>}
      {snapshot.registered && snapshot.testEnabled && <>
        <Muted>テスト通知は約10秒後に、この端末だけへ送信します。ホーム画面やロック画面でも確認できます。</Muted>
        {snapshot.preferences.bookingUpdates && <Button label="取り置き通知をテスト" variant="secondary"
          disabled={snapshot.testBusy || snapshot.busy || snapshot.loading} onPress={() => { void controller.testNotification('booking'); }} />}
        {snapshot.preferences.marketing && <Button label="タイムセール通知をテスト" variant="secondary"
          disabled={snapshot.testBusy || snapshot.busy || snapshot.loading} onPress={() => { void controller.testNotification('marketing'); }} />}
        {snapshot.preferences.notices && snapshot.noticePushEnabled === true && <Button label="お知らせ通知をテスト" variant="secondary"
          disabled={snapshot.testBusy || snapshot.busy || snapshot.loading} onPress={() => { void controller.testNotification('notices'); }} />}
        {snapshot.testBusy && <Muted>この端末にテスト通知を送信しています。</Muted>}
        {snapshot.test && <View accessibilityLiveRegion="polite">
          {snapshot.test.deviceReceipt ? <Muted>{snapshot.test.deviceReceipt === 'response' ? 'テスト通知を開いたことを確認しました。' : 'この端末でテスト通知を受信しました。'}</Muted>
            : snapshot.test.state === 'failed' ? <Text style={styles.error}>{pushTestFailureMessage(snapshot.test.errorCode)}</Text>
            : <Muted>{['accepted', 'delivered'].includes(snapshot.test.state) ? '配信サービスへの引き渡しを確認しました。端末での受信は、まだ確認できていません。' : '配信を待っています。'}</Muted>}
          <Muted>アプリを開いたままの状態と、ホーム画面・ロック画面で通知が表示されるか確認してください。集中モードや端末の設定により、バナーが表示されない場合があります。</Muted>
          {!snapshot.test.deviceReceipt && !['delivered', 'failed'].includes(snapshot.test.state)
            && <Button label="配信状況を再確認" variant="secondary" disabled={snapshot.testChecking || snapshot.testBusy}
              onPress={() => { void controller.refreshTestStatus(); }} />}
        </View>}
        {snapshot.testError && <Text accessibilityRole="alert" style={styles.error}>{snapshot.testError}</Text>}
      </>}
      {snapshot.error && <Text accessibilityRole="alert" style={styles.error}>{snapshot.error}</Text>}
      {snapshot.permission === 'denied' && <Button label="端末の通知設定を開く" variant="secondary" onPress={() => { void Linking.openSettings(); }} />}
      {(snapshot.preferences.bookingUpdates || snapshot.preferences.marketing || snapshot.preferences.notices) && !snapshot.registered
        && <Button label="通知を有効にして再試行" variant="secondary" disabled={snapshot.busy || snapshot.loading} onPress={() => { void controller.updatePreferences(snapshot.preferences); }} />}
    </>}
  </Card>;
}
