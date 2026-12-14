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
async function pageFor(query = '') {
  const page = await browser.newPage({ viewport: { width: 320, height: 820 } });
  page.setDefaultTimeout(8000); page.setDefaultNavigationTimeout(30000);
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install({ time: new Date('2026-12-14T01:00:00.000Z') });
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.goto(base + '/' + query); await page.getByText('営業日の確認用画面', { exact: true }).waitFor(); return page;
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
    await page.getByText('ほかの端末で営業日が変更されました。「営業日の最新情報を確認」で最新の内容を読み込んでから、もう一度設定してください。', { exact: true }).waitFor();
    assert.equal((await state(page)).busy, false); assert.equal(await save(page).isDisabled(), true); assert.equal(await input(page, 'お客様へのご案内').inputValue(), '未保存のご案内');
    await page.getByRole('button', { name: '営業日の最新情報を確認', exact: true }).click();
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
