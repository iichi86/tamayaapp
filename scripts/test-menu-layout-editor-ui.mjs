/** Real account-scoped staff menu editor with fake transport; no external writes. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let browser, server, base, scenario = 'build fixture', count = 0;
const errors = [];
const first = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
const state = page => page.evaluate(() => window.menuLayoutFixture.state());
const button = (page, name) => page.getByRole('button', { name, exact: true });
async function check(name, action) { scenario = name; await action(); count++; console.log(`PASS ${name}`); }
async function open() {
  const page = await browser.newPage({ viewport: { width: 320, height: 900 } });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.goto(base); await button(page, '分類・並び方を編集').waitFor();
  await page.waitForFunction(() => !document.querySelector('[aria-label="分類・並び方を編集"]')?.hasAttribute('aria-disabled'));
  await button(page, '分類・並び方を編集').click(); await page.getByTestId('staff-menu-layout-editor').waitFor(); return page;
}
try {
  const result = await build({ configFile: false, root, logLevel: 'error', resolve: {
    extensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.jsx', '.json'], alias: [
      { find: /^react-native$/, replacement: 'react-native-web' },
      { find: /^expo-crypto$/, replacement: path.join(root, 'tests/fixtures/menu-layout-crypto-web.ts') },
      { find: /^react-native-svg$/, replacement: path.join(root, 'node_modules/react-native-svg/lib/module/elements.web.js') },
      { find: /^.*\/NativeSvgSoundModule(?:\.js)?$/, replacement: path.join(root, 'tests/fixtures/svg-sound-web.ts') },
      { find: /^@react-native\/assets-registry\/registry$/, replacement: path.join(root, 'node_modules/react-native-web/dist/modules/AssetRegistry/index.js') },
    ] }, define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
    build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/menu-layout-editor-ui-entry.tsx'), name: 'MenuLayoutEditorFixture', formats: ['iife'] } } });
  const outputs = Array.isArray(result) ? result.flatMap(item => item.output ?? []) : result.output ?? [];
  const bundle = outputs.find(item => item.type === 'chunk' && item.isEntry)?.code; assert(bundle);
  server = http.createServer((request, response) => { response.setHeader('cache-control', 'no-store');
    if (request.url === '/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(bundle); }
    else { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;background:#fff7f8"><div id="root"></div><script src="/fixture.js"></script></body></html>'); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  await check('classification, ordering and category removal only persist after explicit save', async () => {
    const page = await open();
    await page.getByLabel('新しい分類名', { exact: true }).fill('新しい分類'); await button(page, '分類を追加する').click();
    await page.getByLabel('分類2の説明', { exact: true }).fill('分類ごとのご案内'); await button(page, '分類2を3列表示にする').click();
    await button(page, '分類2を上へ移動').click();
    assert.equal(await page.getByLabel('分類1の名前', { exact: true }).inputValue(), '新しい分類');
    await button(page, '商品の振り分け').click(); await button(page, '確認用のお菓子Bの分類を選ぶ').click(); await button(page, '確認用のお菓子Bを分類1へ移動').click();
    await button(page, '確認用のお菓子Aの分類を選ぶ').click(); await button(page, '確認用のお菓子Aを分類1へ移動').click(); await button(page, '確認用のお菓子Aを前へ移動').click();
    assert.equal((await state(page)).saves.length, 0);
    await button(page, '分類の設定').click(); await button(page, '分類2を削除').click();
    await button(page, '表示プレビュー').click(); await page.getByTestId(`menu-offer-${first}`).waitFor();
    await button(page, '表示設定を保存').click(); await page.waitForFunction(() => window.menuLayoutFixture.state().saves.length === 1 && !window.menuLayoutFixture.state().busy);
    const result = await state(page); assert.equal(result.layout.sections.length, 1); assert.equal(result.layout.sections[0].title, '新しい分類');
    assert.equal(result.layout.sections[0].description, '分類ごとのご案内'); assert.equal(result.layout.sections[0].columns, 3); assert.deepEqual(result.layout.sections[0].offerIds, [first, second]);
    assert.equal(result.saves[0].expectedVersion, 1); assert.equal(await page.getByTestId('staff-menu-layout-editor').count(), 0);
    await button(page, '分類・並び方を編集').click(); await page.getByLabel('分類1の名前', { exact: true }).fill('保存しない変更');
    await button(page, '表示設定の編集を閉じる').click(); assert.equal((await state(page)).saves.length, 1);
    await page.close();
  });
  await check('a held save synchronously blocks duplicate saves and navigation within the editor', async () => {
    const page = await open(); await page.evaluate(() => window.menuLayoutFixture.hold(true));
    const save = await button(page, '表示設定を保存').elementHandle(), cancel = await button(page, '表示設定の編集を閉じる').elementHandle();
    const busy = await page.evaluate(({ save, cancel }) => { save.click(); const value = window.menuLayoutFixture.state().busy; save.click(); cancel.click(); return value; }, { save, cancel });
    assert.equal(busy, true); await page.waitForFunction(() => window.menuLayoutFixture.state().pending.length === 1);
    assert.equal((await state(page)).saves.length, 1); assert.equal(await button(page, '表示設定の編集を閉じる').isDisabled(), true);
    assert.equal(await page.getByLabel('分類1の名前', { exact: true }).isEditable(), false);
    await page.evaluate(() => window.menuLayoutFixture.release(1)); await page.waitForFunction(() => !window.menuLayoutFixture.state().busy);
    assert.equal(await page.getByTestId('staff-menu-layout-editor').count(), 0); await page.close();
  });
  await check('a conflict keeps the local draft until the operator explicitly adopts the new revision', async () => {
    const page = await open(); await page.getByLabel('分類1の名前', { exact: true }).fill('残す編集中の分類'); await page.evaluate(() => window.menuLayoutFixture.conflict());
    await button(page, '表示設定を保存').click(); await page.getByText('ほかの端末で表示設定が変更されました', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('分類1の名前', { exact: true }).inputValue(), '残す編集中の分類'); assert.equal(await button(page, '表示設定を保存').isDisabled(), true);
    await page.evaluate(() => window.menuLayoutFixture.refresh()); await button(page, '最新の構成で編集し直す').waitFor();
    assert.equal(await page.getByLabel('分類1の名前', { exact: true }).inputValue(), '残す編集中の分類');
    await button(page, '最新の構成で編集し直す').click(); assert.equal(await page.getByLabel('分類1の名前', { exact: true }).inputValue(), '別の端末で保存した分類');
    await button(page, '表示設定を保存').click(); await page.waitForFunction(() => window.menuLayoutFixture.state().saves.length === 2 && !window.menuLayoutFixture.state().busy);
    assert.equal((await state(page)).saves[1].expectedVersion, 2); await page.close();
  });
  await check('changing the staff account removes unsaved category drafts', async () => {
    const page = await open(); await page.getByLabel('分類1の名前', { exact: true }).fill('旧スタッフの未保存入力'); await page.evaluate(() => window.menuLayoutFixture.switchAccount());
    await button(page, '分類・並び方を編集').click(); await page.getByTestId('staff-menu-layout-editor').waitFor();
    assert.equal(await page.getByLabel('分類1の名前', { exact: true }).inputValue(), '確認用の分類'); assert.equal((await state(page)).saves.length, 0);
    const output = path.join(root, 'test-results/menu-layout-editor-ui'); await fs.mkdir(output, { recursive: true });
    await page.screenshot({ path: path.join(output, 'staff-menu-editor-320.png'), fullPage: true, animations: 'disabled' }); await page.close();
  });
  await check('an immediate failed save releases the synchronous guard even if busy never renders true', async () => {
    const page = await browser.newPage({ viewport: { width: 320, height: 900 } }); page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message)); await page.goto(base + '/?direct');
    await button(page, '表示設定を保存').click(); await page.waitForFunction(() => window.menuLayoutFixture.state().saves.length === 1);
    await button(page, '表示設定を保存').click(); await page.waitForFunction(() => window.menuLayoutFixture.state().saves.length === 2);
    await button(page, '商品の振り分け').click(); await button(page, '確認用のお菓子Aの分類を選ぶ').waitFor(); await page.close();
  });
  await check('a menu read started before a fast save cannot replace its committed layout or publish a stale error', async () => {
    for (const fail of [false, true]) {
      const page = await open();
      await page.evaluate(() => { window.menuLayoutFixture.holdReads(true); window.menuLayoutFixture.refresh(); });
      await page.waitForFunction(() => window.menuLayoutFixture.state().pendingReads.length > 0);
      const oldRead = (await state(page)).pendingReads[0];
      await page.getByLabel('分類1の名前', { exact: true }).fill('保存後の新しい分類'); await button(page, '分類1を3列表示にする').click();
      await button(page, '表示設定を保存').click(); await page.waitForFunction(() => window.menuLayoutFixture.state().layout.version === 2 && !window.menuLayoutFixture.state().busy);
      await page.getByRole('heading', { name: '保存後の新しい分類', exact: true }).waitFor();
      await page.waitForFunction(oldRead => window.menuLayoutFixture.state().pendingReads.some(id => id > oldRead), oldRead);
      await page.evaluate(({ id, fail }) => window.menuLayoutFixture.releaseRead(id, fail), { id: oldRead, fail });
      await page.waitForTimeout(50);
      assert.equal(await page.getByRole('heading', { name: '保存後の新しい分類', exact: true }).count(), 1);
      assert.equal((await page.locator('body').innerText()).includes('古い読み込みのエラー'), false);
      const row = page.locator('[data-testid^="menu-row-"]').first(); assert.equal(await row.locator(':scope > *').count(), 3);
      await button(page, '分類・並び方を編集').click();
      assert.equal(await page.getByLabel('分類1の名前', { exact: true }).inputValue(), '保存後の新しい分類');
      await page.close();
    }
  });
  assert.deepEqual(errors, []); console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'isolated staff editor with synthetic products and fake transport' }));
} catch (cause) {
  const error = cause instanceof Error ? cause : new Error(String(cause)); console.error(`::error title=Menu layout editor UI failure::${scenario}: ${error.message.replaceAll('\n', '%0A')}`); console.error(error.stack); process.exitCode = 1;
} finally { await Promise.allSettled([browser?.close(), server?.listening ? new Promise(resolve => server.close(resolve)) : undefined]); }
