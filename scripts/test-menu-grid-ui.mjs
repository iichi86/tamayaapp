/** Real menu cards with synthetic products; no accounts or external writes. */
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
async function check(name, action) { scenario = name; await action(); count++; console.log(`PASS ${name}`); }
async function open(staff = false, width = 320) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.goto(base + (staff ? '/?staff' : '/')); await page.getByText('メニュー表示の確認用画面', { exact: true }).waitFor();
  return page;
}
async function geometry(page) {
  return page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    rows: [...document.querySelectorAll('[data-testid^="menu-row-"]')].map(row => ({ id: row.dataset.testid, cells: [...row.children].map(cell => {
      const box = cell.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height, overflow: cell.scrollWidth - cell.clientWidth };
    }) })),
  }));
}
function checkGeometry(value) {
  assert(value.overflow <= 1, 'the product list does not overflow horizontally');
  for (const row of value.rows) {
    const expected = row.id.startsWith('menu-row-three-') ? 3 : row.id.startsWith('menu-row-one-') ? 1 : 2;
    assert.equal(row.cells.length, expected, `${row.id} uses its category column count`);
    assert(Math.max(...row.cells.map(cell => cell.width)) - Math.min(...row.cells.map(cell => cell.width)) < 1, 'partial rows keep equal-width slots');
    for (const cell of row.cells) {
      assert(cell.height >= 48 && cell.width >= 48, 'product cards keep useful tap areas');
      assert(Math.abs(cell.y - row.cells[0].y) < 1, 'no cell wraps into an extra row');
      assert(cell.overflow <= 1, 'full product names and prices stay within the card');
    }
  }
}
try {
  const result = await build({ configFile: false, root, logLevel: 'error', resolve: { extensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.jsx', '.json'], alias: [{ find: /^react-native$/, replacement: 'react-native-web' }] },
    define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
    build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/menu-grid-ui-entry.tsx'), name: 'MenuGridFixture', formats: ['iife'] } } });
  const outputs = Array.isArray(result) ? result.flatMap(item => item.output ?? []) : result.output ?? [];
  const bundle = outputs.find(item => item.type === 'chunk' && item.isEntry)?.code; assert(bundle);
  server = http.createServer((request, response) => { response.setHeader('cache-control', 'no-store');
    if (request.url === '/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(bundle); }
    else { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;background:#fff7f8"><div id="root"></div><script src="/fixture.js"></script></body></html>'); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  await check('customer and staff category column counts stay aligned on small and large screens', async () => {
    for (const staff of [false, true]) {
      const page = await open(staff);
      assert.equal(await page.getByTestId('menu-offer-draft').count(), staff ? 1 : 0);
      for (const width of [280, 320, 375, 430]) { await page.setViewportSize({ width, height: 900 }); checkGeometry(await geometry(page)); }
      await page.setViewportSize({ width: 320, height: 900 });
      const grid = page.getByTestId(staff ? 'staff-menu-product-grid' : 'customer-menu-product-grid');
      await grid.evaluate(element => { element.style.maxWidth = '232px'; }); checkGeometry(await geometry(page));
      await grid.evaluate(element => { element.style.maxWidth = ''; });
      const out = path.join(root, 'test-results/menu-grid-ui'); await fs.mkdir(out, { recursive: true });
      await page.screenshot({ path: path.join(out, `${staff ? 'staff' : 'customer'}-grid-320.png`), fullPage: true });
      await page.addStyleTag({ content: '[data-testid^="menu-offer-"] [dir="auto"] { font-size: 150% !important; line-height: 1.5 !important; }' });
      checkGeometry(await geometry(page));
      await page.screenshot({ path: path.join(out, `${staff ? 'staff' : 'customer'}-grid-320-large-text.png`), fullPage: true });
      await page.close();
    }
  });
  await check('category filters preserve product selection and disabled cards cannot run actions', async () => {
    for (const staff of [false, true]) {
      const page = await open(staff); await page.getByRole('button', { name: '分類：焼菓子', exact: true }).click();
      assert.equal(await page.getByTestId('menu-offer-a').count(), 0);
      assert.equal(await page.getByTestId('menu-offer-e').count(), 1);
      await page.getByTestId('menu-offer-e').click(); assert.equal(await page.evaluate(() => window.menuGridFixture.selected()), 'e');
      await page.evaluate(() => window.menuGridFixture.setDisabled(true));
      await page.waitForFunction(() => document.querySelector('[data-testid="menu-offer-f"]')?.getAttribute('aria-disabled') === 'true');
      await page.getByTestId('menu-offer-f').evaluate(element => element.click());
      assert.equal(await page.evaluate(() => window.menuGridFixture.selected()), 'e');
      await page.evaluate(() => window.menuGridFixture.setDisabled(false));
      await page.getByRole('button', { name: '分類：すべて', exact: true }).click(); assert.equal(await page.getByTestId('menu-offer-a').count(), 1);
      if (staff) {
        const publish = page.getByRole('button', { name: '非公開の確認用商品を公開する', exact: true });
        assert.equal(await publish.evaluate(element => Boolean(element.parentElement?.closest('[role="button"]'))), false, 'publish and edit remain separate sibling actions');
        await publish.click(); assert.deepEqual(await page.evaluate(() => window.menuGridFixture.toggled()), ['draft']);
        assert.equal(await page.evaluate(() => window.menuGridFixture.selected()), 'e', 'publishing does not also open the editor');
        await page.evaluate(() => window.menuGridFixture.setDisabled(true));
        await page.waitForFunction(() => document.querySelector('[data-testid="menu-publish-draft"]')?.getAttribute('aria-disabled') === 'true');
        await publish.evaluate(element => element.click()); assert.deepEqual(await page.evaluate(() => window.menuGridFixture.toggled()), ['draft']);
      }
      await page.close();
    }
  });
  assert.deepEqual(errors, []); console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'synthetic real menu grid only' }));
} catch (cause) { const error = cause instanceof Error ? cause : new Error(String(cause)); console.error(`Menu grid UI failure (${scenario}): ${error.stack ?? error.message}`); process.exitCode = 1; }
finally { await Promise.allSettled([browser?.close(), server?.listening ? new Promise(resolve => server.close(resolve)) : undefined]); }
