/** Real hook/header/scroll behavior with a local UI fixture, no accounts or API. */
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
  resolve: { extensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.jsx', '.json'], alias: [
    { find: /^react-native$/, replacement: 'react-native-web' },
      { find: /^expo-crypto$/, replacement: path.join(root, 'tests/fixtures/menu-layout-crypto-web.ts') },
    { find: /^react-native-svg$/, replacement: path.join(root, 'node_modules/react-native-svg/lib/module/elements.web.js') },
    { find: /^.*\/NativeSvgSoundModule(?:\.js)?$/, replacement: path.join(root, 'tests/fixtures/svg-sound-web.ts') },
    { find: /^@react-native\/assets-registry\/registry$/, replacement: path.join(root, 'node_modules/react-native-web/dist/modules/AssetRegistry/index.js') },
  ] },
  define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
  build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/screen-navigation-ui-entry.tsx'), name: 'ScreenNavigationFixture', formats: ['iife'] } },
});
const output = Array.isArray(result) ? result.flatMap(entry => entry.output ?? []) : result.output ?? [];
const bundle = output.find(entry => entry.type === 'chunk' && entry.isEntry)?.code;
assert(bundle);
const server = http.createServer((request, response) => {
  response.setHeader('cache-control', 'no-store');
  if (request.url === '/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(bundle); }
  else { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Local back navigation</title><body style="margin:0"><div id="root"></div><script src="/fixture.js"></script></body></html>'); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const address = server.address(); assert(address && typeof address === 'object');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const errors = [];
const state = page => page.evaluate(() => window.navigationFixture.state());
const back = page => page.getByRole('button', { name: 'この欄の最初に戻る', exact: true });
const scroll = page => page.getByTestId('navigation-scroll');
let count = 0;
async function pageFor() {
  const page = await browser.newPage({ viewport: { width: 320, height: 640 } });
  page.setDefaultTimeout(8000); page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${address.port}/`); await back(page).waitFor(); return page;
}
async function check(name, action) {
  try { await action(); count++; console.log(`PASS ${name}`); }
  catch (error) { console.error(`::error title=Back navigation::${name}: ${String(error).replaceAll('\n', ' ')}`); throw error; }
}
async function move(page, y) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await scroll(page).evaluate((element, offset) => { element.scrollTop = offset; }, y);
  await page.waitForFunction(offset => Math.abs(window.navigationFixture.state().offset - offset) < 3, y);
}
try {
  await check('the deepest back handler uses the latest input without a registration render loop', async () => {
    const page = await pageFor(); await page.getByRole('textbox', { name: '入力内容', exact: true }).fill('最新の入力');
    await back(page).click();
    await page.waitForFunction(() => window.navigationFixture.state().trail.length === 1);
    assert.deepEqual((await state(page)).trail, ['deep:account-a:最新の入力']);
    await back(page).click();
    await page.waitForFunction(() => window.navigationFixture.state().trail.length === 2);
    assert.deepEqual((await state(page)).trail, ['deep:account-a:最新の入力', 'parent:account-a']); await page.close();
  });
  await check('a busy deep view blocks back instead of falling through to the parent', async () => {
    const page = await pageFor(); await page.evaluate(() => window.navigationFixture.disable());
    await page.waitForFunction(() => window.navigationFixture.state().disabled === true);
    assert.equal(await back(page).isDisabled(), true);
    await page.evaluate(() => window.navigationFixture.invoke()); assert.deepEqual((await state(page)).trail, []);
    await page.evaluate(() => window.navigationFixture.enable()); await page.waitForFunction(() => !window.navigationFixture.state().disabled);
    await back(page).click(); await page.waitForFunction(() => window.navigationFixture.state().trail.length === 1);
    assert.equal((await state(page)).trail[0].startsWith('deep:'), true); await page.close();
  });
  await check('a hidden kept-mounted boundary relinquishes its back action', async () => {
    const page = await pageFor(); await page.evaluate(() => window.navigationFixture.hide());
    await page.waitForFunction(() => window.navigationFixture.state().backLabel === '親画面');
    await back(page).click(); await page.waitForFunction(() => window.navigationFixture.state().trail.length === 1);
    assert.deepEqual((await state(page)).trail, ['parent:account-a']);
    await page.evaluate(() => window.navigationFixture.show()); await page.waitForFunction(() => window.navigationFixture.state().backLabel === '詳細画面');
    await back(page).click(); await page.waitForFunction(() => window.navigationFixture.state().trail.length === 2);
    assert.equal((await state(page)).trail[1].startsWith('deep:'), true); await page.close();
  });
  await check('a saved header callback cannot operate after an account scope change', async () => {
    const page = await pageFor(); await page.evaluate(() => { window.navigationFixture.remember(); window.navigationFixture.switchScope(); });
    await page.waitForFunction(() => window.navigationFixture.state().scope === 'account-b');
    await page.evaluate(() => window.navigationFixture.stale()); assert.deepEqual((await state(page)).trail, []);
    await back(page).click(); await page.waitForFunction(() => window.navigationFixture.state().trail.length === 1);
    assert.equal((await state(page)).trail[0].startsWith('deep:account-b:'), true); await page.close();
  });
  await check('unmounting removes handlers and their old callbacks cannot close a replacement view', async () => {
    const page = await pageFor(); await page.evaluate(() => { window.navigationFixture.remember(); window.navigationFixture.unmount(); });
    await page.waitForFunction(() => !window.navigationFixture.state().backLabel);
    assert.equal(await back(page).count(), 0);
    await page.evaluate(() => { window.navigationFixture.stale(); window.navigationFixture.remount(); });
    await back(page).waitFor(); assert.deepEqual((await state(page)).trail, []); await page.close();
  });
  await check('the 48px back control stays visible after a long detail scroll', async () => {
    const page = await pageFor(); await page.evaluate(() => window.navigationFixture.openDetail());
    await page.getByText('商品の詳細', { exact: true }).waitFor(); await move(page, 1500);
    const box = await back(page).boundingBox(); assert(box);
    assert(box.width >= 48 && box.height >= 48 && box.x >= 0 && box.x + box.width <= 320 && box.y >= 0 && box.y + box.height <= 80);
    assert.equal(await scroll(page).evaluate(element => element.scrollTop), 1500);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const dir = path.join(root, 'test-results/screen-navigation-ui'); await fs.mkdir(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, 'fixed-back-after-scroll-320.png') }); await page.close();
  });
  await check('returning to a long list restores its numeric position and keeps the input', async () => {
    const page = await pageFor(); await page.getByRole('textbox', { name: '入力内容', exact: true }).fill('戻っても保持');
    await move(page, 1450); await page.evaluate(() => window.navigationFixture.openDetail());
    await page.waitForFunction(() => window.navigationFixture.state().offset < 3);
    await move(page, 1700); await back(page).click();
    await page.waitForFunction(() => window.navigationFixture.state().route === 'list' && Math.abs(window.navigationFixture.state().offset - 1450) < 3);
    assert.equal(await page.getByRole('textbox', { name: '入力内容', exact: true }).inputValue(), '戻っても保持'); await page.close();
  });
  await check('a scope change cancels a deferred old-screen restoration', async () => {
    const page = await pageFor(); await page.evaluate(() => window.navigationFixture.queuedScopeChange());
    await page.waitForFunction(() => window.navigationFixture.state().scope === 'new-scope');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal((await state(page)).offset, 0); assert.equal(await scroll(page).evaluate(element => element.scrollTop), 0); await page.close();
  });
  await check('later content growth cannot replay a completed restoration over manual scrolling', async () => {
    const page = await pageFor(); await page.evaluate(() => window.navigationFixture.restore());
    await page.waitForFunction(() => Math.abs(window.navigationFixture.state().offset - 1200) < 3);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await move(page, 400); await page.evaluate(() => window.navigationFixture.grow());
    await page.getByRole('button', { name: '商品65を開く', exact: true }).waitFor({ state: 'attached' });
    assert.equal((await state(page)).offset, 400); assert.equal(await scroll(page).evaluate(element => element.scrollTop), 400); await page.close();
  });
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'local real-component UI, no accounts or server requests' }));
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
