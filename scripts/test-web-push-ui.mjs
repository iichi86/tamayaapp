/** Real local Service Worker/IndexedDB, with fake browser subscription and fake API only. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const result = await build({ configFile: false, root, logLevel: 'error',
  resolve: { extensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.jsx', '.json'], alias: [
    { find: /^react-native$/, replacement: 'react-native-web' },
  ] }, define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
  build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/web-push-ui-entry.tsx'), name: 'WebPushFixture', formats: ['iife'] } },
});
const output = Array.isArray(result) ? result.flatMap(value => value.output ?? []) : result.output ?? [];
const bundle = output.find(value => value.type === 'chunk' && value.isEntry)?.code; assert(bundle);
const worker = await fs.readFile(path.join(root, 'public/service-worker.js'));
const offline = await fs.readFile(path.join(root, 'public/offline.html'));
const manifest = await fs.readFile(path.join(root, 'public/manifest.webmanifest'));
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost'); response.setHeader('cache-control', 'no-store');
  if (url.pathname === '/app/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(bundle); }
  else if (url.pathname === '/app/service-worker.js') { response.setHeader('content-type', 'application/javascript'); response.end(worker); }
  else if (url.pathname === '/app/offline.html') { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end(offline); }
  else if (url.pathname === '/app/manifest.webmanifest') { response.setHeader('content-type', 'application/manifest+json'); response.end(manifest); }
  else if (url.pathname === '/app/') { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="manifest" href="/app/manifest.webmanifest"><body style="margin:0"><div id="root"></div><script src="/app/fixture.js"></script></body></html>'); }
  else { response.statusCode = 404; response.end('Not found'); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const address = server.address(); assert(address && typeof address === 'object'); const base = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const errors = []; let count = 0, scenario = '';
async function check(name, action) { scenario = name; await action(); count++; console.log(`PASS ${name}`); }
async function pageFor(query = '', width = 390) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, permissions: ['notifications'] });
  const page = await context.newPage(); page.setDefaultTimeout(12_000); page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + '/app/' + query); await page.waitForFunction(() => window.webPushFixture && !window.webPushFixture.state().snapshot.loading);
  await page.evaluate(() => navigator.serviceWorker.ready); return { page, context };
}
const state = page => page.evaluate(() => window.webPushFixture.state());
const booking = page => page.getByRole('switch', { name: 'お取り置きの連絡を受け取る', exact: true });
try {
  await check('installable scope and worker persist no private state or permission before explicit consent', async () => {
    const { page, context } = await pageFor(); const before = await state(page);
    assert.equal(before.permissionCalls, 0); assert.equal(before.capabilityCalls, 0); assert.equal(before.subscriptions, 0);
    const info = await page.evaluate(async () => { const registration = await navigator.serviceWorker.ready;
      return { scope: registration.scope, caches: await caches.keys(), manifest: await (await fetch('/app/manifest.webmanifest')).json() }; });
    assert.equal(info.scope, base + '/app/'); assert.equal(info.manifest.start_url, '/app/'); assert.equal(info.manifest.display, 'standalone');
    assert.deepEqual(info.caches, ['tamaya-public-offline-v1']);
    const cached = await page.evaluate(async () => (await (await caches.open('tamaya-public-offline-v1')).keys()).map(request => new URL(request.url).pathname));
    assert.deepEqual(cached, ['/app/offline.html']); await context.close();
  });
  await check('browser permission begins in the actual gesture and registers only the web subscription', async () => {
    const { page, context } = await pageFor('', 320); await booking(page).click(); await page.getByText('この端末の通知設定を保存しました。', { exact: true }).waitFor();
    const after = await state(page); assert.equal(after.permissionCalls, 1); assert.equal(after.permissionInGesture, true);
    assert.equal(after.writes.length, 1); assert.equal(after.writes[0].platform, 'web'); assert.equal(Object.hasOwn(after.writes[0], 'token'), false);
    const active = await page.evaluate(() => window.webPushFixture.records());
    assert.equal(active.bindingId, after.writes[0].bindingId); assert.equal(active.storeId, 'tamaya');
    assert.equal(JSON.stringify(active).includes('isolated-member-a'), false); assert.equal(JSON.stringify(active).includes('subscription'), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    const captures = path.join(root, 'test-results/web-push-ui'); await fs.mkdir(captures, { recursive: true });
    await page.screenshot({ path: path.join(captures, 'web-push-settings-320.png'), fullPage: true }); await context.close();
  });
  await check('the actual worker receives a local synthetic push, while old binding and unconsented sale remain hidden', async () => {
    const { page, context } = await pageFor(); await booking(page).click(); await page.getByText('この端末の通知設定を保存しました。', { exact: true }).waitFor();
    const after = await state(page), bindingId = after.writes[0].bindingId;
    const session = await context.newCDPSession(page); let registrations = [];
    session.on('ServiceWorker.workerRegistrationUpdated', event => { registrations = event.registrations; }); await session.send('ServiceWorker.enable');
    await page.waitForTimeout(100);
    const registration = registrations.find(value => value.scopeURL === base + '/app/'); assert(registration, 'local registration appears through CDP');
    const data = { storeId: 'tamaya', type: 'reservation', eventId: 'message:local-one', reservationId: 'local-reservation' };
    const send = envelope => session.send('ServiceWorker.deliverPushMessage', { origin: base, registrationId: registration.registrationId, data: JSON.stringify(envelope) });
    await send({ title: 'ローカル通知の確認', body: '公開サービスへは送っていません。', bindingId, data });
    await page.waitForFunction(() => window.webPushFixture.state().events.length === 1);
    assert.equal((await state(page)).events[0].source, 'received');
    await send({ title: '古い通知', body: '表示されません。', bindingId: '00000000-0000-4000-8000-000000000000', data: { ...data, eventId: 'message:old' } });
    await send({ title: '未同意のセール', body: '表示されません。', bindingId, data: { storeId: 'tamaya', type: 'time_sale', eventId: 'sale-one' } });
    await page.waitForTimeout(100);
    const shown = await page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map(notification => notification.title));
    assert.deepEqual(shown, ['ローカル通知の確認']); assert.equal((await state(page)).events.length, 1); await context.close();
  });
  await check('account switch clears the real worker binding and old events cannot open another member context', async () => {
    const { page, context } = await pageFor(); await booking(page).click(); await page.getByText('この端末の通知設定を保存しました。', { exact: true }).waitFor();
    const before = await state(page), bindingId = before.writes[0].bindingId;
    await page.evaluate(() => window.webPushFixture.switchAccount()); assert.equal(await booking(page).getAttribute('aria-checked'), 'false');
    assert.equal(await page.evaluate(() => window.webPushFixture.records()), null); assert.equal((await state(page)).unsubscribed, 1);
    await page.evaluate(value => window.webPushFixture.staleMessage(value), bindingId); assert.equal((await state(page)).events.length, 0);
    await booking(page).click(); await page.getByText('この端末の通知設定を保存しました。', { exact: true }).waitFor();
    assert.notEqual((await state(page)).writes[1].bindingId, bindingId); await context.close();
  });
  await check('offline navigation shows generic connection guidance without cached membership or QR', async () => {
    const { page, context } = await pageFor(); await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await context.setOffline(true); await page.reload();
    await page.getByRole('heading', { name: 'インターネットに接続できません', exact: true }).waitFor();
    assert.equal(await page.getByRole('img', { name: /QR/ }).count(), 0); assert.equal(await page.getByRole('switch').count(), 0); await context.close();
  });
  await check('non-installed iPhone and denied browsers show useful instructions without automatic permission prompts', async () => {
    const ios = await pageFor('?ios', 320); await ios.page.getByText(/iPhoneでは、Safariの共有メニュー/).waitFor();
    assert.equal(await booking(ios.page).count(), 0); assert.equal((await state(ios.page)).permissionCalls, 0); await ios.context.close();
    const denied = await pageFor('?denied'); await booking(denied.page).click(); await denied.page.getByText('ブラウザのサイト設定から、このWebアプリの通知を許可してください。', { exact: true }).waitFor();
    assert.equal((await state(denied.page)).permissionCalls, 0); assert.equal((await state(denied.page)).writes.length, 0); await denied.context.close();
  });
  assert.deepEqual(errors, []); console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'local Service Worker/IndexedDB and synthetic CDP push; no live users or sends' }));
} catch (error) {
  console.error(`::error title=Web push UI failure::${scenario}: ${String(error?.message ?? error).replaceAll('\n', '%0A')}`); throw error;
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
