/** Local real-component calendar checks. Transport is fake; no production writes. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server, browser, base, scenario = 'build fixture', count = 0;
const errors = [];
const annotate = value => String(value).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const state = page => page.evaluate(() => window.storeCalendarFixture.state());
const day = (page, date) => page.getByTestId(`calendar-day-${date}`);
const input = (page, label) => page.getByLabel(label, { exact: true });
const save = page => page.getByRole('button', { name: 'この日を保存', exact: true });
const next = page => page.getByRole('button', { name: '次の月を表示', exact: true });
async function check(name, work) { scenario = name; await work(); count++; console.log(`PASS ${name}`); }
async function pageFor(query = '', { viewportWidth = 320, time = '2026-12-14T01:00:00.000Z' } = {}) {
  const page = await browser.newPage({ viewport: { width: viewportWidth, height: 820 } });
  page.setDefaultTimeout(8000); page.setDefaultNavigationTimeout(30000);
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install({ time: new Date(time) });
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.goto(base + '/' + query); await page.getByText('営業日の確認用画面', { exact: true }).waitFor(); return page;
}
async function expectSevenWeekdayColumns(page, month) {
  const geometry = await page.evaluate(() => {
    const rect = node => { const box = node.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height, center: box.x + box.width / 2 }; };
    const header = document.querySelector('[data-testid="calendar-weekdays"]');
    return {
      headers: header ? [...header.children].map(rect) : [],
      weeks: [...document.querySelectorAll('[data-testid^="calendar-week-"]')].map(row => ({
        box: rect(row), cells: [...row.children].map(node => ({ ...rect(node), date: node.getAttribute('data-testid')?.replace(/^calendar-day-/, '') ?? null })),
      })),
    };
  });
  assert.equal(geometry.headers.length, 7, 'weekday header has seven columns');
  assert(geometry.weeks.length >= 4 && geometry.weeks.length <= 6, 'calendar contains complete weeks');
  const dates = [];
  for (const week of geometry.weeks) {
    assert.equal(week.cells.length, 7, 'every visual week has seven cells, including blanks');
    const widths = week.cells.map(cell => cell.width);
    assert(Math.max(...widths) - Math.min(...widths) < 1, 'all seven cells share the available row width');
    week.cells.forEach((cell, column) => {
      assert(cell.height >= 58, 'day cells keep their readable height');
      assert(Math.abs(cell.y - week.box.y) < 1, 'a day never wraps onto another line within its week');
      assert(Math.abs(cell.center - geometry.headers[column].center) < 1, 'date and weekday columns stay aligned');
      if (cell.date) {
        dates.push(cell.date);
        const expectedColumn = new Date(`${cell.date}T00:00:00.000Z`).getUTCDay();
        assert.equal(column, expectedColumn, `${cell.date} appears under its actual weekday`);
      }
    });
  }
  const [year, number] = month.split('-').map(Number);
  const dayCount = new Date(Date.UTC(year, number, 0)).getUTCDate();
  assert.deepEqual(dates, Array.from({ length: dayCount }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`));
}
async function editOpen(page, note = '入力中のご案内') {
  await day(page, '2026-12-15').click();
  await page.getByRole('button', { name: '営業', exact: true }).click();
  await input(page, '開店時刻').fill('11:00'); await input(page, '閉店時刻').fill('18:00');
  await input(page, 'お客様へのご案内').fill(note);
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
    build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/store-calendar-ui-entry.tsx'), name: 'StoreCalendarFixture', formats: ['iife'] } },
  });
  const outputs = Array.isArray(result) ? result.flatMap(item => item.output ?? []) : result.output ?? [];
  const bundle = outputs.find(item => item.type === 'chunk' && item.isEntry)?.code; assert(bundle);
  server = http.createServer((request, response) => {
    response.setHeader('cache-control', 'no-store');
    if (request.url === '/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(bundle); }
    else { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;background:white"><div id="root"></div><script src="/fixture.js"></script></body></html>'); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert(address && typeof address === 'object'); base = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  await check('customer and staff dates stay in seven weekday columns at narrow and fractional widths', async () => {
    for (const staff of [false, true]) {
      const page = await pageFor(staff ? '?staff' : '', { viewportWidth: 430, time: '2026-12-15T01:00:00.000Z' });
      await day(page, '2026-12-15').waitFor();
      assert((await day(page, '2026-12-15').getAttribute('aria-label')).includes('2026年12月15日（火）'));
      assert((await day(page, '2026-12-15').getAttribute('aria-label')).includes('今日'));
      let displayed = '2026-12';
      for (const month of ['2026-12', '2027-01', '2027-05', '2028-02']) {
        while (displayed !== month) {
          const [year, number] = displayed.split('-').map(Number);
          displayed = number === 12 ? `${year + 1}-01` : `${year}-${String(number + 1).padStart(2, '0')}`;
          await next(page).click(); await day(page, `${displayed}-01`).waitFor();
        }
        for (const width of [280, 300.5, 319.75, 375, 389.5]) {
          await page.evaluate(width => window.storeCalendarFixture.frameWidth(width), width);
          await page.waitForFunction(width => Math.abs(document.querySelector('#root > div').getBoundingClientRect().width - width) < .1, width);
          await expectSevenWeekdayColumns(page, month);
          if (month === '2026-12' && width === 319.75) {
            const dir = path.join(root, 'test-results/store-calendar-ui'); await fs.mkdir(dir, { recursive: true });
            await page.screenshot({ path: path.join(dir, `${staff ? 'staff' : 'customer'}-calendar-seven-columns-320.png`), fullPage: true });
          }
        }
      }
      // Enlarged text must stay in the same seven columns as well.
      await page.addStyleTag({ content: '[data-testid^="calendar-week"] span, [data-testid^="calendar-week"] [dir="auto"] { font-size: 24px !important; line-height: 32px !important; }' });
      await expectSevenWeekdayColumns(page, '2028-02');
      assert.equal((await state(page)).writes.length, 0, 'reading or resizing never edits the business schedule');
      await page.close();
    }
  });

  await check('inactive public calendars do not read, and an old month cannot replace a newer month', async () => {
    const page = await pageFor('?hidden&hold-read'); await page.waitForTimeout(60); assert.deepEqual((await state(page)).reads, []);
    await page.evaluate(() => window.storeCalendarFixture.active(true));
    await page.waitForFunction(() => window.storeCalendarFixture.state().pendingReads.length === 1);
    await next(page).click(); await page.waitForFunction(() => window.storeCalendarFixture.state().pendingReads.length === 2);
    await page.evaluate(() => window.storeCalendarFixture.releaseRead(2)); await day(page, '2027-01-01').waitFor();
    await page.evaluate(() => window.storeCalendarFixture.releaseRead(1)); await page.waitForTimeout(50);
    assert.equal(await day(page, '2026-12-01').count(), 0); assert.equal(await page.getByRole('heading', { name: '2027年1月', exact: true }).count(), 1);
    await page.evaluate(() => { window.storeCalendarFixture.active(false); window.storeCalendarFixture.refresh(); }); await page.waitForTimeout(60);
    assert.equal((await state(page)).reads.length, 2);
    await page.evaluate(() => window.storeCalendarFixture.active(true)); await page.waitForFunction(() => window.storeCalendarFixture.state().pendingReads.includes(3));
    await page.evaluate(() => window.storeCalendarFixture.releaseRead(3)); await day(page, '2027-01-01').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const dir = path.join(root, 'test-results/store-calendar-ui'); await fs.mkdir(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, 'customer-calendar-320.png'), fullPage: true }); await page.close();
  });

  await check('unready and unknown calendars never manufacture business hours', async () => {
    const unavailable = await pageFor('?not-ready'); await unavailable.getByText('営業日カレンダーは準備中です。営業時間はお店の情報をご確認ください。', { exact: true }).waitFor();
    assert.equal(await unavailable.locator('[data-testid^="calendar-day-"]').count(), 0);
    assert.equal((await unavailable.locator('body').innerText()).includes('10:00'), false); await unavailable.close();
    const unknown = await pageFor('?unknown'); await day(unknown, '2026-12-14').waitFor();
    const detail = unknown.getByTestId('calendar-day-details'); assert((await detail.innerText()).includes('未設定'));
    assert.equal((await detail.innerText()).includes('10:00'), false); assert((await day(unknown, '2026-12-14').getAttribute('aria-label')).includes('未設定')); await unknown.close();
  });

  await check('only explicit saves write, busy guards are synchronous, and conflicts keep the draft until a new read', async () => {
    const page = await pageFor('?staff'); await day(page, '2026-12-15').waitFor(); await editOpen(page, '未保存のご案内');
    assert.deepEqual((await state(page)).writes, []);
    await page.evaluate(() => window.storeCalendarFixture.holdSaves(true));
    const saveHandle = await save(page).elementHandle(), nextHandle = await next(page).elementHandle();
    const synchronouslyBusy = await page.evaluate(({ saveHandle, nextHandle }) => { saveHandle.click(); const busy = window.storeCalendarFixture.state().busy; nextHandle.click(); saveHandle.click(); return busy; }, { saveHandle, nextHandle });
    assert.equal(synchronouslyBusy, true); await page.waitForFunction(() => window.storeCalendarFixture.state().pendingSaves.includes(1));
    assert.equal((await state(page)).writes.length, 1); assert.equal((await state(page)).writes[0].input.expectedVersion, 0);
    assert.equal(await next(page).isDisabled(), true); assert.equal(await input(page, 'お客様へのご案内').inputValue(), '未保存のご案内');
    await page.evaluate(() => window.storeCalendarFixture.releaseSave(1, 'conflict'));
    await page.getByText('ほかの端末で営業日が変更されました。画面を下に引いて最新の内容を読み込んでから、もう一度設定してください。', { exact: true }).waitFor();
    assert.equal((await state(page)).busy, false); assert.equal(await save(page).isDisabled(), true); assert.equal(await input(page, 'お客様へのご案内').inputValue(), '未保存のご案内');
    await page.evaluate(() => window.storeCalendarFixture.refresh());
    await page.waitForFunction(() => document.querySelector('[aria-label="お客様へのご案内"]')?.value === '別端末で設定されたご案内');
    assert.equal(await save(page).isDisabled(), false); await page.getByRole('button', { name: '休業', exact: true }).click();
    await input(page, 'お客様へのご案内').fill('臨時休業の確認'); await page.evaluate(() => window.storeCalendarFixture.holdSaves(false)); await save(page).click();
    await page.waitForFunction(() => window.storeCalendarFixture.state().writes.length === 2 && !window.storeCalendarFixture.state().busy);
    assert.equal((await state(page)).writes[1].input.expectedVersion, 1); assert.equal((await state(page)).writes[1].input.status, 'closed');
    assert.equal((await state(page)).writes[1].input.opensAt, undefined); assert.equal((await state(page)).writes[1].input.closesAt, undefined);
    await page.getByTestId('calendar-day-details').getByText('臨時休業の確認', { exact: true }).waitFor(); await page.close();
  });

  await check('account changes discard private drafts and an old save cannot release a new account lock', async () => {
    const page = await pageFor('?staff'); await day(page, '2026-12-15').waitFor(); await editOpen(page, '旧会員の未保存入力');
    await page.evaluate(() => window.storeCalendarFixture.holdSaves(true)); await save(page).click(); await page.waitForFunction(() => window.storeCalendarFixture.state().pendingSaves.includes(1));
    await page.evaluate(() => window.storeCalendarFixture.switchAccount()); await day(page, '2026-12-15').waitFor();
    await editOpen(page, '新しい会員の入力'); await save(page).click(); await page.waitForFunction(() => window.storeCalendarFixture.state().pendingSaves.includes(2));
    await page.evaluate(() => window.storeCalendarFixture.releaseSave(1, 'failure')); await page.waitForTimeout(50);
    assert.equal((await state(page)).busy, true); assert.equal(await input(page, 'お客様へのご案内').inputValue(), '新しい会員の入力');
    assert.equal((await page.locator('body').innerText()).includes('確認用の通信失敗です。'), false);
    assert.equal((await page.locator('body').innerText()).includes('旧会員の未保存入力'), false);
    await page.evaluate(() => window.storeCalendarFixture.releaseSave(2)); await page.waitForFunction(() => !window.storeCalendarFixture.state().busy);
    assert.equal((await state(page)).writes.length, 2); await page.close();
  });
  assert.deepEqual(errors, []); console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'isolated public calendar and staff edits with fake transport; no real accounts or writes' }));
} catch (cause) {
  const error = cause instanceof Error ? cause : new Error(String(cause));
  console.error(`::error title=Store calendar UI failure::${annotate(`${scenario}: ${error.message}`)}`); console.error(error.stack ?? error.message); process.exitCode = 1;
} finally { await Promise.allSettled([browser?.close(), server?.listening ? new Promise(resolve => server.close(resolve)) : undefined]); }
