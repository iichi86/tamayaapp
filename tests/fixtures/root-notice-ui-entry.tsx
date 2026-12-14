/** Actual application root with invented transport. No Firebase, storage or notification service. */
import React from 'react';
import { createRoot } from 'react-dom/client';
import type { ServerMember, ServerNotice, StoreInfo } from '../../shared/contracts';
import type { CommerceApi, PickupReservation } from '../../shared/commerce';
import type { NotificationTarget } from '../../src/production/pushNotificationCore';
import type { AuthPort, ProductionApi } from '../../src/production/ports';
import { ProductionApp } from '../../src/production/ProductionApp';
import { emitFixturePush } from './root-notice-push-mock';

const clone = <T,>(value: T): T => structuredClone(value);
const store: StoreInfo = { id: 'tamaya', name: '確認用のお店', area: '', address: null, phone: null, hours: null, informationSource: null,
  products: [], operator: { name: '確認用運営', phone: '', email: null },
  reward: { version: 'fixture', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo', benefit: { kind: 'item', label: '試験用の特典' },
    minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0, eligibleProducts: [], combinationRule: null, operationsEnabled: true },
  legal: { termsVersion: 'fixture', privacyVersion: 'fixture', termsText: '確認用の規約', privacyText: '確認用の方針', supportText: '', privacyUrl: null, supportUrl: null } };
let member: ServerMember = { id: 'root-notice-member', number: 'FIXTURE0001', nickname: '確認用の会員', stamps: 0, createdAt: '2026-12-14T00:00:00.000Z', stampHistory: [], coupons: [] };
const presentation = { qr: 'tamaya-member:v2.Zml4dHVyZQ.c2lnbmF0dXJl', kind: 'member' as const, expiresAt: null };
let notices: ServerNotice[] = [{ id: 'notice-initial', title: '最初のお知らせ', body: '最初の公開本文です。', updatedAt: '2026-12-14T00:00:00.000Z', version: 1 }];
let noticeReads = 0, memberReads = 0, qrReads = 0, nicknameWrites = 0, failReads = 0, holdNickname = false;
let nicknameRelease: (() => void) | null = null;
const authSnapshot = { loading: false, user: { uid: 'root-notice-user', email: 'fixture@example.test', emailVerified: true } };
const noop = async () => {};
const auth: AuthPort = { subscribe: () => () => {}, getSnapshot: () => authSnapshot, signIn: noop, signUp: noop, sendVerification: noop,
  resetPassword: noop, reloadUser: noop, signOut: noop, reauthenticate: noop, getIdToken: async () => 'fixture-token' };
const reservation: PickupReservation = { id: 'root-reservation', offerId: 'fixture-offer', productName: '確認用のお菓子', quantity: 1, unitPriceYen: 300, totalAmountYen: 300,
  desiredPickupAt: new Date(Date.now() + 86_400_000).toISOString(), customerName: '確認用の氏名', customerPhone: '09000000000', note: '', status: 'approved', version: 1,
  createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z', customer: null };
const commerce = { getCapabilities: async () => ({ schemaReady: true, reservationsEnabled: true, paymentMode: 'in_store', pushEnabled: true,
  chatEnabled: true, noticePushEnabled: true, unavailableReason: null, pickupLifecycleReady: true, pickupLifecycleVersion: 1, pickupPolicyVersion: '2026-12-10-1' }),
  listOffers: async () => [], listMyReservations: async () => [clone(reservation)] } as unknown as CommerceApi;
const api = { commerce, store: async () => clone(store), notices: async () => {
  noticeReads++; if (failReads > 0) { failReads--; throw new Error('確認用のお知らせ取得失敗'); } return clone(notices);
}, me: async () => { memberReads++; return { member: clone(member), staff: null, memberPresentation: clone(presentation) }; },
  qr: async () => { qrReads++; return clone(presentation); }, updateNickname: async (nickname: string) => {
    nicknameWrites++; if (holdNickname) { holdNickname = false; await new Promise<void>(resolve => { nicknameRelease = resolve; }); }
    member = { ...member, nickname }; return clone(member);
  } } as ProductionApi;
const controls = {
  state: () => ({ noticeReads, memberReads, qrReads, nicknameWrites, pendingNickname: nicknameRelease !== null }),
  publish: (id: string, title: string, body: string) => { notices = [{ id, title, body, updatedAt: new Date().toISOString(), version: 1 }, ...notices.filter(row => row.id !== id)]; },
  emit: (target: NotificationTarget, source: 'received' | 'response') => emitFixturePush(target, source),
  failNextNotices: () => { failReads++; }, holdNickname: () => { holdNickname = true; },
  releaseNickname: () => { const release = nicknameRelease; nicknameRelease = null; release?.(); },
};
declare global { interface Window { rootNoticeFixture: typeof controls } }
window.rootNoticeFixture = controls;
createRoot(document.getElementById('root')!).render(<ProductionApp api={api} auth={auth} />);
