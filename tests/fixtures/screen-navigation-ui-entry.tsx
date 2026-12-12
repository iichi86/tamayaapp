import React, { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ScrollView, Text, TextInput, View } from 'react-native';
import { BackButton } from '../../src/components/BackButton';
import { Button } from '../../src/ui';
import { ScreenNavigationBoundary, ScreenNavigationProvider, ScreenScrollProvider, useRestorableScrollView, useScreenBack, useScreenNavigation, useScreenScroll } from '../../src/production/ScreenNavigation';

declare global { interface Window { navigationFixture: Record<string, (...args: never[]) => unknown> } }

function Layer({ active, disabled, priority, name, onBack }: { active: boolean; disabled: boolean; priority: number; name: string; onBack(): void }) {
  useScreenBack({ active, disabled, priority, label: name, onBack });
  return <Text>{name}</Text>;
}

function Fixture() {
  const [scope, setScope] = useState('account-a');
  const [deep, setDeep] = useState(true);
  const [visible, setVisible] = useState(true);
  const [disabled, setDisabled] = useState(false);
  const [draft, setDraft] = useState('初期');
  const [trail, setTrail] = useState<string[]>([]);
  const [route, setRoute] = useState('list');
  const [mounted, setMounted] = useState(true);
  const [rows, setRows] = useState(45);
  const navigation = useScreenNavigation(scope);
  const scroll = useRestorableScrollView(scope);
  const anchor = useRef(0);
  const stale = useRef<(() => void) | null>(null);
  const latest = useRef(navigation); latest.current = navigation;
  useLayoutEffect(() => {
    window.navigationFixture = {
      state: () => ({ trail, draft, route, scope, offset: scroll.controller.capture(), backLabel: navigation.back?.label, disabled: navigation.back?.disabled }),
      hide: () => setVisible(false), show: () => setVisible(true), disable: () => setDisabled(true), enable: () => setDisabled(false),
      closeDeep: () => setDeep(false), openDeep: () => setDeep(true), invoke: () => latest.current.back?.onBack(),
      remember: () => { stale.current = latest.current.back?.onBack ?? null; }, stale: () => stale.current?.(),
      switchScope: () => setScope(value => value === 'account-a' ? 'account-b' : 'account-a'),
      unmount: () => setMounted(false), remount: () => setMounted(true),
      openDetail: () => { anchor.current = scroll.controller.capture(); setRoute('detail'); scroll.controller.restore(0); },
      backToList: () => { setRoute('list'); scroll.controller.restore(anchor.current); },
      queuedScopeChange: () => {
        scroll.controller.restore(1500);
        // Commit the identity change before the deferred frame. An ordinary
        // setState from this test API may legitimately commit after that RAF;
        // this scenario specifically verifies cancellation after the commit.
        flushSync(() => setScope('new-scope'));
      },
      restore: () => scroll.controller.restore(1200), grow: () => setRows(65),
    };
  });
  return <ScreenNavigationProvider controller={navigation}>
    <ScreenScrollProvider controller={scroll.controller}>
      <View style={{ height: '100vh' as never, backgroundColor: '#FFFFFF' }}>
        <View testID="fixed-header" style={{ padding: 12, height: 72, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          {navigation.back && <BackButton disabled={navigation.back.disabled} hint={navigation.back.label} onPress={navigation.back.onBack} />}
          <Text>戻る操作の確認</Text>
        </View>
        <TextInput accessibilityLabel="入力内容" value={draft} onChangeText={setDraft} style={{ minHeight: 48, borderWidth: 1, marginHorizontal: 12, padding: 10 }} />
        <ScrollView ref={scroll.ref} testID="navigation-scroll" style={{ flex: 1 }} onScroll={scroll.onScroll} scrollEventThrottle={16} onContentSizeChange={scroll.onContentSizeChange}>
          {mounted && <>
            <Layer active priority={10} disabled={false} name="親画面" onBack={() => setTrail(value => [...value, `parent:${scope}`])} />
            <ScreenNavigationBoundary active={visible}>
              <Layer active={deep} disabled={disabled} priority={80} name="詳細画面" onBack={() => { setTrail(value => [...value, `deep:${scope}:${draft}`]); setDeep(false); }} />
            </ScreenNavigationBoundary>
          </>}
          {route === 'list' ? Array.from({ length: rows }, (_, index) => <View key={index} style={{ padding: 15, minHeight: 72, borderBottomWidth: 1, borderColor: '#E8D5DC' }}>
            <Button label={`商品${index + 1}を開く`} onPress={() => { anchor.current = scroll.controller.capture(); setRoute('detail'); scroll.controller.restore(0); }} />
          </View>) : <Detail onBack={() => { setRoute('list'); scroll.controller.restore(anchor.current); }} />}
        </ScrollView>
      </View>
    </ScreenScrollProvider>
  </ScreenNavigationProvider>;
}

function Detail({ onBack }: { onBack(): void }) {
  const scroll = useScreenScroll();
  useScreenBack({ priority: 100, label: '商品一覧に戻る', onBack });
  return <View style={{ minHeight: 2400, padding: 16, gap: 20 }}>
    <Text>商品の詳細</Text><Button label="詳細の下まで移動" onPress={() => scroll?.restore(1800)} />
    {Array.from({ length: 35 }, (_, index) => <Text key={index} style={{ minHeight: 52 }}>詳細の項目 {index + 1}</Text>)}
  </View>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
