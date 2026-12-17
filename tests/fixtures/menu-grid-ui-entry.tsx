import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Text, View } from 'react-native';
import type { PickupOffer } from '../../shared/commerce';
import type { MenuLayout } from '../../shared/menuLayout';
import { MenuProductGrid } from '../../src/production/MenuProductGrid';

const make = (id: string, name: string, priceYen = 300, published = true): PickupOffer => ({ id, name, description: '商品の説明を確認するための文章です。詳細画面では全文を確認できます。', priceYen, published, version: 1, updatedAt: '2026-12-15T00:00:00Z' });
const offers = [make('a', 'さくら団子（2本入）'), make('b', 'くるみのおまんじゅう'), make('c', '季節のお菓子詰め合わせ', 99999999), make('d', 'ごまあん団子'),
  make('e', '最中'), make('f', 'どら焼き'), make('g', '小豆のお菓子'), make('h', '草もち'), make('i', 'おはぎ'), make('new', '新しいお菓子'), make('draft', '非公開の確認用商品', 400, false)];
const layout: MenuLayout = { ready: true, version: 1, unassignedColumns: 2, sections: [
  { id: 'three', title: 'お団子と季節のお菓子', description: 'お好きな商品を選んでください。', columns: 3, offerIds: ['a', 'b', 'c', 'd'] },
  { id: 'two', title: '焼菓子', description: '', columns: 2, offerIds: ['e', 'f', 'g'] },
  { id: 'one', title: 'おもち', description: '', columns: 1, offerIds: ['h', 'i', 'draft'] },
] };
declare global { interface Window { menuGridFixture: { setDisabled(value: boolean): void; selected(): string | null; toggled(): string[] } } }
function App() {
  const [disabled, setDisabled] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [toggled, setToggled] = useState<string[]>([]);
  const staff = new URLSearchParams(location.search).has('staff');
  window.menuGridFixture = { setDisabled, selected: () => selected, toggled: () => toggled };
  return <View style={{ padding: 16, gap: 20, width: '100%', maxWidth: 430 }}>
    <Text>メニュー表示の確認用画面</Text>
    <MenuProductGrid offers={offers} layout={layout} staffView={staff} disabled={disabled} onSelect={offer => setSelected(offer.id)} onTogglePublished={staff ? offer => setToggled(current => [...current, offer.id]) : undefined} />
  </View>;
}
createRoot(document.getElementById('root')!).render(<App />);
