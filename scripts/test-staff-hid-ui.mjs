/** Actual staff UI and HID key events with invented members and local transport only. */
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
    { find: /^expo-camera$/, replacement: path.join(root, 'tests/fixtures/native-qr-camera.tsx') },
    { find: /^expo-crypto$/, replacement: path.join(root, 'tests/fixtures/menu-layout-crypto-web.ts') },
    { find: /^react-native-svg$/, replacement: path.join(root, 'node_modules/react-native-svg/lib/module/elements.web.js') },
    { find: /^.*\/NativeSvgSoundModule(?:\.js)?$/, replacement: path.join(root, 'tests/fixtures/svg-sound-web.ts') },
    { find: /^@react-native\/assets-registry\/registry$/, replacement: path.join(root, 'node_modules/react-native-web/dist/modules/AssetRegistry/index.js') },
  ] }, define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
  build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/staff-hid-ui-entry.tsx'), name: 'StaffHidFixture', formats: ['iife'] } },
});
const output = Array.isArray(result) ? result.flatMap(entry => entry.output ?? []) : result.output ?? [];
const bundle = output.find(entry => entry.type === 'chunk' && entry.isEntry)?.code; assert(bundle);
const server = http.createServer((request, response) => {
  response.setHeader('cache-control', 'no-store');
  if (request.url === '/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(bundle); }
  else { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Local staff HID check</title><style>html,body,#root{height:100%;margin:0}#root{display:flex;flex-direction:column}</style><body><div id="root"></div><script src="/fixture.js"></script></body></html>'); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const address = server.address(); assert(address && typeof address === 'object');
const base = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const errors = [], external = [];
let count = 0, scenario = '';
const state = page => page.evaluate(() => window.staffHidFixture.state());
const focused = page => page.waitForFunction(() => document.activeElement === document.querySelector('[data-testid="hid-scanner-input"]'));
async function send(page, key = 'a', terminator = 'Enter') {
  const value = await page.evaluate(key => window.staffHidFixture.raw[key] ?? key, key);
  await page.keyboard.type(value); if (terminator) await page.keyboard.press(terminator);
}
async function check(name, work) {
  if (process.env.TAMAYA_HID_SCENARIO && !name.includes(process.env.TAMAYA_HID_SCENARIO)) return;
  scenario = name; await work(); count++; console.log(`PASS ${name}`);
}
async function pageFor(native = false, width = 390) {
  const page = await browser.newPage({ viewport: { width, height: 900 } }); page.setDefaultTimeout(10_000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === base) return route.continue();
    external.push(new URL(route.request().url()).origin); return route.abort();
  });
  await page.addInitScript(() => {
    const state = { camera: 0, stopped: 0, hidden: false };
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state.hidden ? 'hidden' : 'visible' });
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => {
      state.camera++;
      const track = Object.assign(new EventTarget(), { readyState: 'live', stop() { if (this.readyState === 'live') { this.readyState = 'ended'; state.stopped++; } } });
      return { getTracks: () => [track], getVideoTracks: () => [track] };
    } } });
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', { configurable: true, get() { return this.fixtureStream ?? null; }, set(value) { this.fixtureStream = value; } });
    HTMLMediaElement.prototype.play = async function () {};
    Object.defineProperty(HTMLVideoElement.prototype, 'readyState', { configurable: true, get() { return 0; } });
    window.hidEnvironment = { state: () => ({ ...state }), hidden(value) { state.hidden = value; document.dispatchEvent(new Event('visibilitychange')); } };
  });
  await page.goto(base + (native ? '/?native' : '/'));
  await page.getByRole('button', { name: '会員証・スタンプ', exact: true }).click();
  await page.getByRole('button', { name: '外付けスキャナー', exact: true }).click();
  await focused(page); return page;
}
try {
  await check('external entry continuously reads two members without another screen tap or starting a camera', async () => {
    const page = await pageFor();
    assert.equal((await page.evaluate(() => window.hidEnvironment.state())).camera, 0);
    assert.equal(await page.locator('video').count(), 0);
    await send(page, 'a', null);
    assert.deepEqual((await state(page)).scans, [], 'An incomplete packet cannot award a stamp');
    await page.keyboard.press('Enter');
    await page.getByText('会員番号 HID000001', { exact: true }).waitFor(); await focused(page);
    assert.equal((await state(page)).members.a.stamps, 1); assert.deepEqual((await state(page)).redeems, []);
    const captures = path.join(root, 'test-results/staff-hid-ui'); await fs.mkdir(captures, { recursive: true });
    await page.screenshot({ path: path.join(captures, 'external-scanner-390.png') });
    await send(page, 'b'); await page.getByText('会員番号 HID000002', { exact: true }).waitFor(); await focused(page);
    const result = await state(page);
    assert.deepEqual(result.scans, [await page.evaluate(() => window.staffHidFixture.raw.a), await page.evaluate(() => window.staffHidFixture.raw.b)]);
    assert.equal(await page.getByText('会員番号 HID000001', { exact: true }).count(), 0);
    assert.deepEqual(result.redeems, []); assert.equal(result.members.b.coupons[0].status, 'available'); await page.close();
  });
  await check('same-packet replay and repeated CRLF Enter do not trigger another award request', async () => {
    const page = await pageFor(); await send(page); await page.getByText('会員番号 HID000001', { exact: true }).waitFor(); await focused(page);
    await page.keyboard.press('Enter'); await send(page); await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal((await state(page)).scans.length, 1); assert.equal((await state(page)).members.a.stamps, 1);
    await send(page, 'b'); await page.getByText('会員番号 HID000002', { exact: true }).waitFor();
    assert.equal((await state(page)).scans.length, 2); await page.close();
  });
  await check('the saved external mode starts waiting automatically on the next direct staff entry', async () => {
    const page = await pageFor();
    await page.goto(base + '/?direct'); await focused(page);
    await page.getByRole('heading', { name: '外付けスキャナーで待機中', exact: true }).waitFor();
    assert.equal((await page.evaluate(() => window.hidEnvironment.state())).camera, 0);
    await send(page); await page.getByText('会員番号 HID000001', { exact: true }).waitFor();
    assert.equal((await state(page)).scans.length, 1); await page.close();
  });
  await check('a direct staff entry waits for the initially covering sheet to dismiss before auto-starting the saved HID reader', async () => {
    const page = await pageFor();
    await page.goto(base + '/?direct&covered');
    const close = page.getByRole('button', { name: '確認用設定を閉じる', exact: true });
    await close.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('[data-testid="hid-scanner-input"]')), false);
    assert.equal((await page.evaluate(() => window.hidEnvironment.state())).camera, 0);
    assert.deepEqual((await state(page)).scans, []);
    await close.click();
    assert.deepEqual((await state(page)).scans, []);
    await page.getByTestId('fixture-hid-overlay').waitFor({ state: 'detached' }); await focused(page);
    await page.getByRole('heading', { name: '外付けスキャナーで待機中', exact: true }).waitFor();
    assert.equal((await page.evaluate(() => window.hidEnvironment.state())).camera, 0);
    await send(page); await page.getByText('会員番号 HID000001', { exact: true }).waitFor();
    assert.equal((await state(page)).scans.length, 1); await page.close();
  });
  await check('in-flight reads are discarded and old member data disappears before the next request resolves', async () => {
    const page = await pageFor(); await send(page); await page.getByText('会員番号 HID000001', { exact: true }).waitFor(); await focused(page);
    await page.evaluate(() => window.staffHidFixture.hold()); await send(page, 'b');
    await page.waitForFunction(() => window.staffHidFixture.state().pending);
    assert.equal(await page.getByText('会員番号 HID000001', { exact: true }).count(), 0);
    await send(page); await send(page, 'b'); assert.equal((await state(page)).scans.length, 2);
    await page.evaluate(() => window.staffHidFixture.release());
    await page.getByText('会員番号 HID000002', { exact: true }).waitFor(); await focused(page);
    assert.equal((await state(page)).scans.length, 2); await page.close();
  });
  await check('payment URLs, oversized frames and malformed member data never reach the API', async () => {
    const page = await pageFor(false, 320);
    await send(page, 'https://example.invalid/payment'); await focused(page);
    await page.keyboard.insertText('x'.repeat(2050)); await page.keyboard.press('Enter');
    await send(page, 'tamaya-member:v2.only-one-segment');
    assert.equal((await state(page)).scans.length, 0); assert.equal((await state(page)).reads.length, 0);
    await send(page, 'b'); await page.getByText('会員番号 HID000002', { exact: true }).waitFor();
    const captures = path.join(root, 'test-results/staff-hid-ui'); await fs.mkdir(captures, { recursive: true });
    await page.screenshot({ path: path.join(captures, 'external-scanner-320.png') });
    assert.equal((await state(page)).scans.length, 1); await page.close();
  });
  await check('manual search and camera take over focus without HID affecting their controls', async () => {
    const page = await pageFor(); await page.getByRole('button', { name: '番号で検索', exact: true }).click();
    const search = page.getByRole('textbox', { name: '会員番号またはニックネーム', exact: true });
    await search.fill('HID000001'); await search.press('Enter');
    assert.equal((await state(page)).scans.length, 0); assert.equal(await search.inputValue(), 'HID000001');
    await page.getByRole('button', { name: '外付けスキャナー', exact: true }).click(); await focused(page);
    await page.getByRole('button', { name: 'カメラで読み取る', exact: true }).click();
    await page.waitForFunction(() => window.hidEnvironment.state().camera === 1);
    await send(page); assert.equal((await state(page)).scans.length, 0);
    await page.getByRole('button', { name: '外付けスキャナー', exact: true }).click(); await focused(page);
    assert.equal((await page.evaluate(() => window.hidEnvironment.state())).stopped, 1);
    await send(page); await page.getByText('会員番号 HID000001', { exact: true }).waitFor(); await page.close();
  });
  await check('settings overlays clear partial packets and block HID until the reader is active again', async () => {
    const page = await pageFor(); await page.keyboard.type('tamaya-member:v2.partial');
    await page.evaluate(() => window.staffHidFixture.cover(true));
    await page.getByRole('button', { name: '確認用設定を閉じる', exact: true }).waitFor();
    await send(page); assert.equal((await state(page)).scans.length, 0);
    await page.getByRole('dialog').waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('dialog').count(), 1, 'The scanner terminator must not activate a focused Close button');
    await page.getByRole('button', { name: '確認用設定を閉じる', exact: true }).click(); await focused(page);
    await page.keyboard.press('Enter'); assert.equal((await state(page)).scans.length, 0);
    await send(page, 'b'); await page.getByText('会員番号 HID000002', { exact: true }).waitFor(); await page.close();
  });
  await check('a packet begun in the receiver cannot activate a modal button when its remaining tail arrives after the modal opens', async () => {
    const page = await pageFor();
    const prefix = 'tamaya-member:v2.';
    await page.keyboard.type(prefix);
    await page.evaluate(() => window.staffHidFixture.cover(true));
    const close = page.getByRole('button', { name: '確認用設定を閉じる', exact: true });
    await close.waitFor(); await close.focus();
    const tail = await page.evaluate(prefix => window.staffHidFixture.raw.a.slice(prefix.length), prefix);
    await page.keyboard.type(tail); await page.keyboard.press('Enter');
    await page.getByRole('dialog').waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('dialog').count(), 1, 'A previously started packet must consume its Enter without activating Close');
    assert.deepEqual((await state(page)).scans, []); assert.deepEqual((await state(page)).redeems, []);
    await close.click(); await focused(page); await send(page, 'b');
    await page.getByText('会員番号 HID000002', { exact: true }).waitFor(); await page.close();
  });
  await check('backgrounding clears an abandoned modal packet so a later human Enter can close the dialog normally', async () => {
    const page = await pageFor(); await page.evaluate(() => window.staffHidFixture.cover(true));
    const close = page.getByRole('button', { name: '確認用設定を閉じる', exact: true });
    await close.waitFor(); await close.focus(); await page.keyboard.type('tamaya-member:v2.');
    await page.evaluate(() => { window.hidEnvironment.hidden(true); window.hidEnvironment.hidden(false); });
    await close.focus(); await page.keyboard.press('Enter');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.deepEqual((await state(page)).scans, []); assert.deepEqual((await state(page)).redeems, []);
    await focused(page); await send(page, 'b');
    await page.getByText('会員番号 HID000002', { exact: true }).waitFor(); await page.close();
  });
  await check('coupon use needs human purchase confirmation and HID cannot switch members behind the dialog', async () => {
    const page = await pageFor(); await send(page); await page.getByText('会員番号 HID000001', { exact: true }).waitFor();
    await page.getByRole('button', { name: '会員登録チケットの使用確認へ', exact: true }).click();
    const confirm = page.getByRole('button', { name: '確認して使用済みにする', exact: true });
    await confirm.waitFor(); assert.equal(await confirm.isDisabled(), true);
    await send(page, 'b'); assert.equal((await state(page)).scans.length, 1); assert.deepEqual((await state(page)).redeems, []);
    await page.getByRole('checkbox', { name: '割引前の税込500円以上のお買い上げを確認しました', exact: true }).click();
    await confirm.focus(); await send(page, 'b');
    assert.deepEqual((await state(page)).redeems, [], 'The scanner Enter must not activate the enabled Redeem button');
    await confirm.click(); await page.getByText('会員登録100円引きチケットを使用済みにしました。', { exact: true }).waitFor();
    assert.deepEqual((await state(page)).redeems, [{ couponId: 'signup-hid-a', confirmed: true }]);
    await focused(page); await send(page, 'b'); await page.getByText('会員番号 HID000002', { exact: true }).waitFor(); await page.close();
  });
  await check('background and unmount discard incomplete packets without submitting a scan', async () => {
    const page = await pageFor(); await page.keyboard.type('tamaya-member:v2.partial');
    await page.evaluate(() => window.hidEnvironment.hidden(true)); await send(page, 'b'); assert.equal((await state(page)).scans.length, 0);
    await page.evaluate(() => window.hidEnvironment.hidden(false));
    const resume = page.getByRole('button', { name: '読み取りを再開', exact: true }); if (await resume.count()) await resume.click();
    await focused(page); await page.keyboard.press('Enter'); assert.equal((await state(page)).scans.length, 0);
    await send(page, 'b'); await page.getByText('会員番号 HID000002', { exact: true }).waitFor();
    await page.evaluate(() => window.staffHidFixture.unmount()); await send(page); assert.equal((await state(page)).scans.length, 1); await page.close();
  });
  await check('network errors clear the previous member and permission loss disables further reads', async () => {
    const page = await pageFor(); await send(page); await page.getByText('会員番号 HID000001', { exact: true }).waitFor(); await focused(page);
    await page.evaluate(() => window.staffHidFixture.fail('network')); await send(page, 'b');
    await page.getByText('確認用の通信失敗', { exact: true }).waitFor();
    assert.equal(await page.getByText('会員番号 HID000001', { exact: true }).count(), 0); await focused(page);
    await page.evaluate(() => window.staffHidFixture.fail('forbidden')); await send(page, 'temporaryA');
    await page.getByRole('heading', { name: '権限を確認してください', exact: true }).waitFor();
    const before = (await state(page)).scans.length; await send(page); assert.equal((await state(page)).scans.length, before); await page.close();
  });
  await check('native TextInput submission accepts consecutive packets with the same duplicate protection', async () => {
    const page = await pageFor(true); await send(page); await page.getByText('会員番号 HID000001', { exact: true }).waitFor(); await focused(page);
    await send(page); assert.equal((await state(page)).scans.length, 1);
    await send(page, 'b'); await page.getByText('会員番号 HID000002', { exact: true }).waitFor(); await focused(page);
    assert.equal((await state(page)).scans.length, 2); assert.deepEqual((await state(page)).redeems, []); await page.close();
  });
  assert.deepEqual(errors, []); assert.deepEqual(external, []);
  console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'actual staff UI with synthetic HID key events and invented transport; physical iPhone scanner verification remains required' }));
} catch (error) { console.error(`Staff HID scenario: ${scenario}`); throw error; }
finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
