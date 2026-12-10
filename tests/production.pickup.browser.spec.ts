import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { StoreInfo } from '../shared/contracts';
import type { PickupChatMessage, PickupOffer, PickupReservation } from '../shared/commerce';

// This joins the genuine Expo UI, Firebase Auth emulator and disposable local
// PostgreSQL/API. None of the customer/staff responses below are intercepted.
const serverRequire = createRequire(resolve(process.cwd(), 'server/package.json'));
const { Pool } = serverRequire('pg');
const { initializeApp, getApps } = serverRequire('firebase-admin/app');
const { getAuth } = serverRequire('firebase-admin/auth');
const projectId = 'demo-tamaya-production';
const authBase = 'http://127.0.0.1:9099';
const apiBase = 'http://127.0.0.1:3002/v1/stores/tamaya';
const dbUrl = 'postgresql://tamaya_local:local-validation-only@127.0.0.1:54330/tamaya_local';
const password = 'PickupLocalOnly-2026';
const runId = randomUUID();
const fixtures = {
  customer: { uid: `pickup-customer-${runId}`, email: `pickup-customer-${runId}@example.test`, nickname: '取り置き試験会員一' },
  other: { uid: `pickup-other-${runId}`, email: `pickup-other-${runId}@example.test`, nickname: '取り置き試験会員二' },
  staff: { uid: `pickup-staff-${runId}`, email: `pickup-staff-${runId}@example.test`, nickname: '取り置き試験スタッフ' },
  chat: { uid: `pickup-chat-${runId}`, email: `pickup-chat-${runId}@example.test`, nickname: 'チャット試験会員' },
};
let firstOffer: PickupOffer;
let secondOffer: PickupOffer;
let staffToken: string;
let customerToken: string;
let otherToken: string;
let chatToken: string;

async function authSignIn(email: string): Promise<string> {
  const response = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=local-emulator-only`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  expect(response.status, 'The disposable Firebase emulator must authenticate the actual fixture user').toBe(200);
  return (await response.json()).idToken;
}
async function apiRequest(path: string, token?: string, init: RequestInit = {}) {
  return fetch(apiBase + path, {
    ...init, headers: {
      'content-type': 'application/json', 'idempotency-key': randomUUID(),
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers,
    },
  });
}
async function reservations(token: string): Promise<PickupReservation[]> {
  const response = await apiRequest('/commerce/me/reservations', token);
  expect(response.status).toBe(200);
  return response.json();
}
async function login(browser: Browser, email: string): Promise<{ page: Page; context: BrowserContext; paymentCalls: string[] }> {
  const context = await browser.newContext({ viewport: { width: 390, height: 1000 } });
  const page = await context.newPage();
  const paymentCalls: string[] = [];
  context.on('request', request => {
    if (/\/checkout(?:\?|$)|\/payments\/(?:webhook|return)|komoju\.com|airpayment\.jp/.test(request.url())) paymentCalls.push(request.url());
  });
  await page.goto('/');
  await page.getByRole('tab', { name: '会員証', exact: true }).click();
  await page.getByRole('textbox', { name: 'メールアドレス', exact: true }).fill(email);
  await page.getByLabel('パスワード', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'ログインする', exact: true }).click();
  await expect(page.getByRole('button', { name: 'ログインする', exact: true })).toHaveCount(0);
  return { page, context, paymentCalls };
}
async function customerPickup(page: Page, offer: PickupOffer) {
  await page.getByRole('tab', { name: 'メニューリスト', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'メニューリスト', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '商品を選ぶ', exact: true }).click();
  await page.getByRole('button', { name: `${offer.name}を選ぶ`, exact: true }).click();
}
async function staffPickup(page: Page) {
  await page.getByRole('button', { name: 'アカウントと設定を開く', exact: true }).click();
  await page.getByRole('button', { name: '店舗スタッフの画面へ', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'お店の管理', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'お客様からの取り置き依頼', exact: true }).click();
  await expect(page.getByRole('button', { name: '取り置き管理を更新', exact: true })).toBeVisible();
}
async function pickupFields(page: Page, customerName: string, phone: string, quantity = '1') {
  const date = new Date(Date.now() + 2 * 86_400_000 + 9 * 3_600_000).toISOString().slice(0, 10);
  await page.getByRole('textbox', { name: 'お名前（必須）', exact: true }).fill(customerName);
  await page.getByRole('textbox', { name: '電話番号（必須）', exact: true }).fill(phone);
  await page.getByRole('textbox', { name: '数量', exact: true }).fill(quantity);
  await page.getByRole('textbox', { name: '受取希望日（YYYY-MM-DD）', exact: true }).fill(date);
  await page.getByRole('textbox', { name: '受取希望時刻（HH:mm・日本時間）', exact: true }).fill('15:00');
}
async function submit(page: Page): Promise<PickupReservation> {
  const response = page.waitForResponse(response => response.url() === apiBase + '/commerce/me/reservations'
    && response.request().method() === 'POST');
  const policyConsent = page.getByRole('checkbox', { name: '受取時刻30分後の自動キャンセルについて確認し、同意する', exact: true });
  if (await policyConsent.count() && await policyConsent.getAttribute('aria-checked') !== 'true') await policyConsent.click();
  await page.getByRole('button', { name: 'この内容で取り置きを依頼', exact: true }).click();
  const result = await response;
  expect(result.status()).toBe(200);
  return result.json();
}
async function noOnlinePayment(page: Page) {
  await expect(page.getByRole('button', { name: /先払い|PayPayで|クレジットカードで|支払済みにする|入金を確認/ })).toHaveCount(0);
}

test.beforeAll(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  const admin = getApps().find((app: { name: string }) => app.name === 'pickup-browser-tests')
    ?? initializeApp({ projectId }, 'pickup-browser-tests');
  const auth = getAuth(admin);
  const store = await (await apiRequest('')).json() as StoreInfo;
  for (const fixture of Object.values(fixtures)) {
    // Verified identities are emulator fixtures, never a production auth bypass.
    await auth.createUser({ uid: fixture.uid, email: fixture.email, password, emailVerified: true });
    const token = await authSignIn(fixture.email);
    const response = await apiRequest('/me/register', token, { method: 'POST', body: JSON.stringify({
      nickname: fixture.nickname, acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion,
    }) });
    expect(response.status).toBe(200);
  }
  const pool = new Pool({ connectionString: dbUrl });
  try {
    await pool.query("INSERT INTO tamaya.staff(store_id,uid,role,active) VALUES('tamaya',$1,'staff',true)", [fixtures.staff.uid]);
  } finally { await pool.end(); }
  staffToken = await authSignIn(fixtures.staff.email);
  customerToken = await authSignIn(fixtures.customer.email);
  otherToken = await authSignIn(fixtures.other.email);
  chatToken = await authSignIn(fixtures.chat.email);
  const capabilities = await apiRequest('/commerce/capabilities');
  expect(capabilities.status).toBe(200);
  expect(await capabilities.json()).toMatchObject({ schemaReady: true, reservationsEnabled: true, paymentMode: 'in_store', pushEnabled: false });
  const offers: PickupOffer[] = [];
  for (const [index, priceYen] of [320, 480].entries()) {
    const response = await apiRequest('/commerce/staff/offers', staffToken, { method: 'POST', body: JSON.stringify({
      name: `連携試験の和菓子${index + 1}-${runId.slice(0, 8)}`, description: 'ローカル試験用の商品です。', priceYen, published: true,
    }) });
    expect(response.status).toBe(200);
    offers.push(await response.json());
  }
  [firstOffer, secondOffer] = offers;
});

test('real customer contact, staff approval and collection use store payment with no online checkout', async ({ browser }) => {
  const customer = await login(browser, fixtures.customer.email);
  const staff = await login(browser, fixtures.staff.email);
  const customerName = '試験専用 受取太郎';
  const phone = '09000001234';
  try {
    await customerPickup(customer.page, firstOffer);
    await pickupFields(customer.page, ` ${customerName} `, '０９０－００００－１２３４', '2');
    const reservation = await submit(customer.page);
    expect(reservation).toMatchObject({ customerName, customerPhone: phone, quantity: 2, totalAmountYen: 640, status: 'requested' });
    await expect(customer.page.getByText('お店の確認待ち', { exact: true })).toBeVisible();
    await expect(customer.page.getByText(`電話番号：${phone}`, { exact: true })).toBeVisible();
    await noOnlinePayment(customer.page);

    const pool = new Pool({ connectionString: dbUrl });
    try {
      const stored = (await pool.query('SELECT customer_name,customer_phone,total_amount_yen,status FROM tamaya.pickup_reservations WHERE id=$1 AND store_id=\'tamaya\'', [reservation.id])).rows[0];
      expect(stored).toEqual({ customer_name: customerName, customer_phone: phone, total_amount_yen: 640, status: 'requested' });
    } finally { await pool.end(); }

    for (const path of ['', '/notices', '/commerce/offers']) {
      const response = await apiRequest(path);
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).not.toContain(customerName); expect(body).not.toContain(phone);
      expect(body).not.toContain('customerName'); expect(body).not.toContain('customerPhone');
    }
    expect(await reservations(otherToken), 'Another signed-in member cannot see this contact or reservation').not.toContainEqual(expect.objectContaining({ id: reservation.id }));
    expect((await apiRequest('/commerce/me/reservations')).status).toBe(401);
    expect((await apiRequest('/commerce/staff/reservations', customerToken)).status).toBe(403);
    expect((await apiRequest(`/commerce/me/reservations/${reservation.id}/checkout`, customerToken, { method: 'POST', body: JSON.stringify({ method: 'card' }) })).status).toBe(404);
    expect((await apiRequest('/commerce/payments/webhook', undefined, { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await fetch('http://127.0.0.1:3002/payments/return')).status).toBe(404);

    await staffPickup(staff.page);
    await expect(staff.page.getByText(`お名前：${customerName}`, { exact: true })).toBeVisible();
    await expect(staff.page.getByText(`電話番号：${phone}`, { exact: true })).toBeVisible();
    await expect(staff.page.getByRole('button', { name: 'お渡し完了にする', exact: true })).toHaveCount(0);
    const premature = await apiRequest(`/commerce/staff/reservations/${reservation.id}/collect`, staffToken, { method: 'POST', body: JSON.stringify({ expectedVersion: reservation.version }) });
    expect(premature.status, 'Unapproved requests cannot be handed over').toBe(409);
    await staff.page.getByRole('button', { name: '取り置きを承認する', exact: true }).click();
    await expect(staff.page.getByText('取り置き確定', { exact: true })).toBeVisible();
    await expect(staff.page.getByRole('button', { name: 'お渡し完了にする', exact: true })).toBeVisible();
    await noOnlinePayment(staff.page);

    await customer.page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await expect(customer.page.getByText('取り置き確定', { exact: true })).toBeVisible();
    await expect(customer.page.getByText('お受け取りの際にこの画面をご提示ください。お支払いは店頭でお願いします。', { exact: true })).toBeVisible();
    expect((await reservations(customerToken)).find(row => row.id === reservation.id)?.status).toBe('approved');

    await staff.page.getByRole('button', { name: 'お渡し完了にする', exact: true }).click();
    await expect(staff.page.getByText('お受け取り済み', { exact: true })).toBeVisible();
    await customer.page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await expect(customer.page.getByText('お受け取り済み', { exact: true })).toBeVisible();
    expect((await reservations(customerToken)).find(row => row.id === reservation.id)?.status).toBe('collected');
    expect(customer.paymentCalls).toEqual([]); expect(staff.paymentCalls).toEqual([]);
    expect(customer.context.pages()).toHaveLength(1); expect(staff.context.pages()).toHaveLength(1);
  } finally { await customer.context.close(); await staff.context.close(); }
});

test('required contact validation prevents submission and a rejected request never offers collection', async ({ browser }) => {
  const customer = await login(browser, fixtures.other.email);
  const staff = await login(browser, fixtures.staff.email);
  let submitted = 0;
  customer.page.on('request', request => {
    if (request.url() === apiBase + '/commerce/me/reservations' && request.method() === 'POST') submitted++;
  });
  try {
    await customerPickup(customer.page, secondOffer);
    const submitButton = customer.page.getByRole('button', { name: 'この内容で取り置きを依頼', exact: true });
    const policyConsent = customer.page.getByRole('checkbox', { name: '受取時刻30分後の自動キャンセルについて確認し、同意する', exact: true });
    if (await policyConsent.count()) { await expect(submitButton).toBeDisabled(); await policyConsent.click(); }
    await submitButton.click();
    await expect(customer.page.getByText('お名前を入力してください。', { exact: true })).toBeVisible();
    await customer.page.getByRole('textbox', { name: 'お名前（必須）', exact: true }).fill('試験専用 受取花子');
    await submitButton.click();
    await expect(customer.page.getByText('電話番号を入力してください。', { exact: true })).toBeVisible();
    await customer.page.getByRole('textbox', { name: '電話番号（必須）', exact: true }).fill('abc123');
    await submitButton.click();
    await expect(customer.page.getByText('電話番号を確認してください（例：090-1234-5678）。', { exact: true })).toBeVisible();
    expect(submitted, 'Incomplete or malformed contact must not reach the API').toBe(0);

    await pickupFields(customer.page, '試験専用 受取花子', '080-0000-5678');
    const reservation = await submit(customer.page);
    expect(reservation).toMatchObject({ customerName: '試験専用 受取花子', customerPhone: '08000005678', status: 'requested' });
    expect(submitted).toBe(1);
    await staffPickup(staff.page);
    await expect(staff.page.getByText('お名前：試験専用 受取花子', { exact: true })).toBeVisible();
    await staff.page.getByRole('button', { name: '今回はお断りする', exact: true }).click();
    await expect(staff.page.getByText('今回はお受けできませんでした', { exact: true })).toBeVisible();
    await expect(staff.page.getByRole('button', { name: 'お渡し完了にする', exact: true })).toHaveCount(0);
    await customer.page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await expect(customer.page.getByText('今回はお受けできませんでした', { exact: true })).toBeVisible();
    expect((await reservations(otherToken)).find(row => row.id === reservation.id)?.status).toBe('rejected');
    await noOnlinePayment(customer.page); await noOnlinePayment(staff.page);
    expect(customer.paymentCalls).toEqual([]); expect(staff.paymentCalls).toEqual([]);
  } finally { await customer.context.close(); await staff.context.close(); }
});

test('pickup shortcuts, order summary and separate staff sections stay usable on a narrow screen', async ({ browser }) => {
  const customer = await login(browser, fixtures.customer.email);
  const staff = await login(browser, fixtures.staff.email);
  try {
    await customer.page.setViewportSize({ width: 320, height: 900 });
    await customerPickup(customer.page, firstOffer);
    const quantity = customer.page.getByRole('textbox', { name: '数量', exact: true });
    const increase = customer.page.getByRole('button', { name: '数量を1個増やす', exact: true });
    const decrease = customer.page.getByRole('button', { name: '数量を1個減らす', exact: true });
    await expect(decrease).toBeDisabled();
    await increase.click(); await expect(quantity).toHaveValue('2');
    await expect(customer.page.getByText(`${firstOffer.priceYen * 2}円`, { exact: true })).toBeVisible();
    await quantity.fill('99'); await expect(increase).toBeDisabled();
    await decrease.click(); await expect(quantity).toHaveValue('98');
    await quantity.fill('2');
    await customer.page.getByRole('button', { name: '受取希望日を明日にする', exact: true }).click();
    const tomorrow = new Date(Date.now() + 86_400_000 + 9 * 3_600_000).toISOString().slice(0, 10);
    await expect(customer.page.getByRole('textbox', { name: '受取希望日（YYYY-MM-DD）', exact: true })).toHaveValue(tomorrow);
    await expect(customer.page.getByText('お店の承認後に確定します', { exact: true })).toBeVisible();
    await customer.page.getByRole('heading', { name: 'メニューリスト', exact: true }).scrollIntoViewIfNeeded();
    await customer.page.screenshot({ path: test.info().outputPath('pickup-form-320.png') });
    const assertFits = async (page: Page) => {
      const overflow = await page.evaluate(() => [...document.querySelectorAll('[role="tab"],input,textarea,[role="button"]')]
        .filter(node => (node as HTMLElement).offsetParent !== null)
        .some(node => { const box = node.getBoundingClientRect(); return box.left < -1 || box.right > innerWidth + 1; }));
      expect(overflow, 'Controls must remain inside the 320px viewport').toBe(false);
    };
    await assertFits(customer.page);
    await customer.page.getByRole('button', { name: '商品一覧に戻る', exact: true }).click();
    await customer.page.getByRole('heading', { name: 'メニューリスト', exact: true }).scrollIntoViewIfNeeded();
    await customer.page.screenshot({ path: test.info().outputPath('pickup-products-320.png') });
    await staff.page.setViewportSize({ width: 320, height: 900 });
    await staffPickup(staff.page);
    await staff.page.getByRole('button', { name: '目次へ戻る', exact: true }).click();
    await staff.page.getByRole('button', { name: 'メニューリスト', exact: true }).click();
    await expect(staff.page.getByRole('button', { name: 'お菓子を追加する', exact: true })).toBeVisible();
    await expect(staff.page.getByRole('button', { name: '取り置きを承認する', exact: true })).toHaveCount(0);
    await assertFits(staff.page);
    await staff.page.getByRole('button', { name: '目次へ戻る', exact: true }).click();
    await staff.page.getByRole('button', { name: 'タイムセール配信', exact: true }).click();
    await expect(staff.page.getByRole('textbox', { name: 'タイムセールのタイトル', exact: true })).toBeVisible();
    await expect(staff.page.getByRole('button', { name: 'お菓子を追加する', exact: true })).toHaveCount(0);
    await staff.page.getByRole('button', { name: '目次へ戻る', exact: true }).click();
    await staff.page.getByRole('button', { name: 'お客様からの取り置き依頼', exact: true }).click();
    await expect(staff.page.getByRole('button', { name: /^確認待ち \d+件$/ })).toBeVisible();
    await assertFits(staff.page);
    await staff.page.getByRole('heading', { name: 'お客様からの取り置き依頼', exact: true }).scrollIntoViewIfNeeded();
    await staff.page.screenshot({ path: test.info().outputPath('pickup-staff-320.png') });
  } finally { await customer.context.close(); await staff.context.close(); }
});

test('private reservation chat reaches another staff session and replies without changing booking decisions', async ({ browser }) => {
  const capabilityResponse = await apiRequest('/commerce/capabilities');
  expect(capabilityResponse.status).toBe(200);
  expect(await capabilityResponse.json()).toMatchObject({ chatEnabled: true, paymentMode: 'in_store', pushEnabled: false });
  // Synthetic opt-in devices make the outbox privacy assertion meaningful.
  // The local push worker stays disabled and never contacts Expo/APNs/FCM.
  for (const token of [chatToken, staffToken]) {
    const response = await apiRequest('/commerce/me/push-devices', token, { method: 'PUT', body: JSON.stringify({
      installationId: randomUUID(), token: 'ExpoPushToken[' + randomUUID().replaceAll('-', '') + ']',
      platform: 'ios', bookingUpdates: true, marketing: false,
    }) });
    expect(response.status).toBe(200);
  }

  const customer = await login(browser, fixtures.chat.email);
  const staff = await login(browser, fixtures.staff.email);
  const contactName = '試験専用 チャット受取';
  const customerText = `受取は16時でも大丈夫でしょうか。非公開連絡試験-${runId}`;
  const staffText = `16時にご用意できます。返信試験-${runId}`;
  try {
    await customerPickup(customer.page, firstOffer);
    await pickupFields(customer.page, contactName, '090-0000-9999');
    const reservation = await submit(customer.page);
    const myMessagesPath = `/commerce/me/reservations/${reservation.id}/messages`;
    const staffMessagesPath = `/commerce/staff/reservations/${reservation.id}/messages`;

    await customer.page.getByRole('button', { name: 'お店とのチャット', exact: true }).click();
    const customerInput = customer.page.getByRole('textbox', { name: 'メッセージ', exact: true });
    await expect(customerInput).toBeVisible();
    await customerInput.fill(customerText);
    const firstResponse = customer.page.waitForResponse(response => response.url() === apiBase + myMessagesPath && response.request().method() === 'POST');
    await customer.page.getByRole('button', { name: '送信する', exact: true }).click();
    const firstResult = await firstResponse;
    expect(firstResult.status()).toBe(200);
    const firstMessage = await firstResult.json() as PickupChatMessage;
    expect(firstMessage).toMatchObject({ reservationId: reservation.id, senderRole: 'customer', text: customerText });
    expect(firstMessage).not.toHaveProperty('senderUid');
    expect(firstMessage).not.toHaveProperty('sender_uid');
    await expect(customer.page.getByText(customerText, { exact: true })).toBeVisible();
    await expect(customer.page.getByText('あなた', { exact: true })).toBeVisible();
    await expect(customerInput).toHaveValue('');

    // A different member can neither read this conversation nor send into it.
    for (const init of [{}, { method: 'POST', body: JSON.stringify({ text: '別会員からの送信試験' }) }]) {
      const response = await apiRequest(myMessagesPath, otherToken, init);
      expect([403, 404]).toContain(response.status);
      const body = await response.text();
      expect(body).not.toContain(customerText); expect(body).not.toContain(contactName);
    }
    expect((await apiRequest(myMessagesPath)).status).toBe(401);
    expect((await apiRequest(staffMessagesPath, chatToken)).status).toBe(403);
    const spoof = await apiRequest(myMessagesPath, chatToken, { method: 'POST', body: JSON.stringify({ text: '店舗へのなりすまし試験', senderRole: 'staff' }) });
    expect(spoof.status, 'Sender identity and role must come from verified server authorization').toBe(400);
    const afterCustomerMessage = (await reservations(chatToken)).find(row => row.id === reservation.id)!;
    expect(afterCustomerMessage).toMatchObject({ status: 'requested', version: reservation.version });

    await staffPickup(staff.page);
    // Scope the staff conversation to this reservation, beside its contact
    // summary; earlier pickup scenarios deliberately remain in the same DB.
    const staffReservation = staff.page.getByTestId(`staff-reservation-${reservation.id}`);
    await expect(staffReservation).toContainText(firstOffer.name);
    await staffReservation.getByRole('button', { name: 'お客様とのチャット', exact: true }).click();
    await expect(staffReservation.getByText(customerText, { exact: true })).toBeVisible();
    await expect(staffReservation.getByText('お客様', { exact: true })).toBeVisible();
    await staffReservation.getByRole('textbox', { name: 'メッセージ', exact: true }).fill(staffText);
    const replyResponse = staff.page.waitForResponse(response => response.url() === apiBase + staffMessagesPath && response.request().method() === 'POST');
    await staffReservation.getByRole('button', { name: '送信する', exact: true }).click();
    const replyResult = await replyResponse;
    expect(replyResult.status()).toBe(200);
    expect(await replyResult.json()).toMatchObject({ reservationId: reservation.id, senderRole: 'staff', text: staffText });

    await customer.page.getByRole('button', { name: 'チャットを更新', exact: true }).click();
    await expect(customer.page.getByText(staffText, { exact: true })).toBeVisible();
    const afterReply = (await reservations(chatToken)).find(row => row.id === reservation.id)!;
    expect(afterReply).toMatchObject({ status: 'requested', version: reservation.version });
    await expect(customer.page.getByText('お店の確認待ち', { exact: true })).toBeVisible();
    for (const path of ['', '/notices', '/commerce/offers']) {
      const response = await apiRequest(path);
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).not.toContain(customerText); expect(body).not.toContain(staffText);
      expect(body).not.toContain(contactName); expect(body).not.toContain('09000009999');
    }

    const pool = new Pool({ connectionString: dbUrl });
    try {
      const messages = (await pool.query('SELECT sender_role,text FROM tamaya.pickup_messages WHERE store_id=\'tamaya\' AND reservation_id=$1 ORDER BY sequence', [reservation.id])).rows;
      expect(messages).toEqual([{ sender_role: 'customer', text: customerText }, { sender_role: 'staff', text: staffText }]);
      const deliveries = (await pool.query("SELECT title,body,data,state FROM tamaya.push_deliveries WHERE store_id='tamaya' AND data->>'reservationId'=$1 AND event_key LIKE 'message:%'", [reservation.id])).rows;
      expect(deliveries.length, 'Opted-in customer and staff receive generic queued notices, never the private message body').toBeGreaterThanOrEqual(2);
      for (const delivery of deliveries) {
        expect(delivery.body).toBe('お取り置きについての新着メッセージがあります。アプリのチャットをご確認ください。');
        expect(delivery.state).toBe('pending');
        const serialized = JSON.stringify(delivery);
        expect(serialized).not.toContain(customerText); expect(serialized).not.toContain(staffText);
        expect(serialized).not.toContain(contactName); expect(serialized).not.toContain('09000009999');
      }
    } finally { await pool.end(); }

    // Conversation does not approve an order or invalidate the decision version.
    await staffReservation.getByRole('button', { name: '取り置きを承認する', exact: true }).click();
    await expect(staffReservation.getByText('取り置き確定', { exact: true })).toBeVisible();
    await customer.page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await expect(customer.page.getByText('取り置き確定', { exact: true })).toBeVisible();
    expect((await reservations(chatToken)).find(row => row.id === reservation.id)?.status).toBe('approved');
    await noOnlinePayment(customer.page); await noOnlinePayment(staff.page);
    expect(customer.paymentCalls).toEqual([]); expect(staff.paymentCalls).toEqual([]);
  } finally { await customer.context.close(); await staff.context.close(); }
});
