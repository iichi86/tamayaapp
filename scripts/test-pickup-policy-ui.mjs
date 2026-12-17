/** Offline customer consent/lifecycle checks; fake transport, invented contacts only. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server, browser, scenario = 'build customer pickup-policy fixture', count = 0;
const consentLabel = '受取時刻30分後の自動キャンセルについて確認し、同意する';
const annotation = value => String(value).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
async function check(name, work) { scenario = name; await work(); count++; console.log(`PASS ${name}`); }
const submit = page => page.getByRole('button', { name: 'この内容で取り置きを依頼', exact: true });
const consent = page => page.getByRole('checkbox', { name: consentLabel, exact: true });
const state = page => page.evaluate(() => window.pickupPolicyFixture.state());
let base;
async function pageFor(query = '', width = 390) {
  const page = await browser.newPage({ viewport: { width, height: 1000 } });
  page.setDefaultTimeout(10_000);
  page.on('crash', () => console.error(`::error::${annotation(`${scenario}: renderer crashed`)}`));
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.goto(base + '/' + query);
  await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).waitFor();
  return page;
}
async function product(page) { await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).click(); }
async function fillContact(page) {
  await page.getByLabel('お名前（必須）', { exact: true }).fill('試験のお客様');
  await page.getByLabel('電話番号（必須）', { exact: true }).fill('09012345678');
}
async function hasText(page, text) { await page.getByText(text, { exact: true }).first().waitFor(); }
try {
  const result = await build({ configFile: false, root, logLevel: 'error',
    resolve: { extensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.jsx', '.json'], alias: [{ find: /^react-native$/, replacement: 'react-native-web' },
      { find: /^expo-crypto$/, replacement: path.join(root, 'tests/fixtures/menu-layout-crypto-web.ts') }, { find: /^react-native-svg$/, replacement: path.join(root, 'node_modules/react-native-svg/lib/module/elements.web.js') }, { find: /^.*\/NativeSvgSoundModule(?:\.js)?$/, replacement: path.join(root, 'tests/fixtures/svg-sound-web.ts') }, { find: /^@react-native\/assets-registry\/registry$/, replacement: path.join(root, 'node_modules/react-native-web/dist/modules/AssetRegistry/index.js') }] },
    define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
    build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/pickup-policy-ui-entry.tsx'), name: 'PickupPolicyUiFixture', formats: ['iife'] } },
  });
  const chunks = Array.isArray(result) ? result.flatMap(entry => entry.output ?? []) : result.output ?? [];
  const bundle = chunks.find(entry => entry.type === 'chunk' && entry.isEntry)?.code; assert(bundle);
  server = http.createServer((request, response) => {
    response.setHeader('cache-control', 'no-store');
    if (request.url === '/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(bundle); }
    else { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;background:#fff7fa"><div id="root"></div><script src="/fixture.js"></script></body></html>'); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert(address && typeof address === 'object'); base = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  await check('a new request requires explicit policy consent and sends exactly the accepted version', async () => {
    const page = await pageFor(); await product(page); await fillContact(page);
    assert.equal(await submit(page).isDisabled(), true); assert.equal(await consent(page).getAttribute('aria-checked'), 'false');
    await consent(page).click(); assert.equal(await submit(page).isDisabled(), false); await submit(page).click();
    await hasText(page, 'お店へ取り置きを依頼しました。お店の承認後に確定します。お支払いは受取時に店頭でお願いします。');
    const calls = (await state(page)).calls; assert.equal(calls.length, 1);
    assert.equal(calls[0].acceptedPickupPolicyVersion, '2026-12-10-1');
    assert.equal(calls[0].customerName, '試験のお客様');
    await hasText(page, '自動キャンセル予定'); await page.close();
  });
  await check('an unknown policy revokes consent and blocks submission while preserving contact and pickup drafts', async () => {
    const page = await pageFor(); await product(page); await fillContact(page); await consent(page).click();
    const pickup = await page.getByLabel('受取希望時刻（HH:mm・日本時間）', { exact: true }).inputValue();
    await page.evaluate(() => window.pickupPolicyFixture.changePolicy());
    await page.waitForFunction(label => !document.querySelector(`[aria-label="${label}"]`), consentLabel);
    assert.equal(await submit(page).isDisabled(), true);
    assert.equal(await page.getByLabel('お名前（必須）', { exact: true }).inputValue(), '試験のお客様');
    assert.equal(await page.getByLabel('受取希望時刻（HH:mm・日本時間）', { exact: true }).inputValue(), pickup);
    assert.equal(await consent(page).count(), 0);
    await submit(page).evaluate(element => element.click());
    assert.equal((await state(page)).calls.length, 0);
    await hasText(page, '取り置きの受付ルールを確認できません。画面を下に引いて、もう一度ご確認ください。');
    await page.close();
  });
  await check('switching accounts or leaving a draft never carries private fields or policy consent', async () => {
    const page = await pageFor(); await product(page); await fillContact(page); await consent(page).click();
    await page.evaluate(() => window.pickupPolicyFixture.switchAccount());
    await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).waitFor(); await product(page);
    assert.equal(await page.getByLabel('お名前（必須）', { exact: true }).inputValue(), '');
    assert.equal(await consent(page).getAttribute('aria-checked'), 'false');
    await consent(page).click(); await page.getByRole('button', { name: '商品一覧に戻る', exact: true }).click(); await product(page);
    assert.equal(await consent(page).getAttribute('aria-checked'), 'false'); await page.close();
  });
  await check('an uncertain request preserves contact and consent for an unchanged retry', async () => {
    const page = await pageFor(); await product(page); await fillContact(page); await consent(page).click();
    await page.evaluate(() => window.pickupPolicyFixture.failNextRequest()); await submit(page).click();
    await hasText(page, '通信を確認できませんでした。同じ内容で再試行できます。');
    assert.equal(await consent(page).getAttribute('aria-checked'), 'true');
    assert.equal(await page.getByLabel('電話番号（必須）', { exact: true }).inputValue(), '09012345678');
    await submit(page).click(); await hasText(page, '自動キャンセル予定');
    const calls = (await state(page)).calls; assert.equal(calls.length, 2); assert.deepEqual(calls[0], calls[1]); await page.close();
  });
  await check('an uncertain retry shows the returned cancellation instead of claiming a fresh pending booking', async () => {
    const page = await pageFor(); await product(page); await fillContact(page); await consent(page).click();
    await page.evaluate(() => window.pickupPolicyFixture.failNextRequest()); await submit(page).click();
    await hasText(page, '通信を確認できませんでした。同じ内容で再試行できます。');
    await page.evaluate(() => window.pickupPolicyFixture.replayNextRequestAsCancelled()); await submit(page).click();
    await hasText(page, 'このお取り置きは自動キャンセルされています。最新の申込状況をご確認ください。');
    await hasText(page, '自動キャンセル済み');
    assert.equal(await page.getByText('お店へ取り置きを依頼しました。お店の承認後に確定します。お支払いは受取時に店頭でお願いします。', { exact: true }).count(), 0);
    const calls = (await state(page)).calls; assert.equal(calls.length, 2); assert.deepEqual(calls[0], calls[1]); await page.close();
  });
  await check('older servers and bookings do not acquire a new cancellation rule silently', async () => {
    const page = await pageFor('?legacy'); await product(page); await fillContact(page);
    assert.equal(await consent(page).count(), 0); assert.equal(await submit(page).isDisabled(), false); await submit(page).click();
    await hasText(page, 'お店へ取り置きを依頼しました。お店の承認後に確定します。お支払いは受取時に店頭でお願いします。');
    assert.equal(Object.hasOwn((await state(page)).calls[0], 'acceptedPickupPolicyVersion'), false);
    assert.equal(await page.getByText('自動キャンセル予定', { exact: true }).count(), 0); await page.close();
  });
  await check('an unknown or incomplete new policy cannot fall back to an unconsented request', async () => {
    for (const query of ['?future', '?missingPolicy']) {
      const page = await pageFor(query);
      assert.equal(await page.getByRole('button', { name: 'いちご大福を選ぶ', exact: true }).isDisabled(), true);
      assert.equal(await submit(page).count(), 0); assert.equal(await consent(page).count(), 0);
      assert.equal((await state(page)).calls.length, 0); await page.close();
    }
  });
  await check('staff-paused and auto-cancelled bookings keep their history and chat reachable', async () => {
    const page = await pageFor(); await page.evaluate(() => window.pickupPolicyFixture.seedLifecycle('paused'));
    await page.getByRole('button', { name: '申込状況', exact: true }).click(); await hasText(page, '自動キャンセル停止中');
    await page.evaluate(() => window.pickupPolicyFixture.seedLifecycle('cancelled')); await hasText(page, '自動キャンセル済み');
    await hasText(page, '受取時刻を30分過ぎたため、自動キャンセルされました。ご不明な点はチャットやお電話でお店へご相談ください。');
    await page.getByRole('button', { name: 'お店とのチャット', exact: true }).click();
    await page.getByLabel('メッセージ', { exact: true }).waitFor(); await page.close();
  });
  await check('320px consent and lifecycle cards retain readable text and usable controls', async () => {
    const page = await pageFor('', 320); await product(page);
    const box = await consent(page).boundingBox(); assert(box && box.height >= 48 && box.width >= 48);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    for (const target of await page.getByRole('button').all()) {
      const bounds = await target.boundingBox(); if (!bounds) continue;
      assert(bounds.height >= 48 && bounds.x >= -1 && bounds.x + bounds.width <= 321);
    }
    const captures = path.join(root, 'test-results/pickup-policy-ui'); await fs.mkdir(captures, { recursive: true });
    await page.screenshot({ path: path.join(captures, 'customer-policy-320.png'), fullPage: true }); await page.close();
  });
  console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'offline customer pickup consent; no real bookings or notifications' }));
} catch (cause) {
  const error = cause instanceof Error ? cause : new Error(String(cause));
  console.error(`::error title=Pickup policy UI failure::${annotation(`${scenario}: ${error.message}`)}`);
  console.error(error.stack ?? error.message); process.exitCode = 1;
} finally {
  await Promise.allSettled([browser?.close(), server?.listening ? new Promise(resolve => server.close(resolve)) : undefined]);
}
