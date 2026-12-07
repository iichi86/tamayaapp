/** Offline component-browser checks. Mock transport only, never live payments or push. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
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
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
let count = 0;
const captures = path.join(root, 'test-results/commerce-ui');
await fs.mkdir(captures, { recursive: true });
async function pageFor(query = '', width = 390) {
  const page = await browser.newPage({ viewport: { width, height: 1000 } });
  page.setDefaultTimeout(10_000);
  await page.goto(base + '/' + query);
  await page.getByRole('button', { name: query.includes('view=staff') ? '取り置き管理を更新' : '最新状態に更新', exact: true }).waitFor();
  return page;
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
  await check('required contact validation prevents requests until a name and valid phone are entered', async () => {
    const page = await pageFor('?seed=none');
    await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click();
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
    await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click();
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
    await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click();
    assert.equal(await page.getByLabel('お名前（必須）', { exact: true }).inputValue(), '');
    assert.equal(await page.getByLabel('電話番号（必須）', { exact: true }).inputValue(), '');
    await page.close();
  });
  await check('account switch discards stale private responses and contact form values', async () => {
    const page = await pageFor(); await hasText(page, 'ご連絡：customer-aだけの連絡');
    await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click();
    await fillContact(page, '切替前の氏名', '09099998888');
    await page.getByLabel('お店への連絡（任意）', { exact: true }).fill('private-form-a');
    await page.evaluate(() => window.commerceFixture.delayRead());
    await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await page.waitForFunction(() => window.commerceFixture.state().pendingRead);
    await page.getByTestId('switch-account').click();
    await hasText(page, 'ご連絡：customer-bだけの連絡');
    await page.evaluate(() => window.commerceFixture.resolveRead());
    const text = await page.locator('body').innerText();
    for (const secret of ['customer-aだけの連絡', '予約者A', '09011112222', '切替前の氏名', '09099998888']) assert(!text.includes(secret));
    assert.equal(await page.getByLabel('お店への連絡（任意）', { exact: true }).count(), 0);
    await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click();
    assert.equal(await page.getByLabel('お名前（必須）', { exact: true }).inputValue(), '');
    assert.equal(await page.getByLabel('電話番号（必須）', { exact: true }).inputValue(), ''); await page.close();
  });
  await check('signout removes contact forms and private reservations before another login', async () => {
    const page = await pageFor(); await hasText(page, 'お名前：予約者A');
    await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click();
    await fillContact(page, 'ログアウト前の氏名', '09099998888');
    await page.getByTestId('signout').click();
    const text = await page.locator('body').innerText();
    assert(!text.includes('予約者A')); assert(!text.includes('09011112222'));
    assert.equal(await page.getByLabel('お名前（必須）', { exact: true }).count(), 0);
    await page.getByTestId('switch-account').click(); await hasText(page, 'お名前：予約者B');
    await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click();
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
    await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click(); await fillContact(page);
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
    const page = await pageFor('?view=staff');
    await page.getByLabel('タイムセールの案内文', { exact: true }).fill('本日のタイムセールを実施します。');
    await page.getByRole('button', { name: 'タイムセールの実施案内を確認', exact: true }).click();
    assert.equal((await state(page)).calls.filter((call) => call.name === 'announce').length, 0);
    await page.getByRole('button', { name: 'この内容で配信する', exact: true }).click(); await hasText(page, '通知の配信を受け付けました（対象3人）。');
    assert.equal((await state(page)).calls.filter((call) => call.name === 'announce').length, 1); await page.close();
  });
  await check('disabled push cannot submit a time-sale while reservations remain available', async () => {
    const page = await pageFor('?view=staff');
    await page.evaluate(() => window.commerceFixture.disablePush());
    await page.getByRole('button', { name: '取り置き管理を更新', exact: true }).click();
    await hasText(page, 'プッシュ通知の接続準備が完了すると配信できます。');
    assert(await page.getByRole('button', { name: 'タイムセールの実施案内を確認', exact: true }).isDisabled());
    assert.equal((await state(page)).calls.filter((call) => call.name === 'announce').length, 0); await page.close();
  });
  await check('customer contact form and staff panel fit a 320px viewport', async () => {
    for (const query of ['?seed=none', '?view=staff']) {
      const page = await pageFor(query, 320);
      if (!query.includes('staff')) { await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click(); await fillContact(page); }
      else await page.getByLabel('タイムセールの案内文', { exact: true }).waitFor();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: path.join(captures, query.includes('staff') ? 'staff-320.png' : 'customer-form-320.png'), fullPage: true }); await page.close();
    }
  });
  console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'isolated components with fake transport; no online payment or live notifications' }));
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
