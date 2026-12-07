import React from 'react';
import { Linking, Pressable, Text, View } from 'react-native';
import { Button, Card, Heading, Muted, styles, theme } from '../ui';
import { type PushNotificationController, type PushNotificationSnapshot } from './pushNotificationCore';

export function PushNotificationSettings({ controller, snapshot }: {
  controller: PushNotificationController; snapshot: PushNotificationSnapshot;
}) {
  const toggle = (key: 'bookingUpdates' | 'marketing', label: string) => <Pressable
    accessibilityRole="switch" accessibilityLabel={label}
    accessibilityState={{ checked: snapshot.preferences[key], disabled: snapshot.busy || snapshot.loading }}
    disabled={snapshot.busy || snapshot.loading}
    onPress={() => { void controller.updatePreferences({ ...snapshot.preferences, [key]: !snapshot.preferences[key] }); }}
    style={{ minHeight: 52, paddingVertical: 12, flexDirection: 'row', gap: 12, alignItems: 'center' }}>
    <View style={{ width: 26, height: 26, borderRadius: 6, borderWidth: 1, borderColor: theme.green,
      alignItems: 'center', justifyContent: 'center', backgroundColor: snapshot.preferences[key] ? theme.green : theme.white }}>
      <Text style={{ color: theme.white }}>{snapshot.preferences[key] ? '✓' : ''}</Text>
    </View><Text style={[styles.body, { flex: 1 }]}>{label}</Text>
  </Pressable>;
  return <Card><Heading>通知設定</Heading>
    {!snapshot.supported ? <Muted>プッシュ通知はiPhone・Androidアプリで利用できます。</Muted> : <>
      <Muted>受け取る通知を選べます。タイムセールのお知らせは、ご希望の方にだけお届けします。</Muted>
      {toggle('bookingUpdates', 'お取り置きの連絡を受け取る')}
      <Muted>取り置きへの返答や、新しいチャットメッセージをお知らせします。</Muted>
      {toggle('marketing', 'タイムセールのお知らせを受け取る')}
      {snapshot.registered && <Muted>この端末の通知設定を保存しました。</Muted>}
      {snapshot.error && <Text accessibilityRole="alert" style={styles.error}>{snapshot.error}</Text>}
      {snapshot.permission === 'denied' && <Button label="端末の通知設定を開く" variant="secondary" onPress={() => { void Linking.openSettings(); }} />}
      {(snapshot.preferences.bookingUpdates || snapshot.preferences.marketing) && !snapshot.registered
        && <Button label="通知を有効にして再試行" variant="secondary" disabled={snapshot.busy || snapshot.loading} onPress={() => { void controller.updatePreferences(snapshot.preferences); }} />}
    </>}
  </Card>;
}
