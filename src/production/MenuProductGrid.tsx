import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { PickupOffer } from '../../shared/commerce';
import type { MenuColumns, MenuLayout } from '../../shared/menuLayout';
import { theme } from '../ui';
import { yen } from './commercePresentation';
import { menuProductGroups, menuProductRows } from './menuLayoutPresentation';

export interface MenuProductGridProps {
  offers: PickupOffer[];
  layout: MenuLayout | null;
  staffView?: boolean;
  disabled?: boolean;
  onSelect(offer: PickupOffer): void;
  onTogglePublished?(offer: PickupOffer): void;
}

export function MenuProductGrid({ offers, layout, staffView = false, disabled = false, onSelect, onTogglePublished }: MenuProductGridProps) {
  const groups = useMemo(() => menuProductGroups(offers, layout, staffView), [offers, layout, staffView]);
  const [category, setCategory] = useState<string | null>(null);
  useEffect(() => { if (category && !groups.some(group => group.id === category)) setCategory(null); }, [groups, category]);
  const visible = category ? groups.filter(group => group.id === category) : groups;
  return <View testID={staffView ? 'staff-menu-product-grid' : 'customer-menu-product-grid'} style={s.catalog}>
    {groups.length > 1 && <View style={s.categories}>
      <Text style={s.categoryLabel}>{staffView ? '分類で絞り込む' : '種類から選ぶ'}</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.categoryChoices}>
        {[{ id: null, title: 'すべて', count: groups.reduce((count, group) => count + group.offers.length, 0) }, ...groups.map(group => ({ id: group.id, title: group.title, count: group.offers.length }))].map(choice =>
          <Pressable key={choice.id ?? 'all'} accessibilityRole="button" accessibilityLabel={`分類：${choice.title}`}
            accessibilityState={{ selected: category === choice.id, disabled }} disabled={disabled}
            onPress={() => { if (!disabled) setCategory(choice.id); }} style={[s.categoryChoice, category === choice.id && s.categorySelected, disabled && s.disabled]}>
            <Text style={[s.categoryText, category === choice.id && s.categoryTextSelected]}>{choice.title} <Text style={s.categoryCount}>{choice.count}</Text></Text>
          </Pressable>)}
      </ScrollView>
    </View>}
    {visible.map(group => <View key={group.id} testID={`menu-group-${group.id}`} style={s.group}>
      <View style={s.groupHeading}><Text accessibilityRole="header" style={s.groupTitle}>{group.title}</Text><Text style={s.count}>{group.offers.length}品</Text></View>
      {group.description ? <Text style={s.groupDescription}>{group.description}</Text> : null}
      {menuProductRows(group.offers, group.columns).map((row, rowIndex) => <View key={rowIndex} testID={`menu-row-${group.id}-${rowIndex}`} style={s.row}>
        {row.map((offer, column) => offer ? <MenuOfferCard key={offer.id} offer={offer} columns={group.columns} staffView={staffView} disabled={disabled} onSelect={onSelect} onTogglePublished={onTogglePublished} />
          : <View key={`blank-${column}`} style={[s.card, s.emptyCard, group.columns === 3 && s.compactCard]} />)}
      </View>)}
    </View>)}
  </View>;
}

function MenuOfferCard({ offer, columns, staffView, disabled, onSelect, onTogglePublished }: {
  offer: PickupOffer; columns: MenuColumns; staffView: boolean; disabled: boolean;
  onSelect(offer: PickupOffer): void; onTogglePublished?(offer: PickupOffer): void;
}) {
  const quickPublish = staffView && onTogglePublished;
  const primary = <Pressable testID={`menu-offer-${offer.id}`}
          accessibilityRole="button" accessibilityLabel={`${offer.name}を${staffView ? '編集' : '選ぶ'}`}
          accessibilityHint={staffView ? `${offer.published ? '公開中' : '下書き・非公開'}、${yen(offer.priceYen)}、商品の内容を編集します` : `${yen(offer.priceYen)}、数量と受取希望日時を選びます`}
          accessibilityState={{ disabled }} disabled={disabled} onPress={() => { if (!disabled) onSelect(offer); }}
          style={({ pressed }) => [quickPublish ? s.cardMain : s.card, !quickPublish && columns === 3 && s.compactCard, pressed && s.pressed, disabled && s.disabled]}>
          {staffView && <View style={[s.badge, !offer.published && s.draftBadge]}><Text style={[s.badgeText, !offer.published && s.draftBadgeText]}>{offer.published ? '公開中' : '下書き'}</Text></View>}
          <Text style={[s.productName, columns === 3 && s.compactName]}>{offer.name}</Text>
          {offer.description ? <Text numberOfLines={2} style={[s.description, columns === 3 && s.compactDescription]}>{offer.description}</Text> : null}
          <View style={s.priceBlock}><Text style={[s.price, columns === 3 && s.compactPrice]}>{yen(offer.priceYen)}</Text><Text style={s.priceDetail}>1個・税込</Text></View>
          <View style={s.actionRow}><Text style={[s.action, columns === 3 && s.compactAction]}>{staffView ? '編集する' : '選ぶ'}</Text><Text accessible={false} style={s.chevron}>›</Text></View>
        </Pressable>;
  if (!quickPublish) return primary;
  return <View testID={`menu-card-${offer.id}`} style={[s.card, columns === 3 && s.compactCard]}>
    {primary}
    <Pressable testID={`menu-publish-${offer.id}`} accessibilityRole="button" accessibilityLabel={`${offer.name}を${offer.published ? '非公開にする' : '公開する'}`}
      accessibilityState={{ disabled }} disabled={disabled} onPress={() => { if (!disabled) onTogglePublished?.(offer); }} style={[s.publishButton, disabled && s.disabled]}>
      <Text style={s.publishButtonText}>{offer.published ? '非公開にする' : '公開する'}</Text>
    </Pressable>
  </View>;
}

const s = StyleSheet.create({
  catalog: { gap: 25 }, categories: { gap: 7 }, categoryLabel: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 22, color: theme.muted, fontWeight: '600' },
  categoryChoices: { gap: 7, paddingBottom: 3 }, categoryChoice: { minHeight: 48, paddingHorizontal: 13, paddingVertical: 10, borderWidth: 1, borderColor: theme.line, borderRadius: 24, justifyContent: 'center', backgroundColor: theme.white },
  categorySelected: { backgroundColor: theme.green, borderColor: theme.green }, categoryText: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 24, color: theme.green, fontWeight: '600' },
  categoryTextSelected: { color: theme.white }, categoryCount: { fontWeight: '400' },
  group: { gap: 10 }, groupHeading: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  groupTitle: { flex: 1, minWidth: 0, fontFamily: theme.bodyFont, fontSize: 20, lineHeight: 30, fontWeight: '700', color: theme.ink },
  count: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 22, color: theme.muted }, groupDescription: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 24, color: theme.muted },
  row: { flexDirection: 'row', alignItems: 'stretch', gap: 9 },
  card: { flex: 1, minWidth: 0, minHeight: 170, borderWidth: 1, borderColor: theme.line, borderRadius: 15, backgroundColor: theme.white, padding: 12, gap: 7 },
  compactCard: { padding: 8, gap: 6, borderRadius: 12 }, emptyCard: { backgroundColor: 'transparent', borderColor: 'transparent' },
  cardMain: { flex: 1, minWidth: 0, minHeight: 140, gap: 7 },
  publishButton: { minHeight: 48, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 5, paddingVertical: 8, borderRadius: 8, backgroundColor: theme.pale },
  publishButtonText: { fontFamily: theme.bodyFont, fontSize: 12, lineHeight: 21, color: theme.green, fontWeight: '600', textAlign: 'center' },
  productName: { fontFamily: theme.bodyFont, fontSize: 17, lineHeight: 26, color: theme.ink, fontWeight: '600' }, compactName: { fontSize: 14, lineHeight: 23 },
  description: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 22, color: theme.muted }, compactDescription: { fontSize: 12, lineHeight: 20 },
  priceBlock: { marginTop: 'auto', paddingTop: 4, gap: 1 }, price: { fontFamily: theme.bodyFont, fontSize: 20, lineHeight: 29, color: theme.green, fontWeight: '700', flexShrink: 1 }, compactPrice: { fontSize: 16, lineHeight: 25 },
  priceDetail: { fontFamily: theme.bodyFont, fontSize: 11, lineHeight: 19, color: theme.muted },
  actionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 4, paddingTop: 6, borderTopWidth: 1, borderColor: theme.line },
  action: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 24, color: theme.green, fontWeight: '600', flex: 1, minWidth: 0 }, compactAction: { fontSize: 12, lineHeight: 22 },
  chevron: { fontFamily: theme.bodyFont, fontSize: 22, lineHeight: 26, color: theme.green },
  badge: { alignSelf: 'flex-start', borderRadius: 6, paddingHorizontal: 7, paddingVertical: 3, backgroundColor: theme.pale }, badgeText: { fontFamily: theme.bodyFont, fontSize: 11, lineHeight: 18, color: theme.green, fontWeight: '600' },
  draftBadge: { backgroundColor: '#F2EBEE' }, draftBadgeText: { color: theme.muted }, pressed: { opacity: .75 }, disabled: { opacity: .5 },
});
