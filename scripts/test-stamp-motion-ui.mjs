/** Offline real-component animation/identity checks. No DB or live accounts. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Metro turns require(PNG) into a native ImageSource. This isolated Vite build
// must do the equivalent with the real bytes instead of passing an ES module
// object to react-native-web's Image component (which silently draws no image).
let artworkAssets = 0;
const result = await build({
  configFile: false, root, logLevel: 'error',
  plugins: [{ name: 'fixture-native-stamp-artwork', enforce: 'pre', async transform(code, id) {
    if (id.split('?')[0] !== path.join(root, 'src/production/StampCollection.tsx')) return;
    for (const [expression, relative] of code.matchAll(/require\('(\.\.\/\.\.\/assets\/stamps\/[^']+\.png)'\)/g)) {
      const bytes = await fs.readFile(path.resolve(path.dirname(id), relative));
      assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `not PNG artwork: ${relative}`);
      const uri = `data:image/png;base64,${bytes.toString('base64')}`;
      code = code.replace(expression, `({ uri: ${JSON.stringify(uri)} })`); artworkAssets++;
    }
    return { code, map: null };
  } }],
  resolve: { alias: [{ find: /^react-native$/, replacement: 'react-native-web' }] },
  define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
  build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/stamp-motion-ui-entry.tsx'), name: 'StampMotionFixture', formats: ['iife'] } },
});
const chunks = Array.isArray(result) ? result.flatMap(entry => entry.output ?? []) : result.output ?? [];
const bundle = chunks.find(entry => entry.type === 'chunk' && entry.isEntry)?.code;
assert(bundle);
assert.equal(artworkAssets, 5, 'all five real stamp artwork files must be included');
const server = http.createServer((request, response) => {
  response.setHeader('cache-control', 'no-store');
  if (request.url === '/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(bundle); }
  else if (new URL(request.url, 'http://fixture.local').pathname === '/') { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Local stamp animation checks</title><body style="margin:0;background:white"><div id="root"></div><script src="/fixture.js"></script></body></html>'); }
  else { response.writeHead(404); response.end('Not found'); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const address = server.address(); assert(address && typeof address === 'object');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
let count = 0;
const errors = [];
async function pageFor(query = '', { width = 390, reducedMotion = 'no-preference' } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 950 }, reducedMotion });
  page.setDefaultTimeout(8_000); page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${address.port}/${query}`);
  await page.getByTestId('stamp-fixture-ready').waitFor();
  await loadedImages(page, 5);
  assert.equal(await page.evaluate(() => new Set(Array.from(document.images, image => image.currentSrc)).size), 5, 'each slot must load its different illustration');
  return page;
}
const state = page => page.evaluate(() => window.stampFixture.state());
const banner = page => page.getByTestId('stamp-celebration');
const stamp = page => page.getByTestId('stamp-celebration-stamp');
const ticket = page => page.getByTestId('stamp-earned-ticket');
async function check(name, action) { await action(); count++; console.log(`PASS ${name}`); }
async function absent(page) { await page.waitForFunction(() => !document.querySelector('[data-testid="stamp-celebration"]')); }
async function loadedImages(page, expected) {
  await page.waitForFunction(expected => document.images.length === expected && Array.from(document.images).every(image => image.complete && image.naturalWidth > 0), expected);
}
try {
  await check('existing historical stamps never celebrate at initial mount or repeated responses', async () => {
    const page = await pageFor('?four'); assert.equal(await banner(page).count(), 0);
    await page.evaluate(() => window.stampFixture.repeat());
    assert.equal((await state(page)).lastEvent, null); assert.equal(await banner(page).count(), 0); await page.close();
  });
  await check('a genuinely new stamp pops without hiding QR or changing authoritative balance', async () => {
    const page = await pageFor(); await page.evaluate(() => window.stampFixture.award());
    await stamp(page).waitFor(); assert.equal(await page.getByText('来店スタンプが増えました', { exact: true }).count(), 1);
    await page.getByText('実際の残高 1個', { exact: true }).waitFor();
    await loadedImages(page, 6);
    assert.equal(await page.getByText('会員QRの表示領域', { exact: true }).isVisible(), true);
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal((await state(page)).lastEvent, 'stamp:stamp-1'); await page.close();
  });
  await check('fifth stamp shows actual fifth artwork then animates earned ticket, preserving zero balance', async () => {
    const page = await pageFor('?four'); await page.evaluate(() => window.stampFixture.award());
    await stamp(page).waitFor(); await page.getByRole('img', { name: '5個目のスタンプ：いちご大福', exact: true }).waitFor();
    await loadedImages(page, 6);
    await page.getByText('実際の残高 0個', { exact: true }).waitFor();
    const reveal = await page.evaluate(() => new Promise(resolve => {
      const observer = new MutationObserver(() => {
        const element = document.querySelector('[data-testid="stamp-earned-ticket"]');
        if (element) { observer.disconnect(); resolve({ opacity: getComputedStyle(element).opacity, transform: getComputedStyle(element).transform }); }
      });
      observer.observe(document.body, { subtree: true, childList: true });
    }));
    assert(Number(reveal.opacity) < 1, 'ticket must fade in, not appear as a static extra block');
    assert.notEqual(reveal.transform, 'none');
    await page.getByText('特典チケットが届きました', { exact: true }).waitFor();
    await page.waitForFunction(() => { const el = document.querySelector('[data-testid="stamp-earned-ticket"]'); return el && Number(getComputedStyle(el).opacity) === 1; });
    await page.getByRole('button', { name: '特典チケットを見る', exact: true }).click();
    await absent(page); assert.equal((await state(page)).rewardOpened, 1); await page.close();
  });
  await check('reduced motion presents reward and fifth artwork immediately with no transforms or fade', async () => {
    const page = await pageFor('?four', { reducedMotion: 'reduce' }); await page.evaluate(() => window.stampFixture.award());
    await ticket(page).waitFor();
    assert.equal(await stamp(page).count(), 0);
    await page.getByRole('img', { name: '5個目のスタンプ：いちご大福', exact: true }).waitFor();
    const style = await ticket(page).evaluate(element => ({ opacity: getComputedStyle(element).opacity, transform: getComputedStyle(element).transform }));
    assert.equal(style.opacity, '1'); assert.equal(style.transform, 'matrix(1, 0, 0, 1, 0, 0)'); await page.close();
  });
  await check('a duplicate poll never restarts a dismissed award', async () => {
    const page = await pageFor(); await page.evaluate(() => window.stampFixture.award()); await banner(page).waitFor();
    await page.getByRole('button', { name: 'スタンプ獲得のお知らせを閉じる', exact: true }).click(); await absent(page);
    await page.evaluate(() => window.stampFixture.repeat()); assert.equal((await state(page)).lastEvent, null);
    assert.equal(await banner(page).count(), 0); await page.close();
  });
  await check('birthday issuance and a balance-only update never claim a stamp or reward animation', async () => {
    const page = await pageFor(); await page.evaluate(() => window.stampFixture.birthday());
    assert.equal((await state(page)).lastEvent, null);
    await page.evaluate(() => window.stampFixture.balanceOnly()); assert.equal((await state(page)).lastEvent, null);
    assert.equal(await banner(page).count(), 0); await page.close();
  });
  await check('redeeming an earned reward immediately removes its existing banner', async () => {
    const page = await pageFor('?four', { reducedMotion: 'reduce' }); await page.evaluate(() => window.stampFixture.award()); await ticket(page).waitFor();
    await page.evaluate(() => window.stampFixture.redeem()); await absent(page); assert.equal((await state(page)).lastEvent, null); await page.close();
  });
  await check('switching account and logout hide the previous private celebration immediately', async () => {
    const page = await pageFor(); await page.evaluate(() => window.stampFixture.award()); await banner(page).waitFor();
    await page.evaluate(() => window.stampFixture.switchAccount()); await absent(page); assert.equal((await state(page)).lastEvent, null);
    await page.evaluate(() => window.stampFixture.award()); await banner(page).waitFor();
    await page.evaluate(() => window.stampFixture.logout()); await absent(page); await page.close();
  });
  await check('hidden views discard catch-up events and baseline next fresh snapshot before new awards', async () => {
    const page = await pageFor(); await page.evaluate(() => window.stampFixture.pause());
    await page.evaluate(() => window.stampFixture.award()); await absent(page);
    await page.evaluate(() => window.stampFixture.resume()); await absent(page);
    await page.evaluate(() => window.stampFixture.repeat()); await absent(page);
    await page.evaluate(() => window.stampFixture.award()); await banner(page).waitFor();
    await page.getByText('実際の残高 2個', { exact: true }).waitFor(); await page.close();
  });
  await check('background cancels stamp-to-ticket transition and does not replay on foreground', async () => {
    const page = await pageFor('?four'); await page.evaluate(() => window.stampFixture.award()); await stamp(page).waitFor();
    await page.evaluate(() => window.stampFixture.background()); await absent(page);
    await page.evaluate(() => window.stampFixture.foreground()); await absent(page);
    await page.evaluate(() => window.stampFixture.repeat()); await absent(page);
    await page.waitForTimeout(1250); assert.equal(await ticket(page).count(), 0); await page.close();
  });
  await check('changing reduced-motion preference during a reward switches to the still ticket', async () => {
    const page = await pageFor('?four'); await page.evaluate(() => window.stampFixture.award()); await stamp(page).waitFor();
    await page.emulateMedia({ reducedMotion: 'reduce' }); await ticket(page).waitFor();
    assert.equal(await stamp(page).count(), 0);
    assert.equal(await ticket(page).evaluate(element => getComputedStyle(element).opacity), '1'); await page.close();
  });
  await check('320px inline reward fits and keeps readable, reachable action targets', async () => {
    const page = await pageFor('?four', { width: 320, reducedMotion: 'reduce' }); await page.evaluate(() => window.stampFixture.award()); await ticket(page).waitFor();
    await loadedImages(page, 6);
    console.log(JSON.stringify({ realArtworkImages: await page.evaluate(() => Array.from(document.images, image => ({ loaded: image.complete && image.naturalWidth > 0, width: image.naturalWidth, height: image.naturalHeight }))) }));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    for (const button of ['特典チケットを見る', 'スタンプ獲得のお知らせを閉じる']) {
      const bounds = await page.getByRole('button', { name: button, exact: true }).boundingBox(); assert(bounds);
      assert(bounds.x >= 0 && bounds.x + bounds.width <= 320 && bounds.width >= 44 && bounds.height >= 44);
    }
    const output = path.join(root, 'test-results/stamp-motion-ui'); await fs.mkdir(output, { recursive: true });
    await page.screenshot({ path: path.join(output, 'fifth-stamp-ticket-320.png'), fullPage: true }); await page.close();
  });
  await check('unmount removes pending phase timers and event listeners without errors', async () => {
    const page = await pageFor('?four'); await page.evaluate(() => window.stampFixture.award()); await stamp(page).waitFor();
    await page.evaluate(() => window.stampFixture.unmount()); await page.getByTestId('unmounted').waitFor();
    await page.evaluate(() => { window.stampFixture.background(); window.stampFixture.foreground(); });
    await page.waitForTimeout(1250); assert.equal(await banner(page).count(), 0); await page.close();
  });
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'isolated real components with in-memory snapshots; no live accounts or services' }));
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
