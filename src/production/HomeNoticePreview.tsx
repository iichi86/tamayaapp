import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { ServerNotice } from '../../shared/contracts';
import { theme } from '../ui';
import { PickupIllustration } from './PickupIllustration';

function noticeDate(value: string): string {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Intl.DateTimeFormat('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'Asia/Tokyo' }).format(timestamp)
    : '';
}

/** A compact, in-flow preview. It never covers or moves focus away from the member QR. */
export function HomeNoticePreview({ notices, onOpen, onViewAll }: {
  notices: readonly ServerNotice[];
  onOpen(notice: ServerNotice): void;
  onViewAll(): void;
}) {
  if (notices.length === 0) return null;
  const latest = [...notices].sort((a, b) => {
    const difference = (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
    return difference || b.id.localeCompare(a.id);
  })[0];
  const updated = noticeDate(latest.updatedAt);
  return <View testID="home-notice-preview" style={s.root}>
    <Pressable testID="home-notice-latest" accessibilityRole="button"
      accessibilityLabel={`お知らせ「${latest.title}」の詳細を開く`} onPress={() => onOpen(latest)}
      style={({ pressed }) => [s.latest, pressed && s.pressed]}>
      <PickupIllustration kind="pending" size={32} />
      <View style={s.copy}>
        <View style={s.heading}><Text style={s.eyebrow}>お店からのお知らせ</Text><Text style={s.latestBadge}>最新</Text></View>
        <Text numberOfLines={2} style={s.title}>{latest.title}</Text>
        <Text numberOfLines={1} style={s.excerpt}>{latest.body}</Text>
        {updated ? <Text style={s.date}>更新 {updated}</Text> : null}
      </View>
      <Text accessible={false} style={s.chevron}>›</Text>
    </Pressable>
    {notices.length > 1 && <Pressable accessibilityRole="button" accessibilityLabel="お知らせ一覧を開く"
      onPress={onViewAll} style={({ pressed }) => [s.all, pressed && s.pressed]}>
      <Text style={s.allText}>お知らせ一覧を見る（{notices.length}件）</Text>
    </Pressable>}
  </View>;
}

const s = StyleSheet.create({
  root: { width: '100%', minWidth: 0, borderRadius: 13, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.sakuraSoft, overflow: 'hidden' },
  latest: { minHeight: 84, flexDirection: 'row', alignItems: 'center', gap: 9, padding: 12 },
  copy: { flex: 1, minWidth: 0, gap: 3 },
  heading: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 7 },
  eyebrow: { fontFamily: theme.bodyFont, fontSize: 12, lineHeight: 19, fontWeight: '600', color: theme.green },
  latestBadge: { fontFamily: theme.bodyFont, fontSize: 10, lineHeight: 17, paddingHorizontal: 6, borderRadius: 5, fontWeight: '700', color: theme.green, backgroundColor: theme.white },
  title: { fontFamily: theme.bodyFont, fontSize: 16, lineHeight: 25, fontWeight: '700', color: theme.ink },
  excerpt: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 21, color: theme.ink },
  date: { fontFamily: theme.bodyFont, fontSize: 11, lineHeight: 18, color: theme.muted },
  chevron: { fontFamily: theme.bodyFont, fontSize: 25, lineHeight: 33, color: theme.green },
  all: { minHeight: 40, paddingHorizontal: 12, paddingVertical: 8, borderTopWidth: 1, borderTopColor: theme.line, justifyContent: 'center', alignItems: 'flex-end' },
  allText: { fontFamily: theme.bodyFont, fontSize: 12, lineHeight: 21, color: theme.green, fontWeight: '600' },
  pressed: { opacity: .72 },
});
