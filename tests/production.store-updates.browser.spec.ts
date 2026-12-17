import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { pullToRefresh } from './helpers/pull-to-refresh.mjs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ServerMember, ServerNotice, StoreInfo } from '../shared/contracts';
import { PICKUP_POLICY_VERSION, type PickupOffer, type PickupReservation } from '../shared/commerce';
import { currentCalendarMonth, japanCalendarDate, shiftCalendarMonth, type StoreCalendarDay, type StoreCalendarMonth } from '../shared/storeCalendar';

// Real Expo UI, Firebase emulator and disposable PostgreSQL/API. The local
// service deliberately disables external push delivery. Notification enqueue,
// consent and provider behavior are covered by backend tests with a fake port.
const serverRequire = createRequire(resolve(process.cwd(), 'server/package.json'));
const { Pool } = serverRequire('pg');
const { initializeApp, getApps } = serverRequire('firebase-admin/app');
const { getAuth } = serverRequire('firebase-admin/auth');
const apiBase = 'http://127.0.0.1:3002/v1/stores/tamaya';
const authBase = 'http://127.0.0.1:9099';
const projectId = 'demo-tamaya-production';
const dbUrl = 'postgresql://tamaya_local:local-validation-only@127.0.0.1:54330/tamaya_local';
const password = 'StoreUpdatesLocalOnly-2026';
const runId = randomUUID();
const people = {
  customer: { uid: `updates-customer-${runId}`, email: `updates-customer-${runId}@example.test`, nickname: '営業日確認会員' },
  staff: { uid: `updates-staff-${runId}`, email: `updates-staff-${runId}@example.test`, nickname: '営業日確認スタッフ' },
};
const tokens: Partial<Record<keyof typeof people, string>> = {};
const members: Partial<Record<keyof typeof people, ServerMember>> = {};
const noticeIds: string[] = [];
let initialNotice: ServerNotice;
let offer: PickupOffer;
let booking: PickupReservation;
let calendarDate: string;

async function request(path: string, token?: string, init: RequestInit = {}) {
  return fetch(apiBase + path, { ...init, headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID(),
    ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers } });
}
async function signIn(email: string) {
  const response = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=local-emulator-only`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  expect(response.status).toBe(200); return (await response.json()).idToken as string;
}
async function login(browser: Browser, key: keyof typeof people): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext({ viewport: { width: 390, height: 900 } });
  const page = await context.newPage(); await page.goto('/');
  await page.getByRole('tab', { name: '会員証', exact: true }).click();
  await page.getByRole('textbox', { name: 'メールアドレス', exact: true }).fill(people[key].email);
  await page.getByLabel('パスワード', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'ログインする', exact: true }).click();
  await expect(page.getByText(`会員番号 ${members[key]!.number}`, { exact: true })).toBeVisible();
  return { page, context };
}
async function staffContents(page: Page) {
  await page.getByRole('button', { name: 'アカウントと設定を開く', exact: true }).click();
  await page.getByRole('button', { name: '店舗スタッフの画面へ', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'お店の管理', exact: true })).toBeVisible();
}
async function publicNotices(): Promise<ServerNotice[]> {
  const response = await request('/notices'); expect(response.status).toBe(200); return response.json();
}
async function calendarMonth(month: string): Promise<StoreCalendarMonth> {
  const response = await request('/calendar?month=' + month); expect(response.status).toBe(200); return response.json();
}
async function currentBooking(): Promise<PickupReservation> {
  const response = await request('/commerce/me/reservations', tokens.customer!); expect(response.status).toBe(200);
  const row = (await response.json() as PickupReservation[]).find(item => item.id === booking.id); expect(row).toBeDefined(); return row!;
}
async function noticeJobs(id: string): Promise<number> {
  const pool = new Pool({ connectionString: dbUrl });
  try { return Number((await pool.query("SELECT count(*) AS count FROM tamaya.push_deliveries WHERE store_id='tamaya' AND data->>'noticeId'=$1", [id])).rows[0].count); }
  finally { await pool.end(); }
}
function monthLabel(month: string) { const [year, number] = month.split('-').map(Number); return `${year}年${number}月`; }
async function selectCalendarMonth(calendar: Locator, month: string) {
  if (!(await calendar.getByRole('heading', { name: monthLabel(month), exact: true }).count())) {
    await calendar.getByRole('button', { name: '次の月を表示', exact: true }).click();
  }
  await expect(calendar.getByRole('heading', { name: monthLabel(month), exact: true })).toBeVisible();
}
const qr = (page: Page) => page.getByRole('img', { name: '店頭スタッフ読み取り用の会員QRコード', exact: true });
const calendarRequest = (url: string) => new URL(url).pathname === '/v1/stores/tamaya/calendar';

test.beforeAll(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  const admin = getApps().find((app: { name: string }) => app.name === 'store-updates-browser') ?? initializeApp({ projectId }, 'store-updates-browser');
  const auth = getAuth(admin);
  const store = await (await request('')).json() as StoreInfo;
  for (const key of Object.keys(people) as Array<keyof typeof people>) {
    const person = people[key]; await auth.createUser({ uid: person.uid, email: person.email, password, emailVerified: true });
    tokens[key] = await signIn(person.email);
    const response = await request('/me/register', tokens[key]!, { method: 'POST', body: JSON.stringify({ nickname: person.nickname,
      acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion }) });
    expect(response.status).toBe(200); members[key] = await response.json();
  }
  const pool = new Pool({ connectionString: dbUrl });
  try { await pool.query("INSERT INTO tamaya.staff(store_id,uid,role,active) VALUES('tamaya',$1,'staff',true)", [people.staff.uid]); }
  finally { await pool.end(); }
  const published = await request('/staff/notices', tokens.staff!, { method: 'POST', body: JSON.stringify({
    title: `営業日確認のお知らせ-${runId.slice(0, 8)}`, body: '架空の営業日確認用のお知らせです。\n' + '店頭の会員QRを見やすいまま、お知らせ全文を確認できます。'.repeat(20), notify: false,
  }) });
  expect(published.status).toBe(200); initialNotice = await published.json(); noticeIds.push(initialNotice.id);
  const product = await request('/commerce/staff/offers', tokens.staff!, { method: 'POST', body: JSON.stringify({
    name: `営業日確認のお菓子-${runId.slice(0, 8)}`, description: '営業日変更の影響を確認する架空商品です。', priceYen: 300, published: true,
  }) });
  expect(product.status).toBe(200); offer = await product.json();
  calendarDate = japanCalendarDate(Date.now() + 3 * 86_400_000);
  const reservation = await request('/commerce/me/reservations', tokens.customer!, { method: 'POST', body: JSON.stringify({
    offerId: offer.id, expectedOfferVersion: offer.version, quantity: 1, desiredPickupAt: new Date(calendarDate + 'T15:00:00+09:00').toISOString(),
    note: '', customerName: '営業日確認の架空会員', customerPhone: '09000007777', acceptedPickupPolicyVersion: PICKUP_POLICY_VERSION,
  }) });
  expect(reservation.status).toBe(200); booking = await reservation.json();
});

test.afterAll(async () => {
  const pool = new Pool({ connectionString: dbUrl });
  try {
    if (noticeIds.length) {
      await pool.query("DELETE FROM tamaya.push_deliveries WHERE store_id='tamaya' AND data->>'noticeId'=ANY($1::text[])", [noticeIds]);
      await pool.query("DELETE FROM tamaya.notices WHERE store_id='tamaya' AND id=ANY($1::uuid[])", [noticeIds]);
    }
    if (calendarDate) await pool.query("DELETE FROM tamaya.calendar_day_overrides WHERE store_id='tamaya' AND date=$1", [calendarDate]);
    if (booking?.id) {
      await pool.query("DELETE FROM tamaya.push_deliveries WHERE store_id='tamaya' AND data->>'reservationId'=$1", [booking.id]);
      await pool.query("DELETE FROM tamaya.pickup_reservations WHERE store_id='tamaya' AND id=$1", [booking.id]);
    }
    if (offer?.id) await pool.query("DELETE FROM tamaya.pickup_offers WHERE store_id='tamaya' AND id=$1", [offer.id]);
    const ids = Object.values(members).map(member => member.id);
    if (ids.length) await pool.query("DELETE FROM tamaya.members WHERE store_id='tamaya' AND id=ANY($1::uuid[])", [ids]);
    await pool.query("DELETE FROM tamaya.staff WHERE store_id='tamaya' AND uid=$1", [people.staff.uid]);
  } finally { await pool.end(); }
});

test('a late public announcement appears below an already usable home QR and its full detail returns to Home start', async ({ browser }) => {
  const customer = await login(browser, 'customer');
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  let calendarReads = 0;
  customer.page.on('request', request => { if (calendarRequest(request.url())) calendarReads++; });
  try {
    await customer.page.route(apiBase + '/notices', async route => { await gate; await route.continue(); });
    await customer.page.reload();
    await expect(qr(customer.page), 'A slow public notice read must not block the authenticated QR').toBeVisible();
    const before = await qr(customer.page).boundingBox(); expect(before).not.toBeNull();
    expect(calendarReads, 'The Home tab does not load the calendar').toBe(0);
    release();
    const preview = customer.page.getByTestId('home-notice-preview');
    await expect(preview.getByText(initialNotice.title, { exact: true })).toBeVisible();
    const after = await qr(customer.page).boundingBox(); expect(after).not.toBeNull();
    expect(Math.abs(after!.y - before!.y), 'Adding the strip must not shift the QR').toBeLessThan(2);
    for (const width of [390, 320]) {
      await customer.page.setViewportSize({ width, height: 900 });
      await expect(qr(customer.page)).toBeInViewport({ ratio: 1 });
      const image = await qr(customer.page).boundingBox(), strip = await preview.boundingBox();
      const footer = await customer.page.getByRole('tablist').boundingBox();
      expect(image && strip && footer).toBeTruthy();
      expect(strip!.y).toBeGreaterThanOrEqual(image!.y + image!.height);
      expect(image!.y + image!.height).toBeLessThan(footer!.y);
      await customer.page.screenshot({ path: test.info().outputPath(`home-announcement-${width}.png`), animations: 'disabled' });
    }
    await customer.page.getByTestId('home-notice-latest').click();
    const detail = customer.page.getByTestId('notice-detail');
    await expect(detail.getByText(initialNotice.body, { exact: true })).toBeVisible();
    await customer.page.getByTestId('sheet-scroll').evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(customer.page.getByTestId('sheet-back-button')).toBeInViewport({ ratio: 1 });
    await customer.page.getByTestId('sheet-back-button').click();
    await expect(customer.page.getByRole('dialog')).toHaveCount(0);
    await expect(customer.page.getByRole('tab', { name: 'ホーム', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => customer.page.getByTestId('customer-scroll').evaluate(element => element.scrollTop)).toBeLessThan(3);
    expect(calendarReads).toBe(0);
  } finally { release(); await customer.context.close(); }
});

test('the Shop calendar loads lazily as public information and customer selections cannot edit a day', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 320, height: 900 } });
  const page = await context.newPage(); let reads = 0; let writes = 0;
  page.on('request', request => {
    if (calendarRequest(request.url())) reads++;
    if (new URL(request.url()).pathname.includes('/staff/calendar/') && request.method() !== 'GET') writes++;
  });
  try {
    await page.goto('/'); await expect(page.getByRole('button', { name: '会員登録・ログイン', exact: true })).toBeVisible();
    expect(reads).toBe(0);
    const firstResponse = page.waitForResponse(response => calendarRequest(response.url()) && response.request().method() === 'GET');
    await page.getByRole('tab', { name: 'お店', exact: true }).click();
    const first = await firstResponse; expect(first.status()).toBe(200); const month = await first.json() as StoreCalendarMonth;
    expect(month.ready).toBe(true); expect(month.timeZone).toBe('Asia/Tokyo');
    const calendar = page.getByTestId('business-calendar-customer');
    await expect(calendar.getByRole('heading', { name: monthLabel(month.month), exact: true })).toBeVisible();
    await calendar.getByTestId(`calendar-day-${month.days[10].date}`).click();
    await expect(calendar.getByTestId('calendar-day-details')).toBeVisible();
    await calendar.getByTestId(`calendar-day-${month.days[12].date}`).click();
    expect(reads, 'Selecting already loaded public days requires no extra API request').toBe(1);
    await expect(calendar.getByRole('button', { name: 'この日を保存', exact: true })).toHaveCount(0);
    await expect(calendar.getByRole('textbox')).toHaveCount(0);
    const nextMonth = shiftCalendarMonth(month.month, 1);
    await calendar.getByRole('button', { name: '次の月を表示', exact: true }).click();
    await expect(calendar.getByRole('heading', { name: monthLabel(nextMonth), exact: true })).toBeVisible();
    await expect.poll(() => reads).toBe(2);
    expect(writes).toBe(0);
    const day = month.days[10]; const body = JSON.stringify({ expectedVersion: day.version, status: 'closed', note: '公開画面からは変更できません' });
    const anonymous = await request('/staff/calendar/' + day.date, undefined, { method: 'PUT', body }); expect(anonymous.status).toBe(401);
    const member = await request('/staff/calendar/' + day.date, tokens.customer!, { method: 'PUT', body }); expect(member.status).toBe(403);
    expect((await calendarMonth(month.month)).days.find(item => item.date === day.date)).toEqual(day);
    await page.screenshot({ path: test.info().outputPath('customer-business-calendar-320.png'), animations: 'disabled' });
  } finally { await context.close(); }
});

test('staff can publish and edit a home announcement without notifications while disabled delivery rejects notify atomically', async ({ browser }) => {
  const staff = await login(browser, 'staff');
  const title = `掲載確認のお知らせ-${runId.slice(0, 8)}`;
  try {
    await staffContents(staff.page);
    await staff.page.getByRole('button', { name: 'お知らせ', exact: true }).click();
    await staff.page.getByRole('button', { name: 'お知らせを追加', exact: true }).click();
    const dialog = staff.page.getByRole('dialog');
    await dialog.getByRole('textbox', { name: 'お知らせの見出し', exact: true }).fill(title);
    await dialog.getByRole('textbox', { name: 'お知らせの本文', exact: true }).fill('営業日のご案内をホームで確認できます。');
    await expect(dialog.getByRole('checkbox', { name: 'お知らせを通知する', exact: true })).toHaveCount(0);
    const createdResponse = staff.page.waitForResponse(response => response.url() === apiBase + '/staff/notices' && response.request().method() === 'POST');
    await dialog.getByRole('button', { name: 'お知らせを保存', exact: true }).click();
    const created = await createdResponse; expect(created.status()).toBe(200);
    expect(created.request().postDataJSON()).not.toHaveProperty('notify');
    const saved = await created.json() as ServerNotice; noticeIds.push(saved.id); expect(saved.version).toBeGreaterThan(0);
    expect((await publicNotices()).find(item => item.id === saved.id)?.title).toBe(title);
    expect(await noticeJobs(saved.id)).toBe(0);
    await staff.page.getByRole('button', { name: `「${title}」を編集`, exact: true }).click();
    const editedBody = '内容の修正だけでは、新しい通知を送信しません。';
    await dialog.getByRole('textbox', { name: 'お知らせの本文', exact: true }).fill(editedBody);
    const editedResponse = staff.page.waitForResponse(response => response.url() === apiBase + '/staff/notices/' + saved.id && response.request().method() === 'PUT');
    await dialog.getByRole('button', { name: 'お知らせを保存', exact: true }).click();
    const edited = await editedResponse; expect(edited.status()).toBe(200); const latest = await edited.json() as ServerNotice;
    expect(edited.request().postDataJSON()).not.toHaveProperty('notify'); expect(latest.version).toBe(saved.version! + 1);
    expect(await noticeJobs(saved.id)).toBe(0);
    const stale = await request('/staff/notices/' + saved.id, tokens.staff!, { method: 'PUT', body: JSON.stringify({
      title, body: '古い版による上書きはされません。', expectedVersion: saved.version, notify: false,
    }) });
    expect(stale.status).toBe(409);
    const rejectedTitle = `通知準備中の確認-${runId.slice(0, 8)}`;
    const rejected = await request('/staff/notices', tokens.staff!, { method: 'POST', body: JSON.stringify({ title: rejectedTitle, body: '未掲載の確認用です。', notify: true }) });
    expect(rejected.status).toBe(503); expect((await rejected.json()).error.code).toBe('NOTICE_PUSH_NOT_READY');
    const notices = await publicNotices(); expect(notices.some(item => item.title === rejectedTitle)).toBe(false);
    expect(notices.find(item => item.id === saved.id)?.body).toBe(editedBody); expect(await noticeJobs(saved.id)).toBe(0);
  } finally { await staff.context.close(); }
});

test('calendar saves block parent exits, preserve a pickup, enforce versions and appear in the public calendar', async ({ browser }) => {
  const staff = await login(browser, 'staff'); let release!: () => void;
  const gate = new Promise<void>(done => { release = done; }); let writes = 0; let reservationWrites = 0;
  staff.page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === '/v1/stores/tamaya/staff/calendar/' + calendarDate && request.method() === 'PUT') writes++;
    if (/\/commerce\/(?:me|staff)\/reservations(?:\/|$)/.test(path) && request.method() !== 'GET') reservationWrites++;
  });
  try {
    const month = calendarDate.slice(0, 7), initial = (await calendarMonth(month)).days.find(item => item.date === calendarDate)!;
    const before = await currentBooking(); expect(initial.version).toBe(0);
    await staffContents(staff.page); await staff.page.getByRole('button', { name: '営業日カレンダー', exact: true }).click();
    const calendar = staff.page.getByTestId('business-calendar-staff');
    await expect(calendar.getByRole('heading', { name: monthLabel(currentCalendarMonth()), exact: true })).toBeVisible();
    await selectCalendarMonth(calendar, month); await calendar.getByTestId('calendar-day-' + calendarDate).click();
    await calendar.getByRole('button', { name: '休業', exact: true }).click();
    const closedNote = `確認用の臨時休業-${runId.slice(0, 8)}`;
    await calendar.getByRole('textbox', { name: 'お客様へのご案内', exact: true }).fill(closedNote);
    const path = apiBase + '/staff/calendar/' + calendarDate;
    await staff.page.route(path, async route => { if (route.request().method() === 'PUT') await gate; await route.continue(); });
    const closedResponse = staff.page.waitForResponse(response => response.url() === path && response.request().method() === 'PUT');
    await calendar.getByRole('button', { name: 'この日を保存', exact: true }).click(); await expect.poll(() => writes).toBe(1);
    const back = staff.page.getByTestId('screen-back-button'), customerExit = staff.page.getByRole('button', { name: 'お客さんの画面へ', exact: true });
    await expect(back).toBeDisabled(); await expect(customerExit).toBeDisabled();
    await expect(staff.page.getByRole('button', { name: 'アカウントと設定を開く', exact: true })).toBeDisabled();
    await expect(calendar.getByRole('button', { name: '次の月を表示', exact: true })).toBeDisabled();
    await expect(calendar.getByRole('button', { name: 'この日を保存', exact: true })).toBeDisabled();
    await customerExit.evaluate(element => (element as HTMLElement).click());
    await calendar.getByRole('button', { name: '次の月を表示', exact: true }).evaluate(element => (element as HTMLElement).click());
    await expect(calendar).toBeVisible();
    expect((await calendarMonth(month)).days.find(item => item.date === calendarDate)).toEqual(initial);
    release(); const closed = await closedResponse; expect(closed.status()).toBe(200); const first = await closed.json() as StoreCalendarDay;
    expect(first).toMatchObject({ status: 'closed', version: 1, note: closedNote });
    await expect(back).toBeEnabled(); await expect(calendar.getByTestId('calendar-day-details').getByText(closedNote, { exact: true })).toBeVisible();
    expect(await currentBooking()).toEqual(before);
    await calendar.getByRole('button', { name: '営業', exact: true }).click();
    await calendar.getByRole('textbox', { name: '開店時刻', exact: true }).fill('10:30');
    await calendar.getByRole('textbox', { name: '閉店時刻', exact: true }).fill('16:45');
    const openNote = `確認用の営業時間-${runId.slice(0, 8)}`;
    await calendar.getByRole('textbox', { name: 'お客様へのご案内', exact: true }).fill(openNote);
    const openResponse = staff.page.waitForResponse(response => response.url() === path && response.request().method() === 'PUT');
    await calendar.getByRole('button', { name: 'この日を保存', exact: true }).click(); const opened = await openResponse; expect(opened.status()).toBe(200);
    const second = await opened.json() as StoreCalendarDay; expect(second).toMatchObject({ status: 'open', opensAt: '10:30', closesAt: '16:45', version: 2, note: openNote });
    await expect(back).toBeEnabled(); await back.click();
    await expect(staff.page.getByRole('heading', { name: 'お店の管理', exact: true })).toBeVisible();
    await expect(back).toHaveCount(0);
    await customerExit.click(); await staff.page.getByRole('tab', { name: 'お店', exact: true }).click();
    const publicCalendar = staff.page.getByTestId('business-calendar-customer');
    await expect(publicCalendar.getByRole('heading', { name: monthLabel(currentCalendarMonth()), exact: true })).toBeVisible();
    await selectCalendarMonth(publicCalendar, month); await publicCalendar.getByTestId('calendar-day-' + calendarDate).click();
    await expect(publicCalendar.getByTestId('calendar-day-details').getByText(openNote, { exact: true })).toBeVisible();
    await expect(publicCalendar.getByText('10:30〜16:45', { exact: true })).toBeVisible();
    expect(reservationWrites).toBe(0); expect(await currentBooking()).toEqual(before);
    const stale = await request('/staff/calendar/' + calendarDate, tokens.staff!, { method: 'PUT', body: JSON.stringify({ expectedVersion: 1, status: 'closed', note: '古い版では変更できません' }) });
    expect(stale.status).toBe(409);
    expect((await calendarMonth(month)).days.find(item => item.date === calendarDate)?.version).toBe(2);
    const reset = await request('/staff/calendar/' + calendarDate, tokens.staff!, { method: 'PUT', body: JSON.stringify({ expectedVersion: second.version, status: 'default', note: '' }) });
    expect(reset.status).toBe(200); const restored = await reset.json() as StoreCalendarDay;
    expect(restored).toMatchObject({ source: 'regular', version: 3, note: '' });
    const refreshed = staff.page.waitForResponse(response => calendarRequest(response.url()) && response.request().method() === 'GET');
    await pullToRefresh(staff.page);
    expect((await refreshed).status()).toBe(200);
    await expect(publicCalendar.getByTestId('calendar-day-details').getByText(openNote, { exact: true })).toHaveCount(0);
    expect(await currentBooking()).toEqual(before); expect(reservationWrites).toBe(0);
  } finally { release(); await staff.context.close(); }
});

test('a deleted announcement cannot return from an older public read when the following refresh fails', async ({ browser }) => {
  const title = `削除競合確認のお知らせ-${runId.slice(0, 8)}`;
  const created = await request('/staff/notices', tokens.staff!, { method: 'POST', body: JSON.stringify({
    title, body: '削除後に、古い取得結果から表示が戻らないことを確認します。', notify: false,
  }) });
  expect(created.status).toBe(200); const notice = await created.json() as ServerNotice; noticeIds.push(notice.id);
  const staff = await login(browser, 'staff');
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  let releaseFailures!: () => void;
  const failureGate = new Promise<void>(done => { releaseFailures = done; });
  let captured = false; let held = false; let rejectNewReads = false; let failedReads = 0;
  try {
    await staff.page.getByRole('tab', { name: 'ホーム', exact: true }).click();
    await expect(staff.page.getByTestId('home-notice-preview').getByText(title, { exact: true })).toBeVisible();
    await staffContents(staff.page); await staff.page.getByRole('button', { name: 'お知らせ', exact: true }).click();
    const remove = staff.page.getByRole('button', { name: `「${title}」を削除`, exact: true });
    await expect(remove).toBeVisible();
    await staff.page.route(apiBase + '/notices', async route => {
      if (!held) {
        held = true;
        const response = await route.fetch();
        const snapshot = await response.body();
        expect(JSON.parse(snapshot.toString()) as ServerNotice[]).toEqual(expect.arrayContaining([expect.objectContaining({ id: notice.id })]));
        captured = true;
        await gate;
        await route.fulfill({ response, body: snapshot });
        return;
      }
      if (rejectNewReads) {
        await failureGate;
        failedReads++;
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'TEMPORARY_UNAVAILABLE', message: '検証用のお知らせ取得エラーです。' } }) });
        return;
      }
      await route.continue();
    });
    await staff.page.route(apiBase + '/staff/notices/' + notice.id, async route => {
      if (route.request().method() !== 'DELETE') { await route.continue(); return; }
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      // The next reads fail before the browser receives the real deletion
      // result. The held snapshot remains an authentic pre-delete response.
      rejectNewReads = true;
      await route.fulfill({ response });
    });
    // The staff list is already loaded. A root refresh keeps that workspace
    // mounted, so deletion can finish while its older public read is pending.
    await staff.page.getByRole('button', { name: 'アカウントと設定を開く', exact: true }).click();
    await pullToRefresh(staff.page, 'sheet-scroll');
    await staff.page.getByRole('button', { name: '閉じる', exact: true }).click();
    await expect(staff.page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(() => captured).toBe(true);
    await remove.click();
    const dialog = staff.page.getByRole('dialog');
    await dialog.getByRole('button', { name: '確認してお知らせを削除', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(remove).toHaveCount(0);
    expect((await publicNotices()).some(item => item.id === notice.id)).toBe(false);
    const olderResponse = staff.page.waitForResponse(response => response.url() === apiBase + '/notices' && response.status() === 200);
    release();
    await olderResponse;
    const failedResponse = staff.page.waitForResponse(response => response.url() === apiBase + '/notices' && response.status() === 503);
    releaseFailures(); await failedResponse;
    await expect.poll(() => failedReads, 'The replacement read and any retry receive real HTTP failures instead of a newer list').toBeGreaterThanOrEqual(2);
    await staff.page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    await expect(remove, 'The deleted staff row must remain absent too').toHaveCount(0);
    await staff.page.getByRole('button', { name: 'お客さんの画面へ', exact: true }).click();
    await expect(staff.page.getByRole('tab', { name: 'ホーム', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(qr(staff.page)).toBeVisible();
    await expect(staff.page.getByTestId('refresh-error'), 'A notice-only refresh error must not cover the usable QR').toHaveCount(0);
    await expect(staff.page.getByText(title, { exact: true }), 'The old response and failed replacement must never resurrect the deleted announcement').toHaveCount(0);
    expect((await publicNotices()).some(item => item.id === notice.id)).toBe(false);
  } finally { release(); releaseFailures(); await staff.context.close(); }
});
