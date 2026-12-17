import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { randomUUID } from 'expo-crypto';
import type { PickupOffer } from '../../shared/commerce';
import type { MenuColumns, MenuLayout, MenuLayoutSection, SaveMenuLayout } from '../../shared/menuLayout';
import { Button, Heading, Muted, styles, theme } from '../ui';
import { CommerceField } from './CommerceUi';
import { MenuProductGrid } from './MenuProductGrid';

const copySections = (sections: MenuLayoutSection[]) => sections.map(section => ({ ...section, offerIds: [...section.offerIds] }));
function move<T>(values: T[], index: number, delta: number): T[] {
  const target = index + delta;
  if (index < 0 || target < 0 || target >= values.length) return values;
  const next = [...values]; [next[index], next[target]] = [next[target], next[index]]; return next;
}

/** Drafts belong to the enclosing account-scoped staff session. Nothing saves implicitly. */
export function StaffMenuLayoutEditor({ layout, offers, busy, conflict = false, onSave, onCancel, onConflictReset }: {
  layout: MenuLayout; offers: PickupOffer[]; busy: boolean; conflict?: boolean;
  onSave(input: SaveMenuLayout): Promise<void>; onCancel(): void; onConflictReset(): void;
}) {
  const [baseVersion, setBaseVersion] = useState(layout.version);
  const [sections, setSections] = useState(() => copySections(layout.sections));
  const [unassignedColumns, setUnassignedColumns] = useState<MenuColumns>(layout.unassignedColumns);
  const [mode, setMode] = useState<'sections' | 'products' | 'preview'>('sections');
  const [newTitle, setNewTitle] = useState('');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const saveStarted = useRef(false);
  useEffect(() => { if (!busy) saveStarted.current = false; }, [busy]);
  const locked = () => busy || saveStarted.current;
  const changedElsewhere = layout.version !== baseVersion;
  const cannotSave = busy || conflict || changedElsewhere || sections.some(section => !section.title.trim());
  const selected = offers.find(offer => offer.id === selectedId);
  const selectedSection = selectedId ? sections.find(section => section.offerIds.includes(selectedId)) : undefined;
  const selectedIndex = selectedId && selectedSection ? selectedSection.offerIds.indexOf(selectedId) : -1;
  const draft: MenuLayout = { ready: true, version: baseVersion, unassignedColumns, sections };
  const patch = (id: string, values: Partial<MenuLayoutSection>) => {
    if (!locked()) setSections(previous => previous.map(section => section.id === id ? { ...section, ...values } : section));
  };
  const chooseColumns = (value: MenuColumns, onChange: (value: MenuColumns) => void, label: string) => <View style={s.columns}>
    {([1, 2, 3] as const).map(columns => <Pressable key={columns} accessibilityRole="button"
      accessibilityLabel={`${label}を${columns}列表示にする`} accessibilityState={{ selected: value === columns, disabled: busy }} aria-pressed={value === columns}
      disabled={busy} onPress={() => { if (!locked()) onChange(columns); }} style={[s.columnButton, value === columns && s.selected]}>
      <View style={s.columnIllustration}>{Array.from({ length: columns }, (_, index) => <View key={index} style={[s.columnTile, value === columns && s.columnTileSelected]} />)}</View>
      <Text style={s.columnLabel}>{columns}列</Text>
    </Pressable>)}
  </View>;

  function assign(sectionId: string | null) {
    if (locked() || !selectedId) return;
    setSections(previous => previous.map(section => ({ ...section,
      offerIds: [...section.offerIds.filter(id => id !== selectedId), ...(section.id === sectionId ? [selectedId] : [])],
    })));
    setNotice(sectionId ? '商品の分類を変更しました。最後に「表示設定を保存」を押してください。' : 'この商品を未分類に戻しました。');
  }

  return <View testID="staff-menu-layout-editor" style={s.editor}>
    <View style={{ gap: 8 }}><Heading>メニューの表示設定</Heading><Muted>分類と並び順を整えて、見やすいメニューを作れます。保存すると、お客様と店舗の両方の一覧に反映されます。</Muted></View>
    {(conflict || changedElsewhere) && <View accessibilityRole="alert" style={s.warning}>
      <Text style={styles.label}>ほかの端末で表示設定が変更されました</Text>
      <Muted>入力中の内容は残しています。画面を下に引いて最新の構成を確認し、最新の構成で編集し直してください。</Muted>
      {changedElsewhere && <Button label="最新の構成で編集し直す" variant="secondary" disabled={busy}
        onPress={() => { if (locked()) return; setSections(copySections(layout.sections)); setUnassignedColumns(layout.unassignedColumns); setBaseVersion(layout.version); setSelectedId(null); setNotice(null); onConflictReset(); }} />}
    </View>}
    {notice && <Text accessibilityRole="alert" style={s.notice}>{notice}</Text>}
    <View style={s.tabs}>
      {([['sections', '分類の設定'], ['products', '商品の振り分け'], ['preview', '表示プレビュー']] as const).map(([value, label]) => <Pressable key={value} accessibilityRole="button"
        accessibilityLabel={label} accessibilityState={{ selected: mode === value, disabled: busy }} aria-pressed={mode === value} disabled={busy}
        onPress={() => { if (!locked()) setMode(value); }} style={[s.tab, mode === value && s.selected]}><Text style={s.tabLabel}>{label}</Text></Pressable>)}
    </View>
    {mode === 'sections' && <>
      <View style={s.box}>
        <Text accessibilityRole="header" style={styles.label}>分類を追加</Text>
        <CommerceField label="新しい分類名" value={newTitle} onChange={setNewTitle} maxLength={80} editable={!busy} placeholder="例：お菓子の種類を入力" />
        <Button label="分類を追加する" variant="secondary" disabled={busy || !newTitle.trim() || sections.length >= 100}
          onPress={() => { if (locked() || !newTitle.trim() || sections.length >= 100) return; setSections(previous => [...previous, { id: randomUUID(), title: newTitle.trim(), description: '', columns: 2, offerIds: [] }]); setNewTitle(''); setNotice('分類を追加しました。「商品の振り分け」で商品を入れられます。'); }} />
        {sections.length >= 100 && <Muted>分類は100件まで作成できます。</Muted>}
      </View>
      {sections.map((section, index) => <View key={section.id} testID={`menu-layout-section-${section.id}`} style={s.box}>
        <Text accessibilityRole="header" style={s.sectionNumber}>分類 {index + 1} ・ {section.offerIds.length}品</Text>
        <CommerceField label={`分類${index + 1}の名前`} value={section.title} onChange={title => patch(section.id, { title })} maxLength={80} editable={!busy} />
        <CommerceField label={`分類${index + 1}の説明`} value={section.description} onChange={description => patch(section.id, { description })} maxLength={300} multiline editable={!busy} />
        <Text style={styles.label}>横に並べる商品数</Text>{chooseColumns(section.columns, columns => patch(section.id, { columns }), `分類${index + 1}`)}
        <View style={s.actions}>
          <Button label="上へ" accessibilityLabel={`分類${index + 1}を上へ移動`} variant="secondary" style={s.action} disabled={busy || index === 0} onPress={() => { if (!locked()) setSections(previous => move(previous, index, -1)); }} />
          <Button label="下へ" accessibilityLabel={`分類${index + 1}を下へ移動`} variant="secondary" style={s.action} disabled={busy || index === sections.length - 1} onPress={() => { if (!locked()) setSections(previous => move(previous, index, 1)); }} />
        </View>
        <Button label="この分類を削除" accessibilityLabel={`分類${index + 1}を削除`} variant="ghost" disabled={busy}
          onPress={() => { if (locked()) return; setSections(previous => previous.filter(item => item.id !== section.id)); setNotice('分類を削除しました。中の商品は未分類に移り、商品自体は残ります。'); }} />
      </View>)}
      <View style={s.box}><Text accessibilityRole="header" style={styles.label}>未分類の商品</Text><Muted>新しく追加した商品や、まだ分類に入れていない商品は、一覧の最後に表示されます。</Muted>{chooseColumns(unassignedColumns, setUnassignedColumns, '未分類の商品')}</View>
    </>}
    {mode === 'products' && <>
      <CommerceField label="分類する商品を検索" value={query} onChange={setQuery} maxLength={80} editable={!busy} placeholder="商品名で探す" />
      <Muted>商品を選び、移動先の分類をタップしてください。分類内の商品の順番も変更できます。</Muted>
      {selected && <View testID="menu-layout-selected-product" style={s.box}>
        <Text accessibilityRole="header" style={styles.label}>{selected.name}</Text><Muted>現在の分類：{selectedSection?.title || '未分類'}</Muted>
        <Text style={styles.label}>移動先</Text>
        <View style={s.choices}>
          {sections.map((section, index) => <Button key={section.id} label={section.title.trim() || `分類${index + 1}`} accessibilityLabel={`${selected.name}を分類${index + 1}へ移動`}
            variant={selectedSection?.id === section.id ? 'primary' : 'secondary'} disabled={busy} onPress={() => assign(section.id)} />)}
          <Button label="未分類に戻す" variant="ghost" disabled={busy || !selectedSection} onPress={() => assign(null)} />
        </View>
        {selectedSection ? <View style={s.actions}>
          <Button label="前へ" accessibilityLabel={`${selected.name}を前へ移動`} variant="secondary" style={s.action} disabled={busy || selectedIndex <= 0}
            onPress={() => patch(selectedSection.id, { offerIds: move(selectedSection.offerIds, selectedIndex, -1) })} />
          <Button label="後ろへ" accessibilityLabel={`${selected.name}を後ろへ移動`} variant="secondary" style={s.action} disabled={busy || selectedIndex === selectedSection.offerIds.length - 1}
            onPress={() => patch(selectedSection.id, { offerIds: move(selectedSection.offerIds, selectedIndex, 1) })} />
        </View> : <Muted>分類に入れると、その分類の中で並び順を変更できます。</Muted>}
      </View>}
      {offers.filter(offer => offer.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(offer => <Pressable key={offer.id} accessibilityRole="button"
        accessibilityLabel={`${offer.name}の分類を選ぶ`} accessibilityState={{ selected: selectedId === offer.id, disabled: busy }} disabled={busy}
        onPress={() => { if (!locked()) setSelectedId(offer.id); }} style={[s.productChoice, selectedId === offer.id && s.selected]}>
        <Text style={styles.label}>{offer.name}</Text><Muted>{sections.find(section => section.offerIds.includes(offer.id))?.title || '未分類'} ・ {offer.published ? '公開中' : '下書き'}</Muted>
      </Pressable>)}
      {!offers.length && <Muted>先にお菓子を追加すると、分類に振り分けられます。</Muted>}
    </>}
    {mode === 'preview' && <><Muted>公開中の商品の表示を確認できます。商品カードをタップしても、このプレビューでは取り置きへ進みません。</Muted><MenuProductGrid offers={offers} layout={draft} disabled onSelect={() => {}} /></>}
    <View style={s.saveArea}>
      <Button label="表示設定を保存" testID="menu-layout-save" loading={busy} disabled={cannotSave}
        onPress={() => {
          if (cannotSave || locked()) return;
          saveStarted.current = true;
          const completion = onSave({ expectedVersion: baseVersion, unassignedColumns, sections: sections.map(section => ({ ...section, title: section.title.trim(), description: section.description.trim(), offerIds: [...section.offerIds] })) });
          // A fast failure can be batched without ever rendering busy=true.
          void completion.then(() => { saveStarted.current = false; }, () => { saveStarted.current = false; });
        }} />
      <Button label="表示設定の編集を閉じる" variant="ghost" disabled={busy} onPress={() => { if (!locked()) onCancel(); }} />
    </View>
  </View>;
}

const s = StyleSheet.create({
  editor: { gap: 18 }, box: { borderWidth: 1, borderColor: theme.line, backgroundColor: theme.white, borderRadius: 14, padding: 12, gap: 12 },
  tabs: { flexDirection: 'row', gap: 5 }, tab: { flex: 1, minWidth: 0, minHeight: 54, borderWidth: 1, borderColor: theme.line, borderRadius: 10, paddingHorizontal: 5, paddingVertical: 10, alignItems: 'center', justifyContent: 'center' },
  tabLabel: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 20, color: theme.green, fontWeight: '600', textAlign: 'center' }, selected: { borderColor: theme.green, backgroundColor: theme.pale },
  columns: { flexDirection: 'row', gap: 8 }, columnButton: { flex: 1, minWidth: 0, minHeight: 65, borderWidth: 1, borderColor: theme.line, borderRadius: 10, padding: 8, alignItems: 'center', justifyContent: 'center', gap: 5 },
  columnIllustration: { flexDirection: 'row', gap: 3, alignSelf: 'stretch', height: 17 }, columnTile: { flex: 1, minWidth: 0, borderRadius: 3, backgroundColor: '#E8DADE' }, columnTileSelected: { backgroundColor: theme.green },
  columnLabel: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 21, color: theme.green, fontWeight: '600' }, sectionNumber: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 22, color: theme.green, fontWeight: '600' },
  actions: { flexDirection: 'row', gap: 8 }, action: { flex: 1, minWidth: 0, paddingHorizontal: 8 }, choices: { gap: 8 }, productChoice: { borderWidth: 1, borderColor: theme.line, borderRadius: 12, padding: 12, gap: 4, minHeight: 64 },
  saveArea: { gap: 10, paddingTop: 10, borderTopWidth: 1, borderTopColor: theme.line }, warning: { backgroundColor: '#FFF2E4', borderRadius: 12, padding: 12, gap: 8 }, notice: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 23, color: theme.green },
});
