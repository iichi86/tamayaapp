/** Offline reward ticket readability and semantic-action checks. No API or accounts. */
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
  resolve: { alias: [{ find: /^react-native$/, replacement: 'react-native-web' }] },
  define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
  build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/reward-ticket-ui-entry.tsx'), name: 'RewardTicketUiFixture', formats: ['iife'] } },
});
const chunks = Array.isArray(result) ? result.flatMap(entry => entry.output ?? []) : result.output ?? [];
const bundle = chunks.find(entry => entry.type === 'chunk' && entry.isEntry)?.code;
assert(bundle, 'reward ticket fixture bundle missing');
const server = http.createServer((request, response) => {
  response.setHeader('cache-control', 'no-store');
  if (request.url === '/fixture.js') {
    response.setHeader('content-type', 'application/javascript; charset=utf-8'); response.end(bundle);
  } else {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Local reward ticket fixture</title><body style="margin:0;background:#fff"><div id="root"></div><script src="/fixture.js"></script></body></html>');
  }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const address = server.address(); assert(address && typeof address === 'object');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
let count = 0;
async function check(name, action) { await action(); count++; console.log(`PASS ${name}`); }
try {
  for (const width of [320, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 1100 } });
    page.setDefaultTimeout(10_000);
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await page.getByTestId('reward-ticket-stamp-ticket').waitFor();
    await check(`${width}px standard and compact tickets fit without hiding text`, async () => {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      for (const id of ['stamp-ticket', 'birthday-ticket', 'signup-ticket', 'used-ticket', 'expired-ticket']) {
        const box = await page.getByTestId(`reward-ticket-${id}`).boundingBox(); assert(box);
        assert(box.x >= 0 && box.width > 0 && box.x + box.width <= width);
        assert(box.height >= 48);
      }
      await page.getByText('ランダムの生菓子おひとつ（当日の商品からスタッフが選びます）', { exact: true }).first().waitFor();
      await page.getByText('割引前の税込500円以上のお買い上げで使えます', { exact: true }).first().waitFor();
      await page.getByText('2026/12/31 23:59', { exact: true }).waitFor();
      const signup = page.getByTestId('reward-ticket-signup-ticket');
      await signup.getByText('会員登録特典', { exact: true }).waitFor();
      await signup.getByText('有効期限なし', { exact: true }).waitFor();
      assert.match(await signup.textContent(), /割引前の税込500円以上/);
      assert.equal((await signup.textContent()).includes('お誕生日'), false);
      assert.equal((await signup.textContent()).includes('スタンプ特典'), false);
    });
    await check(`${width}px available and inactive tickets open the selected ticket only`, async () => {
      await page.getByTestId('reward-ticket-birthday-ticket').click();
      assert.equal(await page.getByTestId('selected-ticket').textContent(), 'birthday-ticket');
      await page.getByTestId('reward-ticket-signup-ticket').click();
      assert.equal(await page.getByTestId('selected-ticket').textContent(), 'signup-ticket');
      await page.getByRole('button', { name: /生菓子.*使用済み/ }).click();
      assert.equal(await page.getByTestId('selected-ticket').textContent(), 'used-ticket');
      assert.match(await page.getByTestId('reward-ticket-used-ticket').textContent(), /詳細を確認/);
      assert.match(await page.getByTestId('reward-ticket-expired-ticket').textContent(), /期限切れ/);
    });
    await check(`${width}px 160 percent text remains within the page and ticket`, async () => {
      await page.evaluate(() => {
        for (const element of document.querySelectorAll('div[dir="auto"]')) {
          const style = getComputedStyle(element);
          if (element.childElementCount === 0) {
            element.style.fontSize = `${Number.parseFloat(style.fontSize) * 1.6}px`;
            element.style.lineHeight = `${Number.parseFloat(style.lineHeight) * 1.6}px`;
          }
        }
      });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      const issues = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid^="reward-ticket-"]'))
        .flatMap(ticket => Array.from(ticket.querySelectorAll('div[dir="auto"]')).filter(element => {
          const a = element.getBoundingClientRect(), b = ticket.getBoundingClientRect();
          return a.left < b.left - 1 || a.right > b.right + 1 || a.bottom > b.bottom + 1;
        }).map(element => element.textContent)));
      assert.deepEqual(issues, []);
      const captures = path.join(root, 'test-results/reward-ticket-ui'); await fs.mkdir(captures, { recursive: true });
      await page.screenshot({ path: path.join(captures, `reward-tickets-large-text-${width}.png`), fullPage: true });
    });
    await page.close();
  }
  console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'isolated ticket component; no accounts or services' }));
} finally {
  await browser.close(); await new Promise(resolve => server.close(resolve));
}
