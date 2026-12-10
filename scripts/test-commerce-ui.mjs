/** Offline component-browser checks. Mock transport only, never live payments or push. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const result = await build({
  configFile: false, root, logLevel: 'error',
  resolve: { alias: [{ find: /^react-native$/, replacement: 'react-native-web' }] },
  define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
  build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/commerce-ui-entry.tsx'), name: 'CommerceUiFixture', formats: ['iife'] } },
});
const chunks = Array.isArray(result) ? result.flatMap((entry) => entry.output ?? []) : result.output ?? [];
const bundle = chunks.find((entry) => entry.type === 'chunk' && entry.isEntry)?.code;
assert(bundle, 'component bundle missing');
const server = http.createServer((request, response) => {
  response.setHeader('cache-control', 'no-store');
  if (new URL(request.url ?? '/', 'http://localhost').pathname === '/fixture.js') {
    response.setHeader('content-type', 'application/javascript; charset=utf-8'); response.end(bundle);
  } else {
    response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Local commerce fixture</title><body style="margin:0;background:#fff7fa"><div id="root"></div><script src="/fixture.js"></script></body></html>');
  }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const address = server.address();
assert(address && typeof address === 'object');
const base = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
let count = 0;
const captures = path.join(root, 'test-results/commerce-ui');
await fs.mkdir(captures, { recursive: true });
async function pageFor(query = '', width = 390, section = query.includes('seed=none') ? 'products' : 'reservations') {
  const page = await browser.newPage({ viewport: { width, height: 1000 } });
  page.setDefaultTimeout(10_000);
  await page.goto(base + '/' + query);
  await page.getByRole('button', { name: query.includes('view=staff') ? '取り置き管理を更新' : '最新状態に更新', exact: true }).waitFor();
  if (query.includes('view=staff')) {
    if (section !== 'contents' && !query.includes('staffSection=')) await openStaffWorkspace(page, section === 'reservations' ? 'requests' : section);
  } else if (section === 'reservations') await showReservations(page);
  return page;
}
async function openStaffWorkspace(page, section) {
  const title = { products: 'メニューリスト', requests: 'お客様からの取り置き依頼', sale: 'タイムセール配信' }[section];
  assert(title, `unknown staff workspace ${section}`);
  const entry = page.getByRole('button', { name: title, exact: true });
  if (!await entry.count()) await page.getByRole('button', { name: '目次へ戻る', exact: true }).click();
  await entry.click();
}
async function showReservations(page) { await page.getByRole('button', { name: '申込状況', exact: true }).click(); }
async function chooseProduct(page) {
  await page.getByRole('button', { name: '商品を選ぶ', exact: true }).click();
  await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click();
}
async function state(page) { return page.evaluate(() => window.commerceFixture.state()); }
async function hasText(page, text) { await page.getByText(text, { exact: true }).first().waitFor(); }
async function check(name, work) { await work(); count++; console.log(`PASS ${name}`); }
async function fillContact(page, name = '  テスト会員  ', phone = '０９０－１２３４－５６７８') {
  await page.getByLabel('お名前（必須）', { exact: true }).fill(name);
  await page.getByLabel('電話番号（必須）', { exact: true }).fill(phone);
}
async function noOnlinePayment(page) {
  assert.equal(await page.getByRole('button', { name: /先払い|PayPay|クレジットカード/ }).count(), 0);
  assert.equal((await state(page)).hasCheckoutApi, false);
  assert.equal((await state(page)).calls.filter((call) => call.name === 'checkout').length, 0);
}
try {
  await check('the customer entry is named menu list while product selection and reservation status stay distinct', async () => {
    const page = await pageFor('?seed=none', 320, 'products');
    await page.getByRole('heading', { name: 'メニューリスト', exact: true }).waitFor();
    await page.getByRole('heading', { name: 'お菓子の一覧', exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'お取り置き', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '商品を選ぶ', exact: true }).getAttribute('aria-pressed'), 'true');
    await showReservations(page);
    assert.equal(await page.getByRole('button', { name: '申込状況', exact: true }).getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).count(), 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); await page.close();
  });
  await check('the staff contents opens separate menu editing, customer requests, and sale workspaces at 320px', async () => {
    const page = await pageFor('?view=staff', 320, 'contents');
    await page.getByRole('heading', { name: '目次', exact: true }).waitFor();
    for (const title of ['メニューリスト', 'お客様からの取り置き依頼', 'タイムセール配信']) {
      await page.getByRole('button', { name: title, exact: true }).waitFor();
    }
    assert.equal(await page.getByRole('button', { name: '取り置きを承認する', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'お菓子を追加する', exact: true }).count(), 0);
    assert.equal(await page.getByLabel('タイムセールの案内文', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '管理を閉じる', exact: true }).count(), 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(captures, 'staff-contents-320.png'), fullPage: true });
    await openStaffWorkspace(page, 'products');
    await page.getByRole('heading', { name: 'メニューリスト', exact: true }).waitFor();
    await page.getByRole('button', { name: 'お菓子を追加する', exact: true }).click();
    await page.getByLabel('商品名', { exact: true }).fill('保存しないお菓子');
    assert.equal(await page.getByRole('button', { name: '取り置きを承認する', exact: true }).count(), 0);
    assert.equal(await page.getByText('お名前：予約者A', { exact: true }).count(), 0);
    assert.equal(await page.getByLabel('タイムセールの案内文', { exact: true }).count(), 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(captures, 'staff-menu-edit-320.png'), fullPage: true });
    await openStaffWorkspace(page, 'requests');
    await page.getByRole('heading', { name: 'お客様からの取り置き依頼', exact: true }).waitFor();
    await hasText(page, 'お名前：予約者A');
    assert.equal(await page.getByLabel('商品名', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'お菓子を追加する', exact: true }).count(), 0);
    assert.equal(await page.getByLabel('タイムセールの案内文', { exact: true }).count(), 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(captures, 'staff-requests-320.png'), fullPage: true });
    await openStaffWorkspace(page, 'products');
    assert.equal(await page.getByLabel('商品名', { exact: true }).count(), 0);
    await page.getByRole('button', { name: 'お菓子を追加する', exact: true }).click();
    assert.equal(await page.getByLabel('商品名', { exact: true }).inputValue(), '');
    assert.equal((await state(page)).calls.filter(call => call.name === 'saveOffer').length, 0);
    await openStaffWorkspace(page, 'sale');
    await page.getByLabel('タイムセールの案内文', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('商品名', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '取り置きを承認する', exact: true }).count(), 0);
    assert.equal(await page.getByTestId('back-to-contents').textContent(), '3'); await page.close();
  });
  await check('a new menu item can be saved and published without exposing customer request tools in its editor', async () => {
    const page = await pageFor('?view=staff', 390, 'products');
    await page.getByRole('button', { name: 'お菓子を追加する', exact: true }).click();
    await page.getByLabel('商品名', { exact: true }).fill('桜もち');
    await page.getByLabel('商品の説明', { exact: true }).fill('香りのよい桜の葉で包みました。');
    await page.getByLabel('税込単価（円）', { exact: true }).fill('250');
    await page.getByRole('button', { name: 'お客様に公開：オフ', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: '取り置きを承認する', exact: true }).count(), 0);
    await page.getByRole('button', { name: '商品を保存する', exact: true }).click();
    await hasText(page, '商品を保存し、お客様に公開しました。');
    await page.getByRole('button', { name: '桜もちを編集', exact: true }).waitFor();
    assert.deepEqual((await state(page)).calls.find(call => call.name === 'saveOffer').input,
      { name: '桜もち', description: '香りのよい桜の葉で包みました。', priceYen: 250, published: true });
    await openStaffWorkspace(page, 'requests'); await hasText(page, 'お名前：予約者A');
    assert.equal(await page.getByRole('button', { name: '桜もちを編集', exact: true }).count(), 0);
    assert.equal((await state(page)).calls.filter(call => call.name === 'decision').length, 0); await page.close();
  });
  await check('a chat notification replaces an embedded product editor only after checking the matching store reservation', async () => {
    const page = await pageFor('?view=staff&staffSection=products');
    await page.getByRole('button', { name: 'お菓子を追加する', exact: true }).click();
    await page.getByLabel('商品名', { exact: true }).fill('通知前のお菓子の下書き');
    await page.evaluate(() => { window.commerceFixture.delayRead(); window.commerceFixture.requestChat('order-b'); });
    await page.waitForFunction(() => window.commerceFixture.state().pendingRead);
    assert.equal((await state(page)).calls.filter(call => call.name === 'chatRead').length, 0);
    assert.equal(await page.getByLabel('商品名', { exact: true }).count(), 0);
    await page.evaluate(() => window.commerceFixture.resolveRead());
    await hasText(page, 'order-bのお客様だけの連絡');
    await page.waitForFunction(() => window.commerceFixture.state().requestedChatHandled === 1);
    await page.getByRole('heading', { name: 'お客様からの取り置き依頼', exact: true }).waitFor();
    assert((await state(page)).calls.filter(call => call.name === 'chatRead').every(call => call.input.id === 'order-b' && call.input.staffView));
    assert.equal((await state(page)).calls.filter(call => call.name === 'saveOffer').length, 0);
    await page.getByRole('button', { name: '目次へ戻る', exact: true }).click();
    assert.equal(await page.getByTestId('back-to-contents').textContent(), '1');
    assert.equal(await page.getByLabel('メッセージ', { exact: true }).count(), 0); await page.close();
  });
  await check('required contact validation prevents requests until a name and valid phone are entered', async () => {
    const page = await pageFor('?seed=none');
    await chooseProduct(page);
    const submit = page.getByRole('button', { name: 'この内容で取り置きを依頼', exact: true });
    await submit.click(); await hasText(page, 'お名前を入力してください。');
    assert.equal((await state(page)).calls.filter((call) => call.name === 'request').length, 0);
    await page.getByLabel('お名前（必須）', { exact: true }).fill('テスト会員');
    await submit.click(); await hasText(page, '電話番号を入力してください。');
    await page.getByLabel('電話番号（必須）', { exact: true }).fill('phone-unknown');
    await submit.click(); await hasText(page, '電話番号を確認してください（例：090-1234-5678）。');
    assert.equal((await state(page)).calls.filter((call) => call.name === 'request').length, 0);
    await page.close();
  });
  await check('customer sends normalized contact details and approval confirms pickup without online payment', async () => {
    const page = await pageFor('?seed=none');
    await chooseProduct(page);
    await fillContact(page);
    await page.getByLabel('数量', { exact: true }).fill('2');
    await page.getByLabel('お店への連絡（任意）', { exact: true }).fill('fixture-note');
    await page.getByRole('button', { name: 'この内容で取り置きを依頼', exact: true }).click();
    await hasText(page, 'お店の確認待ち');
    const first = (await state(page)).calls.find((call) => call.name === 'request');
    assert.equal(first.input.quantity, 2); assert.equal(first.input.expectedOfferVersion, 3);
    assert.equal(first.input.customerName, 'テスト会員'); assert.equal(first.input.customerPhone, '09012345678');
    assert.equal('totalAmountYen' in first.input, false);
    await page.evaluate(() => window.commerceFixture.approve('order-new-1'));
    await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await hasText(page, '取り置き確定'); await hasText(page, 'お名前：テスト会員');
    await hasText(page, '電話番号：09012345678'); await noOnlinePayment(page);
    await page.screenshot({ path: path.join(captures, 'customer-approved-390.png'), fullPage: true });
    await chooseProduct(page);
    assert.equal(await page.getByLabel('お名前（必須）', { exact: true }).inputValue(), '');
    assert.equal(await page.getByLabel('電話番号（必須）', { exact: true }).inputValue(), '');
    await page.close();
  });
  await check('account switch discards stale private responses and contact form values', async () => {
    const page = await pageFor(); await hasText(page, 'ご連絡：customer-aだけの連絡');
    await chooseProduct(page);
    await fillContact(page, '切替前の氏名', '09099998888');
    await page.getByLabel('お店への連絡（任意）', { exact: true }).fill('private-form-a');
    await page.evaluate(() => window.commerceFixture.delayRead());
    await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await page.waitForFunction(() => window.commerceFixture.state().pendingRead);
    await page.getByTestId('switch-account').click();
    await showReservations(page); await hasText(page, 'ご連絡：customer-bだけの連絡');
    await page.evaluate(() => window.commerceFixture.resolveRead());
    const text = await page.locator('body').innerText();
    for (const secret of ['customer-aだけの連絡', '予約者A', '09011112222', '切替前の氏名', '09099998888']) assert(!text.includes(secret));
    assert.equal(await page.getByLabel('お店への連絡（任意）', { exact: true }).count(), 0);
    await chooseProduct(page);
    assert.equal(await page.getByLabel('お名前（必須）', { exact: true }).inputValue(), '');
    assert.equal(await page.getByLabel('電話番号（必須）', { exact: true }).inputValue(), ''); await page.close();
  });
  await check('signout removes contact forms and private reservations before another login', async () => {
    const page = await pageFor(); await hasText(page, 'お名前：予約者A');
    await chooseProduct(page);
    await fillContact(page, 'ログアウト前の氏名', '09099998888');
    await page.getByTestId('signout').click();
    const text = await page.locator('body').innerText();
    assert(!text.includes('予約者A')); assert(!text.includes('09011112222'));
    assert.equal(await page.getByLabel('お名前（必須）', { exact: true }).count(), 0);
    await page.getByTestId('switch-account').click(); await showReservations(page); await hasText(page, 'お名前：予約者B');
    await chooseProduct(page);
    assert.equal(await page.getByLabel('お名前（必須）', { exact: true }).inputValue(), '');
    assert.equal(await page.getByLabel('電話番号（必須）', { exact: true }).inputValue(), ''); await page.close();
  });
  await check('disabled reservations cannot submit despite independent payment-free configuration', async () => {
    const page = await pageFor('?seed=none');
    await page.evaluate(() => window.commerceFixture.disable());
    await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await hasText(page, '取り置き受付は準備中です');
    assert(await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).isDisabled());
    assert.equal((await state(page)).calls.filter((call) => call.name === 'request').length, 0); await page.close();
  });
  await check('legacy payment records and capability fields never expose online payment controls', async () => {
    for (const query of ['', '?view=staff']) {
      const page = await pageFor(query);
      await page.evaluate(() => window.commerceFixture.legacyPaymentState('order-a'));
      await page.getByRole('button', { name: query ? '取り置き管理を更新' : '最新状態に更新', exact: true }).click();
      await hasText(page, '店舗にご確認ください'); await noOnlinePayment(page);
      assert.equal(await page.getByRole('button', { name: 'お渡し完了にする', exact: true }).count(), 0); await page.close();
    }
  });
  await check('a previous server without the store-payment mode cannot open the new request form', async () => {
    const page = await pageFor('?seed=none');
    await page.evaluate(() => window.commerceFixture.legacyCapabilities());
    await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await hasText(page, '取り置き受付は準備中です');
    assert(await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).isDisabled()); await noOnlinePayment(page); await page.close();
  });
  await check('a changed offer must be refreshed and reviewed before requesting it', async () => {
    const page = await pageFor('?seed=none');
    await chooseProduct(page); await fillContact(page);
    await page.evaluate(() => window.commerceFixture.changePrice());
    await page.getByRole('button', { name: 'この内容で取り置きを依頼', exact: true }).click();
    await hasText(page, '商品を更新してください');
    await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await hasText(page, '商品情報を更新しました。価格と内容をご確認ください。'); await hasText(page, '1個 400円（税込）');
    await page.getByRole('button', { name: 'この内容で取り置きを依頼', exact: true }).click(); await hasText(page, 'お店の確認待ち');
    assert.equal((await state(page)).calls.filter((call) => call.name === 'request').at(-1).input.expectedOfferVersion, 4); await page.close();
  });
  await check('staff approve confirms immediately, reject closes a request, and only approved rows can be collected', async () => {
    const page = await pageFor('?view=staff');
    await hasText(page, 'お名前：予約者A'); await hasText(page, '電話番号：09011112222');
    assert.equal(await page.getByRole('button', { name: 'お渡し完了にする', exact: true }).count(), 0);
    await page.getByRole('button', { name: '取り置きを承認する', exact: true }).first().click(); await hasText(page, '取り置き確定');
    assert.equal(await page.getByRole('button', { name: 'お渡し完了にする', exact: true }).count(), 1);
    await page.getByRole('button', { name: '今回はお断りする', exact: true }).click(); await hasText(page, '今回はお受けできませんでした');
    assert.equal((await state(page)).calls.filter((call) => call.name === 'decision').length, 2);
    await page.getByRole('button', { name: 'お渡し完了にする', exact: true }).click(); await hasText(page, 'お受け取り済み');
    assert.equal((await state(page)).calls.filter((call) => call.name === 'collect').length, 1); await noOnlinePayment(page); await page.close();
  });
  await check('permission loss removes private staff contacts and notifies the parent', async () => {
    const page = await pageFor('?view=staff'); await hasText(page, 'お名前：予約者A');
    await page.evaluate(() => window.commerceFixture.revokeStaff());
    await page.getByRole('button', { name: '取り置き管理を更新', exact: true }).click(); await hasText(page, 'スタッフ権限がありません。');
    const text = await page.locator('body').innerText();
    for (const contact of ['予約者A', '09011112222', '予約者B', '08033334444']) assert(!text.includes(contact));
    assert.equal(await page.getByRole('button', { name: '取り置きを承認する', exact: true }).count(), 0);
    assert.equal(await page.getByTestId('permission-lost').textContent(), '1'); await page.close();
  });
  await check('time-sale announcement is previewed and accepted is not described as delivered', async () => {
    const page = await pageFor('?view=staff'); await openStaffWorkspace(page, 'sale');
    await page.getByLabel('タイムセールの案内文', { exact: true }).fill('本日のタイムセールを実施します。');
    await page.getByRole('button', { name: 'タイムセールの実施案内を確認', exact: true }).click();
    assert.equal((await state(page)).calls.filter((call) => call.name === 'announce').length, 0);
    await page.getByRole('button', { name: 'この内容で配信する', exact: true }).click(); await hasText(page, '通知の配信を受け付けました（対象3人）。');
    assert.equal((await state(page)).calls.filter((call) => call.name === 'announce').length, 1); await page.close();
  });
  await check('disabled push cannot submit a time-sale while reservations remain available', async () => {
    const page = await pageFor('?view=staff'); await openStaffWorkspace(page, 'sale');
    await page.evaluate(() => window.commerceFixture.disablePush());
    await page.getByRole('button', { name: '取り置き管理を更新', exact: true }).click();
    await hasText(page, 'プッシュ通知の接続準備が完了すると配信できます。');
    assert(await page.getByRole('button', { name: 'タイムセールの実施案内を確認', exact: true }).isDisabled());
    assert.equal((await state(page)).calls.filter((call) => call.name === 'announce').length, 0); await page.close();
  });
  await check('customer contact form and staff panel fit a 320px viewport', async () => {
    for (const query of ['?seed=none', '?view=staff']) {
      const page = await pageFor(query, 320);
      if (!query.includes('staff')) { await chooseProduct(page); await fillContact(page); }
      else { await openStaffWorkspace(page, 'sale'); await page.getByLabel('タイムセールの案内文', { exact: true }).waitFor(); }
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: path.join(captures, query.includes('staff') ? 'staff-320.png' : 'customer-form-320.png'), fullPage: true }); await page.close();
    }
  });
  await check('chat remains idle while collapsed and sends plain text with customer/staff labels', async () => {
    const page = await pageFor();
    await page.getByRole('button', { name: 'お店とのチャット', exact: true }).waitFor();
    assert.equal((await state(page)).calls.filter((call) => call.name === 'chatRead').length, 0);
    await page.getByRole('button', { name: 'お店とのチャット', exact: true }).click();
    await hasText(page, 'order-aのお客様だけの連絡'); await hasText(page, 'order-aのお店からの返答');
    await hasText(page, 'あなた'); await hasText(page, 'お店');
    const field = page.getByLabel('メッセージ', { exact: true });
    const send = page.getByRole('button', { name: '送信する', exact: true });
    assert(await send.isDisabled()); await field.fill('   '); assert(await send.isDisabled());
    const plain = '<b>受取の相談</b>\nhttps://example.test/<script>';
    await field.fill(plain); await send.click(); await hasText(page, plain);
    assert.equal(await field.inputValue(), '');
    assert.equal(await page.locator('b').count(), 0);
    assert.equal(await page.locator('a[href^="https://example.test/"]').count(), 0);
    const sent = (await state(page)).calls.filter((call) => call.name === 'chatSend').at(-1);
    assert.deepEqual(sent.input, { id: 'order-a', text: plain, staffView: false });
    await page.close();
  });
  await check('chat failure preserves the draft and uncertain retry plus duplicate reads show one message', async () => {
    const page = await pageFor(); await page.getByRole('button', { name: 'お店とのチャット', exact: true }).click();
    await hasText(page, 'order-aのお客様だけの連絡');
    const field = page.getByLabel('メッセージ', { exact: true }); const send = page.getByRole('button', { name: '送信する', exact: true });
    await field.fill('x'.repeat(1001)); assert.equal((await field.inputValue()).length, 1000); await hasText(page, '1000 / 1000文字');
    await field.fill('  受取を相談したいです。  ');
    await page.evaluate(() => window.commerceFixture.failChatSend()); await send.click();
    await hasText(page, 'メッセージを送信できませんでした。再試行してください。');
    assert.equal(await field.inputValue(), '  受取を相談したいです。  ');
    await page.evaluate(() => window.commerceFixture.uncertainChatSend()); await send.click();
    await hasText(page, '送信結果を確認できませんでした。同じ内容で再試行してください。');
    assert.equal(await field.inputValue(), '  受取を相談したいです。  ');
    await send.click(); await hasText(page, '受取を相談したいです。'); assert.equal(await field.inputValue(), '');
    assert.equal(await page.getByText('受取を相談したいです。', { exact: true }).count(), 1);
    await page.evaluate(() => window.commerceFixture.duplicateChatReads());
    await page.getByRole('button', { name: 'チャットを更新', exact: true }).click();
    await hasText(page, 'order-aのお店からの返答');
    assert.equal(await page.getByText('受取を相談したいです。', { exact: true }).count(), 1);
    const sent = (await state(page)).calls.filter((call) => call.name === 'chatSend');
    assert.equal(sent.length, 3); assert(sent.every((call) => call.input.text === '受取を相談したいです。')); await page.close();
  });
  await check('chat pages older messages by cursor and merges them in chronological order without duplicates', async () => {
    const page = await pageFor(); await page.evaluate(() => window.commerceFixture.seedChatHistory('order-a', 52));
    await page.getByRole('button', { name: 'お店とのチャット', exact: true }).click(); await hasText(page, '履歴03'); await hasText(page, '履歴52');
    assert.equal(await page.getByText('履歴01', { exact: true }).count(), 0);
    await page.getByRole('button', { name: '以前のメッセージを読む', exact: true }).click(); await hasText(page, '履歴01'); await hasText(page, '履歴02');
    const chronological = await page.getByText(/^履歴\d{2}$/).allTextContents();
    assert.deepEqual(chronological, Array.from({ length: 52 }, (_, index) => `履歴${String(index + 1).padStart(2, '0')}`));
    const older = (await state(page)).calls.filter((call) => call.name === 'chatRead').find((call) => call.input.before);
    assert(older?.input.before, 'older page must carry an opaque message cursor');
    await page.getByRole('button', { name: 'チャットを更新', exact: true }).click(); await hasText(page, '履歴01');
    assert.equal(await page.getByText(/^履歴\d{2}$/).count(), 52); await page.close();
  });
  await check('closing and switching accounts discard chat drafts and stale private reads', async () => {
    const page = await pageFor(); await page.getByRole('button', { name: 'お店とのチャット', exact: true }).click();
    await hasText(page, 'order-aのお客様だけの連絡'); await page.getByLabel('メッセージ', { exact: true }).fill('閉じる前の下書き');
    await page.getByRole('button', { name: 'チャットを閉じる', exact: true }).click();
    assert.equal(await page.getByLabel('メッセージ', { exact: true }).count(), 0);
    await page.getByRole('button', { name: 'お店とのチャット', exact: true }).click(); await hasText(page, 'order-aのお客様だけの連絡');
    assert.equal(await page.getByLabel('メッセージ', { exact: true }).inputValue(), '');
    await page.evaluate(() => window.commerceFixture.delayChatRead());
    await page.getByRole('button', { name: 'チャットを更新', exact: true }).click();
    await page.waitForFunction(() => window.commerceFixture.state().pendingChatRead);
    await page.getByTestId('switch-account').click(); await showReservations(page); await hasText(page, 'お名前：予約者B');
    await page.getByRole('button', { name: 'お店とのチャット', exact: true }).click(); await hasText(page, 'order-bのお客様だけの連絡');
    await page.evaluate(() => window.commerceFixture.resolveChatRead());
    assert(!(await page.locator('body').innerText()).includes('order-aのお客様だけの連絡'));
    assert.equal(await page.getByLabel('メッセージ', { exact: true }).inputValue(), '');
    await page.getByLabel('メッセージ', { exact: true }).fill('ログアウト前の下書き'); await page.getByTestId('signout').click();
    assert.equal(await page.getByLabel('メッセージ', { exact: true }).count(), 0);
    assert(!(await page.locator('body').innerText()).includes('order-bのお客様だけの連絡')); await page.close();
  });
  await check('staff chat uses staff routes and the expired message window disables sending', async () => {
    const page = await pageFor('?view=staff'); await page.getByRole('button', { name: 'お客様とのチャット', exact: true }).first().click();
    await hasText(page, 'order-aのお客様だけの連絡'); await hasText(page, 'お客様'); await hasText(page, 'お店');
    await page.getByLabel('メッセージ', { exact: true }).fill('ご連絡を確認しました。');
    await page.getByRole('button', { name: '送信する', exact: true }).click(); await hasText(page, 'ご連絡を確認しました。');
    assert.equal((await state(page)).calls.filter((call) => call.name === 'chatSend').at(-1).input.staffView, true);
    await page.evaluate(() => window.commerceFixture.closeChatWindow('order-a'));
    await page.getByRole('button', { name: 'チャットを更新', exact: true }).click();
    await hasText(page, 'この取り置きのメッセージ受付期間は終了しました。');
    assert(await page.getByRole('button', { name: '送信する', exact: true }).isDisabled()); await page.close();
  });
  await check('staff permission loss from a chat read clears messages, drafts, and the parent private panel', async () => {
    const page = await pageFor('?view=staff'); await page.getByRole('button', { name: 'お客様とのチャット', exact: true }).first().click();
    await hasText(page, 'order-aのお客様だけの連絡'); await page.getByLabel('メッセージ', { exact: true }).fill('権限失効前の下書き');
    await page.evaluate(() => window.commerceFixture.revokeStaff()); await page.getByRole('button', { name: 'チャットを更新', exact: true }).click();
    await hasText(page, 'スタッフ権限がありません。');
    const text = await page.locator('body').innerText();
    for (const privateValue of ['order-aのお客様だけの連絡', '予約者A', '09011112222', '権限失効前の下書き']) assert(!text.includes(privateValue));
    assert.equal(await page.getByLabel('メッセージ', { exact: true }).count(), 0);
    assert.equal(await page.getByTestId('permission-lost').textContent(), '1'); await page.close();
  });
  await check('only one reservation chat opens at a time and long plain text fits 320px', async () => {
    const page = await pageFor('?view=staff', 320); await page.getByRole('button', { name: 'お客様とのチャット', exact: true }).first().click();
    await hasText(page, 'order-aのお客様だけの連絡'); await page.getByLabel('メッセージ', { exact: true }).fill('別予約へ残さない下書き');
    await page.getByRole('button', { name: 'お客様とのチャット', exact: true }).click(); await hasText(page, 'order-bのお客様だけの連絡');
    assert.equal(await page.getByLabel('メッセージ', { exact: true }).count(), 1);
    assert.equal(await page.getByLabel('メッセージ', { exact: true }).inputValue(), '');
    assert.equal(await page.getByText('order-aのお客様だけの連絡', { exact: true }).count(), 0);
    const longPlain = 'https://example.test/' + 'x'.repeat(350);
    await page.getByLabel('メッセージ', { exact: true }).fill(longPlain); await page.getByRole('button', { name: '送信する', exact: true }).click(); await hasText(page, longPlain);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(captures, 'chat-staff-320.png'), fullPage: true }); await page.close();
  });
  await check('missing chat setup leaves pickup usable and never requests message data', async () => {
    const page = await pageFor(); await page.evaluate(() => window.commerceFixture.disableChat());
    await page.getByRole('button', { name: '最新状態に更新', exact: true }).click(); await hasText(page, 'お名前：予約者A');
    const open = page.getByRole('button', { name: 'お店とのチャット', exact: true });
    if (await open.count()) assert(await open.isDisabled());
    assert.equal((await state(page)).calls.filter((call) => call.name === 'chatRead').length, 0);
    await chooseProduct(page); await page.getByLabel('お名前（必須）', { exact: true }).waitFor(); await page.close();
  });
  await check('chat polls only while open and foreground; quiet failures preserve the draft without a banner', async () => {
    const page = await pageFor(); await page.getByRole('button', { name: 'お店とのチャット', exact: true }).waitFor(); await page.clock.install();
    await page.clock.fastForward(30_000);
    assert.equal((await state(page)).calls.filter((call) => call.name === 'chatRead').length, 0);
    await page.getByRole('button', { name: 'お店とのチャット', exact: true }).click(); await hasText(page, 'order-aのお客様だけの連絡');
    await page.getByLabel('メッセージ', { exact: true }).fill('送信前の下書き');
    let baseline = (await state(page)).calls.filter((call) => call.name === 'chatRead').length;
    await page.evaluate(() => window.commerceFixture.failChatRead()); await page.clock.fastForward(10_001); await page.waitForTimeout(40);
    assert((await state(page)).calls.filter((call) => call.name === 'chatRead').length > baseline);
    assert.equal(await page.getByLabel('メッセージ', { exact: true }).inputValue(), '送信前の下書き');
    assert.equal(await page.getByText('バックグラウンドで読めませんでした。', { exact: true }).count(), 0);
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForTimeout(40); baseline = (await state(page)).calls.filter((call) => call.name === 'chatRead').length;
    await page.clock.fastForward(30_000); await page.waitForTimeout(40);
    assert.equal((await state(page)).calls.filter((call) => call.name === 'chatRead').length, baseline);
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForTimeout(40); await page.clock.fastForward(10_001); await page.waitForTimeout(40);
    assert((await state(page)).calls.filter((call) => call.name === 'chatRead').length > baseline);
    await page.getByRole('button', { name: 'チャットを閉じる', exact: true }).click();
    baseline = (await state(page)).calls.filter((call) => call.name === 'chatRead').length;
    await page.clock.fastForward(30_000); await page.waitForTimeout(40);
    assert.equal((await state(page)).calls.filter((call) => call.name === 'chatRead').length, baseline); await page.close();
  });
  await check('notification targets open only after a fresh owned list and stay consumed after manual close', async () => {
    for (const [query, id] of [['', 'order-a'], ['?view=staff', 'order-b']]) {
      const page = await pageFor(query);
      await hasText(page, query ? 'お名前：予約者B' : 'お名前：予約者A');
      await page.evaluate((target) => { window.commerceFixture.delayRead(); window.commerceFixture.requestChat(target); }, id);
      await page.waitForFunction(() => window.commerceFixture.state().pendingRead);
      assert.equal((await state(page)).calls.filter((call) => call.name === 'chatRead').length, 0);
      assert.equal((await state(page)).requestedChatHandled, 0);
      await page.evaluate(() => window.commerceFixture.resolveRead()); await hasText(page, `${id}のお客様だけの連絡`);
      await page.waitForFunction(() => window.commerceFixture.state().requestedChatId === null && window.commerceFixture.state().requestedChatHandled === 1);
      const openedReads = (await state(page)).calls.filter((call) => call.name === 'chatRead');
      assert(openedReads.every((call) => call.input.id === id && call.input.staffView === Boolean(query)));
      await page.getByRole('button', { name: 'チャットを閉じる', exact: true }).click();
      const snapshot = await state(page);
      await page.getByRole('button', { name: query ? '取り置き管理を更新' : '最新状態に更新', exact: true }).click();
      await page.waitForFunction((completed) => window.commerceFixture.state().reservationReadsCompleted > completed, snapshot.reservationReadsCompleted);
      assert.equal(await page.getByLabel('メッセージ', { exact: true }).count(), 0);
      assert.equal((await state(page)).requestedChatHandled, 1);
      assert.equal((await state(page)).calls.filter((call) => call.name === 'chatRead').length, openedReads.length); await page.close();
    }
  });
  await check('foreign or unknown notification targets never fetch messages or retain an unrelated open chat', async () => {
    for (const [query, target] of [['', 'order-b'], ['?view=staff', 'outside-store-order']]) {
      const page = await pageFor(query); await hasText(page, 'お名前：予約者A');
      await page.evaluate((id) => window.commerceFixture.requestChat(id), target);
      await page.waitForFunction(() => window.commerceFixture.state().requestedChatHandled === 1 && window.commerceFixture.state().requestedChatId === null);
      assert.equal((await state(page)).calls.filter((call) => call.name === 'chatRead').length, 0);
      assert.equal(await page.getByLabel('メッセージ', { exact: true }).count(), 0);
      await page.getByRole('button', { name: query ? 'お客様とのチャット' : 'お店とのチャット', exact: true }).first().click();
      await hasText(page, 'order-aのお客様だけの連絡');
      const count = (await state(page)).calls.filter((call) => call.name === 'chatRead').length;
      await page.evaluate(() => window.commerceFixture.requestChat('unknown-order'));
      await page.waitForFunction(() => window.commerceFixture.state().requestedChatHandled === 2 && window.commerceFixture.state().requestedChatId === null);
      assert.equal(await page.getByLabel('メッセージ', { exact: true }).count(), 0);
      assert.equal(await page.getByText('order-aのお客様だけの連絡', { exact: true }).count(), 0);
      assert.equal((await state(page)).calls.filter((call) => call.name === 'chatRead').length, count); await page.close();
    }
  });
  await check('product selection and quantity/date shortcuts keep the form summary synchronized before submission', async () => {
    const page = await pageFor('?seed=none', 320, 'products');
    assert.equal(await page.getByRole('button', { name: '商品を選ぶ', exact: true }).getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByRole('button', { name: '申込状況', exact: true }).getAttribute('aria-pressed'), 'false');
    assert.equal(await page.getByRole('button', { name: 'この内容で取り置きを依頼', exact: true }).count(), 0);
    await chooseProduct(page);
    const quantity = page.getByLabel('数量', { exact: true });
    assert(await page.getByRole('button', { name: '数量を1個減らす', exact: true }).isDisabled());
    await page.getByRole('button', { name: '数量を1個増やす', exact: true }).click();
    assert.equal(await quantity.inputValue(), '2'); await hasText(page, '600円');
    await quantity.fill('99'); assert(await page.getByRole('button', { name: '数量を1個増やす', exact: true }).isDisabled());
    await page.getByRole('button', { name: '数量を1個減らす', exact: true }).click(); assert.equal(await quantity.inputValue(), '98');
    await page.getByRole('button', { name: '受取希望日を明日にする', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: '受取希望日を明日にする', exact: true }).getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByRole('button', { name: '受取希望日を今日にする', exact: true }).getAttribute('aria-pressed'), 'false');
    const tomorrow = new Date(Date.now() + 9 * 3_600_000 + 86_400_000).toISOString().slice(0, 10);
    assert.equal(await page.getByLabel('受取希望日（YYYY-MM-DD）', { exact: true }).inputValue(), tomorrow);
    assert.equal((await state(page)).calls.filter(call => call.name === 'request').length, 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); await page.close();
  });
  await check('customer status notification changes the product view to the fresh matching reservation without opening chat', async () => {
    const page = await pageFor('', 390, 'products');
    await chooseProduct(page); await fillContact(page, '通知前の下書き', '09099998888');
    await page.evaluate(() => { window.commerceFixture.approve('order-a'); window.commerceFixture.delayRead(); window.commerceFixture.requestReservation('order-a'); });
    await page.waitForFunction(() => window.commerceFixture.state().pendingRead);
    assert.equal((await state(page)).requestedReservationHandled, 0);
    await page.evaluate(() => window.commerceFixture.resolveRead());
    await page.getByTestId('pickup-reservation-order-a').waitFor(); await hasText(page, '取り置き確定');
    assert.equal(await page.getByRole('button', { name: '申込状況', exact: true }).getAttribute('aria-pressed'), 'true');
    await page.waitForFunction(() => window.commerceFixture.state().requestedReservationId === null && window.commerceFixture.state().requestedReservationHandled === 1);
    assert.equal(await page.getByLabel('お名前（必須）', { exact: true }).count(), 0);
    assert.equal(await page.getByLabel('メッセージ', { exact: true }).count(), 0);
    assert.equal((await state(page)).calls.filter(call => call.name === 'chatRead').length, 0);
    assert.equal(await page.getByText('お名前：予約者B', { exact: true }).count(), 0); await page.close();
  });
  await check('staff status notification leaves product management and shows the matching request without opening chat', async () => {
    const page = await pageFor('?view=staff');
    await openStaffWorkspace(page, 'products');
    await page.getByRole('button', { name: 'お菓子を追加する', exact: true }).click();
    await page.getByLabel('商品名', { exact: true }).fill('編集中のお菓子');
    await page.evaluate(() => window.commerceFixture.requestReservation('order-b'));
    await page.getByTestId('staff-reservation-order-b').waitFor(); await hasText(page, 'お名前：予約者B');
    await page.waitForFunction(() => window.commerceFixture.state().requestedReservationId === null && window.commerceFixture.state().requestedReservationHandled === 1);
    assert.equal(await page.getByLabel('メッセージ', { exact: true }).count(), 0);
    assert.equal(await page.getByLabel('商品名', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '商品を保存する', exact: true }).count(), 0);
    assert.equal((await state(page)).calls.filter(call => call.name === 'chatRead').length, 0); await page.close();
  });
  await check('generic foreign notification and account switches cannot expose another customers reservation', async () => {
    const page = await pageFor('', 390, 'products');
    await page.evaluate(() => window.commerceFixture.requestReservation('order-b'));
    await page.waitForFunction(() => window.commerceFixture.state().requestedReservationHandled === 1);
    assert.equal(await page.getByTestId('pickup-reservation-order-b').count(), 0);
    assert.equal((await state(page)).calls.filter(call => call.name === 'chatRead').length, 0);
    await page.getByRole('button', { name: '商品を選ぶ', exact: true }).click();
    await page.evaluate(() => { window.commerceFixture.delayRead(); window.commerceFixture.requestReservation('order-a'); });
    await page.waitForFunction(() => window.commerceFixture.state().pendingRead);
    await page.getByTestId('switch-account').click();
    await page.evaluate(() => window.commerceFixture.resolveRead()); await showReservations(page); await hasText(page, 'お名前：予約者B');
    assert.equal(await page.getByTestId('pickup-reservation-order-a').count(), 0);
    assert.equal(await page.getByText('お名前：予約者A', { exact: true }).count(), 0);
    assert.equal((await state(page)).requestedReservationHandled, 1); await page.close();
  });
  await check('a combined reservation/chat notification opens only its owned thread and consumes the common target once', async () => {
    const page = await pageFor('', 390, 'products');
    await page.evaluate(() => { window.commerceFixture.requestReservation('order-a'); window.commerceFixture.requestChat('order-a'); });
    await hasText(page, 'order-aのお客様だけの連絡');
    await page.waitForFunction(() => window.commerceFixture.state().requestedReservationHandled === 1 && window.commerceFixture.state().requestedReservationId === null && window.commerceFixture.state().requestedChatId === null);
    assert((await state(page)).calls.filter(call => call.name === 'chatRead').every(call => call.input.id === 'order-a' && call.input.staffView === false));
    await page.getByRole('button', { name: 'チャットを閉じる', exact: true }).click();
    const snapshot = await state(page); await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await page.waitForFunction(completed => window.commerceFixture.state().reservationReadsCompleted > completed, snapshot.reservationReadsCompleted);
    assert.equal(await page.getByLabel('メッセージ', { exact: true }).count(), 0);
    assert.equal((await state(page)).requestedReservationHandled, 1); await page.close();
  });
  console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'isolated components with fake transport; no online payment or live notifications' }));
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
