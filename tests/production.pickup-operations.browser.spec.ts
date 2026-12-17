import { expect, test, type Browser, type Page } from '@playwright/test';
import { pullToRefresh } from './helpers/pull-to-refresh.mjs';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { StoreInfo } from '../shared/contracts';
import type { PickupOffer, PickupReservation, PickupStaffDashboard, StaffReservationPage } from '../shared/commerce';

// Genuine UI + Firebase emulator + disposable PostgreSQL. No production identity
// or notification provider is contacted, and no customer response is intercepted.
const serverRequire = createRequire(resolve(process.cwd(), 'server/package.json'));
const { Pool } = serverRequire('pg');
const { initializeApp, getApps } = serverRequire('firebase-admin/app');
const { getAuth } = serverRequire('firebase-admin/auth');
const apiBase = 'http://127.0.0.1:3002/v1/stores/tamaya';
const authBase = 'http://127.0.0.1:9099';
const projectId = 'demo-tamaya-production';
const dbUrl = 'postgresql://tamaya_local:local-validation-only@127.0.0.1:54330/tamaya_local';
const password = 'PickupOperationsOnly-2026';
const runId = randomUUID();
const people = {
  customer: { uid: `operations-customer-${runId}`, email: `operations-customer-${runId}@example.test`, nickname: 'お渡し確認の会員' },
  staff: { uid: `operations-staff-${runId}`, email: `operations-staff-${runId}@example.test`, nickname: 'お渡し確認スタッフ' },
};
const reservationIds: string[] = [];
let customerToken: string;
let staffToken: string;
let offer: PickupOffer;
let customerMemberId: string;

async function signIn(email: string): Promise<string> {
  const response = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=local-emulator-only`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  expect(response.status).toBe(200); return (await response.json()).idToken;
}
async function request(path: string, token: string, init: RequestInit = {}) {
  return fetch(apiBase + path, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`,
    'idempotency-key': randomUUID(), ...init.headers } });
}
async function dashboard(): Promise<PickupStaffDashboard> {
  const response = await request('/commerce/staff/dashboard', staffToken); expect(response.status).toBe(200); return response.json();
}
async function customerRows(): Promise<PickupReservation[]> {
  const response = await request('/commerce/me/reservations', customerToken); expect(response.status).toBe(200); return response.json();
}
async function login(browser: Browser, email: string) {
  const context = await browser.newContext({ viewport: { width: 390, height: 1000 } });
  const page = await context.newPage();
  await page.goto('/'); await page.getByRole('tab', { name: '会員証', exact: true }).click();
  await page.getByRole('textbox', { name: 'メールアドレス', exact: true }).fill(email);
  await page.getByLabel('パスワード', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'ログインする', exact: true }).click();
  await expect(page.getByRole('button', { name: 'ログインする', exact: true })).toHaveCount(0);
  return { page, context };
}
async function staffContents(page: Page) {
  await page.getByRole('button', { name: 'アカウントと設定を開く', exact: true }).click();
  await page.getByRole('button', { name: '店舗スタッフの画面へ', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '今日のお渡し一覧', exact: true })).toBeVisible();
}
async function capture(page: Page, name: string) {
  const directory = resolve('test-results/production/captures'); mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: resolve(directory, `${name}.png`), animations: 'disabled' });
}

test.beforeAll(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  const admin = getApps().find((app: { name: string }) => app.name === 'pickup-operations-browser')
    ?? initializeApp({ projectId }, 'pickup-operations-browser');
  const auth = getAuth(admin);
  const store = await (await fetch(apiBase)).json() as StoreInfo;
  for (const person of Object.values(people)) {
    await auth.createUser({ uid: person.uid, email: person.email, password, emailVerified: true });
    const token = await signIn(person.email);
    const response = await request('/me/register', token, { method: 'POST', body: JSON.stringify({ nickname: person.nickname,
      acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion }) });
    expect(response.status).toBe(200);
    if (person === people.customer) { customerToken = token; customerMemberId = (await response.json()).id; }
    else staffToken = token;
  }
  const pool = new Pool({ connectionString: dbUrl });
  try { await pool.query("INSERT INTO tamaya.staff(store_id,uid,role,active) VALUES('tamaya',$1,'staff',true)", [people.staff.uid]); }
  finally { await pool.end(); }
  const response = await request('/commerce/staff/offers', staffToken, { method: 'POST', body: JSON.stringify({
    name: `お渡し確認どら焼き-${runId.slice(0, 6)}`, description: '架空の連携確認商品', priceYen: 300, published: true }) });
  expect(response.status).toBe(200); offer = await response.json();
});

test.afterAll(async () => {
  // Remove only this test's synthetic pickup records so other staff UI suites
  // retain their independent counts. Never truncate another test's records.
  const pool = new Pool({ connectionString: dbUrl });
  try {
    if (reservationIds.length) {
      await pool.query("DELETE FROM tamaya.push_deliveries WHERE store_id='tamaya' AND data->>'reservationId'=ANY($1::text[])", [reservationIds]);
      await pool.query("DELETE FROM tamaya.pickup_reservations WHERE store_id='tamaya' AND id=ANY($1::uuid[])", [reservationIds]);
    }
  } finally { await pool.end(); }
});

test('customer accepts the new rule, staff stop cancellation, and a held overdue booking keeps its chat', async ({ browser }) => {
  const customer = await login(browser, people.customer.email);
  const staff = await login(browser, people.staff.email);
  const baseline = await dashboard();
  try {
    await customer.page.getByRole('tab', { name: 'メニューリスト', exact: true }).click();
    await customer.page.getByRole('button', { name: `${offer.name}を選ぶ`, exact: true }).click();
    await customer.page.getByRole('textbox', { name: 'お名前（必須）', exact: true }).fill('架空 お渡し太郎');
    await customer.page.getByRole('textbox', { name: '電話番号（必須）', exact: true }).fill('09000009999');
    const future = new Date(Date.now() + 60 * 60_000 + 9 * 3_600_000).toISOString();
    await customer.page.getByRole('textbox', { name: '受取希望日（YYYY-MM-DD）', exact: true }).fill(future.slice(0, 10));
    await customer.page.getByRole('textbox', { name: '受取希望時刻（HH:mm・日本時間）', exact: true }).fill(future.slice(11, 16));
    const submit = customer.page.getByRole('button', { name: 'この内容で取り置きを依頼', exact: true });
    await expect(submit).toBeDisabled();
    await customer.page.getByRole('checkbox', { name: '受取時刻30分後の自動キャンセルについて確認し、同意する', exact: true }).click();
    const saved = customer.page.waitForResponse(response => response.url() === apiBase + '/commerce/me/reservations' && response.request().method() === 'POST');
    await submit.click(); const response = await saved; expect(response.status()).toBe(200);
    let booking = await response.json() as PickupReservation; reservationIds.push(booking.id);
    expect(booking.lifecycle).toMatchObject({ policyVersion: '2026-12-10-1', autoCancelPaused: false, autoCancelledAt: null });
    expect(Date.parse(booking.lifecycle!.autoCancelAt) - Date.parse(booking.desiredPickupAt)).toBe(30 * 60_000);
    expect((await dashboard()).counts.requested).toBe(baseline.counts.requested + 1);

    await staffContents(staff.page);
    await expect(staff.page.getByText(`確認待ち ${baseline.counts.requested + 1}件`, { exact: true }).first()).toBeVisible();
    await capture(staff.page, 'pickup-operations-contents-390');
    await staff.page.getByRole('button', { name: 'お客様からの取り置き依頼', exact: true }).click();
    const row = staff.page.getByTestId(`staff-reservation-${booking.id}`);
    await row.getByRole('button', { name: '取り置きを承認する', exact: true }).click();
    await expect(row.getByRole('button', { name: 'お渡し完了にする', exact: true })).toBeVisible();
    await row.getByRole('button', { name: '自動キャンセルを停止', exact: true }).click();
    await expect(row.getByText(/^自動キャンセル停止中。/).first()).toBeVisible();
    booking = (await customerRows()).find(item => item.id === booking.id)!;
    expect(booking.lifecycle?.autoCancelPaused).toBe(true);

    const todayPool = new Pool({ connectionString: dbUrl });
    try { await todayPool.query("UPDATE tamaya.pickup_reservations SET desired_pickup_at=(date_trunc('day',clock_timestamp() AT TIME ZONE 'Asia/Tokyo')+interval '12 hours') AT TIME ZONE 'Asia/Tokyo' WHERE store_id='tamaya' AND id=$1", [booking.id]); }
    finally { await todayPool.end(); }
    await staff.page.getByRole('button', { name: '目次へ戻る', exact: true }).click();
    await staff.page.getByRole('button', { name: '今日のお渡し一覧', exact: true }).click();
    await expect(row).toBeVisible();
    await capture(staff.page, 'pickup-today-list-390');
    await staff.page.getByRole('button', { name: '目次へ戻る', exact: true }).click();
    await staff.page.getByRole('button', { name: 'お客様からの取り置き依頼', exact: true }).click();
    const pool = new Pool({ connectionString: dbUrl });
    const past = new Date(Date.now() - 40 * 60_000);
    try { await pool.query("UPDATE tamaya.pickup_reservations SET desired_pickup_at=$2 WHERE store_id='tamaya' AND id=$1", [booking.id, past]); }
    finally { await pool.end(); }
    await pullToRefresh(staff.page, 'staff-scroll');
    await expect(row.getByRole('button', { name: 'お渡し完了にする', exact: true })).toBeVisible();
    expect((await dashboard()).counts.held).toBeGreaterThanOrEqual(1);
    await staff.page.setViewportSize({ width: 320, height: 1000 });
    await row.scrollIntoViewIfNeeded(); await capture(staff.page, 'pickup-held-overdue-320');

    const message = await request(`/commerce/me/reservations/${booking.id}/messages`, customerToken,
      { method: 'POST', body: JSON.stringify({ text: '遅れて到着します。取り置きの継続をお願いします。' }) });
    expect(message.status).toBe(200);
    await row.getByRole('button', { name: '自動キャンセル再開の確認へ', exact: true }).click();
    await expect(staff.page.getByText(/再開すると.*キャンセル|30分.*過ぎ/).first()).toBeVisible();
    await staff.page.getByRole('button', { name: '再開して自動キャンセルする', exact: true }).click();
    await expect.poll(async () => (await customerRows()).find(item => item.id === booking.id)?.status).toBe('cancelled');
    const cancelled = (await customerRows()).find(item => item.id === booking.id)!;
    expect(cancelled.lifecycle?.autoCancelledAt).not.toBeNull();
    const history = await request(`/commerce/me/reservations/${booking.id}/messages`, customerToken);
    expect(history.status).toBe(200);
    expect((await history.json()).messages).toEqual(expect.arrayContaining([expect.objectContaining({ text: '遅れて到着します。取り置きの継続をお願いします。' })]));
  } finally { await customer.context.close(); await staff.context.close(); }
});

test('today and pending totals cover more than a hundred open bookings, and staff can load the next page', async ({ browser }) => {
  const pool = new Pool({ connectionString: dbUrl });
  const ids = Array.from({ length: 101 }, () => randomUUID()); reservationIds.push(...ids);
  const baseline = await dashboard();
  try {
    await pool.query(`INSERT INTO tamaya.pickup_reservations
      (id,store_id,member_id,offer_id,product_name,unit_price_yen,quantity,total_amount_yen,desired_pickup_at,note,customer_name,customer_phone,status,version,created_at,updated_at,pickup_policy_version,auto_cancel_paused,auto_cancel_paused_at)
      SELECT value,'tamaya',$2,$3,'架空の大量受付確認商品',300,1,300,
      (date_trunc('day',clock_timestamp() AT TIME ZONE 'Asia/Tokyo')+interval '12 hours') AT TIME ZONE 'Asia/Tokyo','',
      '件数確認の架空会員','09000008888','requested',1,clock_timestamp(),clock_timestamp(),
      '2026-12-10-1',true,clock_timestamp()
      FROM unnest($1::uuid[]) AS value`, [ids, customerMemberId, offer.id]);
  } finally { await pool.end(); }
  const summary = await dashboard();
  expect(summary.counts.requested).toBe(baseline.counts.requested + 101);
  expect(summary.counts.today).toBe(baseline.counts.today + 101);
  expect(summary.counts.held).toBe(baseline.counts.held + 101);
  const first = await request('/commerce/staff/reservations/page?filter=requested', staffToken);
  expect(first.status).toBe(200); const pageOne = await first.json() as StaffReservationPage;
  expect(pageOne.total).toBe(summary.counts.requested); expect(pageOne.reservations).toHaveLength(100); expect(pageOne.nextCursor).not.toBeNull();
  const second = await request(`/commerce/staff/reservations/page?filter=requested&cursor=${encodeURIComponent(pageOne.nextCursor!)}`, staffToken);
  expect(second.status).toBe(200); const pageTwo = await second.json() as StaffReservationPage;
  expect(new Set([...pageOne.reservations, ...pageTwo.reservations].map(item => item.id)).size).toBe(pageOne.total);
  const staff = await login(browser, people.staff.email);
  try {
    await staffContents(staff.page);
    await expect(staff.page.getByText(`確認待ち ${summary.counts.requested}件`, { exact: true }).first()).toBeVisible();
    await staff.page.getByRole('button', { name: 'お客様からの取り置き依頼', exact: true }).click();
    await staff.page.getByRole('button', { name: `確認待ち ${summary.counts.requested}件`, exact: true }).click();
    await expect(staff.page.getByTestId(/^staff-reservation-/)).toHaveCount(100);
    await staff.page.getByRole('button', { name: '取り置きをさらに表示', exact: true }).click();
    await expect(staff.page.getByTestId(/^staff-reservation-/)).toHaveCount(summary.counts.requested);
  } finally { await staff.context.close(); }
});
