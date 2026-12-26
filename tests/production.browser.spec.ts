import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import jsQR from 'jsqr';
import { pullToRefresh } from './helpers/pull-to-refresh.mjs';
import { PNG } from 'pngjs';
import type { ServerMember, StoreInfo } from '../shared/contracts';

// Only test-process code reads this local, disposable PostgreSQL fixture.
// The Expo bundle contains neither this URL nor Firebase Admin credentials.
const serverRequire = createRequire(resolve(process.cwd(), 'server/package.json'));
const { Pool } = serverRequire('pg');
const { initializeApp, getApps } = serverRequire('firebase-admin/app');
const { getAuth } = serverRequire('firebase-admin/auth');
const projectId = 'demo-tamaya-production';
const authBase = 'http://127.0.0.1:9099';
const apiBase = 'http://127.0.0.1:3002/v1/stores/tamaya';
const password = 'LocalTestOnly-2026';
const dbUrl = 'postgresql://tamaya_local:local-validation-only@127.0.0.1:54330/tamaya_local';
const fixtures = {
  owner: { uid: 'e2e-owner', email: 'owner@example.test' },
  staff: { uid: 'e2e-staff', email: 'staff@example.test' },
  four: { uid: 'e2e-four', email: 'four@example.test' },
  futureStaff: { uid: 'e2e-future-staff', email: 'futurestaff@example.test' },
  scan: { uid: 'e2e-scan', email: 'scan@example.test' },
};
let four: ServerMember;
let expiredCouponId: string;

async function authSignIn(email: string, currentPassword = password): Promise<{ idToken: string; localId: string }> {
  const response = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=local-emulator-only`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: currentPassword, returnSecureToken: true }),
  });
  expect(response.status, `Local Firebase login for ${email}`).toBe(200);
  return response.json();
}
async function apiRequest(path: string, token: string, init: RequestInit = {}) {
  return fetch(`${apiBase}${path}`, {
    ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'idempotency-key': randomUUID(), ...init.headers },
  });
}
async function me(email: string, currentPassword = password): Promise<ServerMember> {
  const token = await authSignIn(email, currentPassword);
  const response = await apiRequest('/me', token.idToken);
  expect(response.status).toBe(200);
  return (await response.json()).member;
}
async function closeNotice(page: Page, text?: string | RegExp) {
  if (text) await expect(page.getByText(text, { exact: typeof text === 'string' })).toBeVisible();
  await page.getByRole('button', { name: '閉じる', exact: true }).click();
}
async function login(page: Page, email: string, currentPassword = password) {
  await page.goto('/');
  await page.getByRole('tab', { name: '会員証', exact: true }).click();
  await page.getByRole('textbox', { name: 'メールアドレス', exact: true }).fill(email);
  await page.getByLabel('パスワード', { exact: true }).fill(currentPassword);
  await page.getByRole('button', { name: 'ログインする', exact: true }).click();
  await expect(page.getByRole('button', { name: 'ログインする', exact: true })).toHaveCount(0);
}
async function newLoggedIn(browser: Browser, email: string): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext({ viewport: { width: 390, height: 1000 } });
  const page = await context.newPage(); await login(page, email); return { page, context };
}
async function settings(page: Page) {
  await page.getByRole('button', { name: 'アカウントと設定を開く', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'アカウントと設定', exact: true })).toBeVisible();
}
async function refreshMembership(page: Page) {
  await settings(page);
  await pullToRefresh(page, 'sheet-scroll');
  await page.getByRole('button', { name: '閉じる', exact: true }).click();
}
const membershipQrSelector = 'svg[viewBox^="-8 -8 "]';
async function membershipQr(page: Page) {
  // Loading indicators also use SVG on React Native Web. The QR renderer's
  // explicit quiet zone identifies the actual card during concurrent refreshes.
  const qr = page.locator(membershipQrSelector);
  await expect(qr).toBeVisible();
  const image = PNG.sync.read(await qr.screenshot({ animations: 'disabled' }));
  const decoded = jsQR(new Uint8ClampedArray(image.data), image.width, image.height);
  expect(decoded, 'The displayed membership code must be readable by a real QR decoder').not.toBeNull();
  return decoded!.data;
}
function isApiPath(url: string, path: string) {
  return url.split('?')[0] === `${apiBase}${path}`;
}
async function staffScreen(page: Page) {
  await settings(page); await page.getByRole('button', { name: '店舗管理の目次', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'お店の管理', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '会員証・スタンプ', exact: true }).click();
}
async function findFour(page: Page) {
  await page.getByRole('textbox', { name: '会員番号またはニックネーム', exact: true }).fill(four.number);
  await page.getByRole('button', { name: '会員を検索する', exact: true }).click();
  await page.getByRole('button', { name: '四つの会員さんの会員情報を開く', exact: true }).click();
}
async function capture(page: Page, name: string) {
  // Regression runs must not rewrite tracked App Store/marketing screenshots.
  const captures = resolve('test-results/production/captures');
  mkdirSync(captures, { recursive: true });
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    for (const element of Array.from(document.querySelectorAll<HTMLElement>('*'))) if (element.scrollTop) element.scrollTop = 0;
    window.scrollTo(0, 0);
  });
  await page.screenshot({ path: resolve(captures, `${name}.png`), animations: 'disabled' });
}
async function emulatorCodes(email: string, type: string) {
  const response = await fetch(`${authBase}/emulator/v1/projects/${projectId}/oobCodes`);
  expect(response.status).toBe(200);
  const { oobCodes } = await response.json() as { oobCodes: { email: string; requestType: string; oobCode: string; oobLink: string }[] };
  return oobCodes.filter((code) => code.email === email && code.requestType === type).at(-1);
}

test.beforeAll(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  const adminApp = getApps().find((app: { name: string }) => app.name === 'production-browser-tests')
    ?? initializeApp({ projectId }, 'production-browser-tests');
  const auth = getAuth(adminApp);
  await fetch(`${authBase}/emulator/v1/projects/${projectId}/accounts`, { method: 'DELETE' });
  for (const user of Object.values(fixtures)) await auth.createUser({ ...user, password, emailVerified: true });
  const pool = new Pool({ connectionString: dbUrl });
  try {
    await pool.query('TRUNCATE tamaya.staff,tamaya.members,tamaya.stamp_events,tamaya.coupons,tamaya.notices,tamaya.audit_log,tamaya.idempotency,tamaya.deletion_jobs CASCADE');
    await pool.query("INSERT INTO tamaya.staff(store_id,uid,role,active) VALUES('tamaya',$1,'owner',true),('tamaya',$2,'staff',true)", [fixtures.owner.uid, fixtures.staff.uid]);
    const store = await (await fetch(apiBase)).json() as StoreInfo;
    const token = await authSignIn(fixtures.four.email);
    const response = await apiRequest('/me/register', token.idToken, { method: 'POST', body: JSON.stringify({
      nickname: '四つの会員', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion,
    }) });
    expect(response.status).toBe(200); four = await response.json();
    const futureToken = await authSignIn(fixtures.futureStaff.email);
    const futureMembership = await apiRequest('/me/register', futureToken.idToken, { method: 'POST', body: JSON.stringify({
      nickname: '追加するスタッフ', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion,
    }) });
    expect(futureMembership.status, 'Staff invitations target an existing verified membership').toBe(200);
    const scanToken = await authSignIn(fixtures.scan.email);
    expect((await apiRequest('/me/register', scanToken.idToken, { method: 'POST', body: JSON.stringify({
      nickname: 'QR読み取りの会員', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion,
    }) })).status).toBe(200);
    await pool.query('UPDATE tamaya.members SET stamps=4 WHERE id=$1', [four.id]);
    for (let days = 4; days >= 1; days--) {
      const when = new Date(Date.now() - days * 86_400_000);
      const japanDate = new Date(when.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
      await pool.query('INSERT INTO tamaya.stamp_events(id,store_id,member_id,japan_date,created_at,purchase_amount_yen) VALUES($1,\'tamaya\',$2,$3,$4,500)', [randomUUID(), four.id, japanDate, when]);
    }
    expiredCouponId = randomUUID();
    await pool.query('INSERT INTO tamaya.coupons(id,store_id,member_id,issued_at,expires_at,policy_version,benefit,eligible_products,combination_rule) VALUES($1,\'tamaya\',$2,$3,$4,$5,$6,$7,$8)', [
      expiredCouponId, four.id, new Date(Date.now() - 100 * 86_400_000), new Date(Date.now() - 10 * 86_400_000), 'local-test-only',
      JSON.stringify({ kind: 'item', label: '期限切れの検証用特典' }), JSON.stringify(['生菓子', 'ギフト商品']), '検証用・併用不可',
    ]);
  } finally { await pool.end(); }
});

test('actual email verification, zero-stamp registration, persistence, recovery, password reset and deletion', async ({ browser }) => {
  const email = `new-${randomUUID()}@example.test`;
  let context = await browser.newContext({ viewport: { width: 390, height: 1000 } });
  let page = await context.newPage();
  await page.goto('/'); await page.getByRole('tab', { name: '会員証', exact: true }).click();
  await page.getByRole('button', { name: 'はじめての方：会員登録', exact: true }).click();
  await page.getByRole('textbox', { name: 'メールアドレス', exact: true }).fill(email);
  await page.getByLabel('パスワード', { exact: true }).fill(password);
  await page.getByRole('button', { name: '利用規約を読む', exact: true }).click();
  await expect(page.getByRole('heading', { name: '利用規約', exact: true })).toBeVisible(); await closeNotice(page);
  await page.getByRole('checkbox', { name: '利用規約とプライバシーポリシーに同意する', exact: true }).click();
  await page.getByRole('button', { name: '確認メールを送って登録する', exact: true }).click();
  await closeNotice(page, '確認メールを送信しました。メール内のリンクを開いてから、このアプリに戻ってください。');
  await expect(page.getByRole('heading', { name: 'メールアドレスの確認', exact: true })).toBeVisible();
  const unverified = await authSignIn(email);
  expect((await apiRequest('/me', unverified.idToken)).status, 'Unverified Firebase login cannot access membership').toBe(403);
  await expect.poll(async () => !!(await emulatorCodes(email, 'VERIFY_EMAIL'))).toBe(true);
  const code = (await emulatorCodes(email, 'VERIFY_EMAIL'))!;
  const verify = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:update?key=local-emulator-only`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ oobCode: code.oobCode }),
  });
  expect(verify.status, 'Apply the genuine emulator-generated email confirmation code').toBe(200);
  await page.getByRole('button', { name: 'メール確認後、会員登録へ進む', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'ニックネーム', exact: true }), 'The verification handler must read the newly published auth session rather than leave a verified account loading').toBeVisible();
  await page.getByRole('textbox', { name: 'ニックネーム', exact: true }).fill('新しい会員');
  await page.getByRole('checkbox', { name: '利用規約とプライバシーポリシーに同意する', exact: true }).click();
  await page.getByRole('button', { name: '会員登録して会員証を表示', exact: true }).click();
  await closeNotice(page, '会員登録が完了しました。');
  await expect(page.getByLabel('スタンプ5個中0個', { exact: true })).toBeVisible();
  const registered = await me(email); expect(registered.stamps).toBe(0);
  await expect(page.getByText(`会員番号 ${registered.number}`, { exact: true })).toBeVisible();
  await capture(page, 'member');
  await page.getByRole('tab', { name: 'ホーム', exact: true }).click(); await capture(page, 'home');
  await page.reload();
  await expect(page.getByRole('tab', { name: 'ホーム', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText(`会員番号 ${registered.number}`, { exact: true })).toBeVisible();
  expect(await membershipQr(page)).toMatch(/^tamaya-member:v2\./);
  await context.close();

  // A new browser context has no prior session/storage, matching another device signing in.
  ({ context, page } = await newLoggedIn(browser, email));
  await expect(page.getByText(`会員番号 ${registered.number}`, { exact: true })).toBeVisible();
  await settings(page); await page.getByRole('button', { name: 'ログアウトする', exact: true }).click();
  await expect(page.getByRole('button', { name: 'ログインする', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'パスワードを忘れた方', exact: true }).click();
  await page.getByRole('textbox', { name: 'メールアドレス', exact: true }).fill(email);
  await page.getByRole('button', { name: '再設定メールを送る', exact: true }).click();
  await closeNotice(page, '該当するアカウントがある場合は、再設定メールを送信します。受信箱と迷惑メールをご確認ください。');
  const resetCode = (await emulatorCodes(email, 'PASSWORD_RESET'))!;
  expect(resetCode).toBeTruthy();
  const newPassword = 'ChangedLocalOnly-2026';
  expect((await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:resetPassword?key=local-emulator-only`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ oobCode: resetCode.oobCode, newPassword }),
  })).status).toBe(200);
  await page.getByRole('button', { name: 'ログイン画面に戻る', exact: true }).click();
  await page.getByLabel('パスワード', { exact: true }).fill(newPassword);
  await page.getByRole('button', { name: 'ログインする', exact: true }).click();
  await expect(page.getByText(`会員番号 ${registered.number}`, { exact: true })).toBeVisible();
  await settings(page); await page.getByRole('button', { name: '退会・アカウント削除', exact: true }).click();
  await page.getByLabel('本人確認のため現在のパスワード', { exact: true }).fill(newPassword);
  await page.getByRole('textbox', { name: '確認のため「退会する」と入力', exact: true }).fill('退会する');
  await page.getByRole('button', { name: '確認してアカウントを削除する', exact: true }).click();
  await closeNotice(page, '退会とアカウント削除が完了しました。');
  await expect(page.getByRole('button', { name: 'ログインする', exact: true })).toBeVisible();
  const pool = new Pool({ connectionString: dbUrl });
  try { expect((await pool.query('SELECT 1 FROM tamaya.members WHERE id=$1', [registered.id])).rowCount).toBe(0); }
  finally { await pool.end(); }
  await context.close();
});

test('separate customer/staff/owner sessions issue and redeem once, protect expired rewards and administer staff', async ({ browser }) => {
  const customer = await newLoggedIn(browser, fixtures.four.email);
  const staff = await newLoggedIn(browser, fixtures.staff.email);
  const owner = await newLoggedIn(browser, fixtures.owner.email);
  let auditRequests = 0;
  owner.page.on('request', (request) => { if (isApiPath(request.url(), '/owner/audit')) auditRequests++; });
  try {
    await expect(customer.page.getByLabel('スタンプ5個中4個', { exact: true })).toBeVisible();
    const qr = await membershipQr(customer.page);
    expect(qr).toMatch(/^tamaya-member:v2\./);
    const staffToken = (await authSignIn(fixtures.staff.email)).idToken;
    const customerToken = (await authSignIn(fixtures.four.email)).idToken;
    const resolved = await apiRequest('/staff/resolve-qr', staffToken, { method: 'POST', body: JSON.stringify({ qr }) });
    expect(resolved.status).toBe(200); expect((await resolved.json()).id).toBe(four.id);
    expect((await apiRequest('/staff/stats', customerToken)).status, 'Customer has no staff privilege').toBe(403);
    await staffScreen(staff.page); await capture(staff.page, 'staff'); await findFour(staff.page);
    await expect(staff.page.getByRole('textbox', { name: '今回のお会計金額（円）', exact: true })).toHaveCount(0);
    await expect(staff.page.getByRole('textbox', { name: '特典利用時のお会計金額（円）', exact: true })).toHaveCount(0);
    const belowMinimum = await apiRequest(`/staff/members/${four.id}/stamps`, staffToken, { method: 'POST', body: JSON.stringify({ purchaseAmountYen: 499 }) });
    expect(belowMinimum.status, 'The legacy amount endpoint still enforces the 500-yen rule for old clients').toBe(409);
    expect((await me(fixtures.four.email)).stamps, 'Searching and opening a member never awards a stamp').toBe(4);
    await customer.page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    await expect(customer.page.getByLabel('スタンプ5個中4個', { exact: true })).toBeVisible();
    await expect(customer.page.getByTestId('stamp-celebration'), 'Historical stamps never trigger a new-award celebration').toHaveCount(0);
    await staff.page.getByRole('button', { name: '1スタンプを付与', exact: true }).click();
    await expect(staff.page.getByText('1スタンプを付与し、特典を1枚発行しました。', { exact: true })).toBeVisible();
    await expect(staff.page.getByRole('heading', { name: '来店を確認しましたか？', exact: true })).toHaveCount(0);
    await expect(staff.page.getByRole('button', { name: '本日は付与済みです', exact: true })).toBeDisabled();
    const issued = await me(fixtures.four.email);
    expect(issued.stamps).toBe(0); expect(issued.coupons.filter((coupon) => coupon.status === 'available')).toHaveLength(1);
    const earned = issued.coupons.find((coupon) => coupon.status === 'available')!;
    if (earned.expiresAt === null) throw new Error('Stamp reward must retain its finite expiration');
    expect(Date.parse(earned.expiresAt) - Date.parse(earned.issuedAt)).toBe(90 * 86_400_000);
    const duplicate = await apiRequest(`/staff/members/${four.id}/stamps`, staffToken, { method: 'POST', body: JSON.stringify({ purchaseAmountYen: 500 }) });
    expect(duplicate.status).toBe(409);
    expect((await me(fixtures.four.email)).coupons.filter((coupon) => coupon.status === 'available')).toHaveLength(1);
    await refreshMembership(customer.page);
    await expect(customer.page.getByTestId('stamp-celebration'), 'The actual server award is celebrated even though five stamps are consumed back to zero').toBeVisible();
    await expect(customer.page.getByText('特典チケットが届きました', { exact: true })).toBeVisible();
    await expect(customer.page.getByLabel('スタンプ5個中0個', { exact: true })).toBeVisible();
    expect(await membershipQr(customer.page), 'The reward animation never replaces the readable membership QR').toBe(qr);
    await customer.page.getByRole('button', { name: '特典チケットを見る', exact: true }).click();
    await expect(customer.page.getByRole('tab', { name: '特典', exact: true })).toHaveAttribute('aria-selected', 'true');
    await capture(customer.page, 'coupons');
    await customer.page.getByRole('button', { name: `${earned.benefit.label}、未使用。詳細を開く`, exact: true }).click();
    await expect(customer.page.getByRole('heading', { name: '店頭でご提示ください', exact: true })).toBeVisible();
    await expect(customer.page.getByRole('dialog').getByText('未使用', { exact: true })).toBeVisible();
    await capture(customer.page, 'coupon-detail');
    expect(earned.redemptionMinimumPurchaseYen, 'The actual store benefit requires no additional purchase').toBe(0);
    await staff.page.getByRole('button', { name: '特典利用の確認へ', exact: true }).click();
    await staff.page.getByRole('button', { name: '確認して使用済みにする', exact: true }).click();
    await expect(staff.page.getByText('特典を使用済みにしました。', { exact: true })).toBeVisible();
    // Keep the detail open while another device changes it; foreground refresh must use the latest DTO.
    await customer.page.evaluate(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')); });
    await expect(customer.page.getByRole('dialog').getByText('使用済み', { exact: true })).toBeVisible({ timeout: 40_000 });
    await expect(customer.page.getByText('この特典は利用できません。', { exact: true })).toBeVisible();
    expect((await apiRequest(`/staff/coupons/${earned.id}/redeem`, staffToken, { method: 'POST', body: JSON.stringify({ purchaseAmountYen: earned.redemptionMinimumPurchaseYen }) })).status).toBe(409);
    expect((await apiRequest(`/staff/coupons/${expiredCouponId}/redeem`, staffToken, { method: 'POST', body: JSON.stringify({ purchaseAmountYen: 0 }) })).status).toBe(409);
    await staff.page.getByRole('button', { name: '目次へ戻る', exact: true }).click();
    await staff.page.getByRole('button', { name: 'お知らせ', exact: true }).click();
    await staff.page.getByRole('button', { name: 'お知らせを追加', exact: true }).click();
    await staff.page.getByRole('textbox', { name: 'お知らせの見出し', exact: true }).fill('連携を確認しました');
    await staff.page.getByRole('textbox', { name: 'お知らせの本文', exact: true }).fill('架空のデータでサーバーとの保存・読み込みを確認しています。');
    await staff.page.getByRole('button', { name: 'お知らせを保存', exact: true }).click();
    await expect(staff.page.getByText('お知らせを公開しました。', { exact: true })).toBeVisible();
    await capture(staff.page, 'staff-notices');
    await closeNotice(customer.page); await customer.page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    await customer.page.reload(); await expect(customer.page.getByText('連携を確認しました', { exact: true })).toBeVisible();
    await staff.page.getByRole('button', { name: '「連携を確認しました」を削除', exact: true }).click();
    await expect(staff.page.getByRole('heading', { name: 'お知らせを削除しますか？', exact: true })).toBeVisible();
    await staff.page.getByRole('button', { name: 'キャンセル', exact: true }).click();
    expect((await (await fetch(`${apiBase}/notices`)).json()).some((notice: { title: string }) => notice.title === '連携を確認しました'), 'Cancelling deletion keeps the posted notice').toBe(true);
    await staff.page.getByRole('button', { name: '「連携を確認しました」を削除', exact: true }).click();
    await staff.page.getByRole('button', { name: '確認してお知らせを削除', exact: true }).click();
    await expect(staff.page.getByText('お知らせを削除しました。', { exact: true })).toBeVisible();
    await expect(staff.page.getByRole('button', { name: '「連携を確認しました」を編集', exact: true })).toHaveCount(0);
    expect((await (await fetch(`${apiBase}/notices`)).json()).some((notice: { title: string }) => notice.title === '連携を確認しました'), 'Deleted notice is absent from the actual public API').toBe(false);
    const noticesReload = customer.page.waitForResponse((response) => isApiPath(response.url(), '/notices') && response.status() === 200);
    await customer.page.reload();
    await noticesReload;
    await expect(customer.page.getByTestId('home-notice-preview')).toHaveCount(0);
    await expect(customer.page.getByText('連携を確認しました', { exact: true })).toHaveCount(0);
    await customer.page.getByRole('tab', { name: 'お店', exact: true }).click();
    await expect(customer.page.getByText('現在、新しいお知らせはありません。', { exact: true })).toBeVisible();
    await staffScreen(owner.page);
    await expect(owner.page.getByRole('heading', { name: '操作の記録', exact: true })).toHaveCount(0);
    await owner.page.getByRole('button', { name: '目次へ戻る', exact: true }).click();
    await owner.page.getByRole('button', { name: 'スタッフ管理', exact: true }).click();
    await owner.page.getByRole('textbox', { name: '追加するスタッフのUID', exact: true }).fill(fixtures.futureStaff.uid);
    await owner.page.getByRole('button', { name: '権限を追加する確認へ', exact: true }).click();
    await owner.page.getByRole('button', { name: '確認して権限を変更', exact: true }).click();
    await expect(owner.page.getByText('スタッフ権限を保存しました。', { exact: true })).toBeVisible();
    const futureToken = (await authSignIn(fixtures.futureStaff.email)).idToken;
    expect((await apiRequest('/staff/stats', futureToken)).status).toBe(200);
    const futureAccount = owner.page.getByText(`UID ${fixtures.futureStaff.uid}`, { exact: true }).locator('..');
    await futureAccount.getByRole('button', { name: 'この人のスタッフ権限を停止する', exact: true }).click();
    await owner.page.getByRole('button', { name: '確認して権限を変更', exact: true }).click();
    await expect(owner.page.getByText('スタッフ権限を停止しました。', { exact: true })).toBeVisible();
    expect((await apiRequest('/staff/stats', futureToken)).status, 'Previously issued token cannot retain stopped staff access').toBe(403);
    const stats = await (await apiRequest('/staff/stats', staffToken)).json();
    expect(stats.stampsToday).toBe(1); expect(stats.redemptionsToday).toBe(1);
    expect(auditRequests, 'The owner screen no longer loads operational audit history').toBe(0);
    const pool = new Pool({ connectionString: dbUrl });
    try {
      const today = await pool.query('SELECT purchase_amount_yen FROM tamaya.stamp_events WHERE member_id=$1 ORDER BY created_at DESC LIMIT 1', [four.id]);
      expect(today.rows[0].purchase_amount_yen, 'Amountless awards must not invent a purchase value').toBeNull();
      expect((await pool.query('SELECT count(*)::int AS count FROM tamaya.audit_log')).rows[0].count, 'Operational audit recording is disabled for all new store actions').toBe(0);
    } finally { await pool.end(); }
  } finally { await customer.context.close(); await staff.context.close(); await owner.context.close(); }
});

test('a real displayed QR awards one eligible visit without a purchase amount and replays safely', async ({ browser }) => {
  const customer = await newLoggedIn(browser, fixtures.scan.email);
  try {
    const qr = await membershipQr(customer.page);
    const staffToken = (await authSignIn(fixtures.staff.email)).idToken;
    const customerToken = (await authSignIn(fixtures.scan.email)).idToken;
    expect((await apiRequest('/staff/scan-stamp', customerToken, { method: 'POST', body: JSON.stringify({ qr }) })).status, 'A customer cannot award a stamp with their own card').toBe(403);
    const key = randomUUID();
    const request = { method: 'POST', headers: { 'idempotency-key': key }, body: JSON.stringify({ qr }) };
    const first = await apiRequest('/staff/scan-stamp', staffToken, request);
    expect(first.status).toBe(200);
    const result = await first.json();
    expect(result.member.number).toBe((await me(fixtures.scan.email)).number);
    expect(result.member.stamps).toBe(1);
    expect(result.member.stampHistory[0].purchaseAmountYen).toBeNull();
    const replay = await apiRequest('/staff/scan-stamp', staffToken, request);
    expect(replay.status).toBe(200);
    expect(await replay.json(), 'A transport replay returns the original result').toEqual(result);
    expect((await apiRequest('/staff/scan-stamp', staffToken, { method: 'POST', body: JSON.stringify({ qr }) })).status, 'Another scan cannot grant twice on the same Japan date').toBe(409);
    expect((await me(fixtures.scan.email)).stamps).toBe(1);
    await refreshMembership(customer.page);
    await expect(customer.page.getByLabel('スタンプ5個中1個', { exact: true })).toBeVisible();
    await expect(customer.page.getByText('来店スタンプが増えました', { exact: true })).toBeVisible();
    await customer.page.reload();
    await expect(customer.page.getByRole('tab', { name: 'ホーム', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(customer.page.getByLabel('スタンプ5個中1個', { exact: true })).toBeVisible();
    await expect(customer.page.getByTestId('stamp-celebration'), 'Reloading an existing stamp must not replay the award animation').toHaveCount(0);
  } finally { await customer.context.close(); }
});

test('a failed switch to another search result clears the previous award target', async ({ browser }) => {
  const adminApp = getApps().find((app: { name: string }) => app.name === 'production-browser-tests');
  const email = `selection-${randomUUID()}@example.test`;
  await getAuth(adminApp).createUser({ email, password, emailVerified: true });
  const token = (await authSignIn(email)).idToken;
  const store = await (await fetch(apiBase)).json() as StoreInfo;
  const registration = await apiRequest('/me/register', token, { method: 'POST', body: JSON.stringify({
    nickname: '切替前の会員', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion,
  }) });
  expect(registration.status).toBe(200);
  const originalMember = await registration.json() as ServerMember;
  const staff = await newLoggedIn(browser, fixtures.staff.email);
  let awardRequests = 0;
  staff.page.on('request', (request) => {
    if (request.method() === 'POST' && /\/staff\/(scan-stamp|members\/[^/]+\/(?:visit-stamp|stamps))(?:\?|$)/.test(request.url())) awardRequests++;
  });
  try {
    await staffScreen(staff.page);
    await staff.page.getByRole('textbox', { name: '会員番号またはニックネーム', exact: true }).fill('会員');
    await staff.page.getByRole('button', { name: '会員を検索する', exact: true }).click();
    await staff.page.getByRole('button', { name: '切替前の会員さんの会員情報を開く', exact: true }).click();
    await expect(staff.page.getByText('確認対象の会員', { exact: true })).toBeVisible();
    await expect(staff.page.getByRole('button', { name: '1スタンプを付与', exact: true })).toBeEnabled();
    const captures = resolve('test-results/production/captures');
    mkdirSync(captures, { recursive: true });
    for (const width of [390, 320]) {
      await staff.page.setViewportSize({ width, height: 900 });
      const awardButton = staff.page.getByRole('button', { name: '1スタンプを付与', exact: true });
      await awardButton.scrollIntoViewIfNeeded();
      expect(await staff.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `Staff member screen width${width}`).toBe(true);
      const box = await awardButton.boundingBox();
      expect(box?.height, 'The amountless award action remains a usable touch target').toBeGreaterThanOrEqual(48);
      expect(box!.x).toBeGreaterThanOrEqual(-1);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
      await staff.page.screenshot({ path: resolve(captures, `staff-member-${width}.png`), animations: 'disabled' });
    }
    await staff.page.route((url) => isApiPath(url.href, `/staff/members/${four.id}`), (route) => route.fulfill({
      status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'TEMPORARY_UNAVAILABLE', message: '検証用の会員切替エラー' } }),
    }));
    await staff.page.getByRole('button', { name: '四つの会員さんの会員情報を開く', exact: true }).click();
    await expect(staff.page.getByText('確認対象の会員', { exact: true })).toHaveCount(0);
    await expect(staff.page.getByRole('button', { name: '1スタンプを付与', exact: true })).toHaveCount(0);
    await expect(staff.page.getByRole('alert')).toContainText('サーバー');
    expect(awardRequests, 'Selecting a member never awards and a failed switch cannot keep the previous target active').toBe(0);
    expect((await me(email)).id).toBe(originalMember.id);
    expect((await me(email)).stamps).toBe(0);
  } finally { await staff.context.close(); }
});

test('small screens and larger browser text retain five customer routes and usable controls', async ({ browser }) => {
  const customer = await newLoggedIn(browser, fixtures.four.email);
  const browserErrors: string[] = [];
  customer.page.on('pageerror', (error) => browserErrors.push(error.message));
  customer.page.on('console', (message) => { if (message.type() === 'error') browserErrors.push(message.text()); });
  try {
    await expect(customer.page.getByRole('tab')).toHaveCount(5);
    await customer.page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    await expect(customer.page.getByRole('button', { name: '取り置き商品・申し込みを見る', exact: true })).toHaveCount(0);
    await expect(customer.page.getByRole('heading', { name: 'メニューリスト', exact: true })).toHaveCount(0);
    for (const width of [390, 320]) {
      await customer.page.setViewportSize({ width, height: 900 });
      for (const scale of [1, 1.35]) {
        for (const tab of ['ホーム', '会員証', 'メニューリスト', '特典', 'お店']) {
          const tabControl = customer.page.getByRole('tab', { name: tab, exact: true });
          await tabControl.click();
          await expect(tabControl).toHaveAttribute('aria-selected', 'true');
          if (tab === 'メニューリスト') await expect(customer.page.getByRole('heading', { name: 'メニューリスト', exact: true })).toBeVisible();
          expect(await customer.page.evaluate(() => document.activeElement?.tagName.toLowerCase()), 'Decorative wagashi must not take mouse focus from its parent tab').not.toBe('svg');
          await customer.page.evaluate((factor) => {
            // React Native Web emits static font sizes as CSS classes, not only inline styles.
            // Capture all computed originals before applying any changes to avoid scaling inherited text twice.
            const text = Array.from(document.querySelectorAll<HTMLElement>('[dir="auto"],input,textarea')).map((element) => {
              const computed = getComputedStyle(element);
              const font = element.dataset.testOriginalFont ?? computed.fontSize;
              const line = element.dataset.testOriginalLine ?? computed.lineHeight;
              return { element, font, line };
            });
            for (const { element, font, line } of text) {
              element.dataset.testOriginalFont = font; element.style.fontSize = `${parseFloat(font) * factor}px`;
              if (Number.isFinite(parseFloat(line))) { element.dataset.testOriginalLine = line; element.style.lineHeight = `${parseFloat(line) * factor}px`; }
            }
          }, scale);
          expect(await customer.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${tab} width${width}, browserfont${scale}`).toBe(true);
          for (const item of await customer.page.getByRole('tab').all()) {
            const box = await item.boundingBox();
            expect(box?.width, 'Each of the five tabs remains a usable touch target').toBeGreaterThanOrEqual(48);
            expect(box?.height).toBeGreaterThanOrEqual(48);
            const label = item.locator('[dir="auto"]').last();
            const textBox = await label.boundingBox();
            expect(textBox?.x).toBeGreaterThanOrEqual(box!.x - 1);
            expect(textBox!.x + textBox!.width).toBeLessThanOrEqual(box!.x + box!.width + 1);
          }

          const controls = customer.page.getByRole('button');
          for (let index = 0; index < await controls.count(); index++) {
            const button = controls.nth(index);
            if (!(await button.isVisible())) continue;
            const box = await button.boundingBox();
            expect(box?.height, `${tab}: ${await button.getAttribute('aria-label')}`).toBeGreaterThanOrEqual(48);
            expect(box!.x).toBeGreaterThanOrEqual(-1); expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
          }
          if (scale === 1) {
            const screen = { ホーム: 'home', 会員証: 'member', メニューリスト: 'pickup', 特典: 'rewards', お店: 'shop' }[tab];
            await capture(customer.page, `design-${screen}-${width}`);
          }
        }
      }
    }
    const illustrations = customer.page.locator('svg[viewBox="0 0 48 48"]');
    await expect(illustrations).toHaveCount(5);
    for (const illustration of await illustrations.all()) await expect(illustration).toHaveAttribute('aria-hidden', 'true');
    const shopTab = customer.page.getByRole('tab', { name: 'お店', exact: true });
    await shopTab.focus();
    await expect(shopTab, 'Keyboard users retain focus on the actual tab control').toBeFocused();
    await customer.page.getByRole('tab', { name: 'お店', exact: true }).click();
    await expect(customer.page.getByText('東京都中野区本町4-30-14', { exact: true })).toBeVisible();
    await expect(customer.page.getByText('03-3381-7012', { exact: true })).toBeVisible();
    await expect(customer.page.getByText('10:00〜19:00（基本定休日：月曜日）', { exact: true })).toBeVisible();
    await expect(customer.page.getByRole('button', { name: '店舗に電話する', exact: true })).toBeVisible();
    await expect(customer.page.getByText('会員サービスのお問い合わせ：080-4909-7012', { exact: true })).toBeVisible();
    await expect(customer.page.getByRole('heading', { name: '玉屋のお菓子', exact: true })).toHaveCount(0);
    for (const name of ['どら焼き', '鍋横最中', '長者もち', 'お赤飯']) {
      await expect(customer.page.getByText(name, { exact: true })).toHaveCount(0);
    }
    // Exercise the actual map button without navigating to an external service.
    await customer.page.evaluate(() => {
      const state = window as unknown as { storeOriginalOpen: typeof window.open; storeOpenedUrl?: string };
      state.storeOriginalOpen = window.open;
      window.open = ((url) => { state.storeOpenedUrl = String(url); return null; }) as typeof window.open;
    });
    try {
      await customer.page.getByRole('button', { name: '地図で住所を開く', exact: true }).click();
      const value = await customer.page.evaluate(() => (window as unknown as { storeOpenedUrl?: string }).storeOpenedUrl);
      const map = new URL(value!);
      expect(map.origin).toBe('https://maps.apple.com');
      expect(map.searchParams.get('q')).toBe('むさしの玉屋 東京都中野区本町4-30-14');
    } finally {
      await customer.page.evaluate(() => { window.open = (window as unknown as { storeOriginalOpen: typeof window.open }).storeOriginalOpen; });
    }
    await capture(customer.page, 'shop-small');
    expect(browserErrors, 'Screen navigation must not emit invalid SVG DOM properties or runtime errors').toEqual([]);
  } finally { await customer.context.close(); }
});

test('a transient connection failure preserves the current card but a disabled account removes private screens', async ({ browser }) => {
  const customer = await newLoggedIn(browser, fixtures.four.email);
  const adminApp = getApps().find((app: { name: string }) => app.name === 'production-browser-tests');
  const auth = getAuth(adminApp);
  try {
    await customer.page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    const originalQr = await membershipQr(customer.page);
    await expect(customer.page.getByRole('button', { name: '1スタンプを付与', exact: true })).toHaveCount(0);
    await customer.context.setOffline(true);
    await refreshMembership(customer.page);
    await expect(customer.page.getByTestId('refresh-error')).toBeVisible();
    await expect(customer.page.getByText(`会員番号 ${four.number}`, { exact: true })).toBeVisible();
    expect(await membershipQr(customer.page), 'A read failure must not erase or rotate the already displayed member code').toBe(originalQr);
    await customer.context.setOffline(false);
    await pullToRefresh(customer.page);
    await expect(customer.page.getByTestId('refresh-error')).toHaveCount(0);
    expect(await membershipQr(customer.page)).toBe(originalQr);
    await auth.updateUser(fixtures.four.uid, { disabled: true });
    await refreshMembership(customer.page);
    await expect(customer.page.getByText(`会員番号 ${four.number}`, { exact: true })).toHaveCount(0);
    await expect(customer.page.locator(membershipQrSelector)).toHaveCount(0);
    await expect(customer.page.getByRole('button', { name: '店舗スタッフの画面へ', exact: true })).toHaveCount(0);
  } finally { await auth.updateUser(fixtures.four.uid, { disabled: false }); await customer.context.close(); }
});

test('a 320px home screen presents a readable member QR above the bottom navigation without scrolling', async ({ browser }) => {
  const customer = await newLoggedIn(browser, fixtures.four.email);
  try {
    await customer.page.setViewportSize({ width: 320, height: 640 });
    await customer.page.reload({ waitUntil: 'domcontentloaded' });
    await expect(customer.page.getByRole('tab', { name: 'ホーム', exact: true })).toHaveAttribute('aria-selected', 'true');
    const qr = customer.page.locator(membershipQrSelector);
    await expect(qr).toBeVisible();
    // Measure before the screenshot helper can scroll an offscreen code into view.
    const qrBox = await qr.boundingBox();
    const homeTabBox = await customer.page.getByRole('tab', { name: 'ホーム', exact: true }).boundingBox();
    expect(qrBox).not.toBeNull(); expect(homeTabBox).not.toBeNull();
    expect(qrBox!.width, 'A narrow phone still gets a useful QR size').toBeGreaterThanOrEqual(140);
    expect(qrBox!.x).toBeGreaterThanOrEqual(0);
    expect(qrBox!.x + qrBox!.width).toBeLessThanOrEqual(320);
    expect(qrBox!.y).toBeGreaterThanOrEqual(0);
    expect(qrBox!.y + qrBox!.height, 'The complete QR and its quiet zone are visible above the footer').toBeLessThanOrEqual(homeTabBox!.y - 4);
    expect(await membershipQr(customer.page)).toMatch(/^tamaya-member:v2\./);
    expect(await customer.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await capture(customer.page, 'home-first-320');
  } finally { await customer.context.close(); }
});

test('denied member refreshes remove the home QR and private details for every terminal auth status', async ({ browser }) => {
  for (const status of [401, 403, 410]) {
    const customer = await newLoggedIn(browser, fixtures.four.email);
    try {
      await customer.page.getByRole('tab', { name: 'ホーム', exact: true }).click();
      await membershipQr(customer.page);
      await customer.page.route((url) => isApiPath(url.href, '/me'), route => route.fulfill({
        status, contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: '検証用の会員アクセス拒否' } }),
      }));
      await refreshMembership(customer.page);
      await expect(customer.page.locator(membershipQrSelector), `HTTP ${status} cannot leave a scannable home card`).toHaveCount(0);
      await expect(customer.page.getByText(`会員番号 ${four.number}`, { exact: true })).toHaveCount(0);
      await expect(customer.page.getByRole('textbox', { name: 'ニックネーム', exact: true }), 'A denied account is never misidentified as a fresh registration').toHaveCount(0);
      await expect(customer.page.getByRole('button', { name: '店舗スタッフの画面へ', exact: true })).toHaveCount(0);
    } finally { await customer.context.close(); }
  }
});

test('cold-open home displays the authenticated QR before a slow public notices response', async ({ browser }) => {
  const customer = await newLoggedIn(browser, fixtures.four.email);
  let releaseNotices!: () => void;
  const noticesGate = new Promise<void>((resolveGate) => { releaseNotices = resolveGate; });
  let noticesStarted = 0;
  let noticesCompleted = 0;
  let memberStarted = 0;
  try {
    await expect(customer.page.getByText(`会員番号 ${four.number}`, { exact: true })).toBeVisible();
    await customer.page.route((url) => isApiPath(url.href, '/notices'), async (route) => {
      noticesStarted++;
      await noticesGate;
      await route.continue();
      noticesCompleted++;
    });
    customer.page.on('request', (request) => { if (isApiPath(request.url(), '/me')) memberStarted++; });
    await customer.page.reload({ waitUntil: 'domcontentloaded' });
    await expect(customer.page.getByRole('tab', { name: 'ホーム', exact: true }), 'A returning member reaches the QR directly on the default home screen').toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => noticesStarted, { message: 'The public notice request is held at the local network boundary' }).toBeGreaterThan(0);
    await expect.poll(() => memberStarted, { message: 'The authenticated member request starts before notices are released' }).toBeGreaterThan(0);
    await expect(customer.page.getByText(`会員番号 ${four.number}`, { exact: true })).toBeVisible();
    expect(await membershipQr(customer.page)).toMatch(/^tamaya-member:v2\./);
    expect(noticesCompleted).toBe(0);
  } finally {
    releaseNotices();
    await customer.page.unrouteAll({ behavior: 'wait' });
    await customer.context.close();
  }
});

test('cached public shop data appears before slow authenticated startup without restoring a private card', async ({ browser }) => {
  const customer = await newLoggedIn(browser, fixtures.four.email);
  let releaseStartup!: () => void;
  const gate = new Promise<void>((resolveGate) => { releaseStartup = resolveGate; });
  let heldRequests = 0;
  try {
    await membershipQr(customer.page);
    await customer.page.getByRole('tab', { name: 'お店', exact: true }).click();
    await expect(customer.page.getByText('東京都中野区本町4-30-14', { exact: true })).toBeVisible();
    await expect.poll(() => customer.page.evaluate(() => Object.keys(localStorage).some((key) => key.includes('tamaya.public-store.v1:')))).toBe(true);
    await customer.page.route((url) => isApiPath(url.href, '') || isApiPath(url.href, '/me'), async (route) => {
      heldRequests++;
      await gate;
      await route.continue();
    });
    await customer.page.reload({ waitUntil: 'domcontentloaded' });
    await customer.page.getByRole('tab', { name: 'お店', exact: true }).click();
    await expect(customer.page.getByText('店舗情報を更新しています', { exact: true })).toBeVisible();
    await expect(customer.page.getByText('東京都中野区本町4-30-14', { exact: true })).toBeVisible();
    await expect.poll(() => heldRequests).toBeGreaterThan(0);
    await customer.page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    await expect(customer.page.locator(membershipQrSelector), 'The home screen cannot restore a private membership QR from the public cache').toHaveCount(0);
    await customer.page.getByRole('tab', { name: '会員証', exact: true }).click();
    await expect(customer.page.locator(membershipQrSelector), 'A public cache cannot restore a private membership QR').toHaveCount(0);
    await expect(customer.page.getByText(`会員番号 ${four.number}`, { exact: true })).toHaveCount(0);
    await expect(customer.page.getByRole('textbox', { name: 'ニックネーム', exact: true }), 'An existing member is not misidentified as a new registration while /me is pending').toHaveCount(0);
    await customer.page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    await expect(customer.page.getByRole('button', { name: '会員登録・ログイン', exact: true }), 'The loading session does not flash the new-member invitation').toHaveCount(0);
  } finally {
    releaseStartup();
    await customer.page.unrouteAll({ behavior: 'wait' });
    await customer.context.close();
  }
});

test('stale public policy cannot enable registration or staff actions while current membership is loaded', async ({ browser }) => {
  const owner = await newLoggedIn(browser, fixtures.owner.email);
  let registrationRequests = 0;
  try {
    await settings(owner.page);
    await expect(owner.page.getByRole('button', { name: '店舗スタッフの画面へ', exact: true })).toBeEnabled();
    await closeNotice(owner.page);
    await expect.poll(() => owner.page.evaluate(() => Object.keys(localStorage).some((key) => key.includes('tamaya.public-store.v1:')))).toBe(true);
    await owner.page.route((url) => isApiPath(url.href, ''), (route) => route.fulfill({
      status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'TEMPORARY_UNAVAILABLE', message: '検証用の最新店舗情報エラー' } }),
    }));
    owner.page.on('request', (request) => { if (isApiPath(request.url(), '/me/register') && request.method() === 'POST') registrationRequests++; });
    await owner.page.reload({ waitUntil: 'domcontentloaded' });
    await expect(owner.page.getByText('前回取得した店舗情報を表示しています', { exact: true })).toBeVisible();
    await expect(owner.page.getByRole('button', { name: '会員QRコードを読み取る', exact: true })).toHaveCount(0);
    await owner.page.getByRole('tab', { name: '会員証', exact: true }).click();
    await owner.page.getByRole('textbox', { name: 'ニックネーム', exact: true }).fill('最新条件の確認待ち');
    await owner.page.getByRole('checkbox', { name: '利用規約とプライバシーポリシーに同意する', exact: true }).click();
    await expect(owner.page.getByRole('button', { name: '会員登録して会員証を表示', exact: true })).toBeDisabled();
    expect(registrationRequests).toBe(0);
    await settings(owner.page);
    await expect(owner.page.getByRole('button', { name: '店舗スタッフの画面へ', exact: true })).toBeDisabled();
    await expect(owner.page.getByRole('button', { name: '店舗管理の目次', exact: true })).toBeDisabled();
    await expect(owner.page.getByText('店舗情報の確認後にスタッフ画面を開けます。', { exact: true })).toBeVisible();
  } finally { await owner.context.close(); }
});

test('a store-info startup failure cannot turn an existing member into a new-registration screen', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 1000 } });
  const page = await context.newPage();
  let memberResponses = 0;
  try {
    await page.clock.install();
    await login(page, fixtures.four.email);
    const originalQr = await membershipQr(page);
    page.on('response', (response) => { if (isApiPath(response.url(), '/me') && response.status() === 200) memberResponses++; });
    await page.route((url) => isApiPath(url.href, ''), (route) => route.fulfill({
      status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'TEMPORARY_UNAVAILABLE', message: '検証用の店舗情報取得エラー' } }),
    }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('tab', { name: '会員証', exact: true }).click();
    await expect(page.getByText(`会員番号 ${four.number}`, { exact: true })).toBeVisible();
    expect(await membershipQr(page), 'An authenticated member can present the card even while public shop information is unavailable').toBe(originalQr);
    await expect(page.getByRole('textbox', { name: 'ニックネーム', exact: true })).toHaveCount(0);
    const failureBanner = page.getByRole('alert');
    await expect(failureBanner).toBeVisible();
    const publicFailure = await failureBanner.textContent();
    expect(publicFailure).toBeTruthy();
    await expect(page.getByTestId('refresh-error')).toBeVisible();

    const beforePoll = memberResponses;
    await page.clock.fastForward(31_000);
    await expect.poll(() => memberResponses).toBeGreaterThan(beforePoll);
    expect(await membershipQr(page)).toBe(originalQr);
    await expect(failureBanner).toHaveText(publicFailure!);
    await expect(page.getByTestId('refresh-error'), 'A successful member-only poll must not hide an unresolved shop-information error').toBeVisible();
  } finally { await context.close(); }
});

test('home balance polling and public failures preserve one member-specific QR without refetching it', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 1000 } });
  const page = await context.newPage();
  let qrRequests = 0;
  let memberResponses = 0;
  let failPublic = false;
  let failedPublicResponses = 0;
  const pool = new Pool({ connectionString: dbUrl });
  let originalStamps: number | undefined;
  try {
    await page.clock.install();
    page.on('request', (request) => { if (isApiPath(request.url(), '/me/qr')) qrRequests++; });
    page.on('response', (response) => { if (isApiPath(response.url(), '/me') && response.status() === 200) memberResponses++; });
    await page.route((url) => isApiPath(url.href, '') || isApiPath(url.href, '/notices'), async (route) => {
      if (!failPublic) { await route.continue(); return; }
      failedPublicResponses++;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'TEMPORARY_UNAVAILABLE', message: '検証用の一時的な公開情報エラー' } }) });
    });
    await login(page, fixtures.four.email);
    await page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    const originalQr = await membershipQr(page);
    expect(originalQr).toMatch(/^tamaya-member:v2\./);
    const originalRequests = qrRequests;
    expect(originalRequests, 'The authenticated startup snapshot already includes the fixed QR').toBe(0);
    const beforeRefresh = memberResponses;
    originalStamps = (await pool.query('SELECT stamps FROM tamaya.members WHERE id=$1', [four.id])).rows[0].stamps;
    const nextStamps = originalStamps === 1 ? 2 : 1;
    await pool.query('UPDATE tamaya.members SET stamps=$2 WHERE id=$1', [four.id, nextStamps]);
    await page.clock.fastForward(6_000);
    await expect.poll(() => memberResponses, { message: 'The home screen refreshes the authoritative member balance within the five-second polling window' }).toBeGreaterThan(beforeRefresh);
    await expect(page.getByLabel(`スタンプ5個中${nextStamps}個`, { exact: true })).toBeVisible();
    expect(await membershipQr(page)).toBe(originalQr);
    expect(qrRequests, 'Refreshing balances must not fetch a new member code').toBe(originalRequests);

    failPublic = true;
    const beforePartialRefresh = memberResponses;
    await refreshMembership(page);
    await expect.poll(() => failedPublicResponses).toBeGreaterThan(0);
    await expect.poll(() => memberResponses, { message: 'Public-information failure must not prevent membership refresh' }).toBeGreaterThan(beforePartialRefresh);
    await expect(page.getByText(`会員番号 ${four.number}`, { exact: true })).toBeVisible();
    expect(await membershipQr(page)).toBe(originalQr);
    expect(qrRequests).toBe(originalRequests);

    failPublic = false;
    await page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    await page.getByRole('tab', { name: '会員証', exact: true }).click();
    expect(await membershipQr(page), 'Returning from another customer tab reuses the same member code').toBe(originalQr);
    expect(qrRequests).toBe(originalRequests);
    // A stable member presentation remains valid beyond the old two-minute lifetime.
    await page.clock.fastForward(121_000);
    expect(await membershipQr(page)).toBe(originalQr);
    expect(qrRequests).toBe(originalRequests);
  } finally {
    await context.close();
    try { if (originalStamps !== undefined) await pool.query('UPDATE tamaya.members SET stamps=$2 WHERE id=$1', [four.id, originalStamps]); }
    finally { await pool.end(); }
  }
});

test('signout and another login cannot restore the previous member QR from an outstanding refresh', async ({ browser }) => {
  const customer = await newLoggedIn(browser, fixtures.four.email);
  const nextMember = await me(fixtures.futureStaff.email);
  let releaseOldMember!: () => void;
  const memberGate = new Promise<void>((resolveGate) => { releaseOldMember = resolveGate; });
  let oldRequestHeld = false;
  try {
    await customer.page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    const originalQr = await membershipQr(customer.page);
    await customer.page.route((url) => isApiPath(url.href, '/me'), async (route) => {
      if (!oldRequestHeld && route.request().method() === 'GET') {
        oldRequestHeld = true;
        await memberGate;
      }
      await route.continue();
    });
    await refreshMembership(customer.page);
    await expect.poll(() => oldRequestHeld).toBe(true);
    await settings(customer.page);
    await customer.page.getByRole('button', { name: 'ログアウトする', exact: true }).click();
    await expect(customer.page.getByText(`会員番号 ${four.number}`, { exact: true })).toHaveCount(0);
    await expect(customer.page.locator(membershipQrSelector)).toHaveCount(0);
    await customer.page.getByRole('tab', { name: '会員証', exact: true }).click();
    await expect(customer.page.getByRole('button', { name: 'ログインする', exact: true })).toBeVisible();
    await customer.page.getByRole('textbox', { name: 'メールアドレス', exact: true }).fill(fixtures.futureStaff.email);
    await customer.page.getByLabel('パスワード', { exact: true }).fill(password);
    await customer.page.getByRole('button', { name: 'ログインする', exact: true }).click();
    await expect(customer.page.getByText(`会員番号 ${nextMember.number}`, { exact: true })).toBeVisible();
    await customer.page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    const nextQr = await membershipQr(customer.page);
    expect(nextQr).not.toBe(originalQr);
    const staleResponse = customer.page.waitForResponse((response) => isApiPath(response.url(), '/me'));
    releaseOldMember();
    await staleResponse;
    await expect(customer.page.getByText(`会員番号 ${four.number}`, { exact: true })).toHaveCount(0);
    await expect(customer.page.getByText(`会員番号 ${nextMember.number}`, { exact: true })).toBeVisible();
    expect(await membershipQr(customer.page)).toBe(nextQr);
  } finally { releaseOldMember(); await customer.context.close(); }
});

test('legacy QR rotation survives home/member navigation and stops showing the card at expiry', async ({ browser }) => {
  const token = (await authSignIn(fixtures.four.email)).idToken;
  const legacyResponse = await apiRequest('/me/qr', token);
  expect(legacyResponse.status).toBe(200);
  const legacy = await legacyResponse.json();
  expect(legacy.qr).toMatch(/^tamaya-member:v1\./);
  const context = await browser.newContext({ viewport: { width: 390, height: 1000 } });
  const page = await context.newPage();
  let qrRequests = 0;
  try {
    await page.clock.install();
    // An old server ignores the new opt-in query and still returns a temporary v1 presentation.
    await page.route((url) => isApiPath(url.href, '/me'), async (route) => {
      const response = await route.fetch();
      const snapshot = await response.json();
      delete snapshot.memberPresentation;
      await route.fulfill({ response, json: snapshot });
    });
    const expiresAt = new Date(Date.now() + 90_000).toISOString();
    await page.route((url) => isApiPath(url.href, '/me/qr'), (route) => {
      qrRequests++;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...legacy, expiresAt }) });
    });
    await login(page, fixtures.four.email);
    expect(await membershipQr(page)).toBe(legacy.qr);
    expect(qrRequests).toBe(1);
    for (const tab of ['ホーム', '会員証', 'ホーム']) {
      await page.getByRole('tab', { name: tab, exact: true }).click();
      expect(await membershipQr(page)).toBe(legacy.qr);
      expect(qrRequests, 'Switching between two views of the same card preserves its rotation timer').toBe(1);
    }
    await page.clock.fastForward(61_000);
    await expect.poll(() => qrRequests, { message: 'The home screen renews the legacy QR before its deadline' }).toBeGreaterThan(1);
    expect(await membershipQr(page)).toBe(legacy.qr);
    await page.clock.fastForward(31_000);
    await expect(page.locator(membershipQrSelector), 'An expired temporary presentation must never be treated as a permanent member code').toHaveCount(0);
    await expect(page.getByText(`会員番号 ${four.number}`, { exact: true })).toBeVisible();
  } finally { await context.close(); }
});

test('an unchanged embedded legacy QR cannot discard an in-flight renewal', async ({ browser }) => {
  const token = (await authSignIn(fixtures.four.email)).idToken;
  const initialResponse = await apiRequest('/me/qr', token);
  const renewedResponse = await apiRequest('/me/qr', token);
  expect(initialResponse.status).toBe(200); expect(renewedResponse.status).toBe(200);
  const initial = await initialResponse.json();
  const renewed = await renewedResponse.json();
  expect(renewed.qr).not.toBe(initial.qr);
  const context = await browser.newContext({ viewport: { width: 390, height: 1000 } });
  const page = await context.newPage();
  let releaseRenewal!: () => void;
  const renewalGate = new Promise<void>(resolveGate => { releaseRenewal = resolveGate; });
  let renewalRequests = 0;
  try {
    await page.clock.install();
    const initialExpiry = new Date(Date.now() + 180_000).toISOString();
    const renewedExpiry = new Date(Date.now() + 240_000).toISOString();
    await page.route((url) => isApiPath(url.href, '/me'), async route => {
      const response = await route.fetch();
      const snapshot = await response.json();
      // An older server may embed an unchanged, still-valid temporary card.
      snapshot.memberPresentation = { ...initial, expiresAt: initialExpiry };
      await route.fulfill({ response, json: snapshot });
    });
    await page.route((url) => isApiPath(url.href, '/me/qr'), async route => {
      renewalRequests++;
      await renewalGate;
      await route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ ...renewed, expiresAt: renewedExpiry }) });
    });
    await login(page, fixtures.four.email);
    await page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    expect(await membershipQr(page)).toBe(initial.qr);
    expect(renewalRequests, 'An already authenticated embedded card needs no immediate extra request').toBe(0);
    await page.clock.fastForward(61_000);
    await expect.poll(() => renewalRequests).toBe(1);
    const accountRefresh = page.waitForResponse(response => isApiPath(response.url(), '/me') && response.status() === 200);
    await refreshMembership(page);
    await accountRefresh;
    expect(await membershipQr(page), 'The unchanged embedded card remains readable while renewal is pending').toBe(initial.qr);
    releaseRenewal();
    await expect.poll(async () => membershipQr(page), {
      message: 'A later valid renewal replaces the unchanged embedded QR rather than losing its version race',
    }).toBe(renewed.qr);
    const olderEmbeddedRefresh = page.waitForResponse(response => isApiPath(response.url(), '/me') && response.status() === 200);
    await refreshMembership(page);
    await olderEmbeddedRefresh;
    expect(await membershipQr(page), 'A subsequent balance snapshot containing an older temporary QR cannot regress the newer still-valid renewal').toBe(renewed.qr);
    expect(renewalRequests, 'Keeping the fresher QR requires no additional QR endpoint request').toBe(1);
  } finally {
    releaseRenewal();
    await page.unrouteAll({ behavior: 'wait' });
    await context.close();
  }
});

test('a slow initial authenticated read survives multiple home polling intervals without a second request', async ({ browser }) => {
  const customer = await newLoggedIn(browser, fixtures.four.email);
  let releaseInitial!: () => void;
  const initialGate = new Promise<void>(resolveGate => { releaseInitial = resolveGate; });
  let memberRequests = 0;
  try {
    await membershipQr(customer.page);
    await customer.page.clock.install();
    await customer.page.route((url) => isApiPath(url.href, '/me'), async route => {
      memberRequests++;
      if (memberRequests === 1) await initialGate;
      await route.continue();
    });
    await customer.page.reload({ waitUntil: 'domcontentloaded' });
    await expect(customer.page.getByRole('tab', { name: 'ホーム', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => memberRequests).toBe(1);
    await customer.page.clock.fastForward(16_000);
    expect(memberRequests, 'Polling cannot start another authenticated startup read while the first one is pending').toBe(1);
    await expect(customer.page.locator(membershipQrSelector), 'No private QR is restored before the authenticated read succeeds').toHaveCount(0);
    await expect(customer.page.getByText(`会員番号 ${four.number}`, { exact: true })).toHaveCount(0);
    await expect(customer.page.getByRole('textbox', { name: 'ニックネーム', exact: true }), 'Slow startup never redirects an existing member into new-member registration').toHaveCount(0);
    releaseInitial();
    expect(await membershipQr(customer.page)).toMatch(/^tamaya-member:v2\./);
    await expect(customer.page.getByText(`会員番号 ${four.number}`, { exact: true })).toBeVisible();
    expect(memberRequests, 'The original response displays the card without waiting for a replacement request').toBe(1);
  } finally {
    releaseInitial();
    await customer.page.unrouteAll({ behavior: 'wait' });
    await customer.context.close();
  }
});
