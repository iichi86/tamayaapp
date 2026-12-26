/** The real browser scanner and staff screen, with synthetic camera/API only. */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { Scanner } from '../../src/screens/Scanner';
import { Scanner as NativeScanner } from '../../src/screens/Scanner.native';
import { ProductionStaffScreen } from '../../src/production/ProductionStaffScreen';
import { Button } from '../../src/ui';
import { BackButton } from '../../src/components/BackButton';
import { ScreenNavigationProvider, useScreenNavigation } from '../../src/production/ScreenNavigation';
import type { ProductionApi } from '../../src/production/ports';
import type { ServerMember, StoreInfo } from '../../shared/contracts';

const store: StoreInfo = {
  id: 'fixture', name: 'カメラ確認専用店舗', area: '', address: null, phone: null, hours: null, informationSource: null,
  products: [], operator: { name: '確認用', phone: '', email: null },
  reward: { version: 'fixture', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo',
    benefit: { kind: 'item', label: '確認用の生菓子' }, minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0,
    eligibleProducts: ['生菓子'], combinationRule: '確認用', operationsEnabled: true },
  legal: { termsVersion: 'fixture', privacyVersion: 'fixture', termsText: '', privacyText: '', supportText: '', privacyUrl: null, supportUrl: null },
};
const member: ServerMember = { id: 'camera-member', number: '000001', nickname: 'カメラ確認会員', stamps: 0,
  createdAt: '2026-12-22T00:00:00Z', stampHistory: [], coupons: [] };
const reads: string[] = [], scans: string[] = [], standalone: string[] = [];
let disableRewards = () => {};
let closeCount = 0, busy = false, held = false, release: (() => void) | null = null, remove = () => {};
const api = {
  stats: async () => ({ members: 1, stampsToday: 0, redemptionsToday: 0 }), notices: async () => [],
  staffMembers: async (query: string) => { reads.push(query); return [member]; }, staffMember: async () => member,
  scanAndGrantStamp: async (raw: string) => {
    scans.push(raw);
    if (held) await new Promise<void>(resolve => { release = () => { release = null; resolve(); }; });
    return { member: { ...member, stamps: 1 }, coupon: null };
  },
  resolveQr: async () => { throw new Error('The successful camera scan must not fall back to another member.'); },
} as unknown as ProductionApi;

function Fixture() {
  const [open, setOpen] = useState(true);
  remove = () => setOpen(false);
  const navigation = useScreenNavigation('web-camera');
  const params = new URLSearchParams(location.search);
  const staff = params.has('staff');
  const [operationsEnabled, setOperationsEnabled] = useState(!params.has('disabled'));
  disableRewards = () => setOperationsEnabled(false);
  const TestScanner = params.has('native') ? NativeScanner : Scanner;
  return <SafeAreaProvider><ScreenNavigationProvider controller={navigation}>
    {staff ? <View style={{ height: '100vh' as never, maxWidth: 480, width: '100%', alignSelf: 'center' }}>
      <View style={{ height: 60 }}>{navigation.back && <BackButton testID="fixture-camera-back" disabled={navigation.back.disabled} onPress={navigation.back.onBack} />}</View>
      <ProductionStaffScreen startWithScanner api={api}
        store={operationsEnabled ? store : { ...store, reward: { ...store.reward, operationsEnabled } }} staff={{ uid: 'camera-staff', role: 'staff', active: true }}
        onChanged={async () => {}} onBack={() => {}} onBusyChange={value => { busy = value; }} />
    </View> : <View style={{ padding: 16, gap: 16, maxWidth: 480, width: '100%', alignSelf: 'center' }}>
      {open ? <TestScanner autoStart={params.has('auto')} onScan={raw => { standalone.push(raw); }} onClose={() => { closeCount++; setOpen(false); }} />
        : <Button label="カメラを開く" onPress={() => setOpen(true)} />}
    </View>}
  </ScreenNavigationProvider></SafeAreaProvider>;
}

const controls = {
  state: () => ({ reads, scans, standalone, closeCount, busy, pending: Boolean(release) }),
  disableRewards: () => disableRewards(), unmount: () => remove(), hold: () => { held = true; }, release: () => release?.(),
};
declare global { interface Window { cameraFixture: typeof controls } }
window.cameraFixture = controls;
createRoot(document.getElementById('root')!).render(
  new URLSearchParams(location.search).has('strict') ? <React.StrictMode><Fixture /></React.StrictMode> : <Fixture />,
);
