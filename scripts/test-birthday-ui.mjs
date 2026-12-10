/** Offline lifecycle/consent checks for the birthday card. Fake transport only. */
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
  build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/birthday-ui-entry.tsx'), name: 'BirthdayUiFixture', formats: ['iife'] } },
});
const chunks = Array.isArray(result) ? result.flatMap(entry => entry.output ?? []) : result.output ?? [];
const bundle = chunks.find(entry => entry.type === 'chunk' && entry.isEntry)?.code;
assert(bundle, 'birthday fixture bundle missing');
const server = http.createServer((request, response) => {
  response.setHeader('cache-control', 'no-store');
  if (request.url === '/fixture.js') {
    response.setHeader('content-type', 'application/javascript; charset=utf-8'); response.end(bundle);
  } else {
    response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Local birthday fixture</title><body style="margin:0;background:#fff7fa"><div id="root"></div><script src="/fixture.js"></script></body></html>');
  }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const address = server.address(); assert(address && typeof address === 'object');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const consentName = '誕生月の利用について確認し、利用規約とプライバシーポリシーに同意する';
let count = 0;
async function pageFor(query = '', width = 390) {
  const page = await browser.newPage({ viewport: { width, height: 1100 } });
  page.setDefaultTimeout(10_000);
  await page.goto(`http://127.0.0.1:${address.port}/${query}`);
  await page.getByTestId('birthday-reward-card').waitFor(); return page;
}
const state = page => page.evaluate(() => window.birthdayFixture.state());
const selectedMonth = (page, month = 3) => page.getByRole('button', { name: `誕生月を${month}月にする`, exact: true });
const submit = (page, month = 3) => page.getByRole('button', { name: `${month}月を登録する`, exact: true });
const consent = page => page.getByRole('checkbox', { name: consentName, exact: true });
async function text(page, value) { await page.getByText(value, { exact: true }).first().waitFor(); }
async function choose(page, month = 3) { await selectedMonth(page, month).click(); await consent(page).click(); }
async function check(name, action) { await action(); count++; console.log(`PASS ${name}`); }
try {
  await check('missing or unready capability hides all registration inputs', async () => {
    for (const query of ['?unready', '?missing']) {
      const page = await pageFor(query); await text(page, '誕生日特典は準備中です');
      assert.equal(await page.getByRole('checkbox').count(), 0);
      assert.equal(await selectedMonth(page).count(), 0);
      assert.equal((await state(page)).calls.length, 0); await page.close();
    }
  });
  await check('month and current legal consent are required; duplicate taps create one request only', async () => {
    const page = await pageFor(); await selectedMonth(page).click();
    assert.equal(await submit(page).isDisabled(), true);
    await page.getByRole('button', { name: '誕生日特典の利用規約を読む', exact: true }).click();
    await page.getByRole('button', { name: '誕生月のプライバシーポリシーを読む', exact: true }).click();
    await consent(page).click(); await page.evaluate(() => window.birthdayFixture.delayRegistration());
    await submit(page).evaluate(element => { element.click(); element.click(); });
    await page.waitForFunction(() => window.birthdayFixture.state().pending);
    assert.deepEqual((await state(page)).calls, [{ account: 'account-a', input: { month: 3, acceptedTermsVersion: 'terms-1', acceptedPrivacyVersion: 'privacy-1' } }]);
    assert.deepEqual((await state(page)).legalOpened, ['terms', 'privacy']);
    await page.evaluate(() => window.birthdayFixture.resolve());
    await text(page, '3月を誕生月として登録しました。');
    assert.equal(await selectedMonth(page).count(), 0);
    assert.deepEqual((await state(page)).refreshed, ['account-a']); await page.close();
  });
  await check('a legal version change clears consent and submits the newly accepted version', async () => {
    const page = await pageFor(); await choose(page);
    await page.evaluate(() => window.birthdayFixture.changeTerms());
    await page.waitForFunction(() => document.querySelector('[role="checkbox"]')?.getAttribute('aria-checked') === 'false');
    assert.equal(await submit(page).isDisabled(), true);
    await consent(page).click(); await submit(page).click();
    await text(page, '3月を誕生月として登録しました。');
    assert.equal((await state(page)).calls[0].input.acceptedTermsVersion, 'terms-2'); await page.close();
  });
  await check('a registration completing after UID switch cannot refresh or populate the new account', async () => {
    const page = await pageFor(); await choose(page);
    await page.evaluate(() => window.birthdayFixture.delayRegistration()); await submit(page).click();
    await page.waitForFunction(() => window.birthdayFixture.state().pending);
    await page.evaluate(() => window.birthdayFixture.switchAccount());
    await page.waitForFunction(() => document.querySelector('[role="checkbox"]')?.getAttribute('aria-checked') === 'false');
    await page.evaluate(() => window.birthdayFixture.resolve());
    await page.waitForFunction(() => !window.birthdayFixture.state().pending);
    assert.equal(await page.getByText('登録した誕生月', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '誕生月を登録する', exact: true }).isDisabled(), true);
    assert.deepEqual((await state(page)).refreshed, []); await page.close();
  });
  await check('successful registration remains registered when only the subsequent refresh fails', async () => {
    const page = await pageFor(); await choose(page);
    await page.evaluate(() => window.birthdayFixture.failRefresh(true)); await submit(page).click();
    await text(page, '登録した誕生月');
    await text(page, '3月を誕生月として登録しました。特典の読み込みに時間がかかっています。「特典の最新情報を確認」から再度ご確認ください。');
    await page.evaluate(() => window.birthdayFixture.failRefresh(false));
    await page.getByRole('button', { name: '特典の最新情報を確認', exact: true }).click();
    await page.waitForFunction(() => window.birthdayFixture.state().refreshed.length === 2);
    assert.equal((await state(page)).calls.length, 1); assert.equal(await selectedMonth(page).count(), 0); await page.close();
  });
  await check('registered month is immutable in the UI and does not imply a coupon has issued', async () => {
    const page = await pageFor('?registered'); await text(page, '登録した誕生月');
    await text(page, '発行されたクーポンは、特典一覧でご確認ください。有効期間は日本時間の誕生月末までです。');
    assert.equal(await selectedMonth(page).count(), 0); assert.equal(await page.getByRole('checkbox').count(), 0);
    await page.getByRole('button', { name: '特典の最新情報を確認', exact: true }).click();
    await page.waitForFunction(() => window.birthdayFixture.state().refreshed.length === 1);
    assert.equal((await state(page)).calls.length, 0); await page.close();
  });
  await check('an unexpected registration response never claims success or refreshes a different month', async () => {
    const page = await pageFor(); await choose(page);
    await page.evaluate(() => window.birthdayFixture.mismatchResponse()); await submit(page).click();
    await text(page, '登録結果を確認できませんでした。最新の特典情報を確認してください。');
    assert.equal(await page.getByText('登録した誕生月', { exact: true }).count(), 0);
    assert.deepEqual((await state(page)).refreshed, []); await page.close();
  });
  await check('320px layout keeps all month targets visible and at least 48px tall', async () => {
    const page = await pageFor('', 320); const bounds = [];
    for (let month = 1; month <= 12; month++) {
      const box = await selectedMonth(page, month).boundingBox(); assert(box);
      assert(box.height >= 48 && box.width >= 48 && box.x >= 0 && box.x + box.width <= 320); bounds.push(box);
    }
    assert.equal(new Set(bounds.map(box => box.y)).size, 4);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    const captures = path.join(root, 'test-results/birthday-ui'); await fs.mkdir(captures, { recursive: true });
    await page.screenshot({ path: path.join(captures, 'birthday-registration-320.png'), fullPage: true }); await page.close();
  });
  console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'isolated component with fake transport; no live accounts or services' }));
} finally {
  await browser.close(); await new Promise(resolve => server.close(resolve));
}
