import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AccountSnapshot, ServerMember, StoreInfo } from '../shared/contracts';

// The actual Expo UI, Firebase Auth emulator and disposable PostgreSQL/API are
// joined here. No route interception or live customer/service credentials.
const serverRequire = createRequire(resolve(process.cwd(), 'server/package.json'));
const { Pool } = serverRequire('pg');
const { initializeApp, getApps } = serverRequire('firebase-admin/app');
const { getAuth } = serverRequire('firebase-admin/auth');
const projectId = 'demo-tamaya-production';
const authBase = 'http://127.0.0.1:9099';
const apiBase = 'http://127.0.0.1:3002/v1/stores/tamaya';
const dbUrl = 'postgresql://tamaya_local:local-validation-only@127.0.0.1:54330/tamaya_local';
const password = 'BirthdayLocalOnly-2026';
const runId = randomUUID();
const fixtures = {
  customer: { uid: `birthday-customer-${runId}`, email: `birthday-customer-${runId}@example.test`, nickname: '誕生日試験の会員' },
  staff: { uid: `birthday-staff-${runId}`, email: `birthday-staff-${runId}@example.test`, nickname: '誕生日試験スタッフ' },
};
let store: StoreInfo;
let customerMember: ServerMember;
let customerToken: string;

async function authSignIn(email: string): Promise<string> {
  const response = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=local-emulator-only`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  expect(response.status, 'The real disposable emulator authenticates the birthday fixture').toBe(200);
  return (await response.json()).idToken;
}
async function apiRequest(path: string, token?: string, init: RequestInit = {}) {
  return fetch(apiBase + path, {
    ...init, headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID(),
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers },
  });
}
async function account(): Promise<AccountSnapshot> {
  const response = await apiRequest('/me', customerToken); expect(response.status).toBe(200); return response.json();
}
function isApiPath(url: string, path: string) { return url.split('?')[0] === apiBase + path; }
async function login(browser: Browser, email: string, verifyPasswordToggle = false): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext({ viewport: { width: 390, height: 1000 } });
  const page = await context.newPage();
  await page.goto('/'); await page.getByRole('tab', { name: '会員証', exact: true }).click();
  await page.getByRole('textbox', { name: 'メールアドレス', exact: true }).fill(email);
  const field = page.getByLabel('パスワード', { exact: true }); await field.fill(password);
  if (verifyPasswordToggle) {
    await expect(field).toHaveJSProperty('type', 'password');
    await page.getByRole('button', { name: 'パスワードを表示する', exact: true }).click();
    await expect(field).toHaveJSProperty('type', 'text'); await expect(field).toHaveValue(password);
    await page.getByRole('button', { name: 'パスワードを隠す', exact: true }).click();
    await expect(field).toHaveJSProperty('type', 'password'); await expect(field).toHaveValue(password);
  }
  await page.getByRole('button', { name: 'ログインする', exact: true }).click();
  await expect(page.getByRole('button', { name: 'ログインする', exact: true })).toHaveCount(0);
  return { page, context };
}
async function staffMemberScreen(page: Page) {
  await page.getByRole('button', { name: 'アカウントと設定を開く', exact: true }).click();
  await page.getByRole('button', { name: '店舗スタッフの画面へ', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'お店の管理', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '会員証・スタンプ', exact: true }).click();
  await page.getByRole('textbox', { name: '会員番号またはニックネーム', exact: true }).fill(customerMember.number);
  await page.getByRole('button', { name: '会員を検索する', exact: true }).click();
  await page.getByRole('button', { name: `${customerMember.nickname}さんの会員情報を開く`, exact: true }).click();
}
async function capture(page: Page, name: string) {
  const captures = resolve('test-results/production/captures');
  mkdirSync(captures, { recursive: true });
  await page.screenshot({ path: resolve(captures, `${name}.png`), animations: 'disabled' });
}

test.beforeAll(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  const admin = getApps().find((app: { name: string }) => app.name === 'birthday-browser-tests')
    ?? initializeApp({ projectId }, 'birthday-browser-tests');
  const auth = getAuth(admin);
  const storeResponse = await apiRequest(''); expect(storeResponse.status).toBe(200); store = await storeResponse.json();
  for (const fixture of Object.values(fixtures)) {
    // Unique identities keep this suite independent; never clear another suite's tables/users.
    await auth.createUser({ uid: fixture.uid, email: fixture.email, password, emailVerified: true });
    const token = await authSignIn(fixture.email);
    const response = await apiRequest('/me/register', token, { method: 'POST', body: JSON.stringify({
      nickname: fixture.nickname, acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion,
    }) });
    expect(response.status, 'Membership registration needs no birthday date or month').toBe(200);
    if (fixture === fixtures.customer) { customerMember = await response.json(); customerToken = token; }
  }
  const pool = new Pool({ connectionString: dbUrl });
  try { await pool.query("INSERT INTO tamaya.staff(store_id,uid,role,active) VALUES('tamaya',$1,'staff',true)", [fixtures.staff.uid]); }
  finally { await pool.end(); }
});

test('real birthday registration issues 300 yen once and staff confirm the 500 yen condition before using it', async ({ browser }) => {
  const initial = await account();
  expect(initial.birthday).toMatchObject({ ready: true, month: null });
  expect(initial.member?.coupons.filter(coupon => coupon.source === 'birthday')).toHaveLength(0);
  const customer = await login(browser, fixtures.customer.email, true);
  const staff = await login(browser, fixtures.staff.email);
  const birthdayRequests: { path: string; body: unknown }[] = [];
  const staffRedemptions: { path: string; body: unknown }[] = [];
  customer.page.on('request', request => {
    if (request.method() === 'POST' && isApiPath(request.url(), '/me/birthday')) birthdayRequests.push({ path: request.url(), body: request.postDataJSON() });
  });
  staff.page.on('request', request => {
    if (request.method() === 'POST' && /\/staff\/coupons\/[^/]+\/redeem(?:-birthday)?(?:\?|$)/.test(request.url())) staffRedemptions.push({ path: request.url(), body: request.postDataJSON() });
  });
  try {
    const japanNow = new Date(Date.now() + 9 * 3_600_000);
    const month = japanNow.getUTCMonth() + 1;
    const year = japanNow.getUTCFullYear();
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const inclusiveDeadline = `${year}/${month}/${lastDay} 23:59`;
    const expectedExpiry = new Date(Date.UTC(year, month, 1) - 9 * 3_600_000).toISOString();
    await customer.page.getByRole('tab', { name: '特典', exact: true }).click();
    const card = customer.page.getByTestId('birthday-reward-card');
    await expect(card.getByText('お誕生日特典', { exact: true })).toBeVisible();
    await card.getByRole('button', { name: `誕生月を${month}月にする`, exact: true }).click();
    const registerButton = card.getByRole('button', { name: `${month}月を登録する`, exact: true });
    await expect(registerButton).toBeDisabled();
    await card.getByRole('checkbox', { name: '誕生月の利用について確認し、利用規約とプライバシーポリシーに同意する', exact: true }).click();
    const registrationResponse = customer.page.waitForResponse(response => isApiPath(response.url(), '/me/birthday') && response.request().method() === 'POST');
    await registerButton.click();
    const result = await registrationResponse; expect(result.status()).toBe(200);
    const registered = await result.json() as AccountSnapshot;
    expect(registered.birthday).toEqual({ ready: true, month, year });
    expect(registered.member?.stamps).toBe(initial.member!.stamps);
    const birthdays = registered.member!.coupons.filter(coupon => coupon.source === 'birthday');
    expect(birthdays).toHaveLength(1);
    const coupon = birthdays[0];
    expect(coupon).toMatchObject({ status: 'available', source: 'birthday', birthdayYear: year,
      benefit: { kind: 'yen', value: 300 }, redemptionMinimumPurchaseYen: 500, expiresAt: expectedExpiry });
    await expect(card.getByText('登録した誕生月', { exact: true })).toBeVisible();
    const couponButton = customer.page.getByRole('button', { name: `${coupon.benefit.label}、未使用。詳細を開く`, exact: true });
    await expect(couponButton).toBeVisible();
    await expect(couponButton.getByText('有効期限', { exact: true })).toBeVisible();
    await expect(couponButton.getByText(inclusiveDeadline, { exact: true })).toBeVisible();
    expect(birthdayRequests).toEqual([{ path: apiBase + '/me/birthday', body: { month,
      acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion } }]);
    await couponButton.click();
    const customerDialog = customer.page.getByRole('dialog');
    await expect(customerDialog.getByText('割引前の税込500円以上のお買い上げ時に300円引き', { exact: true })).toBeVisible();
    await expect(customerDialog.getByText('未使用', { exact: true })).toBeVisible();
    await expect(customerDialog.getByText(`有効期限 ${inclusiveDeadline}`, { exact: true })).toBeVisible();
    await capture(customer.page, 'birthday-coupon-details');

    await staffMemberScreen(staff.page);
    await expect(staff.page.getByRole('textbox', { name: '特典利用時のお会計金額（円）', exact: true })).toHaveCount(0);
    await staff.page.getByRole('button', { name: '誕生日クーポンの使用確認へ', exact: true }).click();
    const staffDialog = staff.page.getByRole('dialog');
    const confirmation = staffDialog.getByRole('checkbox', { name: '割引前の税込500円以上のお買い上げを確認しました', exact: true });
    const useButton = staffDialog.getByRole('button', { name: '確認して使用済みにする', exact: true });
    await expect(staffDialog.getByText(`有効期限 ${inclusiveDeadline}:59まで。誕生日月に1回だけ使えます。`, { exact: true })).toBeVisible();
    await expect(useButton).toBeDisabled();
    await confirmation.click(); await expect(useButton).toBeEnabled();
    await staffDialog.getByRole('button', { name: 'キャンセル', exact: true }).click();
    await expect(staff.page.getByRole('dialog')).toHaveCount(0);
    expect(staffRedemptions, 'Cancelling confirmation sends no redemption request').toHaveLength(0);
    await staff.page.getByRole('button', { name: '誕生日クーポンの使用確認へ', exact: true }).click();
    await expect(confirmation).toHaveAttribute('aria-checked', 'false'); await expect(useButton).toBeDisabled();
    await confirmation.click();
    await capture(staff.page, 'birthday-staff-confirmation');
    const redeemedResponse = staff.page.waitForResponse(response => isApiPath(response.url(), `/staff/coupons/${coupon.id}/redeem-birthday`) && response.request().method() === 'POST');
    await useButton.click(); const redeemed = await redeemedResponse; expect(redeemed.status()).toBe(200);
    await expect(staff.page.getByText('お誕生日300円クーポンを使用済みにしました。', { exact: true })).toBeVisible();
    expect(staffRedemptions).toEqual([{ path: `${apiBase}/staff/coupons/${coupon.id}/redeem-birthday`, body: { eligiblePurchaseConfirmed: true } }]);

    const pool = new Pool({ connectionString: dbUrl });
    try {
      const stored = (await pool.query('SELECT used_at,used_purchase_amount_yen FROM tamaya.coupons WHERE id=$1 AND store_id=\'tamaya\'', [coupon.id])).rows[0];
      expect(stored.used_at).not.toBeNull(); expect(stored.used_purchase_amount_yen, 'Do not invent a purchase amount when staff confirm the threshold').toBeNull();
      const issued = await pool.query('SELECT coupon_id FROM tamaya.birthday_coupon_issues WHERE store_id=\'tamaya\' AND member_id=$1 AND issue_year=$2', [customerMember.id, year]);
      expect(issued.rows).toEqual([{ coupon_id: coupon.id }]);
      expect((await pool.query('SELECT COUNT(*)::int AS count FROM tamaya.stamp_events WHERE store_id=\'tamaya\' AND member_id=$1', [customerMember.id])).rows[0].count).toBe(initial.member!.stampHistory.length);
    } finally { await pool.end(); }
    const latest = await account();
    expect(latest.member!.stamps).toBe(initial.member!.stamps);
    expect(latest.member!.coupons.filter(value => value.source === 'birthday')).toHaveLength(1);
    expect(latest.member!.coupons.find(value => value.id === coupon.id)?.status).toBe('used');
    // Keep the customer's coupon detail open while the other authenticated session redeems it.
    await customer.page.evaluate(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')); });
    await expect(customerDialog.getByText('使用済み', { exact: true })).toBeVisible({ timeout: 40_000 });
    await expect(customerDialog.getByText('この特典は利用できません。', { exact: true })).toBeVisible();
    expect(staffRedemptions, 'Foreground refresh and disabled used-state controls cannot redeem again').toHaveLength(1);
  } finally { await customer.context.close(); await staff.context.close(); }
});
