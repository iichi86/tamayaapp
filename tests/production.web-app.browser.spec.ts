import { expect, test, type BrowserContext, type Route } from '@playwright/test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ServerMember } from '../shared/contracts';

const requireServer = createRequire(resolve(process.cwd(), 'server/package.json'));
const { Pool } = requireServer('pg');
const { initializeApp, getApps } = requireServer('firebase-admin/app');
const { getAuth } = requireServer('firebase-admin/auth');
const origin = 'https://tamayaapp.onrender.com', local = 'http://127.0.0.1:3002';
const run = randomUUID(), password = 'WebAppFixtureOnly-2026';
const person = { uid: `pwa-${run}`, email: `pwa-${run}@example.test`, nickname: 'Web版の検証会員' };
let member: ServerMember;

async function relay(route: Route, destination: string, auth = false) {
  const request = route.request();
  const allow = { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'access-control-allow-headers': 'content-type,authorization,x-tamaya-coupon-version,idempotency-key,x-client-version,x-firebase-gmpid,x-firebase-locale' };
  if (request.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: allow }); return; }
  const headers: Record<string, string> = {};
  for (const key of ['authorization', 'content-type', 'idempotency-key', 'x-tamaya-coupon-version']) {
    const value = request.headers()[key]; if (value) headers[key] = value;
  }
  const response = await fetch(destination, { method: request.method(), headers,
    ...(request.postDataBuffer() ? { body: Uint8Array.from(request.postDataBuffer()!).buffer } : {}), redirect: 'manual' });
  const delivered = Object.fromEntries(response.headers);
  for (const key of ['content-length', 'content-encoding', 'transfer-encoding']) delete delivered[key];
  await route.fulfill({ status: response.status, headers: { ...delivered, ...(auth ? allow : {}) }, body: Buffer.from(await response.arrayBuffer()) });
}
async function localOnly(context: BrowserContext) {
  await context.route('**/*', route => route.abort('blockedbyclient'));
  await context.route(origin + '/**', route => {
    const url = new URL(route.request().url()); return relay(route, local + url.pathname + url.search);
  });
  for (const host of ['identitytoolkit.googleapis.com', 'securetoken.googleapis.com']) {
    await context.route('https://' + host + '/**', route => {
      const url = new URL(route.request().url()); url.searchParams.set('key', 'local-emulator-only');
      return relay(route, 'http://127.0.0.1:9099/' + host + url.pathname + url.search, true);
    });
  }
}
test.beforeAll(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  const app = getApps().find((item: { name: string }) => item.name === 'pwa-real-export')
    ?? initializeApp({ projectId: 'demo-tamaya-production' }, 'pwa-real-export');
  await getAuth(app).createUser({ uid: person.uid, email: person.email, password, emailVerified: true });
  const signedIn = await fetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=local-emulator-only', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: person.email, password, returnSecureToken: true }),
  });
  expect(signedIn.status).toBe(200); const token = (await signedIn.json()).idToken;
  const store = await (await fetch(local + '/v1/stores/tamaya')).json();
  const response = await fetch(local + '/v1/stores/tamaya/me/register', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-tamaya-coupon-version': '2', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ nickname: person.nickname, acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion }) });
  expect(response.status).toBe(200); member = await response.json();
});
test.afterAll(async () => {
  const pool = new Pool({ connectionString: 'postgresql://tamaya_local:local-validation-only@127.0.0.1:54330/tamaya_local' });
  try { await pool.query("DELETE FROM tamaya.members WHERE store_id='tamaya' AND uid=$1", [person.uid]); }
  finally { await pool.end(); }
});

test('production export works under the real app CSP with shared login, QR, existing ticket and install metadata', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 900 } }); await localOnly(context);
  const page = await context.newPage(); const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const response = await page.goto(origin + '/app/'); expect(response?.status()).toBe(200);
    expect(response?.headers()['content-security-policy']).toContain("script-src 'self'");
    await expect(page.getByRole('tab')).toHaveCount(5);
    await page.getByRole('tab', { name: '会員証', exact: true }).click();
    await page.getByRole('textbox', { name: 'メールアドレス', exact: true }).fill(person.email);
    await page.getByLabel('パスワード', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'ログインする', exact: true }).click();
    await expect(page.getByText(`会員番号 ${member.number}`, { exact: true })).toBeVisible();
    await expect(page.getByRole('img', { name: '店頭スタッフ読み取り用の会員QRコード', exact: true })).toBeVisible();
    await page.getByRole('tab', { name: '特典', exact: true }).click();
    const ticket = member.coupons.find(coupon => coupon.source === 'signup')!; expect(ticket).toBeTruthy();
    await expect(page.getByTestId(`reward-ticket-${ticket.id}`)).toBeVisible();
    await page.getByTestId(`reward-ticket-${ticket.id}`).click();
    await expect(page.getByRole('dialog').getByText('有効期限なし', { exact: false })).toBeVisible();
    await page.getByTestId('sheet-back-button').click();
    await page.getByRole('button', { name: 'アカウントと設定を開く', exact: true }).click();
    await expect(page.getByText(/ホーム画面/).first()).toBeVisible();
    await page.getByTestId('sheet-back-button').click();
    await page.reload(); await expect(page.getByText(`会員番号 ${member.number}`, { exact: true })).toBeVisible();
    const manifest = await page.evaluate(async () => (await fetch('/app/manifest.webmanifest')).json());
    expect(manifest).toMatchObject({ id: '/app/', start_url: '/app/', scope: '/app/', display: 'standalone' });
    expect(manifest.icons.map((icon: { sizes: string }) => icon.sizes)).toEqual(['192x192', '512x512']);
    expect(errors).toEqual([]);
    await page.screenshot({ path: 'test-results/web-app/shared-membership.png', fullPage: true });
  } finally { await context.close(); }
});

test('real service worker controls only the app and caches a generic offline page rather than API or member QR data', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 900 } }); await localOnly(context);
  // The actual worker runs on localhost's secure context; the production-origin test above keeps all external traffic mocked.
  await context.route(local + '/**', route => route.continue());
  const page = await context.newPage();
  try {
    await page.goto(local + '/app/');
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/app/service-worker.js', { scope: '/app/', updateViaCache: 'none' });
      await navigator.serviceWorker.ready;
    });
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? '')).toContain('/app/service-worker.js');
    const cache = await page.evaluate(async () => {
      await fetch('/v1/stores/tamaya/me');
      const result: string[] = [];
      for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) result.push(new URL(request.url).pathname);
      return result;
    });
    expect(cache).toEqual(['/app/offline.html']);
    await context.setOffline(true); await page.reload();
    await expect(page.getByText(/インターネット/).first()).toBeVisible();
    await expect(page.getByRole('img', { name: '店頭スタッフ読み取り用の会員QRコード', exact: true })).toHaveCount(0);
    expect(await page.evaluate(async () => { try { await fetch('/v1/stores/tamaya/me'); return true; } catch { return false; } })).toBe(false);
  } finally { await context.close(); }
});
