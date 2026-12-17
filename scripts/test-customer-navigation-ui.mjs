/** Local real-component back-navigation checks. No live customer data or services. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server, browser, base, scenario = 'build fixture', count = 0;
const errors = [];
const annotate = value => String(value).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const state = page => page.evaluate(() => window.customerNavigationFixture.state());
const back = page => page.getByTestId('fixture-back');
const choose = (page, index = 18) => page.getByRole('button', { name: `確認用のお菓子${index}を選ぶ`, exact: true });
const reservations = page => page.getByRole('button', { name: '申込状況', exact: true });
const input = (page, label) => page.getByLabel(label, { exact: true });
async function check(name, work) { scenario = name; await work(); count++; console.log(`PASS ${name}`); }
async function pageFor(query = '') {
  const page = await browser.newPage({ viewport: { width: 320, height: 780 } });
  page.setDefaultTimeout(8000); page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.goto(base + '/' + query); await page.getByText('画面の戻り方の確認', { exact: true }).waitFor();
  return page;
}
async function fillDraft(page) {
  await input(page, '数量').fill('2'); await input(page, 'お名前（必須）').fill('戻り方の確認者');
  await input(page, '電話番号（必須）').fill('09012345678'); await input(page, 'お店への連絡（任意）').fill('確認だけの下書き');
}
try {
  const result = await build({ configFile: false, root, logLevel: 'error',
    resolve: { extensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.jsx', '.json'], alias: [
      { find: /^react-native$/, replacement: 'react-native-web' },
      { find: /^expo-crypto$/, replacement: path.join(root, 'tests/fixtures/menu-layout-crypto-web.ts') },
      { find: /^react-native-svg$/, replacement: path.join(root, 'node_modules/react-native-svg/lib/module/elements.web.js') },
      { find: /^.*\/NativeSvgSoundModule(?:\.js)?$/, replacement: path.join(root, 'tests/fixtures/svg-sound-web.ts') },
      { find: /^@react-native\/assets-registry\/registry$/, replacement: path.join(root, 'node_modules/react-native-web/dist/modules/AssetRegistry/index.js') },
    ] },
    define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
    build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/customer-navigation-ui-entry.tsx'), name: 'CustomerNavigationFixture', formats: ['iife'] } },
  });
  const outputs = Array.isArray(result) ? result.flatMap(item => item.output ?? []) : result.output ?? [];
  const bundle = outputs.find(item => item.type === 'chunk' && item.isEntry)?.code; assert(bundle);
  server = http.createServer((request, response) => {
    response.setHeader('cache-control', 'no-store');
    if (request.url === '/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(bundle); }
    else { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;background:white"><div id="root" style="height:100vh"></div><script src="/fixture.js"></script></body></html>'); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert(address && typeof address === 'object'); base = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  await check('top back resets a long form to the first menu screen without replaying a delayed read or creating a reservation', async () => {
    const page = await pageFor(); await choose(page).waitFor(); await choose(page).scrollIntoViewIfNeeded(); await page.waitForTimeout(40);
    const before = (await state(page)).offset; assert(before > 1000);
    await choose(page).click(); await input(page, 'お名前（必須）').waitFor(); await fillDraft(page);
    const date = await input(page, '受取希望日（YYYY-MM-DD）').inputValue();
    await page.getByRole('checkbox').click();
    await page.evaluate(() => window.customerNavigationFixture.delayOfferRead());
    await page.evaluate(() => window.customerNavigationFixture.refresh());
    await page.waitForFunction(() => window.customerNavigationFixture.pending().offers);
    await page.getByRole('button', { name: '商品一覧に戻る', exact: true }).scrollIntoViewIfNeeded();
    const target = await back(page).boundingBox(); assert(target && target.y >= 0 && target.y + target.height <= 64 && target.height >= 48);
    assert.equal(await back(page).isDisabled(), false, 'a read-only refresh must not trap the user');
    await back(page).click(); await choose(page).waitFor();
    await page.waitForFunction(() => window.customerNavigationFixture.state().offset < 3);
    assert.equal(await back(page).count(), 0, 'the initial menu screen has no previous-tab back action');
    await page.evaluate(() => window.customerNavigationFixture.releaseOffers()); await page.waitForTimeout(50);
    assert.equal(await input(page, 'お名前（必須）').count(), 0, 'the late offer response cannot reopen a closed form');
    await choose(page).click(); await input(page, 'お名前（必須）').waitFor();
    assert.equal(await input(page, 'お名前（必須）').inputValue(), '戻り方の確認者');
    assert.equal(await input(page, '電話番号（必須）').inputValue(), '09012345678');
    assert.equal(await input(page, '数量').inputValue(), '2'); assert.equal(await input(page, '受取希望日（YYYY-MM-DD）').inputValue(), date);
    assert.equal(await page.getByRole('checkbox').getAttribute('aria-checked'), 'false');
    assert.equal((await state(page)).calls.includes('reserve'), false); await page.close();
  });

  await check('a hidden tab stays idle and leaving a pending push cancels only that navigation intent', async () => {
    const page = await pageFor('?hidden'); await page.waitForTimeout(60); assert.deepEqual((await state(page)).calls, []);
    await page.evaluate(() => window.customerNavigationFixture.active(true)); await choose(page).waitFor();
    await reservations(page).click(); await page.getByText('確認者A', { exact: false }).first().waitFor();
    await page.evaluate(() => { window.customerNavigationFixture.delayReservationRead(); window.customerNavigationFixture.requestChat(); });
    await page.waitForFunction(() => window.customerNavigationFixture.pending().reservations);
    await page.evaluate(() => window.customerNavigationFixture.active(false));
    await page.waitForFunction(() => window.customerNavigationFixture.state().handled === 1);
    const before = (await state(page)).calls.length;
    await page.evaluate(() => window.customerNavigationFixture.releaseReservations()); await page.waitForTimeout(50);
    assert.equal((await state(page)).calls.length, before);
    await page.evaluate(() => window.customerNavigationFixture.active(true)); await reservations(page).waitFor();
    await page.waitForTimeout(60); assert.equal(await input(page, 'メッセージ').count(), 0);
    assert.equal((await state(page)).handled, 1);
    await page.evaluate(() => window.customerNavigationFixture.requestChat()); await input(page, 'メッセージ').waitFor();
    assert.equal((await state(page)).handled, 2, 'a later real notification for the same booking remains usable'); await page.close();
  });

  await check('open hidden chat pauses reads, and send locks back until its authoritative result', async () => {
    const page = await pageFor(); await choose(page).waitFor(); await reservations(page).click();
    await page.getByRole('button', { name: 'お店とのチャット', exact: true }).click(); await input(page, 'メッセージ').waitFor();
    await input(page, 'メッセージ').fill('送信前の確認用下書き'); await page.clock.install();
    await page.evaluate(() => window.customerNavigationFixture.active(false)); await page.waitForTimeout(40);
    const before = (await state(page)).calls.filter(value => value.startsWith('chat:')).length;
    await page.clock.fastForward(31_000); await page.waitForTimeout(40);
    assert.equal((await state(page)).calls.filter(value => value.startsWith('chat:')).length, before);
    await page.evaluate(() => window.customerNavigationFixture.active(true)); await input(page, 'メッセージ').waitFor();
    assert.equal(await input(page, 'メッセージ').inputValue(), '送信前の確認用下書き');
    await page.evaluate(() => window.customerNavigationFixture.delayMessageSend()); await page.getByRole('button', { name: '送信する', exact: true }).click();
    await page.waitForFunction(() => window.customerNavigationFixture.pending().send);
    assert.equal(await back(page).isDisabled(), true);
    await back(page).evaluate(element => element.click()); assert.equal(await input(page, 'メッセージ').count(), 1);
    await page.evaluate(() => window.customerNavigationFixture.releaseSend()); await page.getByText('送信前の確認用下書き', { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('[data-testid="fixture-back"]')?.getAttribute('aria-disabled') !== 'true');
    await back(page).evaluate(element => { element.click(); element.click(); });
    await page.waitForFunction(() => !document.querySelector('[aria-label="メッセージ"]'));
    assert.equal(await input(page, 'メッセージ').count(), 0, 'repeating the same back intent cannot reopen the closed chat');
    await choose(page).waitFor();
    assert.equal(await page.getByText('あなたの取り置き', { exact: true }).count(), 0);
    assert.equal(await back(page).count(), 0, 'one screen-level Back skips all inner chat/reservation routes');
    await reservations(page).click();
    await page.getByRole('button', { name: 'お店とのチャット', exact: true }).click(); await input(page, 'メッセージ').waitFor();
    assert.equal(await input(page, 'メッセージ').inputValue(), '');
    assert.equal((await state(page)).calls.filter(value => value.startsWith('send:')).length, 1);
    assert.equal((await state(page)).calls.includes('reserve'), false); await page.close();
  });

  await check('account switch removes retained contacts, stale owned reads and previous back handlers', async () => {
    const page = await pageFor(); await choose(page).waitFor(); await choose(page).click(); await fillDraft(page);
    await page.evaluate(() => { window.customerNavigationFixture.delayReservationRead(); window.customerNavigationFixture.requestChat(); });
    await page.waitForFunction(() => window.customerNavigationFixture.pending().reservations);
    await page.evaluate(() => window.customerNavigationFixture.switchAccount()); await choose(page).waitFor();
    await page.evaluate(() => window.customerNavigationFixture.releaseReservations()); await page.waitForTimeout(50);
    assert.equal(await back(page).count(), 0); await choose(page).click();
    assert.equal(await input(page, 'お名前（必須）').inputValue(), ''); assert.equal(await input(page, '電話番号（必須）').inputValue(), '');
    await reservations(page).click(); await page.getByText('お名前：確認者B', { exact: true }).waitFor();
    assert.equal((await page.locator('body').innerText()).includes('確認者A'), false); assert.equal(await input(page, 'メッセージ').count(), 0);
    await page.close();
  });

  await check('a pending chat send blocks section and sibling navigation and retains a failed draft', async () => {
    const page = await pageFor('?two'); await choose(page).waitFor(); await reservations(page).click();
    const first = page.getByTestId('pickup-reservation-reservation-nav-a');
    const other = page.getByTestId('pickup-reservation-other-reservation-nav-a');
    await first.getByRole('button', { name: 'お店とのチャット', exact: true }).click();
    await input(page, 'メッセージ').fill('失敗しても失わない確認用下書き');
    await page.evaluate(() => window.customerNavigationFixture.delayMessageSend());
    const send = await page.getByRole('button', { name: '送信する', exact: true }).elementHandle();
    const products = await page.getByRole('button', { name: '商品を選ぶ', exact: true }).elementHandle();
    const sibling = await other.getByRole('button', { name: 'お店とのチャット', exact: true }).elementHandle();
    const synchronouslyBusy = await page.evaluate(({ send, products, sibling }) => {
      send.click(); const busy = window.customerNavigationFixture.state().busy; products.click(); sibling.click(); return busy;
    }, { send, products, sibling });
    assert.equal(synchronouslyBusy, true, 'the root busy callback must fire before other same-event navigation');
    await page.waitForFunction(() => window.customerNavigationFixture.pending().send);
    assert.equal(await page.getByRole('button', { name: '商品を選ぶ', exact: true }).isDisabled(), true);
    assert.equal(await other.getByRole('button', { name: 'お店とのチャット', exact: true }).isDisabled(), true);
    assert.equal(await first.getByRole('button', { name: 'チャットを閉じる', exact: true }).count(), 1);
    assert.equal(await input(page, 'メッセージ').inputValue(), '失敗しても失わない確認用下書き');
    assert.equal((await state(page)).calls.filter(value => value.startsWith('send:')).length, 1);
    await page.evaluate(() => window.customerNavigationFixture.failSend());
    await page.getByText('確認用の送信失敗です。下書きは残ります。', { exact: true }).waitFor();
    assert.equal((await state(page)).busy, false);
    assert.equal(await input(page, 'メッセージ').inputValue(), '失敗しても失わない確認用下書き');
    assert.equal(await page.getByRole('button', { name: '商品を選ぶ', exact: true }).isDisabled(), false);

    // Notification navigation is deferred too; it cannot replace an in-flight sender.
    await page.evaluate(() => window.customerNavigationFixture.delayMessageSend());
    await page.getByRole('button', { name: '送信する', exact: true }).click();
    await page.waitForFunction(() => window.customerNavigationFixture.pending().send);
    const reads = (await state(page)).calls.filter(value => value.startsWith('reservations:')).length;
    await page.evaluate(() => window.customerNavigationFixture.requestChat(true)); await page.waitForTimeout(40);
    assert.equal((await state(page)).calls.filter(value => value.startsWith('reservations:')).length, reads);
    assert.equal((await state(page)).handled, 0);
    assert.equal(await first.getByRole('button', { name: 'チャットを閉じる', exact: true }).count(), 1);
    await page.evaluate(() => window.customerNavigationFixture.releaseSend());
    await other.getByRole('button', { name: 'チャットを閉じる', exact: true }).waitFor();
    assert.equal((await state(page)).handled, 1);
    assert.equal((await state(page)).calls.filter(value => value.startsWith('send:')).length, 2);
    await page.close();
  });

  await check('an external tab-root reset clears all menu routes, cancels a pending notification and waits for sending', async () => {
    const page = await pageFor(); await choose(page).waitFor(); await choose(page).click(); await fillDraft(page);
    await reservations(page).click(); await page.getByText('あなたの取り置き', { exact: true }).waitFor();
    await back(page).click(); await choose(page).waitFor();
    assert.equal(await input(page, 'お名前（必須）').count(), 0, 'Back from requests must not restore a previously selected offer');
    await page.evaluate(() => { window.customerNavigationFixture.delayReservationRead(); window.customerNavigationFixture.requestChat(); });
    await page.waitForFunction(() => window.customerNavigationFixture.pending().reservations);
    const before = (await state(page)).calls.length;
    await page.evaluate(() => window.customerNavigationFixture.resetRoot());
    await page.waitForFunction(() => window.customerNavigationFixture.state().target === null);
    await page.evaluate(() => window.customerNavigationFixture.releaseReservations()); await page.waitForTimeout(50);
    assert.equal((await state(page)).calls.length, before, 'root reset itself does not read or mutate the server');
    assert.equal(await input(page, 'メッセージ').count(), 0); assert.equal(await back(page).count(), 0);
    await page.evaluate(() => window.customerNavigationFixture.requestChat()); await input(page, 'メッセージ').waitFor();
    await input(page, 'メッセージ').fill('送信を待って最初の画面に戻る');
    await page.evaluate(() => window.customerNavigationFixture.delayMessageSend());
    await page.getByRole('button', { name: '送信する', exact: true }).click();
    await page.waitForFunction(() => window.customerNavigationFixture.pending().send);
    await page.evaluate(() => window.customerNavigationFixture.resetRoot()); await page.waitForTimeout(40);
    assert.equal(await input(page, 'メッセージ').count(), 1, 'a root reset cannot unmount an in-flight send');
    assert.equal(await back(page).isDisabled(), true);
    await page.evaluate(() => window.customerNavigationFixture.releaseSend());
    await choose(page).waitFor(); await page.waitForFunction(() => window.customerNavigationFixture.state().offset < 3);
    assert.equal(await input(page, 'メッセージ').count(), 0); assert.equal(await back(page).count(), 0);
    assert.equal((await state(page)).calls.filter(value => value.startsWith('send:')).length, 1);
    assert.equal((await state(page)).calls.includes('reserve'), false); await page.close();
  });
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'isolated customer navigation with fake transport; no real bookings or notifications' }));
} catch (cause) {
  const error = cause instanceof Error ? cause : new Error(String(cause));
  console.error(`::error title=Customer navigation UI failure::${annotate(`${scenario}: ${error.message}`)}`);
  console.error(error.stack ?? error.message); process.exitCode = 1;
} finally {
  await Promise.allSettled([browser?.close(), server?.listening ? new Promise(resolve => server.close(resolve)) : undefined]);
}
