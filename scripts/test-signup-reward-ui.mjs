/** Signup discount confirmation with fake transport; no real members or writes. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';
import { pullToRefresh } from '../tests/helpers/pull-to-refresh.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const result = await build({ configFile: false, root, logLevel: 'error',
  resolve: { extensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.jsx', '.json'], alias: [
    { find: /^react-native$/, replacement: 'react-native-web' },
    { find: /^expo-crypto$/, replacement: path.join(root, 'tests/fixtures/menu-layout-crypto-web.ts') },
    { find: /^react-native-svg$/, replacement: path.join(root, 'node_modules/react-native-svg/lib/module/elements.web.js') },
    { find: /^.*\/NativeSvgSoundModule(?:\.js)?$/, replacement: path.join(root, 'tests/fixtures/svg-sound-web.ts') },
    { find: /^@react-native\/assets-registry\/registry$/, replacement: path.join(root, 'node_modules/react-native-web/dist/modules/AssetRegistry/index.js') },
  ] }, define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
  build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/signup-reward-ui-entry.tsx'), name: 'SignupRewardUiFixture', formats: ['iife'] } },
});
const output = Array.isArray(result) ? result.flatMap(entry => entry.output ?? []) : result.output ?? [];
const bundle = output.find(entry => entry.type === 'chunk' && entry.isEntry)?.code; assert(bundle);
const server = http.createServer((request, response) => {
  response.setHeader('cache-control', 'no-store');
  if (request.url === '/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(bundle); }
  else { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Signup reward fixture</title><body style="margin:0"><div id="root"></div><script src="/fixture.js"></script></body></html>'); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const address = server.address(); assert(address && typeof address === 'object');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const errors = [], state = page => page.evaluate(() => window.signupRewardFixture.state());
let count = 0, currentScenario = '';
async function check(name, work) { currentScenario = name; await work(); count++; console.log(`PASS ${name}`); }
async function pageFor(query = '', width = 390) {
  const page = await browser.newPage({ viewport: { width, height: 900 } }); page.setDefaultTimeout(10_000);
  page.on('pageerror', error => errors.push(error.message)); await page.goto(`http://127.0.0.1:${address.port}/${query}`);
  await page.getByRole('button', { name: '会員証・スタンプ', exact: true }).click(); return page;
}
async function selectMember(page, nickname = '登録特典の会員') {
  await page.getByRole('textbox', { name: '会員番号またはニックネーム', exact: true }).fill('000001');
  await page.getByRole('button', { name: '会員を検索する', exact: true }).click();
  await page.getByRole('button', { name: `${nickname}さんの会員情報を開く`, exact: true }).click();
  await page.getByText('会員登録100円引きチケット', { exact: true }).waitFor();
}
const open = page => page.getByRole('button', { name: '会員登録チケットの使用確認へ', exact: true });
const submit = page => page.getByRole('button', { name: '確認して使用済みにする', exact: true });
const checkbox = (page, amount = 500) => page.getByRole('checkbox', { name: `割引前の税込${amount}円以上のお買い上げを確認しました`, exact: true });
try {
  await check('signup terms are distinct, non-expiring and require explicit purchase confirmation', async () => {
    const page = await pageFor('', 320); await selectMember(page); await page.getByText('有効期限なし', { exact: true }).waitFor();
    assert.match(await page.locator('body').innerText(), /1会員1枚・1回限り/);
    await open(page).click(); await page.getByRole('heading', { name: '会員登録チケットを使用しますか？', exact: true }).waitFor();
    assert.equal(await submit(page).isDisabled(), true); assert.equal((await state(page)).writes.length, 0);
    assert.equal(await page.getByRole('textbox', { name: /金額/ }).count(), 0);
    await checkbox(page).click(); assert.equal(await submit(page).isDisabled(), false);
    const captures = path.join(root, 'test-results/signup-reward-ui'); await fs.mkdir(captures, { recursive: true });
    await page.screenshot({ path: path.join(captures, 'staff-signup-confirmation-320.png') });
    await page.getByRole('button', { name: 'キャンセル', exact: true }).click(); await open(page).click();
    assert.equal(await checkbox(page).getAttribute('aria-checked'), 'false'); assert.equal(await submit(page).isDisabled(), true);
    await page.close();
  });
  await check('one held redemption locks navigation and a late prior read cannot reactivate its ticket', async () => {
    const page = await pageFor(); await selectMember(page);
    await page.evaluate(() => window.signupRewardFixture.holdRead()); await pullToRefresh(page, 'staff-scroll');
    await page.waitForFunction(() => window.signupRewardFixture.state().pendingRead);
    await open(page).click(); await checkbox(page).click(); await page.evaluate(() => window.signupRewardFixture.hold());
    await submit(page).evaluate(element => { element.click(); element.click(); });
    await page.waitForFunction(() => window.signupRewardFixture.state().pending);
    assert.deepEqual((await state(page)).writes, [{ account: 'account-a', couponId: 'signup-account-a', confirmed: true }]);
    assert.equal(await page.getByTestId('fixture-global-back').isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: 'キャンセル', exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: 'お客さんの画面へ', exact: true }).isDisabled(), true);
    assert.equal(await checkbox(page).isDisabled(), true);
    await page.evaluate(() => window.signupRewardFixture.release());
    await page.getByText('会員登録100円引きチケットを使用済みにしました。', { exact: true }).waitFor();
    await page.evaluate(() => window.signupRewardFixture.releaseRead());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.getByText('使用済み', { exact: true }).count(), 1);
    assert.equal(await page.getByText('未使用', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'この特典は利用できません', exact: true }).isDisabled(), true);
    await page.close();
  });
  await check('used tickets and a missing dedicated API cannot invoke another redemption route', async () => {
    for (const query of ['?used', '?legacy']) {
      const page = await pageFor(query); await selectMember(page);
      const button = query === '?used' ? page.getByRole('button', { name: 'この特典は利用できません', exact: true }) : open(page);
      assert.equal(await button.isDisabled(), true); assert.equal((await state(page)).writes.length, 0); await page.close();
    }
  });
  await check('a completion after account switch never puts the prior member ticket into the next staff session', async () => {
    const page = await pageFor(); await selectMember(page); await open(page).click(); await checkbox(page).click();
    await page.evaluate(() => window.signupRewardFixture.hold()); await submit(page).click();
    await page.waitForFunction(() => window.signupRewardFixture.state().pending);
    await page.evaluate(() => window.signupRewardFixture.switchAccount());
    await page.getByRole('button', { name: '会員証・スタンプ', exact: true }).click(); await selectMember(page, '切替後の会員');
    await page.evaluate(() => window.signupRewardFixture.release());
    await page.waitForFunction(() => !window.signupRewardFixture.state().pending);
    assert.equal(await page.getByText('使用済み', { exact: true }).count(), 0);
    assert.equal(await page.getByText('未使用', { exact: true }).count(), 1);
    assert.equal(await page.getByText('登録特典の会員さん', { exact: true }).count(), 0);
    assert.equal(await page.getByText('会員登録100円引きチケットを使用済みにしました。', { exact: true }).count(), 0); await page.close();
  });
  await check('server rejection does not mark a ticket used, and snapshot minimums drive the confirmation text', async () => {
    const page = await pageFor('?snapshot'); await selectMember(page); await open(page).click();
    assert.equal(await checkbox(page, 500).count(), 0); await checkbox(page, 700).click();
    await page.evaluate(() => window.signupRewardFixture.rejectNext()); await submit(page).click();
    await page.getByText('このチケットはほかの端末で使用済みです。', { exact: true }).first().waitFor();
    assert.equal(await page.getByText('会員登録100円引きチケットを使用済みにしました。', { exact: true }).count(), 0);
    assert.equal(await page.getByText('使用済み', { exact: true }).count(), 0); assert.equal((await state(page)).writes.length, 1); await page.close();
  });
  assert.deepEqual(errors, []); console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'fake signup staff transport; no live identities or writes' }));
} catch (error) {
  console.error(`::error title=Signup reward UI failure::${currentScenario}: ${String(error?.message ?? error).replaceAll('\n', '%0A')}`);
  throw error;
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
