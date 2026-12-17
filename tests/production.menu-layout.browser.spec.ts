import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { MenuLayout, SaveMenuLayout } from '../shared/menuLayout';
import type { PickupOffer } from '../shared/commerce';
import type { ServerMember, StoreInfo } from '../shared/contracts';
import { pullToRefresh } from './helpers/pull-to-refresh.mjs';

// Only disposable local PostgreSQL and Firebase emulator accounts are used.
const serverRequire = createRequire(resolve(process.cwd(), 'server/package.json'));
const { Pool } = serverRequire('pg');
const { getAuth } = serverRequire('firebase-admin/auth');
const { initializeApp, getApps } = serverRequire('firebase-admin/app');
const base = 'http://127.0.0.1:3002/v1/stores/tamaya';
const dbUrl = 'postgresql://tamaya_local:local-validation-only@127.0.0.1:54330/tamaya_local';
const run = randomUUID();
const person = { uid: `menu-staff-${run}`, email: `menu-staff-${run}@example.test`, password: 'MenuFixturePassword-2026' };
const ids = [randomUUID(), randomUUID(), randomUUID()];
const titles = [`生菓子の確認-${run.slice(0, 6)}`, `焼菓子の確認-${run.slice(0, 6)}`, `非公開分類-${run.slice(0, 6)}`];
const offers: PickupOffer[] = [];
let token = '', member: ServerMember;
let previousRow: { layout: unknown; version: number; updated_at: string } | null = null;

async function request(path: string, auth?: string, init: RequestInit = {}) {
  return fetch(base + path, { ...init, headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID(),
    ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...init.headers } });
}
async function staffLayout(): Promise<MenuLayout> {
  const response = await request('/commerce/staff/menu-layout', token); expect(response.status).toBe(200); return response.json();
}
async function seedLayout() {
  const current = await staffLayout();
  const input: SaveMenuLayout = { expectedVersion: current.version, unassignedColumns: 2, sections: [
    { id: ids[0], title: titles[0], description: '並び順を確認する架空の分類です。', columns: 2, offerIds: [offers[2].id, offers[0].id, offers[1].id] },
    { id: ids[1], title: titles[1], description: '', columns: 3, offerIds: [offers[5].id, offers[3].id, offers[4].id] },
    { id: ids[2], title: titles[2], description: '下書きだけの分類は公開されません。', columns: 1, offerIds: [offers[6].id] },
  ] };
  const response = await request('/commerce/staff/menu-layout', token, { method: 'PUT', body: JSON.stringify(input) });
  expect(response.status).toBe(200); return response.json() as Promise<MenuLayout>;
}
async function loginStaff(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 900 } });
  const page = await context.newPage(); await page.goto('/');
  await page.getByRole('tab', { name: '会員証', exact: true }).click();
  await page.getByRole('textbox', { name: 'メールアドレス', exact: true }).fill(person.email);
  await page.getByLabel('パスワード', { exact: true }).fill(person.password);
  await page.getByRole('button', { name: 'ログインする', exact: true }).click();
  await expect(page.getByText(`会員番号 ${member.number}`, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'アカウントと設定を開く', exact: true }).click();
  await page.getByRole('button', { name: '店舗スタッフの画面へ', exact: true }).click();
  await page.getByRole('button', { name: 'メニューリスト', exact: true }).click();
  await page.getByTestId('staff-menu-product-grid').waitFor();
  return { page, context };
}
async function pull(page: Page, name: 'customer-scroll' | 'staff-scroll') {
  await pullToRefresh(page, name);
}
async function expectGrid(group: Locator, expectedIds: string[], columns: number) {
  await expect(group.locator('[data-testid^="menu-offer-"]')).toHaveCount(expectedIds.length);
  const data = await group.evaluate(element => Array.from(element.querySelectorAll('[data-testid^="menu-row-"]')).map(row => ({
    count: row.children.length,
    cells: Array.from(row.children).map(cell => {
      const box = cell.getBoundingClientRect();
      const offer = cell.matches('[data-testid^="menu-offer-"]') ? cell : cell.querySelector('[data-testid^="menu-offer-"]');
      return { id: offer?.getAttribute('data-testid')?.replace('menu-offer-', '') ?? null, x: box.x, y: box.y, width: box.width, height: box.height };
    }),
  })));
  expect(data.flatMap(row => row.cells.map(cell => cell.id).filter(Boolean))).toEqual(expectedIds);
  for (const row of data) {
    expect(row.count).toBe(columns);
    expect(Math.max(...row.cells.map(cell => cell.width)) - Math.min(...row.cells.map(cell => cell.width))).toBeLessThan(1.1);
    expect(Math.max(...row.cells.map(cell => cell.y)) - Math.min(...row.cells.map(cell => cell.y))).toBeLessThan(1.1);
    for (const cell of row.cells) { expect(cell.width).toBeGreaterThan(48); expect(cell.height).toBeGreaterThanOrEqual(48); }
  }
}

test.beforeAll(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  const app = getApps().find((value: { name: string }) => value.name === 'menu-layout-browser') ?? initializeApp({ projectId: 'demo-tamaya-production' }, 'menu-layout-browser');
  await getAuth(app).createUser({ uid: person.uid, email: person.email, password: person.password, emailVerified: true });
  const signedIn = await fetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=local-emulator-only', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: person.email, password: person.password, returnSecureToken: true }),
  });
  expect(signedIn.status).toBe(200); token = (await signedIn.json()).idToken;
  const store = await (await request('')).json() as StoreInfo;
  const registered = await request('/me/register', token, { method: 'POST', body: JSON.stringify({ nickname: '分類確認スタッフ', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion }) });
  expect(registered.status).toBe(200); member = await registered.json();
  const pool = new Pool({ connectionString: dbUrl });
  try {
    await pool.query("INSERT INTO tamaya.staff(store_id,uid,role,active) VALUES('tamaya',$1,'staff',true)", [person.uid]);
    previousRow = (await pool.query("SELECT layout,version,updated_at FROM tamaya.menu_layouts WHERE store_id='tamaya'")).rows[0] ?? null;
  } finally { await pool.end(); }
  for (let index = 0; index < 7; index++) {
    const created = await request('/commerce/staff/offers', token, { method: 'POST', body: JSON.stringify({
      name: `分類確認のお菓子${index + 1}-${run.slice(0, 6)}`, description: '画面の表示だけを確認する架空の商品です。', priceYen: 300 + index * 100, published: index < 6,
    }) });
    expect(created.status).toBe(200); offers.push(await created.json());
  }
});
test.beforeEach(seedLayout);
test.afterAll(async () => {
  const pool = new Pool({ connectionString: dbUrl });
  try {
    await pool.query("DELETE FROM tamaya.menu_layouts WHERE store_id='tamaya'");
    if (previousRow) await pool.query('INSERT INTO tamaya.menu_layouts(store_id,layout,version,updated_at) VALUES($1,$2,$3,$4)', ['tamaya', previousRow.layout, previousRow.version, previousRow.updated_at]);
    if (offers.length) await pool.query("DELETE FROM tamaya.pickup_offers WHERE store_id='tamaya' AND id=ANY($1::uuid[])", [offers.map(offer => offer.id)]);
    await pool.query("DELETE FROM tamaya.staff WHERE store_id='tamaya' AND uid=$1", [person.uid]);
    if (member?.id) await pool.query("DELETE FROM tamaya.members WHERE store_id='tamaya' AND id=$1", [member.id]);
  } finally { await pool.end(); }
});

test('public menus reflect saved group order and independent two/three-column layouts without exposing drafts', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 900 } });
  const page = await context.newPage();
  try {
    const response = await request('/commerce/menu-layout'); expect(response.status).toBe(200);
    const publicLayout = await response.json() as MenuLayout;
    expect(publicLayout.sections.map(section => section.id)).toEqual(ids.slice(0, 2));
    expect(JSON.stringify(publicLayout)).not.toContain(offers[6].id); expect(JSON.stringify(publicLayout)).not.toContain(titles[2]);
    await page.goto('/'); await page.getByRole('tab', { name: 'メニューリスト', exact: true }).click();
    const first = page.getByTestId(`menu-group-${ids[0]}`), second = page.getByTestId(`menu-group-${ids[1]}`);
    await expect(first.getByRole('heading', { name: titles[0], exact: true })).toBeVisible();
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expectGrid(first, [offers[2].id, offers[0].id, offers[1].id], 2);
      await expectGrid(second, [offers[5].id, offers[3].id, offers[4].id], 3);
      await page.screenshot({ path: test.info().outputPath(`grouped-menu-${width}.png`), animations: 'disabled', fullPage: true });
    }
    await expect(page.getByTestId(`menu-offer-${offers[6].id}`)).toHaveCount(0);
    await expect(page.getByRole('button', { name: '最新状態に更新', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: `分類：${titles[1]}`, exact: true }).click();
    await expect(first).toHaveCount(0); await expect(second).toBeVisible();
    await page.getByRole('button', { name: 'アカウントと設定を開く', exact: true }).click();
    await page.getByTestId('sheet-back-button').click();
    await expect(first).toBeVisible();
  } finally { await context.close(); }
});

test('staff can create a category, move a product, set three columns and publish that arrangement', async ({ browser }) => {
  const staff = await loginStaff(browser);
  const title = `新しい分類-${run.slice(0, 6)}`;
  try {
    await staff.page.getByRole('button', { name: '分類・並び方を編集', exact: true }).click();
    const editor = staff.page.getByTestId('staff-menu-layout-editor');
    await editor.getByRole('textbox', { name: '新しい分類名', exact: true }).fill(title);
    await editor.getByRole('button', { name: '分類を追加する', exact: true }).click();
    await editor.getByRole('button', { name: '分類4を3列表示にする', exact: true }).click();
    await editor.getByRole('button', { name: '商品の振り分け', exact: true }).click();
    await editor.getByRole('button', { name: `${offers[0].name}の分類を選ぶ`, exact: true }).click();
    await editor.getByRole('button', { name: `${offers[0].name}を分類4へ移動`, exact: true }).click();
    const saved = staff.page.waitForResponse(response => response.url() === base + '/commerce/staff/menu-layout' && response.request().method() === 'PUT');
    await editor.getByTestId('menu-layout-save').click();
    expect((await saved).status()).toBe(200); await expect(editor).toHaveCount(0);
    const latest = await staffLayout(), added = latest.sections.find(section => section.title === title);
    expect(added).toMatchObject({ columns: 3, offerIds: [offers[0].id] });
    expect(latest.sections[0].offerIds).not.toContain(offers[0].id);
    const response = await request('/commerce/menu-layout'); const projection = await response.json() as MenuLayout;
    expect(projection.sections.find(section => section.id === added!.id)).toMatchObject({ columns: 3, offerIds: [offers[0].id] });
    await expectGrid(staff.page.getByTestId(`menu-group-${added!.id}`), [offers[0].id], 3);
  } finally { await staff.context.close(); }
});

test('pull refresh retrieves menu changes while a save locks navigation and conflicts retain the staff draft', async ({ browser }) => {
  const staff = await loginStaff(browser); let release = () => {};
  try {
    await staff.page.getByRole('button', { name: '分類・並び方を編集', exact: true }).click();
    const editor = staff.page.getByTestId('staff-menu-layout-editor');
    const localTitle = `入力中の分類-${run.slice(0, 6)}`;
    await editor.getByRole('textbox', { name: '分類1の名前', exact: true }).fill(localTitle);
    const gate = new Promise<void>(done => { release = done; });
    await staff.page.route(base + '/commerce/staff/menu-layout', async route => {
      if (route.request().method() === 'PUT') await gate;
      await route.continue();
    });
    await editor.getByTestId('menu-layout-save').click();
    await expect(staff.page.getByRole('button', { name: 'アカウントと設定を開く', exact: true })).toBeDisabled();
    await expect(staff.page.getByRole('button', { name: 'お客さんの画面へ', exact: true })).toBeDisabled();
    const original = await staffLayout();
    const changed = await request('/commerce/staff/menu-layout', token, { method: 'PUT', body: JSON.stringify({ expectedVersion: original.version,
      unassignedColumns: original.unassignedColumns, sections: original.sections.map((section, index) => index ? section : { ...section, title: '別の店舗端末の分類' }),
    }) });
    expect(changed.status).toBe(200); release();
    await expect(editor.getByText('ほかの端末で表示設定が変更されました', { exact: true })).toBeVisible();
    await expect(staff.page.getByRole('button', { name: 'アカウントと設定を開く', exact: true })).toBeEnabled();
    await expect(editor.getByTestId('menu-layout-save')).toBeDisabled();
    await expect(editor.getByRole('textbox', { name: '分類1の名前', exact: true })).toHaveValue(localTitle);
    const fresh = staff.page.waitForResponse(response => response.url() === base + '/commerce/staff/menu-layout' && response.request().method() === 'GET');
    await pull(staff.page, 'staff-scroll'); expect((await fresh).status()).toBe(200);
    await expect(editor.getByRole('textbox', { name: '分類1の名前', exact: true })).toHaveValue(localTitle);
    await editor.getByRole('button', { name: '最新の構成で編集し直す', exact: true }).click();
    await expect(editor.getByRole('textbox', { name: '分類1の名前', exact: true })).toHaveValue('別の店舗端末の分類');
    await expect(editor.getByTestId('menu-layout-save')).toBeEnabled();
    await expect(staff.page.getByRole('button', { name: '取り置き管理を更新', exact: true })).toHaveCount(0);
  } finally { release(); await staff.context.close(); }
});
