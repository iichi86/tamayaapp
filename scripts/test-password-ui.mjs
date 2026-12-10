/** Offline browser checks for password visibility and privacy lifecycle; no real credentials. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server;
let base;
let browser;
let count = 0;
let scenario = 'build the offline password fixture';
let step = 'start';
let closingBrowser = false;
const inventedPassword = '試験用だけ Ab1&!? かな';
const alternatePassword = '別の架空アカウント 6b!?';
const pageErrors = new WeakMap();
const lastInputStates = new WeakMap();
const field = (page, label = 'パスワード') => page.getByLabel(label, { exact: true });
const show = (page, label = 'パスワード') => page.getByRole('button', { name: `${label}を表示する`, exact: true });
const hide = (page, label = 'パスワード') => page.getByRole('button', { name: `${label}を隠す`, exact: true });
async function pageFor(query = '', width = 390) {
  const page = await browser.newPage({ viewport: { width, height: 700 } });
  const errors = []; pageErrors.set(page, errors);
  page.on('pageerror', error => errors.push(error.message));
  page.on('crash', () => {
    errors.push('Chromium renderer crashed');
    console.error(`::error title=Password UI renderer crash::${annotationText(JSON.stringify({ scenario, step, lastKnownInput: lastInputStates.get(page) ?? null }))}`);
  });
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  page.setDefaultTimeout(10_000);
  await page.goto(`${base}/${query}`);
  await page.getByTestId('password-ui-fixture').waitFor();
  await page.waitForFunction(() => Boolean(window.passwordFixture));
  return page;
}
async function closePage(page) {
  assert.deepEqual(pageErrors.get(page), [], 'password fixture raised a browser error');
  await page.close();
}
async function inputState(page) {
  return page.evaluate(() => {
    const input = document.querySelector('input');
    const active = document.activeElement;
    const toggle = document.querySelector('[role="button"]');
    return {
      input: input ? { type: input.type, value: input.value, disabled: input.disabled, readOnly: input.readOnly } : null,
      fixture: window.passwordFixture?.state(),
      visibility: document.visibilityState,
      documentHasFocus: document.hasFocus(),
      activeElement: active ? { tag: active.tagName, role: active.getAttribute('role'), label: active.getAttribute('aria-label'), type: active.getAttribute('type') } : null,
      toggle: toggle ? { label: toggle.getAttribute('aria-label'), pressed: toggle.getAttribute('aria-pressed'), disabled: toggle.getAttribute('aria-disabled') } : null,
    };
  });
}
async function inputType(page, type, transition = `wait for input.type=${type}`) {
  step = transition;
  try {
    await page.waitForFunction(expected => document.querySelector('input')?.type === expected, type);
    lastInputStates.set(page, { step, ...await inputState(page) });
  } catch (cause) {
    const actual = await inputState(page).catch(error => ({ diagnosticError: error instanceof Error ? error.message : String(error), lastKnownInput: lastInputStates.get(page) ?? null }));
    const error = cause instanceof Error ? cause : new Error(String(cause));
    throw new Error(`${transition}: expected input.type=${type}; actual=${JSON.stringify(actual)}; ${error.message}`, { cause: error });
  }
}
async function unchanged(page, expected = inventedPassword) {
  assert.equal(await field(page).inputValue(), expected);
  assert.equal(await page.evaluate(() => window.passwordFixture.state().value), expected);
}
async function check(name, action) { scenario = name; step = 'start'; await action(); count++; console.log(`PASS ${name}`); }
const annotationText = value => String(value).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

try {
  const result = await build({
    configFile: false, root, logLevel: 'error',
    resolve: { alias: [{ find: /^react-native$/, replacement: 'react-native-web' }] },
    define: { 'process.env.NODE_ENV': JSON.stringify('development'), __DEV__: 'true', global: 'globalThis' },
    build: { write: false, minify: false, lib: { entry: path.join(root, 'tests/fixtures/password-ui-entry.tsx'), name: 'PasswordUiFixture', formats: ['iife'] } },
  });
  const chunks = Array.isArray(result) ? result.flatMap(entry => entry.output ?? []) : result.output ?? [];
  const bundle = chunks.find(entry => entry.type === 'chunk' && entry.isEntry)?.code;
  assert(bundle, 'password fixture bundle missing');
  scenario = 'start the local password fixture server';
  server = http.createServer((request, response) => {
    response.setHeader('cache-control', 'no-store');
    if (new URL(request.url ?? '/', 'http://localhost').pathname === '/fixture.js') {
      response.setHeader('content-type', 'application/javascript; charset=utf-8'); response.end(bundle);
    } else {
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Local password fixture</title><body style="margin:0;background:#fff7fa"><div id="root"></div><script src="/fixture.js"></script></body></html>');
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert(address && typeof address === 'object');
  base = `http://127.0.0.1:${address.port}`;
  scenario = 'launch Chromium for password privacy checks';
  const executablePath = process.env.CHROMIUM_PATH || await fs.access('/usr/bin/chromium').then(() => '/usr/bin/chromium', () => undefined);
  browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  browser.on('disconnected', () => {
    if (!closingBrowser) console.error(`::error title=Password UI browser disconnected::${annotationText(`${scenario} / ${step}: Chromium disconnected before cleanup`)}`);
  });
  console.log(`[password-ui] Chromium ${browser.version()}; executable=${executablePath ?? 'Playwright default'}`);
  await check('the initial field is masked and typing never reveals it automatically', async () => {
    const page = await pageFor();
    await inputType(page, 'password'); assert.equal(await field(page).inputValue(), '');
    assert.equal(await show(page).getAttribute('aria-pressed'), 'false');
    await field(page).fill(inventedPassword); await inputType(page, 'password');
    await unchanged(page); await closePage(page);
  });
  await check('show and hide preserve every character of the entered password', async () => {
    const page = await pageFor('?prefilled');
    await show(page).click(); await inputType(page, 'text'); await unchanged(page);
    assert.equal(await hide(page).getAttribute('aria-pressed'), 'true');
    await hide(page).click(); await inputType(page, 'password'); await unchanged(page);
    assert.equal(await show(page).getAttribute('aria-pressed'), 'false'); await closePage(page);
  });
  await check('clearing a revealed field resets visibility before the next password is entered', async () => {
    const page = await pageFor('?prefilled');
    step = 'click show before clearing';
    await show(page).click(); await inputType(page, 'text', 'after show, before clearing');
    step = 'fill the revealed input with an empty string';
    await field(page).fill(''); await inputType(page, 'password', 'after clearing the revealed input');
    step = 'the cleared input retains keyboard focus';
    assert.equal(await field(page).evaluate(element => document.activeElement === element), true, 'clearing and masking must preserve input focus');
    step = 'type the next invented password without focusing the input again';
    await page.keyboard.insertText(alternatePassword); await inputType(page, 'password', 'after typing into the cleared input');
    await page.waitForFunction(expected => window.passwordFixture.state().value === expected, alternatePassword);
    await unchanged(page, alternatePassword); await closePage(page);
  });
  await check('a disabled field cannot reveal its existing value, even through a dispatched click', async () => {
    const page = await pageFor('?prefilled&disabled');
    await inputType(page, 'password'); assert.equal(await field(page).isEditable(), false);
    assert.equal(await show(page).isDisabled(), true);
    await show(page).evaluate(element => element.click());
    await inputType(page, 'password'); await unchanged(page); await closePage(page);
  });
  await check('disabling a revealed field hides it, and re-enabling does not reveal it again', async () => {
    const page = await pageFor('?prefilled');
    await show(page).click(); await inputType(page, 'text');
    await page.evaluate(() => window.passwordFixture.setEditable(false));
    await inputType(page, 'password'); assert.equal(await show(page).isDisabled(), true);
    await unchanged(page);
    await page.evaluate(() => window.passwordFixture.setEditable(true));
    await page.waitForFunction(() => document.querySelector('[role="button"]')?.getAttribute('aria-disabled') !== 'true');
    await inputType(page, 'password'); await unchanged(page); await closePage(page);
  });
  await check('an AppState background transition hides the password and returning active stays masked', async () => {
    const page = await pageFor('?prefilled');
    await show(page).click(); await inputType(page, 'text');
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await inputType(page, 'password'); await unchanged(page);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await inputType(page, 'password');
    await show(page).click(); await inputType(page, 'text'); await unchanged(page); await closePage(page);
  });
  await check('window blur hides a revealed password without changing its value', async () => {
    const page = await pageFor('?prefilled');
    await show(page).click(); await inputType(page, 'text');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await inputType(page, 'password'); await unchanged(page); await closePage(page);
  });
  await check('remounting an authentication mode resets visibility while preserving the controlled value', async () => {
    const page = await pageFor('?prefilled');
    await show(page).click(); await inputType(page, 'text');
    await page.evaluate(() => window.passwordFixture.remount());
    await inputType(page, 'password'); await unchanged(page); await closePage(page);
  });
  await check('switching the account key never carries a revealed state to the new account', async () => {
    const page = await pageFor('?prefilled');
    await show(page).click(); await inputType(page, 'text');
    await page.evaluate(() => window.passwordFixture.switchAccount());
    await inputType(page, 'password'); await unchanged(page, alternatePassword);
    assert.equal(await page.evaluate(() => window.passwordFixture.state().account), 'account-b'); await closePage(page);
  });
  await check('leaving and reopening a password screen starts masked and restores blur protection', async () => {
    const page = await pageFor('?prefilled');
    await show(page).click(); await inputType(page, 'text');
    await page.evaluate(() => window.passwordFixture.setMounted(false));
    await page.waitForFunction(() => !document.querySelector('input'));
    await page.evaluate(() => { window.dispatchEvent(new Event('blur')); document.dispatchEvent(new Event('visibilitychange')); window.passwordFixture.setMounted(true); });
    await inputType(page, 'password'); await unchanged(page);
    await show(page).click(); await inputType(page, 'text');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await inputType(page, 'password'); await closePage(page);
  });
  await check('320px layouts keep both input and visibility control at least 48px and inside the screen', async () => {
    const label = 'パスワード（6文字以上）';
    const page = await pageFor(`?prefilled&label=${encodeURIComponent(label)}`, 320);
    for (const revealed of [false, true]) {
      if (revealed) await show(page, label).click();
      const toggle = revealed ? hide(page, label) : show(page, label);
      for (const target of [field(page, label), toggle]) {
        const box = await target.boundingBox(); assert(box);
        assert(box.width >= 48 && box.height >= 48, 'password controls must have at least a 48px target');
        assert(box.x >= 0 && box.x + box.width <= 320, 'password control extends beyond the viewport');
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
    await hide(page, label).click();
    const captures = path.join(root, 'test-results/password-ui'); await fs.mkdir(captures, { recursive: true });
    await page.screenshot({ path: path.join(captures, 'password-field-masked-320.png'), fullPage: true }); await closePage(page);
  });
  console.log(JSON.stringify({ scenarios: count, result: 'passed', scope: 'offline PasswordField fixture; invented values only, no authentication or live services' }));
} catch (cause) {
  const error = cause instanceof Error ? cause : new Error(String(cause));
  // Workflow annotations remain visible even when a runner's full log/artifact
  // download is unavailable. This fixture only contains invented passwords.
  console.error(`::error title=Password UI failure::${annotationText(`${scenario} / ${step}: ${error.message}`)}`);
  console.error(`[password-ui] Failed scenario: ${scenario}; step: ${step}`);
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
} finally {
  closingBrowser = true;
  const cleanup = await Promise.allSettled([
    browser?.close(),
    server?.listening ? new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : undefined,
  ]);
  for (const result of cleanup) {
    if (result.status === 'rejected') {
      const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
      console.error(`::error title=Password UI cleanup failure::${annotationText(error.message)}`);
      console.error(error.stack ?? error.message);
      process.exitCode = 1;
    }
  }
}
