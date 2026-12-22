import { expect, test, type Browser, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ServerCoupon, ServerMember, StoreInfo } from '../shared/contracts';
import { pullToRefresh } from './helpers/pull-to-refresh.mjs';

// Real local UI/API/Firebase emulator/PostgreSQL only. No production coupon grants.
const requireServer = createRequire(resolve(process.cwd(), 'server/package.json'));
const { Pool } = requireServer('pg');
const { initializeApp, getApps } = requireServer('firebase-admin/app');
const { getAuth } = requireServer('firebase-admin/auth');
const api = 'http://127.0.0.1:3002/v1/stores/tamaya';
const authBase = 'http://127.0.0.1:9099';
const dbUrl = 'postgresql://tamaya_local:local-validation-only@127.0.0.1:54330/tamaya_local';
const run = randomUUID();
const password = 'SignupTicketFixture-2026';
const people = Object.fromEntries(['new', 'member', 'staff'].map(key => [key, {
  uid: `signup-${key}-${run}`, email: `signup-${key}-${run}@example.test`, nickname: `登録特典確認${key}`,
}])) as Record<'new' | 'member' | 'staff', { uid: string; email: string; nickname: string }>;
const tokens: Partial<Record<keyof typeof people, string>> = {};
const members: Partial<Record<keyof typeof people, ServerMember>> = {};

async function request(path: string, token?: string, init: RequestInit = {}, modern = true) {
  return fetch(api + path, { ...init, headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID(),
    ...(token ? { authorization: `Bearer ${token}` } : {}), ...(modern ? { 'x-tamaya-coupon-version': '2' } : {}), ...init.headers } });
}
async function me(key: keyof typeof people): Promise<ServerMember> {
  const response = await request('/me', tokens[key]); expect(response.status).toBe(200); return (await response.json()).member;
}
const signup = (member: ServerMember): ServerCoupon => {
  const coupons = member.coupons.filter(coupon => coupon.source === 'signup'); expect(coupons).toHaveLength(1); return coupons[0];
};
async function login(browser: Browser, key: keyof typeof people) {
  const context = await browser.newContext({ viewport: { width: 390, height: 900 } });
  const page = await context.newPage(); await page.goto('/');
  await page.getByRole('tab', { name: '会員証', exact: true }).click();
  await page.getByRole('textbox', { name: 'メールアドレス', exact: true }).fill(people[key].email);
  await page.getByLabel('パスワード', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'ログインする', exact: true }).click();
  return { context, page };
}
async function openStaffMember(page: Page) {
  await page.getByRole('button', { name: 'アカウントと設定を開く', exact: true }).click();
  await page.getByRole('button', { name: '店舗スタッフの画面へ', exact: true }).click();
  await page.getByRole('button', { name: '会員証・スタンプ', exact: true }).click();
  await page.getByRole('textbox', { name: '会員番号またはニックネーム', exact: true }).fill(members.member!.number);
  await page.getByRole('button', { name: '会員を検索する', exact: true }).click();
  await page.getByRole('button', { name: `${people.member.nickname}さんの会員情報を開く`, exact: true }).click();
}

test.beforeAll(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  const app = getApps().find((item: { name: string }) => item.name === 'signup-reward-browser') ?? initializeApp({ projectId: 'demo-tamaya-production' }, 'signup-reward-browser');
  const auth = getAuth(app);
  const store = await (await request('')).json() as StoreInfo;
  for (const key of Object.keys(people) as Array<keyof typeof people>) {
    const person = people[key]; await auth.createUser({ uid: person.uid, email: person.email, password, emailVerified: true });
    const response = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=local-emulator-only`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: person.email, password, returnSecureToken: true }),
    });
    expect(response.status).toBe(200); tokens[key] = (await response.json()).idToken;
    if (key !== 'new') {
      const registered = await request('/me/register', tokens[key], { method: 'POST', body: JSON.stringify({ nickname: person.nickname,
        acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion }) });
      expect(registered.status).toBe(200); members[key] = await registered.json();
    }
  }
  const pool = new Pool({ connectionString: dbUrl });
  try { await pool.query("INSERT INTO tamaya.staff(store_id,uid,role,active) VALUES('tamaya',$1,'staff',true)", [people.staff.uid]); }
  finally { await pool.end(); }
});

test.afterAll(async () => {
  const pool = new Pool({ connectionString: dbUrl });
  try {
    await pool.query("DELETE FROM tamaya.staff WHERE store_id='tamaya' AND uid=ANY($1::text[])", [Object.values(people).map(person => person.uid)]);
    await pool.query("DELETE FROM tamaya.members WHERE store_id='tamaya' AND uid=ANY($1::text[])", [Object.values(people).map(person => person.uid)]);
  } finally { await pool.end(); }
});

test('registration issues one permanent 100-yen ticket alongside zero stamps, with no duplicate after reload or parallel reads', async ({ browser }) => {
  const customer = await login(browser, 'new');
  try {
    await expect(customer.page.getByRole('heading', { name: 'ニックネームを登録', exact: true })).toBeVisible();
    await customer.page.getByRole('textbox', { name: 'ニックネーム', exact: true }).fill(people.new.nickname);
    await customer.page.getByRole('checkbox', { name: '利用規約とプライバシーポリシーに同意する', exact: true }).click();
    const registered = customer.page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/me/register') && response.request().method() === 'POST');
    await customer.page.getByRole('button', { name: '会員登録して会員証を表示', exact: true }).click();
    const response = await registered; expect(response.status()).toBe(200); members.new = await response.json();
    expect(members.new!.stamps).toBe(0); const ticket = signup(members.new!);
    expect(ticket).toMatchObject({ expiresAt: null, status: 'available', redemptionMinimumPurchaseYen: 500, benefit: { kind: 'yen', value: 100 } });
    expect(response.request().headers()['x-tamaya-coupon-version']).toBe('2');
    await expect(customer.page.getByRole('alert').getByText('会員登録が完了しました。', { exact: true })).toBeVisible();
    await customer.page.getByRole('dialog').getByRole('button', { name: '閉じる', exact: true }).click();
    await expect(customer.page.getByRole('img', { name: '店頭スタッフ読み取り用の会員QRコード', exact: true })).toBeVisible();
    await customer.page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    await expect(customer.page.getByTestId(`reward-ticket-${ticket.id}`)).toBeVisible();
    await expect(customer.page.getByTestId('stamp-celebration')).toHaveCount(0);
    await customer.page.getByRole('tab', { name: '特典', exact: true }).click();
    await customer.page.getByTestId(`reward-ticket-${ticket.id}`).click();
    const dialog = customer.page.getByRole('dialog');
    await expect(dialog.getByText('有効期限なし', { exact: false })).toBeVisible();
    await expect(dialog.getByText(/税込500円以上/)).toBeVisible();
    await customer.page.getByTestId('sheet-back-button').click();
    await customer.page.reload(); await expect(customer.page.getByText(`会員番号 ${members.new!.number}`, { exact: true })).toBeVisible();
    const snapshots = await Promise.all(Array.from({ length: 5 }, () => me('new')));
    for (const snapshot of snapshots) { expect(signup(snapshot).id).toBe(ticket.id); expect(snapshot.stamps).toBe(0); }
    const legacy = await request('/me', tokens.new, {}, false); expect(legacy.status).toBe(200);
    expect((await legacy.json()).member.coupons.some((coupon: ServerCoupon) => coupon.source === 'signup')).toBe(false);
  } finally { await customer.context.close(); }
});

test('only staff can confirm the 500-yen threshold and redeem once while customer status updates safely', async ({ browser }) => {
  const customer = await login(browser, 'member'), staff = await login(browser, 'staff');
  let release = () => {};
  try {
    await expect(customer.page.getByText(`会員番号 ${members.member!.number}`, { exact: true })).toBeVisible();
    const ticket = signup(await me('member'));
    const path = `/staff/coupons/${encodeURIComponent(ticket.id)}/redeem-signup`;
    expect((await request(path, tokens.member, { method: 'POST', body: JSON.stringify({ eligiblePurchaseConfirmed: true }) })).status).toBe(403);
    expect((await request(path, tokens.staff, { method: 'POST', body: JSON.stringify({ eligiblePurchaseConfirmed: false }) })).status).toBe(400);
    const generic = await request(`/staff/coupons/${encodeURIComponent(ticket.id)}/redeem`, tokens.staff, { method: 'POST', body: JSON.stringify({ purchaseAmountYen: 500 }) });
    expect(generic.status).not.toBe(200); expect(signup(await me('member')).status).toBe('available');
    await expect(staff.page.getByText(`会員番号 ${members.staff!.number}`, { exact: true })).toBeVisible();
    await openStaffMember(staff.page);
    await staff.page.getByRole('button', { name: '会員登録チケットの使用確認へ', exact: true }).click();
    const dialog = staff.page.getByRole('dialog'); const confirm = dialog.getByRole('button', { name: '確認して使用済みにする', exact: true });
    await expect(confirm).toBeDisabled();
    await dialog.getByRole('checkbox', { name: '割引前の税込500円以上のお買い上げを確認しました', exact: true }).click();
    const gate = new Promise<void>(done => { release = done; });
    await staff.page.route(api + path, async route => {
      if (route.request().method() === 'POST') await gate;
      await route.continue();
    });
    const posted = staff.page.waitForRequest(request => request.url() === api + path && request.method() === 'POST');
    await confirm.click(); const action = await posted;
    expect(action.postDataJSON()).toEqual({ eligiblePurchaseConfirmed: true });
    await expect(staff.page.getByRole('button', { name: 'アカウントと設定を開く', exact: true })).toBeDisabled();
    await expect(confirm).toBeDisabled(); release();
    await expect(staff.page.getByText('会員登録100円引きチケットを使用済みにしました。', { exact: true })).toBeVisible();
    expect(signup(await me('member')).status).toBe('used');
    expect((await request(path, tokens.staff, { method: 'POST', body: JSON.stringify({ eligiblePurchaseConfirmed: true }) })).status).toBe(409);
    await customer.page.getByRole('tab', { name: '特典', exact: true }).click();
    await pullToRefresh(customer.page);
    const card = customer.page.getByTestId(`reward-ticket-${ticket.id}`); await expect(card.getByText('使用済み', { exact: true })).toBeVisible();
    await card.click(); await expect(customer.page.getByRole('dialog').getByText('この特典は利用できません。', { exact: true })).toBeVisible();
  } finally { release(); await customer.context.close(); await staff.context.close(); }
});
