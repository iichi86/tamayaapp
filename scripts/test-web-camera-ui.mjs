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
const code = QRCode.create(raw, { errorCorrectionLevel: 'M' });
const modules = { size: code.modules.size, data: Array.from(code.modules.data) };
const result = await build({ configFile: false, root, logLevel: 'error',
  resolve: { extensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.jsx', '.json'], alias: [
    { find: /^react-native$/, replacement: 'react-native-web' },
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
    const state = { requests: [], tracks: 0, stopped: 0, hidden: false, valid: false, frames: 0, releases: [] };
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
      frame: () => { state.valid = true; }, release: () => state.releases.shift()?.(),
      hidden: value => { state.hidden = value; document.dispatchEvent(new Event('visibilitychange')); },
    };
  }, { mode, modules });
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
  await check('the real staff screen closes camera for manual lookup and sends one decoded QR through existing stamp locks', async () => {
    const page = await pageFor('normal', '?staff'); await page.getByRole('button', { name: '会員証・スタンプ', exact: true }).click();
    await page.getByRole('button', { name: '会員QRコードを読み取る', exact: true }).click(); await start(page);
    await page.waitForFunction(() => window.cameraMedia.state().frames > 0);
    await page.getByRole('textbox', { name: '会員番号またはニックネーム', exact: true }).fill('000001');
    await page.getByRole('button', { name: '会員を検索する', exact: true }).click();
    await page.waitForFunction(() => window.cameraMedia.state().stopped === 1);
    assert.deepEqual((await state(page)).reads, ['000001']); assert.equal((await state(page)).scans.length, 0);
    await page.getByRole('button', { name: '会員QRコードを読み取る', exact: true }).click(); await start(page);
    await page.evaluate(() => { window.cameraFixture.hold(); window.cameraMedia.frame(); });
    await page.waitForFunction(() => window.cameraFixture.state().pending);
    const pending = await state(page); assert.deepEqual(pending.scans, [raw]); assert.equal(pending.media.stopped, 2);
    assert.equal(await page.getByTestId('fixture-camera-back').isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: '会員QRコードを読み取る', exact: true }).isDisabled(), true);
    await page.evaluate(() => window.cameraFixture.release()); await page.getByText('1スタンプを付与しました。', { exact: true }).waitFor();
    assert.equal((await state(page)).scans.length, 1); await page.close();
  });
  assert.deepEqual(errors, []); assert.deepEqual(external, []); console.log(`Web camera checks passed: ${count}`);
} catch (error) { console.error(`Web camera scenario: ${current}`); throw error; }
finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
