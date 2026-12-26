/** Browser permission/lifecycle and actual local QR decoding; no real camera or API. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';
import QRCode from 'qrcode';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const raw = 'tamaya-member:v2.Y2FtZXJhLWZpeHR1cmU.bG9jYWwtc2Nhbi1vbmx5';
function fixtureQr(value) {
  const { modules } = QRCode.create(value, { errorCorrectionLevel: 'M' });
  return { size: modules.size, data: Array.from(modules.data) };
}
const memberQr = fixtureQr(raw);
const unrelatedQr = fixtureQr('https://example.invalid/not-a-member');
const result = await build({ configFile: false, root, logLevel: 'error',
  resolve: { extensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.jsx', '.json'], alias: [
    { find: /^react-native$/, replacement: 'react-native-web' },
    { find: /^expo-camera$/, replacement: path.join(root, 'tests/fixtures/native-qr-camera.tsx') },
    { find: /^expo-crypto$/, replacement: path.join(root, 'tests/fixtures/menu-layout-crypto-web.ts') },
    { find: /^react-native-svg$/, replacement: path.join(root, 'node_modules/react-native-svg/lib/module/elements.web.js') },
    { find: /^.*\/NativeSvgSoundModule(?:\.js)?$/, replacement: path.join(root, 'tests/fixtures/svg-sound-web.ts') },
    { find: /^@react-native\/assets-registry\/registry$/, replacement: path.join(root, 'node_modules/react-native-web/dist/modules/AssetRegistry/index.js') },
  ] }, define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
  build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/web-camera-ui-entry.tsx'), name: 'WebCameraFixture', formats: ['iife'] } },
});
const output = Array.isArray(result) ? result.flatMap(entry => entry.output ?? []) : result.output ?? [];
const bundle = output.find(entry => entry.type === 'chunk' && entry.isEntry)?.code; assert(bundle);
const server = http.createServer((request, response) => {
  response.setHeader('cache-control', 'no-store');
  if (request.url === '/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(bundle); }
  else { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Web camera fixture</title><body style="margin:0"><div id="root"></div><script src="/fixture.js"></script></body></html>'); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const address = server.address(); assert(address && typeof address === 'object');
const base = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const errors = [], external = [];
let count = 0, current = '';
const state = page => page.evaluate(() => ({ ...window.cameraFixture.state(), media: window.cameraMedia.state() }));
async function check(name, work) { current = name; await work(); count++; console.log(`PASS ${name}`); }
async function pageFor(mode = 'normal', suffix = '') {
  const page = await browser.newPage({ viewport: { width: 320, height: 900 } }); page.setDefaultTimeout(10_000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (!request.url().startsWith(base)) external.push(new URL(request.url()).origin); });
  await page.addInitScript(({ mode, modules }) => {
    const state = { requests: [], tracks: 0, stopped: 0, hidden: mode === 'hidden', valid: false, frames: 0, releases: [] };
    const create = () => {
      state.tracks++;
      const track = Object.assign(new EventTarget(), { readyState: 'live', stop() { if (this.readyState !== 'ended') { this.readyState = 'ended'; state.stopped++; } } });
      return { getTracks: () => [track], getVideoTracks: () => [track] };
    };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: mode === 'unsupported' ? undefined : {
      getUserMedia: options => {
        state.requests.push(options);
        if (mode === 'denied') return Promise.reject(new DOMException('Fixture permission rejected', 'NotAllowedError'));
        if (mode === 'held') return new Promise(resolve => state.releases.push(() => resolve(create())));
        return Promise.resolve(create());
      },
    } });
    if (mode === 'insecure') Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state.hidden ? 'hidden' : 'visible' });
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', { configurable: true, get() { return this.fixtureStream ?? null; }, set(value) { this.fixtureStream = value; } });
    HTMLMediaElement.prototype.play = async function () {};
    Object.defineProperty(HTMLVideoElement.prototype, 'readyState', { configurable: true, get() { return this.fixtureStream ? 4 : 0; } });
    for (const name of ['videoWidth', 'videoHeight']) Object.defineProperty(HTMLVideoElement.prototype, name, { configurable: true, get() { return this.fixtureStream ? 328 : 0; } });
    const original = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
      if (!(source instanceof HTMLVideoElement)) return original.call(this, source, ...args);
      state.frames++;
      this.fillStyle = '#fff'; this.fillRect(0, 0, this.canvas.width, this.canvas.height);
      if (state.valid) {
        const step = Math.floor(this.canvas.width / (modules.size + 8)); this.fillStyle = '#000';
        for (let y = 0; y < modules.size; y++) for (let x = 0; x < modules.size; x++) {
          if (modules.data[y * modules.size + x]) this.fillRect((x + 4) * step, (y + 4) * step, step, step);
        }
      }
    };
    window.cameraMedia = {
      state: () => ({ ...state, releases: state.releases.length }),
      frame: (valid = true) => { state.valid = valid; }, release: () => state.releases.shift()?.(),
      hidden: value => { state.hidden = value; document.dispatchEvent(new Event('visibilitychange')); },
    };
  }, { mode, modules: mode === 'unrelated' ? unrelatedQr : memberQr });
  await page.goto(base + '/' + suffix);
  return page;
}
const start = page => page.getByRole('button', { name: 'カメラの使用を許可', exact: true }).click();
try {
  await check('camera permission is explicit, requests no microphone, decodes actual pixels once and stops before handing off', async () => {
    const page = await pageFor(); assert.equal((await state(page)).media.requests.length, 0); await start(page);
    await page.waitForFunction(() => window.cameraMedia.state().frames > 0);
    const options = (await state(page)).media.requests[0]; assert.equal(options.audio, false); assert.equal(options.video.facingMode.ideal, 'environment');
    await page.evaluate(() => window.cameraMedia.frame());
    await page.waitForFunction(() => window.cameraFixture.state().standalone.length === 1);
    const captured = await state(page); assert.deepEqual(captured.standalone, [raw]); assert.equal(captured.media.stopped, 1);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal((await state(page)).standalone.length, 1);
    const captures = path.join(root, 'test-results/web-camera-ui'); await fs.mkdir(captures, { recursive: true });
    await page.screenshot({ path: path.join(captures, 'scanner-320.png') }); await page.close();
  });
  await check('a denied camera preserves a readable manual-search fallback and makes no scan', async () => {
    const page = await pageFor('denied'); await start(page);
    await page.getByRole('alert').getByText(/カメラの使用が許可されていません/).waitFor();
    assert.equal((await state(page)).standalone.length, 0); await page.getByRole('button', { name: '読み取りを閉じる', exact: true }).click();
    assert.equal((await state(page)).closeCount, 1); await page.close();
  });
  await check('unsupported and insecure browsers do not offer or request camera access', async () => {
    for (const mode of ['unsupported', 'insecure']) {
      const page = await pageFor(mode); await page.getByRole('alert').waitFor();
      assert.equal(await page.getByRole('button', { name: 'カメラの使用を許可', exact: true }).count(), 0);
      assert.equal((await state(page)).media.requests.length, 0); await page.close();
    }
  });
  await check('closing during a permission prompt discards and stops its late stream', async () => {
    const page = await pageFor('held'); await start(page); await page.waitForFunction(() => window.cameraMedia.state().releases === 1);
    await page.getByRole('button', { name: '読み取りを閉じる', exact: true }).click();
    await page.evaluate(() => window.cameraMedia.release()); await page.waitForFunction(() => window.cameraMedia.state().stopped === 1);
    assert.equal((await state(page)).standalone.length, 0); assert.equal(await page.locator('video').count(), 0); await page.close();
  });
  await check('backgrounding stops the camera and returning requires an explicit restart', async () => {
    const page = await pageFor(); await start(page); await page.waitForFunction(() => window.cameraMedia.state().frames > 0);
    await page.evaluate(() => window.cameraMedia.hidden(true)); await page.waitForFunction(() => window.cameraMedia.state().stopped === 1);
    await page.evaluate(() => window.cameraMedia.hidden(false));
    assert.equal((await state(page)).media.requests.length, 1); await page.getByRole('button', { name: 'カメラを再開', exact: true }).click();
    await page.waitForFunction(() => window.cameraMedia.state().requests.length === 2); await page.evaluate(() => window.cameraMedia.frame());
    await page.waitForFunction(() => window.cameraFixture.state().standalone.length === 1); assert.equal((await state(page)).media.stopped, 2); await page.close();
  });
  await check('unmounting an active scanner stops all tracks without scanning', async () => {
    const page = await pageFor(); await start(page); await page.waitForFunction(() => window.cameraMedia.state().frames > 0);
    await page.evaluate(() => window.cameraFixture.unmount()); await page.waitForFunction(() => window.cameraMedia.state().stopped === 1);
    assert.equal((await state(page)).standalone.length, 0); await page.close();
  });
  await check('a hidden screen or an accessibility modal cannot continue scanning in the background', async () => {
    for (const visibility of ['css', 'modal']) {
      const page = await pageFor(); await start(page); await page.waitForFunction(() => window.cameraMedia.state().frames > 0);
      await page.evaluate(visibility => {
        if (visibility === 'css') document.getElementById('root').style.display = 'none';
        else document.getElementById('root').setAttribute('aria-hidden', 'true');
        window.cameraMedia.frame();
      }, visibility);
      await page.waitForFunction(() => window.cameraMedia.state().stopped === 1);
      assert.equal((await state(page)).standalone.length, 0); await page.close();
    }
  });
  await check('automatic entry requests the camera once in Strict Mode, never while hidden, and does not keep asking after denial', async () => {
    const visible = await pageFor('normal', '?auto&strict');
    await visible.waitForFunction(() => window.cameraMedia.state().frames > 0);
    assert.equal((await state(visible)).media.requests.length, 1);
    await visible.getByRole('button', { name: '読み取りを閉じる', exact: true }).click();
    assert.equal((await state(visible)).media.stopped, 1); await visible.close();
    const hidden = await pageFor('hidden', '?auto');
    await hidden.getByRole('button', { name: 'カメラを再開', exact: true }).waitFor();
    assert.equal((await state(hidden)).media.requests.length, 0); await hidden.close();
    const denied = await pageFor('denied', '?auto&strict');
    await denied.getByRole('alert').getByText(/カメラの使用が許可されていません/).waitFor();
    assert.equal((await state(denied)).media.requests.length, 1); await denied.close();
  });
  await check('native first-use resumes from the permission sheet without a second prompt or stale camera callback', async () => {
    const page = await pageFor('normal', '?native=prompt&auto');
    const preview = page.getByTestId('native-camera');
    await page.waitForFunction(() => window.nativeCamera.info().pending);
    await page.evaluate(() => { window.cameraMedia.hidden(true); window.cameraMedia.hidden(false); window.nativeCamera.release(); });
    await preview.waitFor();
    const first = await page.evaluate(() => window.nativeCamera.info());
    assert.equal(first.prompts, 1);
    assert.deepEqual(first.previews, [{ facing: 'back', mode: 'picture', mute: true, types: ['qr'] }]);
    await page.evaluate(() => window.cameraMedia.hidden(true));
    await preview.waitFor({ state: 'detached' });
    await page.evaluate(() => { window.nativeCamera.scan(0, 'stale'); window.cameraMedia.hidden(false); });
    await preview.waitFor();
    await page.evaluate(data => {
      window.nativeCamera.scan(0, 'stale');
      window.nativeCamera.scan(1, 'above-preview', -132);
      window.nativeCamera.scan(1, 'below-preview', 330);
      window.nativeCamera.scan(1, data);
      window.nativeCamera.scan(1, data);
    }, raw);
    assert.deepEqual((await state(page)).standalone, [raw]);
    assert.equal(await page.evaluate(() => window.nativeCamera.info().prompts), 1); await page.close();
  });
  await check('native denial, closing during permission and preview errors retain a safe exit', async () => {
    const denied = await pageFor('normal', '?native=denied&auto');
    await denied.getByText(/端末の「設定」/).waitFor();
    assert.equal(await denied.evaluate(() => window.nativeCamera.info().prompts), 0);
    assert.equal(await denied.getByTestId('native-camera').count(), 0); await denied.close();
    const held = await pageFor('normal', '?native=prompt&auto');
    await held.waitForFunction(() => window.nativeCamera.info().pending);
    await held.getByRole('button', { name: '読み取りを閉じる', exact: true }).click();
    await held.evaluate(() => window.nativeCamera.release());
    await held.waitForFunction(() => !window.nativeCamera.info().pending);
    assert.equal(await held.evaluate(() => window.nativeCamera.info().previews.length), 0); await held.close();
    const page = await pageFor('normal', '?native=granted&auto');
    await page.getByTestId('native-camera').waitFor();
    await page.evaluate(() => window.nativeCamera.fail(0));
    await page.getByRole('button', { name: 'カメラを再開', exact: true }).click();
    await page.getByTestId('native-camera').waitFor();
    await page.getByRole('button', { name: '読み取りを閉じる', exact: true }).click();
    await page.evaluate(() => { window.nativeCamera.scan(0, 'stale'); window.nativeCamera.scan(1, 'closed'); });
    assert.deepEqual((await state(page)).standalone, []); await page.close();
  });
  await check('staff entry opens the scanner in view and returning to contents stops camera and discards late grants', async () => {
    const page = await pageFor('normal', '?staff');
    await page.waitForFunction(() => window.cameraMedia.state().frames > 0);
    const box = await page.locator('video').boundingBox();
    assert(box && box.y >= 0 && box.y + box.height <= 640, `camera should fit in a compact phone screen: ${JSON.stringify(box)}`);
    const captures = path.join(root, 'test-results/web-camera-ui'); await fs.mkdir(captures, { recursive: true });
    await page.screenshot({ path: path.join(captures, 'staff-320.png') });
    await page.getByRole('button', { name: '目次へ戻る', exact: true }).click();
    await page.getByRole('button', { name: '会員証・スタンプ', exact: true }).waitFor();
    assert.equal((await state(page)).media.stopped, 1);
    assert.deepEqual((await state(page)).scans, []); await page.close();
    const held = await pageFor('held', '?staff');
    await held.waitForFunction(() => window.cameraMedia.state().releases === 1);
    await held.getByTestId('fixture-camera-back').click();
    await held.getByRole('button', { name: '会員証・スタンプ', exact: true }).waitFor();
    await held.evaluate(() => window.cameraMedia.release());
    await held.waitForFunction(() => window.cameraMedia.state().stopped === 1);
    assert.deepEqual((await state(held)).scans, []); await held.close();
  });
  await check('disabled stamp operations prevent entry and stop a scanner already running', async () => {
    const disabled = await pageFor('normal', '?staff&disabled');
    const scan = { name: '会員QRコードを読み取る', exact: true };
    assert.equal(await disabled.getByRole('button', scan).isDisabled(), true);
    assert.equal((await state(disabled)).media.requests.length, 0); await disabled.close();
    const page = await pageFor('normal', '?staff');
    await page.waitForFunction(() => window.cameraMedia.state().frames > 0);
    await page.evaluate(() => window.cameraFixture.disableRewards());
    await page.waitForFunction(() => window.cameraMedia.state().stopped === 1);
    assert.equal(await page.getByRole('button', scan).isDisabled(), true);
    assert.deepEqual((await state(page)).scans, []); await page.close();
  });
  await check('staff can search immediately when permission denied', async () => {
    const page = await pageFor('denied', '?staff');
    await page.getByRole('alert').getByText(/カメラの使用が許可されていません/).waitFor();
    await page.getByRole('button', { name: '番号で検索', exact: true }).click();
    await page.getByRole('textbox', { name: '会員番号またはニックネーム', exact: true }).fill('000001');
    await page.getByRole('button', { name: '会員を検索する', exact: true }).click();
    assert.deepEqual((await state(page)).reads, ['000001']); assert.equal((await state(page)).media.requests.length, 1);
    assert.equal((await state(page)).scans.length, 0); await page.close();
  });
  await check('unrelated QR codes remain local and never reach the staff scan API', async () => {
    const page = await pageFor('unrelated', '?staff');
    await page.evaluate(() => window.cameraMedia.frame());
    await page.getByRole('alert').getByText(/会員証以外のQRコードです/).waitFor();
    const after = await state(page);
    assert.deepEqual(after.scans, []); assert.deepEqual(after.reads, []);
    assert.equal(after.media.stopped, 1);
    assert.equal(await page.getByRole('button', { name: '会員QRコードを読み取る', exact: true }).isEnabled(), true);
    await page.close();
  });
  await check('staff manual lookup closes the camera, QR preserves stamp locks and next member reopens with one tap', async () => {
    const page = await pageFor('normal', '?staff');
    await page.waitForFunction(() => window.cameraMedia.state().frames > 0);
    await page.getByRole('button', { name: '番号で検索', exact: true }).click();
    await page.waitForFunction(() => window.cameraMedia.state().stopped === 1);
    await page.getByRole('textbox', { name: '会員番号またはニックネーム', exact: true }).fill('000001');
    await page.getByRole('button', { name: '会員を検索する', exact: true }).click();
    assert.deepEqual((await state(page)).reads, ['000001']); assert.equal((await state(page)).scans.length, 0);
    await page.getByRole('button', { name: '会員QRコードを読み取る', exact: true }).click();
    await page.evaluate(() => { window.cameraFixture.hold(); window.cameraMedia.frame(); });
    await page.waitForFunction(() => window.cameraFixture.state().pending);
    const pending = await state(page); assert.deepEqual(pending.scans, [raw]); assert.equal(pending.media.stopped, 2);
    assert.equal(await page.getByTestId('fixture-camera-back').isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: '会員QRコードを読み取る', exact: true }).isDisabled(), true);
    await page.evaluate(() => { window.cameraMedia.frame(false); window.cameraFixture.release(); });
    await page.getByText('1スタンプを付与しました。', { exact: true }).waitFor();
    await page.getByRole('button', { name: '次の会員QRを読み取る', exact: true }).click();
    await page.waitForFunction(() => window.cameraMedia.state().requests.length === 3);
    assert.equal((await state(page)).scans.length, 1); await page.close();
  });
  assert.deepEqual(errors, []); assert.deepEqual(external, []); console.log(`Web camera checks passed: ${count}`);
} catch (error) { console.error(`Web camera scenario: ${current}`); throw error; }
finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
