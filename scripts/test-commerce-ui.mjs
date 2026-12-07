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
try {
  await check('customer request, approval, browser return and verified-paid are separate states', async () => {
    const page = await pageFor('?seed=none');
    await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click();
    await page.getByLabel('数量', { exact: true }).fill('2');
    await page.getByLabel('お店への連絡（任意）', { exact: true }).fill('fixture-note');
    await page.getByRole('button', { name: 'この内容で取り置きを依頼', exact: true }).click();
    await hasText(page, 'お店の確認待ち');
    assert.equal(await page.getByRole('button', { name: 'PayPayで先払い', exact: true }).count(), 0);
    const first = (await state(page)).calls.find((call) => call.name === 'request');
    assert.equal(first.input.quantity, 2); assert.equal(first.input.expectedOfferVersion, 3); assert.equal('totalAmountYen' in first.input, false);
    await page.evaluate(() => window.commerceFixture.approve('order-new-1'));
    await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await page.getByRole('button', { name: 'PayPayで先払い', exact: true }).click();
    await page.waitForFunction(() => window.commerceFixture.state().opened.length === 1);
    await hasText(page, '承認済み・お支払い待ち');
    assert.equal(await page.getByText('決済済み・取り置き確定', { exact: true }).count(), 0);
    await page.evaluate(() => window.commerceFixture.paid('order-new-1'));
    await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await hasText(page, '決済済み・取り置き確定');
    assert.equal(await page.getByRole('button', { name: 'PayPayで先払い', exact: true }).count(), 0);
    await page.screenshot({ path: path.join(captures, 'customer-paid-390.png'), fullPage: true }); await page.close();
  });
  await check('account switch discards stale private responses and previous form data', async () => {
    const page = await pageFor(); await hasText(page, 'ご連絡：customer-aだけの連絡');
    await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click();
    await page.getByLabel('お店への連絡（任意）', { exact: true }).fill('private-form-a');
    await page.evaluate(() => window.commerceFixture.delayRead());
    await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await page.waitForFunction(() => window.commerceFixture.state().pendingRead);
    await page.getByTestId('switch-account').click();
    await hasText(page, 'ご連絡：customer-bだけの連絡');
    await page.evaluate(() => window.commerceFixture.resolveRead());
    assert.equal(await page.getByText('ご連絡：customer-aだけの連絡', { exact: true }).count(), 0);
    assert.equal(await page.getByLabel('お店への連絡（任意）', { exact: true }).count(), 0); await page.close();
  });
  await check('unconfigured checkout cannot accept a reservation', async () => {
    const page = await pageFor('?seed=none');
    await page.evaluate(() => window.commerceFixture.disable());
    await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await hasText(page, '取り置き受付は準備中です');
    assert(await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).isDisabled());
    assert.equal((await state(page)).calls.filter((call) => call.name === 'request').length, 0); await page.close();
  });
  await check('unsafe checkout URL never opens and never marks the reservation paid', async () => {
    const page = await pageFor(); await hasText(page, 'お店の確認待ち');
    await page.evaluate(() => { window.commerceFixture.approve('order-a'); window.commerceFixture.unsafeCheckout(); });
    await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await page.getByRole('button', { name: 'クレジットカードで先払い', exact: true }).click();
    await hasText(page, '決済ページを確認できませんでした。もう一度お試しください。');
    assert.equal((await state(page)).opened.length, 0); await hasText(page, '承認済み・お支払い待ち'); await page.close();
  });
  await check('a changed offer must be refreshed and reviewed before requesting it', async () => {
    const page = await pageFor('?seed=none');
    await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click();
    await page.evaluate(() => window.commerceFixture.changePrice());
    await page.getByRole('button', { name: 'この内容で取り置きを依頼', exact: true }).click();
    await hasText(page, '商品を更新してください');
    await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
    await hasText(page, '商品情報を更新しました。価格と内容をご確認ください。');
    await hasText(page, '1個 400円（税込）');
    await page.getByRole('button', { name: 'この内容で取り置きを依頼', exact: true }).click();
    await hasText(page, 'お店の確認待ち');
    assert.equal((await state(page)).calls.filter((call) => call.name === 'request').at(-1).input.expectedOfferVersion, 4); await page.close();
  });
  await check('unknown checkout keeps the same payment method, while a definite rejection allows a different method', async () => {
    for (const status of [503, 422]) {
      const page = await pageFor(); await hasText(page, 'お店の確認待ち');
      await page.evaluate((value) => { window.commerceFixture.approve('order-a'); window.commerceFixture.failCheckout(value); }, status);
      await page.getByRole('button', { name: '最新状態に更新', exact: true }).click();
      await page.getByRole('button', { name: 'PayPayで先払い', exact: true }).click();
      await hasText(page, '決済の受付を確認できませんでした。');
      assert.equal(await page.getByRole('button', { name: 'クレジットカードで先払い', exact: true }).isDisabled(), status === 503);
      assert.equal((await state(page)).opened.length, 0); await page.close();
    }
  });
  await check('staff approve/reject uses one decision and only verified paid rows can be collected', async () => {
    const page = await pageFor('?view=staff');
    await page.getByRole('button', { name: '取り置きを承認する', exact: true }).first().click();
    await hasText(page, '承認済み・お支払い待ち');
    assert.equal(await page.getByRole('button', { name: 'お渡し完了にする', exact: true }).count(), 0);
    await page.getByRole('button', { name: '今回はお断りする', exact: true }).click(); await hasText(page, '今回はお受けできませんでした');
    assert.equal((await state(page)).calls.filter((call) => call.name === 'decision').length, 2);
    await page.evaluate(() => window.commerceFixture.paid('order-a'));
    await page.getByRole('button', { name: '取り置き管理を更新', exact: true }).click();
    await page.getByRole('button', { name: 'お渡し完了にする', exact: true }).click(); await hasText(page, 'お受け取り済み'); await page.close();
  });
  await check('permission loss removes private staff data and notifies the parent', async () => {
    const page = await pageFor('?view=staff'); await hasText(page, '会員A さん（会員番号 000001）');
    await page.evaluate(() => window.commerceFixture.revokeStaff());
    await page.getByRole('button', { name: '取り置き管理を更新', exact: true }).click();
    await hasText(page, 'スタッフ権限がありません。');
    assert.equal(await page.getByText('会員A さん（会員番号 000001）', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '取り置きを承認する', exact: true }).count(), 0);
    assert.equal(await page.getByTestId('permission-lost').textContent(), '1'); await page.close();
  });
  await check('time-sale announcement is previewed and accepted is not described as delivered', async () => {
    const page = await pageFor('?view=staff');
    await page.getByLabel('タイムセールの案内文', { exact: true }).fill('本日のタイムセールを実施します。');
    await page.getByRole('button', { name: 'タイムセールの実施案内を確認', exact: true }).click();
    assert.equal((await state(page)).calls.filter((call) => call.name === 'announce').length, 0);
    await page.getByRole('button', { name: 'この内容で配信する', exact: true }).click();
    await hasText(page, '通知の配信を受け付けました（対象3人）。');
    assert.equal((await state(page)).calls.filter((call) => call.name === 'announce').length, 1); await page.close();
  });
  await check('disabled push cannot submit a time-sale announcement', async () => {
    const page = await pageFor('?view=staff');
    await page.evaluate(() => window.commerceFixture.disable());
    await page.getByRole('button', { name: '取り置き管理を更新', exact: true }).click();
    await hasText(page, 'プッシュ通知の接続準備が完了すると配信できます。');
    assert(await page.getByRole('button', { name: 'タイムセールの実施案内を確認', exact: true }).isDisabled());
    assert.equal((await state(page)).calls.filter((call) => call.name === 'announce').length, 0); await page.close();
  });
  await check('customer form and staff panel fit a 320px viewport', async () => {
    for (const query of ['?seed=none', '?view=staff']) {
      const page = await pageFor(query, 320);
      if (!query.includes('staff')) await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click();
      else await page.getByLabel('タイムセールの案内文', { exact: true }).waitFor();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: path.join(captures, query.includes('staff') ? 'staff-320.png' : 'customer-form-320.png'), fullPage: true }); await page.close();
    }
  });
  console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'isolated components with fake transport; no live payments or notifications' }));
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
