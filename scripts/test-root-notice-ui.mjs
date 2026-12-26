/** Actual Root routing with a build-time push-hook fixture and fake transport only. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, transformWithOxc } from 'vite';
import { chromium } from 'playwright';
import { pullToRefresh } from '../tests/helpers/pull-to-refresh.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const result = await build({ configFile: false, root, logLevel: 'error',
  plugins: [{ name: 'fixture-native-qr-jsx', enforce: 'pre', transform(code, id) {
    if (id.includes('/react-native-qrcode-svg/src/') && id.endsWith('.js')) return transformWithOxc(code, id, { lang: 'jsx' });
  } }],
  resolve: { extensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.jsx', '.json'], alias: [
    { find: /^\.\/usePushNotifications$/, replacement: path.join(root, 'tests/fixtures/root-notice-push-mock.ts') },
    { find: /^expo-status-bar$/, replacement: path.join(root, 'node_modules/expo-status-bar/build/StatusBar.web.js') },
    { find: /^react-native$/, replacement: 'react-native-web' },
      { find: /^expo-crypto$/, replacement: path.join(root, 'tests/fixtures/menu-layout-crypto-web.ts') },
    { find: /^react-native-svg$/, replacement: path.join(root, 'node_modules/react-native-svg/lib/module/elements.web.js') },
    { find: /^.*\/NativeSvgSoundModule(?:\.js)?$/, replacement: path.join(root, 'tests/fixtures/svg-sound-web.ts') },
    { find: /^@react-native\/assets-registry\/registry$/, replacement: path.join(root, 'node_modules/react-native-web/dist/modules/AssetRegistry/index.js') },
  ] },
  define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
  build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/root-notice-ui-entry.tsx'), name: 'RootNoticeFixture', formats: ['iife'] } },
});
const output = Array.isArray(result) ? result.flatMap(value => value.output ?? []) : result.output ?? [];
const bundle = output.find(value => value.type === 'chunk' && value.isEntry)?.code; assert(bundle);
const server = http.createServer((request, response) => {
  response.setHeader('cache-control', 'no-store');
  if (request.url === '/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(bundle); }
  else { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,#root{height:100%;margin:0}#root{display:flex;flex-direction:column}</style><title>Local Root notice routing</title><body><div id="root"></div><script src="/fixture.js"></script></body></html>'); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const address = server.address(); assert(address && typeof address === 'object');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const errors = []; let count = 0, scenario = '';
const state = page => page.evaluate(() => window.rootNoticeFixture.state());
const qr = page => page.getByRole('img', { name: '店頭スタッフ読み取り用の会員QRコード', exact: true });
async function pageFor(clock = false) {
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  page.setDefaultTimeout(10_000); page.setDefaultNavigationTimeout(30_000); page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === `http://127.0.0.1:${address.port}` ? route.continue() : route.abort());
  if (clock) await page.clock.install({ time: new Date('2026-12-14T01:00:00.000Z') });
  await page.goto(`http://127.0.0.1:${address.port}/`); await qr(page).waitFor(); await page.getByTestId('home-notice-latest').waitFor();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); return page;
}
async function check(name, action) { scenario = name; await action(); count++; console.log(`PASS ${name}`); }
try {
  await check('downward pulls refresh Home and settings without update buttons or losing an unsaved nickname', async () => {
    const page = await pageFor(true);
    assert.equal(await page.getByRole('button', { name: /更新|再読み込み/ }).count(), 0);
    const before = await state(page);
    await page.evaluate(() => window.rootNoticeFixture.publish('notice-pull', 'スワイプで確認するお知らせ', '更新ボタンを押さずに確認できます。'));
    await pullToRefresh(page);
    await page.getByTestId('home-notice-latest').getByText('スワイプで確認するお知らせ', { exact: true }).waitFor();
    assert((await state(page)).memberReads > before.memberReads);
    assert.equal((await state(page)).qrReads, 0, 'Pulling keeps the already usable embedded QR');
    await page.getByRole('button', { name: 'アカウントと設定を開く', exact: true }).click();
    const field = page.getByRole('textbox', { name: 'ニックネームの変更', exact: true });
    await field.fill('まだ保存していない入力');
    const settingsBefore = await state(page);
    await pullToRefresh(page, 'sheet-scroll');
    await page.waitForFunction(value => window.rootNoticeFixture.state().memberReads > value, settingsBefore.memberReads);
    assert.equal(await field.inputValue(), 'まだ保存していない入力');
    await page.evaluate(() => window.rootNoticeFixture.holdNickname());
    await page.getByRole('button', { name: 'ニックネームを保存', exact: true }).click();
    await page.waitForFunction(() => window.rootNoticeFixture.state().pendingNickname);
    const locked = await state(page);
    await pullToRefresh(page, 'sheet-scroll');
    assert.equal((await state(page)).noticeReads, locked.noticeReads, 'A pending save disables refresh gestures');
    assert.equal(await field.inputValue(), 'まだ保存していない入力');
    await page.evaluate(() => window.rootNoticeFixture.releaseNickname());
    await page.getByText('ニックネームを変更しました。', { exact: true }).waitFor();
    await page.close();
  });
  await check('foreground notices update the in-flow preview without moving the QR and quiet poll failures do not add a fixed banner', async () => {
    const page = await pageFor(true), scroll = page.getByTestId('customer-scroll');
    // ResizeObserver runs on the browser clock, but the two scroll-restoration
    // frames run on Playwright's clock. Finish the initial layout on both clocks
    // before positioning the reader and testing receipt of a notification.
    await scroll.evaluate(async element => {
      await document.fonts.ready;
      await new Promise(resolve => {
        const observer = new ResizeObserver(() => { observer.disconnect(); resolve(); });
        observer.observe(element.firstElementChild);
      });
    });
    await page.clock.runFor(64);
    await scroll.evaluate(element => { element.scrollTop = 80; }); await page.waitForFunction(() => document.querySelector('[data-testid="customer-scroll"]').scrollTop === 80);
    const before = await qr(page).boundingBox(); assert(before);
    await page.evaluate(() => { window.rootNoticeFixture.publish('notice-new', '新しく公開したお知らせ', '受信しても画面を動かさない公開本文です。');
      window.rootNoticeFixture.emit({ type: 'notice', noticeId: 'notice-new', eventId: 'notice:notice-new:1', noticeVersion: 1 }, 'received'); });
    await page.getByTestId('home-notice-latest').getByText('新しく公開したお知らせ', { exact: true }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0); assert.equal(await scroll.evaluate(element => element.scrollTop), 80);
    assert.deepEqual(await qr(page).boundingBox(), before);
    const preview = await page.getByTestId('home-notice-preview').boundingBox(); assert(preview && preview.y >= before.y + before.height);
    const reads = (await state(page)).noticeReads; await page.evaluate(() => window.rootNoticeFixture.failNextNotices());
    await page.clock.fastForward(31_000); await page.waitForFunction(value => window.rootNoticeFixture.state().noticeReads > value, reads);
    assert.deepEqual(await qr(page).boundingBox(), before); assert.equal(await scroll.evaluate(element => element.scrollTop), 80);
    assert.equal((await state(page)).qrReads, 0, 'Notice refreshes must not rotate an embedded member card');
    const directory = path.join(root, 'test-results/root-notice-ui'); await fs.mkdir(directory, { recursive: true });
    await page.screenshot({ path: path.join(directory, 'home-notice-below-qr-390.png') }); await page.close();
  });
  await check('a tapped notice opens its fetched public body and waits for an in-flight settings save', async () => {
    const page = await pageFor(); await page.getByRole('button', { name: 'アカウントと設定を開く', exact: true }).click();
    await page.getByRole('textbox', { name: 'ニックネームの変更', exact: true }).fill('保存後の確認用会員');
    await page.evaluate(() => window.rootNoticeFixture.holdNickname()); await page.getByRole('button', { name: 'ニックネームを保存', exact: true }).click();
    await page.waitForFunction(() => window.rootNoticeFixture.state().pendingNickname);
    await page.evaluate(() => { window.rootNoticeFixture.publish('notice-queued', 'サーバーからの見出し', '公開APIから取得した正しい全文です。');
      window.rootNoticeFixture.emit({ type: 'notice', noticeId: 'notice-queued', eventId: 'notice:notice-queued:1', noticeVersion: 1, body: '通知本文を本文として信用しない' }, 'response'); });
    assert.equal(await page.getByTestId('notice-detail').count(), 0); assert.equal(await page.getByTestId('sheet-back-button').isDisabled(), true);
    await page.evaluate(() => window.rootNoticeFixture.releaseNickname());
    const detail = page.getByTestId('notice-detail'); await detail.getByText('公開APIから取得した正しい全文です。', { exact: true }).waitFor();
    assert.equal((await page.getByRole('dialog').innerText()).includes('通知本文を本文として信用しない'), false);
    assert.equal((await state(page)).nicknameWrites, 1);
    await page.getByTestId('sheet-back-button').click(); await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('tab', { name: 'ホーム', exact: true }).getAttribute('aria-selected'), 'true'); await page.close();
  });
  await check('reservation and time-sale taps dismiss a previously open notice sheet', async () => {
    const page = await pageFor(); await page.getByTestId('home-notice-latest').click(); await page.getByTestId('notice-detail').waitFor();
    await page.evaluate(() => window.rootNoticeFixture.emit({ type: 'reservation', reservationId: 'root-reservation', eventId: 'reservation:root-reservation:approved:1' }, 'response'));
    await page.getByTestId('pickup-reservation-root-reservation').waitFor(); assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(await page.getByRole('tab', { name: 'メニューリスト', exact: true }).getAttribute('aria-selected'), 'true');
    await page.getByRole('tab', { name: 'ホーム', exact: true }).click(); await page.getByTestId('home-notice-latest').click(); await page.getByTestId('notice-detail').waitFor();
    await page.evaluate(() => window.rootNoticeFixture.emit({ type: 'time_sale', eventId: 'time-sale-fixture' }, 'response'));
    await page.getByRole('dialog').waitFor({ state: 'hidden' }); assert.equal(await page.getByTestId('notice-detail').count(), 0);
    assert.equal(await page.getByRole('tab', { name: 'ホーム', exact: true }).getAttribute('aria-selected'), 'true'); await page.close();
  });
  assert.deepEqual(errors, []); console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'actual Root UI with fake transport and aliased push hook; no native notifications or live data' }));
} catch (error) { console.error(`::error title=Root notice routing::${scenario}: ${String(error).replaceAll('\n', ' ')}`); throw error; }
finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
