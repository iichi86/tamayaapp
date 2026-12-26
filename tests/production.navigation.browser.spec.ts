import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AccountSnapshot, ServerMember, StoreInfo } from '../shared/contracts';
import type { PickupOffer, PickupReservation } from '../shared/commerce';

// Actual Expo UI, Firebase Auth emulator and disposable PostgreSQL/API. These
// synthetic records are scoped to this file; no production service is used.
const serverRequire = createRequire(resolve(process.cwd(), 'server/package.json'));
const { Pool } = serverRequire('pg');
const { initializeApp, getApps } = serverRequire('firebase-admin/app');
const { getAuth } = serverRequire('firebase-admin/auth');
const apiBase = 'http://127.0.0.1:3002/v1/stores/tamaya';
const authBase = 'http://127.0.0.1:9099';
const projectId = 'demo-tamaya-production';
const dbUrl = 'postgresql://tamaya_local:local-validation-only@127.0.0.1:54330/tamaya_local';
const password = 'NavigationLocalOnly-2026';
const runId = randomUUID();
const people = {
  customer: { uid: `navigation-customer-${runId}`, email: `navigation-customer-${runId}@example.test`, nickname: '戻る確認会員一' },
  other: { uid: `navigation-other-${runId}`, email: `navigation-other-${runId}@example.test`, nickname: '戻る確認会員二' },
  staff: { uid: `navigation-staff-${runId}`, email: `navigation-staff-${runId}@example.test`, nickname: '戻る確認スタッフ' },
};
const tokens: Partial<Record<keyof typeof people, string>> = {};
const members: Partial<Record<keyof typeof people, ServerMember>> = {};
const offerIds: string[] = [];
let offer: PickupOffer;
let booking: PickupReservation;
let couponId: string;

async function signIn(email: string) {
  const response = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=local-emulator-only`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  expect(response.status).toBe(200); return (await response.json()).idToken as string;
}
async function request(path: string, token: string, init: RequestInit = {}) {
  return fetch(apiBase + path, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`,
    'idempotency-key': randomUUID(), ...init.headers } });
}
async function account(key: keyof typeof people): Promise<AccountSnapshot> {
  const response = await request('/me', tokens[key]!); expect(response.status).toBe(200); return response.json();
}
async function reservations() {
  const response = await request('/commerce/me/reservations', tokens.customer!);
  expect(response.status).toBe(200); return response.json() as Promise<PickupReservation[]>;
}
async function fillLogin(page: Page, key: keyof typeof people) {
  await page.getByRole('tab', { name: '会員証', exact: true }).click();
  await page.getByRole('textbox', { name: 'メールアドレス', exact: true }).fill(people[key].email);
  await page.getByLabel('パスワード', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'ログインする', exact: true }).click();
  await expect(page.getByText(`会員番号 ${members[key]!.number}`, { exact: true })).toBeVisible();
}
async function login(browser: Browser, key: keyof typeof people, clock = false): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext({ viewport: { width: 390, height: 760 } });
  const page = await context.newPage();
  if (clock) await page.clock.install();
  await page.goto('/'); await fillLogin(page, key);
  return { page, context };
}
const back = (page: Page) => page.getByTestId('screen-back-button');
const customerScroll = (page: Page) => page.getByTestId('customer-scroll');
const sheetScroll = (page: Page) => page.getByTestId('sheet-scroll');
const staffScroll = (page: Page) => page.getByTestId('staff-scroll');
const offset = (scroll: Locator) => scroll.evaluate(element => element.scrollTop);
async function bottom(scroll: Locator) {
  await scroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await scroll.page().evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}
async function capture(page: Page, name: string) {
  const directory = resolve('test-results/production/captures'); mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: resolve(directory, `${name}.png`), animations: 'disabled' });
}
async function openSettings(page: Page) {
  await page.getByRole('button', { name: 'アカウントと設定を開く', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'アカウントと設定', exact: true })).toBeVisible();
}
async function staffContents(page: Page) {
  await openSettings(page);
  await page.getByRole('button', { name: '店舗管理の目次', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'お店の管理', exact: true })).toBeVisible();
}

test.beforeAll(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  const admin = getApps().find((app: { name: string }) => app.name === 'navigation-browser')
    ?? initializeApp({ projectId }, 'navigation-browser');
  const auth = getAuth(admin);
  const store = await (await fetch(apiBase)).json() as StoreInfo;
  for (const key of Object.keys(people) as Array<keyof typeof people>) {
    const person = people[key];
    await auth.createUser({ uid: person.uid, email: person.email, password, emailVerified: true });
    tokens[key] = await signIn(person.email);
    const response = await request('/me/register', tokens[key]!, { method: 'POST', body: JSON.stringify({ nickname: person.nickname,
      acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion }) });
    expect(response.status).toBe(200); members[key] = await response.json();
  }
  const pool = new Pool({ connectionString: dbUrl });
  couponId = randomUUID();
  try {
    await pool.query("INSERT INTO tamaya.staff(store_id,uid,role,active) VALUES('tamaya',$1,'staff',true)", [people.staff.uid]);
    await pool.query(`INSERT INTO tamaya.coupons
      (id,store_id,member_id,issued_at,expires_at,policy_version,benefit,eligible_products,combination_rule)
      VALUES($1,'tamaya',$2,$3,$4,'navigation-local-only',$5,$6,'試験用・併用可')`, [couponId, members.customer!.id,
      new Date(Date.now() - 60_000), new Date(Date.now() + 90 * 86_400_000),
      JSON.stringify({ kind: 'item', label: '戻る確認用クーポン' }), JSON.stringify(['確認用の生菓子'])]);
  } finally { await pool.end(); }
  // The target is deliberately below a long list. Its description also makes
  // the selected form longer than a phone viewport.
  for (let index = 0; index < 13; index++) {
    const response = await request('/commerce/staff/offers', tokens.staff!, { method: 'POST', body: JSON.stringify({
      name: `戻る確認のお菓子${String(index).padStart(2, '0')}-${runId.slice(0, 6)}`,
      description: Array.from({ length: index === 0 ? 8 : 3 }, (_, line) => `確認用の説明${line + 1}。架空の商品です。`).join('\n'),
      priceYen: 300, published: true,
    }) });
    expect(response.status).toBe(200);
    const item = await response.json() as PickupOffer; offerIds.push(item.id);
    if (index === 0) offer = item;
  }
  const response = await request('/commerce/me/reservations', tokens.customer!, { method: 'POST', body: JSON.stringify({
    offerId: offer.id, expectedOfferVersion: offer.version, quantity: 1,
    desiredPickupAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), note: '',
    customerName: '戻る確認の架空会員', customerPhone: '09000006666', acceptedPickupPolicyVersion: '2026-12-10-1',
  }) });
  expect(response.status).toBe(200); booking = await response.json();
  const message = await request(`/commerce/staff/reservations/${booking.id}/messages`, tokens.staff!, {
    method: 'POST', body: JSON.stringify({ text: '戻る確認用のお店からのメッセージです。' }),
  });
  expect(message.status).toBe(200);
});

test.afterAll(async () => {
  const pool = new Pool({ connectionString: dbUrl });
  const memberIds = Object.values(members).map(member => member.id);
  try {
    if (booking?.id) {
      await pool.query("DELETE FROM tamaya.push_deliveries WHERE store_id='tamaya' AND data->>'reservationId'=$1", [booking.id]);
      await pool.query("DELETE FROM tamaya.pickup_reservations WHERE store_id='tamaya' AND id=$1", [booking.id]);
    }
    if (offerIds.length) await pool.query("DELETE FROM tamaya.pickup_offers WHERE store_id='tamaya' AND id=ANY($1::uuid[])", [offerIds]);
    if (memberIds.length) {
      await pool.query("DELETE FROM tamaya.coupons WHERE store_id='tamaya' AND member_id=ANY($1::uuid[])", [memberIds]);
      await pool.query("DELETE FROM tamaya.members WHERE store_id='tamaya' AND id=ANY($1::uuid[])", [memberIds]);
    }
    await pool.query("DELETE FROM tamaya.staff WHERE store_id='tamaya' AND uid=ANY($1::text[])", [Object.values(people).map(person => person.uid)]);
  } finally { await pool.end(); }
});

test('registration and password-reset back actions return to the current member tab root without sending authentication requests', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  const page = await context.newPage();
  let mutations = 0;
  page.on('request', request => {
    if (/\/accounts:(signUp|sendOobCode)/.test(request.url()) && request.method() === 'POST') mutations++;
  });
  try {
    await page.goto('/');
    await page.getByRole('tab', { name: '会員証', exact: true }).click();
    await page.getByRole('button', { name: 'はじめての方：会員登録', exact: true }).click();
    await page.getByRole('textbox', { name: 'メールアドレス', exact: true }).fill('unsent-navigation@example.test');
    await expect(back(page)).toBeInViewport({ ratio: 1 }); await back(page).click();
    await expect(page.getByRole('button', { name: 'ログインする', exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'メールアドレス', exact: true })).toHaveValue('unsent-navigation@example.test');
    await page.getByRole('button', { name: 'パスワードを忘れた方', exact: true }).click();
    await expect(page.getByRole('button', { name: '再設定メールを送る', exact: true })).toBeVisible();
    await back(page).click();
    await expect(page.getByRole('button', { name: 'ログインする', exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'メールアドレス', exact: true })).toHaveValue('unsent-navigation@example.test');
    await expect(page.getByRole('tab', { name: '会員証', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(back(page), 'The member tab root must not offer a back route to another tab').toHaveCount(0);
    await expect.poll(() => offset(customerScroll(page))).toBeLessThan(3);
    await page.getByRole('button', { name: 'はじめての方：会員登録', exact: true }).click();
    await page.getByRole('button', { name: 'プライバシーポリシーを読む', exact: true }).click();
    await page.getByTestId('sheet-back-button').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'ログインする', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: '会員証', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(back(page)).toHaveCount(0);
    expect(mutations).toBe(0);
  } finally { await context.close(); }
});

test('a scrolled product form returns to the menu tab start without posting and isolates retained drafts by account', async ({ browser }) => {
  const customer = await login(browser, 'customer');
  const originalRows = await reservations();
  let submitted = 0;
  customer.page.on('request', request => { if (request.url() === apiBase + '/commerce/me/reservations' && request.method() === 'POST') submitted++; });
  try {
    await customer.page.getByRole('tab', { name: 'メニューリスト', exact: true }).click();
    const choose = customer.page.getByRole('button', { name: `${offer.name}を選ぶ`, exact: true });
    await choose.scrollIntoViewIfNeeded();
    expect(await offset(customerScroll(customer.page))).toBeGreaterThan(300);
    await choose.click();
    await customer.page.getByRole('textbox', { name: 'お名前（必須）', exact: true }).fill('未送信の確認用氏名');
    await customer.page.getByRole('textbox', { name: '電話番号（必須）', exact: true }).fill('09000005555');
    await customer.page.getByRole('textbox', { name: '数量', exact: true }).fill('3');
    await customer.page.getByRole('textbox', { name: 'お店への連絡（任意）', exact: true }).fill('この下書きは送信しません');
    const consent = customer.page.getByRole('checkbox', { name: '受取時刻30分後の自動キャンセルについて確認し、同意する', exact: true });
    await consent.click();
    await bottom(customerScroll(customer.page)); expect(await offset(customerScroll(customer.page))).toBeGreaterThan(300);
    await expect(back(customer.page), 'Back remains visible above the scrolled form').toBeInViewport({ ratio: 1 });
    await capture(customer.page, 'navigation-form-scrolled-390');
    await back(customer.page).click();
    await expect(customer.page.getByRole('heading', { name: 'お菓子の一覧', exact: true })).toBeVisible();
    await expect(customer.page.getByRole('tab', { name: 'メニューリスト', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(back(customer.page)).toHaveCount(0);
    await expect.poll(() => offset(customerScroll(customer.page))).toBeLessThan(3);
    expect(submitted).toBe(0); expect((await reservations()).map(row => row.id)).toEqual(originalRows.map(row => row.id));
    await choose.click();
    await expect(customer.page.getByRole('textbox', { name: 'お名前（必須）', exact: true })).toHaveValue('未送信の確認用氏名');
    await expect(customer.page.getByRole('textbox', { name: '電話番号（必須）', exact: true })).toHaveValue('09000005555');
    await expect(customer.page.getByRole('textbox', { name: '数量', exact: true })).toHaveValue('3');
    await expect(customer.page.getByRole('textbox', { name: 'お店への連絡（任意）', exact: true })).toHaveValue('この下書きは送信しません');
    await expect(consent).toHaveAttribute('aria-checked', 'false');
    await openSettings(customer.page);
    await customer.page.getByRole('button', { name: 'ログアウトする', exact: true }).click();
    await fillLogin(customer.page, 'other');
    await customer.page.getByRole('tab', { name: 'メニューリスト', exact: true }).click(); await choose.click();
    await expect(customer.page.getByRole('textbox', { name: 'お名前（必須）', exact: true })).toHaveValue('');
    await expect(customer.page.getByRole('textbox', { name: '電話番号（必須）', exact: true })).toHaveValue('');
    await expect(customer.page.getByRole('textbox', { name: '数量', exact: true })).toHaveValue('1');
    expect(await customer.page.locator('input,textarea').evaluateAll(elements => elements.some(element => (element as HTMLInputElement).value === '未送信の確認用氏名'))).toBe(false);
    expect(submitted).toBe(0);
  } finally { await customer.context.close(); }
});

test('one chat back returns directly to the menu tab start while hidden tabs pause reads and sends block navigation', async ({ browser }) => {
  const customer = await login(browser, 'customer', true);
  let reads = 0; let sends = 0;
  let releaseSend: (() => void) | undefined;
  customer.page.on('request', request => {
    if (request.url().split('?')[0] !== `${apiBase}/commerce/me/reservations/${booking.id}/messages`) return;
    if (request.method() === 'GET') reads++; else if (request.method() === 'POST') sends++;
  });
  try {
    await customer.page.getByRole('tab', { name: 'メニューリスト', exact: true }).click();
    await customer.page.getByRole('button', { name: '申込状況', exact: true }).click();
    const row = customer.page.getByTestId(`pickup-reservation-${booking.id}`);
    await row.getByRole('button', { name: 'お店とのチャット', exact: true }).click();
    await expect(row.getByText('戻る確認用のお店からのメッセージです。', { exact: true })).toBeVisible();
    await row.getByRole('textbox', { name: 'メッセージ', exact: true }).fill('未送信のチャット下書き');
    await customer.page.getByRole('tab', { name: '会員証', exact: true }).click();
    const hiddenReads = reads;
    await customer.page.clock.fastForward(31_000);
    expect(reads, 'A hidden menu must not keep polling a private chat').toBe(hiddenReads);
    await expect(back(customer.page), 'The member tab root cannot navigate back into the menu tab').toHaveCount(0);
    await customer.page.getByRole('tab', { name: 'メニューリスト', exact: true }).click();
    await expect(customer.page.getByRole('tab', { name: 'メニューリスト', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(row.getByRole('textbox', { name: 'メッセージ', exact: true })).toHaveValue('未送信のチャット下書き');
    expect(sends).toBe(0);
    const sendGate = new Promise<void>(resolveGate => { releaseSend = resolveGate; });
    await customer.page.route(`${apiBase}/commerce/me/reservations/${booking.id}/messages`, async route => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      await sendGate; await route.continue();
    });
    const sent = customer.page.waitForResponse(response => response.url() === `${apiBase}/commerce/me/reservations/${booking.id}/messages`
      && response.request().method() === 'POST');
    await row.getByRole('button', { name: '送信する', exact: true }).click();
    await expect.poll(() => sends).toBe(1);
    await expect(back(customer.page)).toBeDisabled();
    await expect(customer.page.getByRole('button', { name: 'アカウントと設定を開く', exact: true })).toBeDisabled();
    const productsSection = customer.page.getByRole('button', { name: '商品を選ぶ', exact: true });
    const reservationsSection = customer.page.getByRole('button', { name: '申込状況', exact: true });
    await expect(productsSection).toBeDisabled();
    await expect(reservationsSection).toBeDisabled();
    const memberTab = customer.page.getByRole('tab', { name: '会員証', exact: true });
    await expect(memberTab).toBeDisabled();
    await productsSection.evaluate(element => (element as HTMLElement).click());
    await memberTab.evaluate(element => (element as HTMLElement).click());
    await expect(customer.page.getByRole('tab', { name: 'メニューリスト', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(row.getByRole('textbox', { name: 'メッセージ', exact: true })).toHaveValue('未送信のチャット下書き');
    releaseSend!(); expect((await sent).status()).toBe(200);
    await expect(back(customer.page)).toBeEnabled();
    await expect(productsSection).toBeEnabled();
    await expect(reservationsSection).toBeEnabled();
    await expect(memberTab).toBeEnabled();
    await expect(customer.page.getByRole('button', { name: 'アカウントと設定を開く', exact: true })).toBeEnabled();
    await bottom(customerScroll(customer.page)); await expect(back(customer.page)).toBeInViewport({ ratio: 1 });
    await back(customer.page).click();
    await expect(row.getByRole('textbox', { name: 'メッセージ', exact: true })).toHaveCount(0);
    await expect(customer.page.getByRole('heading', { name: 'あなたの取り置き', exact: true })).toHaveCount(0);
    await expect(customer.page.getByRole('heading', { name: 'お菓子の一覧', exact: true })).toBeVisible();
    await expect(customer.page.getByRole('tab', { name: 'メニューリスト', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(back(customer.page)).toHaveCount(0);
    await expect.poll(() => offset(customerScroll(customer.page))).toBeLessThan(3);
    expect(sends).toBe(1);
    const history = await request(`/commerce/me/reservations/${booking.id}/messages`, tokens.customer!);
    expect(history.status).toBe(200); expect((await history.json()).messages).toHaveLength(2);
  } finally { releaseSend?.(); await customer.context.close(); }
});

test('all five tabs return to their own start from nested settings and legal sheets without a cross-tab back route', async ({ browser }) => {
  const customer = await login(browser, 'customer');
  let deleted = 0;
  customer.page.on('request', request => { if (request.url().split('?')[0] === apiBase + '/me' && request.method() === 'DELETE') deleted++; });
  try {
    await customer.page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    await customer.page.getByRole('button', { name: 'クーポン一覧を見る', exact: true }).click();
    await expect(customer.page.getByRole('heading', { name: 'お持ちの特典', exact: true })).toBeVisible();
    await expect(customer.page.getByRole('tab', { name: '特典', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(back(customer.page), 'A CTA changing tabs must not create a history back button').toHaveCount(0);
    await customer.page.getByTestId(`reward-ticket-${couponId}`).click();
    await expect(customer.page.getByRole('heading', { name: '店頭でご提示ください', exact: true })).toBeVisible();
    const sheetBack = customer.page.getByTestId('sheet-back-button');
    await sheetBack.click();
    await expect(customer.page.getByRole('dialog')).toHaveCount(0);
    await expect(customer.page.getByRole('tab', { name: '特典', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(customer.page.getByRole('tab', { name: '特典', exact: true })).toBeFocused();
    await expect.poll(() => offset(customerScroll(customer.page))).toBeLessThan(3);
    await expect(back(customer.page)).toHaveCount(0);

    for (const tab of ['ホーム', '会員証', 'メニューリスト', '特典', 'お店']) {
      await customer.page.getByRole('tab', { name: tab, exact: true }).click();
      await expect(back(customer.page), `${tab} starts without a route to another tab`).toHaveCount(0);
      if (tab === 'メニューリスト') {
        await customer.page.getByRole('button', { name: '申込状況', exact: true }).click();
        await customer.page.getByTestId(`pickup-reservation-${booking.id}`).getByRole('button', { name: 'お店とのチャット', exact: true }).click();
        await expect(customer.page.getByRole('textbox', { name: 'メッセージ', exact: true })).toBeVisible();
      }
      await bottom(customerScroll(customer.page));
      await openSettings(customer.page);
      await sheetScroll(customer.page).getByRole('button', { name: 'プライバシーポリシー', exact: true }).click();
      await expect(customer.page.getByRole('heading', { name: 'プライバシーポリシー', exact: true })).toBeVisible();
      await bottom(sheetScroll(customer.page)); expect(await offset(sheetScroll(customer.page))).toBeGreaterThan(300);
      await expect(sheetBack).toBeInViewport({ ratio: 1 });
      if (tab === 'ホーム') {
        await customer.page.setViewportSize({ width: 320, height: 640 });
        await expect(sheetBack).toBeInViewport({ ratio: 1 }); await capture(customer.page, 'navigation-legal-tab-start-320');
      }
      await sheetBack.click();
      await expect(customer.page.getByRole('dialog'), 'The arrow closes legal and settings together').toHaveCount(0);
      await expect(customer.page.getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true');
      await expect(back(customer.page)).toHaveCount(0);
      await expect.poll(() => offset(customerScroll(customer.page))).toBeLessThan(3);
      if (tab === 'メニューリスト') {
        await expect(customer.page.getByRole('heading', { name: 'お菓子の一覧', exact: true })).toBeVisible();
        await expect(customer.page.getByRole('textbox', { name: 'メッセージ', exact: true })).toHaveCount(0);
        await expect(customer.page.getByRole('heading', { name: 'あなたの取り置き', exact: true })).toHaveCount(0);
      }
    }
    await customer.page.getByRole('tab', { name: '会員証', exact: true }).click();
    await openSettings(customer.page);
    await customer.page.getByRole('button', { name: '退会・アカウント削除', exact: true }).click();
    await expect(customer.page.getByRole('heading', { name: '退会・アカウント削除', exact: true })).toBeVisible();
    await sheetBack.click();
    await expect(customer.page.getByRole('dialog')).toHaveCount(0);
    await expect(customer.page.getByRole('tab', { name: '会員証', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(back(customer.page)).toHaveCount(0);
    await expect.poll(() => offset(customerScroll(customer.page))).toBeLessThan(3);
    expect(deleted).toBe(0); expect((await account('customer')).member?.id).toBe(members.customer!.id);
  } finally { await customer.context.close(); }
});

test('staff editor back returns to management start without saving and pending saves block all exits', async ({ browser }) => {
  const staff = await login(browser, 'staff');
  let saves = 0; let notices = 0; let chatSends = 0;
  let releaseSave: (() => void) | undefined;
  staff.page.on('request', request => {
    if (request.url().split('?')[0] === `${apiBase}/commerce/staff/offers/${offer.id}` && request.method() === 'PUT') saves++;
    if (request.url().split('?')[0] === `${apiBase}/staff/notices` && request.method() === 'POST') notices++;
    if (request.url().split('?')[0] === `${apiBase}/commerce/staff/reservations/${booking.id}/messages` && request.method() === 'POST') chatSends++;
  });
  try {
    await staffContents(staff.page);
    await expect(back(staff.page), 'Staff management start must not navigate back into customer settings').toHaveCount(0);
    await staff.page.getByRole('button', { name: 'メニューリスト', exact: true }).click();
    const edit = staff.page.getByRole('button', { name: `${offer.name}を編集`, exact: true });
    await edit.click();
    const draftName = `${offer.name}・未保存`;
    await staff.page.getByRole('textbox', { name: '商品名', exact: true }).fill(draftName);
    await staff.page.getByRole('textbox', { name: '商品の説明', exact: true }).fill('入力途中の確認用の商品説明です。'.repeat(20));
    await staff.page.getByRole('button', { name: '編集を閉じる', exact: true }).scrollIntoViewIfNeeded();
    await expect(back(staff.page)).toBeInViewport({ ratio: 1 });
    await capture(staff.page, 'navigation-staff-editor-back-390');
    await back(staff.page).click();
    await expect(staff.page.getByRole('textbox', { name: '商品名', exact: true })).toHaveCount(0);
    await expect(staff.page.getByRole('button', { name: 'お客様からの取り置き依頼', exact: true })).toBeVisible();
    await expect(back(staff.page)).toHaveCount(0);
    await expect.poll(() => offset(staffScroll(staff.page))).toBeLessThan(3);
    await staff.page.getByRole('button', { name: 'メニューリスト', exact: true }).click();
    await edit.click();
    await expect(staff.page.getByRole('textbox', { name: '商品名', exact: true })).toHaveValue(offer.name);
    expect(saves).toBe(0);
    const response = await request('/commerce/staff/offers', tokens.staff!); expect(response.status).toBe(200);
    expect((await response.json() as PickupOffer[]).find(item => item.id === offer.id)?.name).toBe(offer.name);
    const saveGate = new Promise<void>(resolveGate => { releaseSave = resolveGate; });
    await staff.page.route(`${apiBase}/commerce/staff/offers/${offer.id}`, async route => {
      if (route.request().method() !== 'PUT') { await route.continue(); return; }
      await saveGate; await route.continue();
    });
    const savedName = `${offer.name}・保存確認`;
    await staff.page.getByRole('textbox', { name: '商品名', exact: true }).fill(savedName);
    const saved = staff.page.waitForResponse(result => result.url() === `${apiBase}/commerce/staff/offers/${offer.id}`
      && result.request().method() === 'PUT');
    await staff.page.getByRole('button', { name: '商品を保存する', exact: true }).click();
    await expect.poll(() => saves).toBe(1);
    const customerExit = staff.page.getByRole('button', { name: 'お客さんの画面へ', exact: true });
    const settings = staff.page.getByRole('button', { name: 'アカウントと設定を開く', exact: true });
    await expect(customerExit).toBeDisabled();
    await expect(back(staff.page)).toBeDisabled();
    await expect(settings).toBeDisabled();
    await expect(staff.page.getByRole('button', { name: '編集を閉じる', exact: true })).toBeDisabled();
    await customerExit.evaluate(element => (element as HTMLElement).click());
    await expect(staff.page.getByRole('textbox', { name: '商品名', exact: true })).toHaveValue(savedName);
    const pending = await request('/commerce/staff/offers', tokens.staff!); expect(pending.status).toBe(200);
    expect((await pending.json() as PickupOffer[]).find(item => item.id === offer.id)?.name).toBe(offer.name);
    releaseSave!(); expect((await saved).status()).toBe(200);
    await expect(staff.page.getByRole('textbox', { name: '商品名', exact: true })).toHaveCount(0);
    await expect(customerExit).toBeEnabled();
    await expect(back(staff.page)).toBeEnabled();
    await expect(settings).toBeEnabled();
    await expect(staff.page.getByRole('button', { name: `${savedName}を編集`, exact: true })).toBeVisible();
    expect(saves).toBe(1);
    const persisted = await request('/commerce/staff/offers', tokens.staff!); expect(persisted.status).toBe(200);
    expect((await persisted.json() as PickupOffer[]).find(item => item.id === offer.id)?.name).toBe(savedName);
    await back(staff.page).click();
    await expect(staff.page.getByRole('heading', { name: 'お店の管理', exact: true })).toBeVisible();
    await expect(staff.page.getByRole('button', { name: 'お客様からの取り置き依頼', exact: true })).toBeVisible();
    await staff.page.getByRole('button', { name: 'お知らせ', exact: true }).click();
    await staff.page.setViewportSize({ width: 320, height: 480 });
    await staff.page.getByRole('button', { name: 'お知らせを追加', exact: true }).click();
    const dialog = staff.page.getByRole('dialog');
    await dialog.getByRole('textbox', { name: 'お知らせの見出し', exact: true }).fill('公開しない確認用のお知らせ');
    await dialog.getByRole('textbox', { name: 'お知らせの本文', exact: true }).fill('編集途中の確認用の本文です。'.repeat(40));
    const scrolled = await dialog.evaluate(root => {
      const scroll = [root, ...root.querySelectorAll<HTMLElement>('*')].find(element => element.scrollHeight > element.clientHeight + 2
        && /auto|scroll/.test(getComputedStyle(element).overflowY));
      if (!scroll) return false;
      scroll.scrollTop = scroll.scrollHeight; return true;
    });
    expect(scrolled, 'A short phone viewport requires scrolling the notice editor body').toBe(true);
    const modalBack = dialog.getByRole('button', { name: 'この欄の最初に戻る', exact: true });
    await expect(modalBack).toBeInViewport({ ratio: 1 }); await modalBack.click();
    await expect(dialog).toHaveCount(0); expect(notices).toBe(0);
    await expect(staff.page.getByRole('button', { name: 'お客様からの取り置き依頼', exact: true })).toBeVisible();
    await expect(back(staff.page)).toHaveCount(0);
    await expect(staff.page.getByRole('button', { name: 'アカウントと設定を開く', exact: true })).toBeVisible();
    await expect.poll(() => offset(staffScroll(staff.page))).toBeLessThan(3);

    await staff.page.getByRole('button', { name: 'メニューリスト', exact: true }).click();
    await openSettings(staff.page);
    await sheetScroll(staff.page).getByRole('button', { name: 'プライバシーポリシー', exact: true }).click();
    await staff.page.getByTestId('sheet-back-button').click();
    await expect(staff.page.getByRole('dialog')).toHaveCount(0);
    await expect(staff.page.getByRole('button', { name: 'お客様からの取り置き依頼', exact: true })).toBeVisible();
    await expect(back(staff.page)).toHaveCount(0);
    await expect.poll(() => offset(staffScroll(staff.page))).toBeLessThan(3);

    await staff.page.getByRole('button', { name: 'お客様からの取り置き依頼', exact: true }).click();
    const thread = staff.page.getByTestId(`staff-reservation-${booking.id}`);
    await thread.getByRole('button', { name: 'お客様とのチャット', exact: true }).click();
    await thread.getByRole('textbox', { name: 'メッセージ', exact: true }).fill('送信しない店舗の確認用下書き');
    await back(staff.page).click();
    await expect(thread).toHaveCount(0);
    await expect(staff.page.getByRole('button', { name: 'お客様からの取り置き依頼', exact: true })).toBeVisible();
    await expect(back(staff.page)).toHaveCount(0);
    await expect.poll(() => offset(staffScroll(staff.page))).toBeLessThan(3);
    expect(chatSends).toBe(0);
  } finally { releaseSave?.(); await staff.context.close(); }
});

test('confirmation back returns to management start and cannot dismiss or duplicate an in-flight mutation', async ({ browser }) => {
  const staff = await login(browser, 'staff');
  let release!: () => void;
  const gate = new Promise<void>(resolveGate => { release = resolveGate; });
  let calls = 0;
  try {
    await staffContents(staff.page);
    const openConfirmation = async () => {
      await staff.page.getByRole('button', { name: '会員証・スタンプ', exact: true }).click();
      await staff.page.getByRole('textbox', { name: '会員番号またはニックネーム', exact: true }).fill(members.customer!.number);
      await staff.page.getByRole('button', { name: '会員を検索する', exact: true }).click();
      await staff.page.getByRole('button', { name: `${people.customer.nickname}さんの会員情報を開く`, exact: true }).click();
      await staff.page.getByRole('button', { name: '特典利用の確認へ', exact: true }).click();
    };
    await openConfirmation();
    const dialog = staff.page.getByRole('dialog');
    const modalBack = dialog.getByRole('button', { name: 'この欄の最初に戻る', exact: true });
    await expect(modalBack).toBeInViewport({ ratio: 1 });
    await modalBack.click();
    await expect(dialog).toHaveCount(0);
    await expect(staff.page.getByRole('button', { name: 'お客様からの取り置き依頼', exact: true })).toBeVisible();
    await expect(back(staff.page)).toHaveCount(0);
    await expect.poll(() => offset(staffScroll(staff.page))).toBeLessThan(3);
    expect((await account('customer')).member?.coupons.find(item => item.id === couponId)?.status).toBe('available');
    await openConfirmation();
    await staff.page.route(`${apiBase}/staff/coupons/${couponId}/redeem`, async route => {
      calls++; await gate; await route.continue();
    });
    await dialog.getByRole('button', { name: '確認して使用済みにする', exact: true }).click();
    await expect.poll(() => calls).toBe(1); await expect(modalBack).toBeDisabled();
    await modalBack.evaluate(element => (element as HTMLElement).click());
    await expect(dialog).toBeVisible();
    expect((await account('customer')).member?.coupons.find(item => item.id === couponId)?.status).toBe('available');
    release();
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => (await account('customer')).member?.coupons.find(item => item.id === couponId)?.status).toBe('used');
    expect(calls).toBe(1);
  } finally { release(); await staff.context.close(); }
});
