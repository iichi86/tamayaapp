/** Staff notice publishing controls, with fake transport and no real notifications. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const result = await build({ configFile: false, root, logLevel: 'error',
  resolve: { extensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.jsx', '.json'], alias: [
    { find: /^react-native$/, replacement: 'react-native-web' },
    { find: /^react-native-svg$/, replacement: path.join(root, 'node_modules/react-native-svg/lib/module/elements.web.js') },
    { find: /^.*\/NativeSvgSoundModule(?:\.js)?$/, replacement: path.join(root, 'tests/fixtures/svg-sound-web.ts') },
    { find: /^@react-native\/assets-registry\/registry$/, replacement: path.join(root, 'node_modules/react-native-web/dist/modules/AssetRegistry/index.js') },
  ] },
  define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
  build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/staff-notice-ui-entry.tsx'), name: 'StaffNoticeFixture', formats: ['iife'] } },
});
const output = Array.isArray(result) ? result.flatMap(entry => entry.output ?? []) : result.output ?? [];
const bundle = output.find(entry => entry.type === 'chunk' && entry.isEntry)?.code; assert(bundle);
const server = http.createServer((request, response) => {
  response.setHeader('cache-control', 'no-store');
  if (request.url === '/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(bundle); }
  else { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Local staff publishing</title><body style="margin:0"><div id="root"></div><script src="/fixture.js"></script></body></html>'); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const address = server.address(); assert(address && typeof address === 'object');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const errors = [], state = page => page.evaluate(() => window.staffNoticeFixture.state());
let count = 0, currentScenario = '';
async function check(name, action) { currentScenario = name; await action(); count++; console.log(`PASS ${name}`); }
async function pageFor(query = '') {
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } }); page.setDefaultTimeout(10_000);
  page.on('pageerror', error => errors.push(error.message)); await page.goto(`http://127.0.0.1:${address.port}/${query}`);
  await page.getByRole('button', { name: 'お知らせ', exact: true }).click();
  await page.getByRole('button', { name: 'お知らせを追加', exact: true }).waitFor();
  return page;
}
const noticeToggle = page => page.getByRole('checkbox', { name: 'お知らせを通知する', exact: true });
async function fields(page, title, body) {
  await page.getByRole('textbox', { name: 'お知らせの見出し', exact: true }).fill(title);
  await page.getByRole('textbox', { name: 'お知らせの本文', exact: true }).fill(body);
}
try {
  await check('new publication defaults to explicit notice push and holds parent navigation during one save', async () => {
    const page = await pageFor(); await page.getByRole('button', { name: 'お知らせを追加', exact: true }).click();
    assert.equal(await noticeToggle(page).getAttribute('aria-checked'), 'true'); await fields(page, '営業のお知らせ', '明日の営業時間をご案内します。');
    await page.evaluate(() => window.staffNoticeFixture.holdSave());
    const save = await page.getByRole('button', { name: '掲載して通知する', exact: true }).elementHandle();
    const exit = await page.getByRole('button', { name: 'お客さんの画面へ', exact: true, includeHidden: true }).elementHandle();
    const synchronous = await page.evaluate(({ save, exit }) => {
      save.click(); const value = window.staffNoticeFixture.state().busy; save.click(); exit.click(); return value;
    }, { save, exit }); assert.equal(synchronous, true);
    await page.waitForFunction(() => window.staffNoticeFixture.state().pending);
    assert.equal(await page.getByTestId('fixture-global-back').isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: 'お客さんの画面へ', exact: true, includeHidden: true }).isDisabled(), true);
    assert.deepEqual((await state(page)).calls, [{ title: '営業のお知らせ', body: '明日の営業時間をご案内します。', notify: true }]);
    assert.equal((await state(page)).exits, 0); await page.evaluate(() => window.staffNoticeFixture.releaseSave());
    await page.getByText('お知らせを公開し、3人への通知を予約しました。', { exact: true }).waitFor();
    assert.equal((await state(page)).busy, false); assert.equal((await state(page)).changes, 1);
    assert.equal((await page.locator('body').innerText()).includes('届きました'), false); await page.close();
  });
  await check('editing defaults to no push and explicit notification carries the current notice version', async () => {
    const page = await pageFor(); await page.getByRole('button', { name: '「既存のお知らせ」を編集', exact: true }).click();
    assert.equal(await noticeToggle(page).getAttribute('aria-checked'), 'false'); await fields(page, '既存のお知らせ', '本文だけ更新します。');
    await page.getByRole('button', { name: 'お知らせを保存', exact: true }).click(); await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.deepEqual((await state(page)).calls, [{ id: 'notice-fixture', title: '既存のお知らせ', body: '本文だけ更新します。', notify: false, expectedVersion: 3 }]);
    await page.getByRole('button', { name: '「既存のお知らせ」を編集', exact: true }).click();
    assert.equal(await noticeToggle(page).getAttribute('aria-checked'), 'false'); await noticeToggle(page).click();
    await page.getByRole('button', { name: '掲載して通知する', exact: true }).click(); await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.deepEqual((await state(page)).calls[1], { id: 'notice-fixture', title: '既存のお知らせ', body: '本文だけ更新します。', notify: true, expectedVersion: 4 }); await page.close();
  });
  await check('legacy and unready servers keep plain publication without sending unsupported fields', async () => {
    for (const query of ['?legacy', '?missing']) {
      const page = await pageFor(query); await page.getByRole('button', { name: 'お知らせを追加', exact: true }).click();
      assert.equal(await noticeToggle(page).count(), 0); await fields(page, '掲載のみ', 'プッシュ通知は送りません。');
      await page.getByRole('button', { name: 'お知らせを保存', exact: true }).click(); await page.getByRole('dialog').waitFor({ state: 'hidden' });
      assert.deepEqual((await state(page)).calls, [{ title: '掲載のみ', body: 'プッシュ通知は送りません。' }]); await page.close();
    }
  });
  await check('a ready server requires a current revision and refreshing escapes an old unversioned draft', async () => {
    const page = await pageFor('?unversioned'); const edit = page.getByRole('button', { name: '「既存のお知らせ」を編集', exact: true });
    await edit.click(); await fields(page, '既存のお知らせ', '古い読み込み中の下書きです。');
    assert.equal(await page.getByRole('button', { name: 'お知らせを保存', exact: true }).isDisabled(), true);
    await page.getByRole('button', { name: 'キャンセル', exact: true }).click(); await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.evaluate(() => window.staffNoticeFixture.restoreVersion()); await page.getByRole('button', { name: 'お知らせ一覧を更新', exact: true }).click();
    await edit.click(); await fields(page, '既存のお知らせ', '更新後の版で保存します。');
    await page.getByRole('button', { name: 'お知らせを保存', exact: true }).click(); await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.deepEqual((await state(page)).calls, [{ id: 'notice-fixture', title: '既存のお知らせ', body: '更新後の版で保存します。', notify: false, expectedVersion: 3 }]); await page.close();
  });
  assert.deepEqual(errors, []); console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'isolated real staff UI, fake transport; no live publication or notifications' }));
} catch (error) { console.error(`::error title=Staff notice UI::${currentScenario}: ${String(error).replaceAll('\n', ' ')}`); if (errors.length) console.error(errors); throw error; }
finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
