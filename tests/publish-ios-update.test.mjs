import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildArguments, compareVersions, notificationCredentialArguments, notificationSecurityArguments, parseUpdateArguments, publicEnvironment, publishUpdate, verifyBackend, verifyPublishedVersion, verifyStagedRelease } from '../scripts/publish-ios-update.mjs';

const ref = 'a'.repeat(40);
const project = 'b84c88d0-b923-4a2a-b144-9fe5f0528f8d';
const bundle = 'jp.oneeight.tamaya.members';
const buildId = '11111111-2222-4333-8444-555555555555';
const api = 'https://tamayaapp.onrender.com';
const app = { expo: { owner: 'oneight', slug: 'tamaya-members-demo', extra: { eas: { projectId: project } }, ios: { bundleIdentifier: bundle }, version: '1.8.1' } };
const legal = { termsVersion: '2026-12-10-2', privacyVersion: '2026-12-10-2', termsText: '正式な会員規約', privacyText: '正式な方針', supportText: '店舗へ連絡' };
const store = { id: 'tamaya', signupReward: { enabled: true, version: 'signup-v1' }, legal };
const envFile = `# Keep the complete original text.\r\nEXPO_PUBLIC_API_URL=${api}\r\nEXPO_PUBLIC_APP_MODE=production\r\nEXPO_PUBLIC_FIREBASE_PROJECT_ID=tamayaapp\r\nEXPO_PUBLIC_FIREBASE_API_KEY=public-firebase-key\r\nEXPO_PUBLIC_FIREBASE_AUTH_DOMAIN=tamayaapp.firebaseapp.com\r\nEXPO_PUBLIC_FIREBASE_APP_ID=fixture-app\r\nEXPO_IOS_BUNDLE_IDENTIFIER=${bundle}\r\nRELEASE_BUSINESS_APPROVED=1\r\nPRIVATE_DB_PASSWORD="must-never-be-copied-or-logged"\r\n`;
const journalName = '.env.tamaya-update-1.8.1.json';
const metadataPath = 'deployment/store.update-1.8.1.json';
const healthFeatures = { amountlessStampReady: true, noticeDeletion: true, embeddedMemberQr: true,
  operationalAudit: false, commerceApiVersion: 3, commerceSchemaReady: true, commerceChatReady: true,
  distinctReservationNotifications: true, birthdayRewardsVersion: 1, birthdayRewardsReady: true,
  pickupLifecycleVersion: 1, pickupLifecycleReady: true, noticePushVersion: 1, noticePushReady: true,
  calendarVersion: 1, calendarReady: true, menuLayoutVersion: 1, menuLayoutReady: true, signupRewardsVersion: 1, signupRewardsReady: true };
const capabilities = { schemaReady: true, reservationsEnabled: false, paymentMode: 'in_store',
  pushEnabled: true, noticePushEnabled: true, chatEnabled: true, menuLayoutReady: true, pickupLifecycleVersion: 1, pickupLifecycleReady: true,
  pickupPolicyVersion: '2026-12-10-1', unavailableReason: 'お取り置きは現在準備中です。' };
const readyNotificationCapabilities = { ...capabilities, reservationsEnabled: true, pushEnabled: true,
  pushTestEnabled: true, unavailableReason: null };
const buildRecord = { id: buildId, app: { id: project }, platform: 'IOS', appIdentifier: bundle, appVersion: '1.8.1' };
const eas = {
  build: { production: { distribution: 'store' } },
  submit: { production: { ios: { ascAppId: '6830628549', bundleIdentifier: bundle } },
    update: { extends: 'production', ios: { metadataPath } } },
};
const metadata = { configVersion: 0, apple: { version: '1.8.1', info: { ja: {
  title: 'むさしの玉屋', releaseNotes: 'スタンプ表示を見やすくしました。' } } } };

async function fixture(t) {
  const temporary = await mkdtemp(join(tmpdir(), 'tamaya-release-fixture-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = join(temporary, 'original'), stage = join(temporary, 'staged');
  await mkdir(root); await mkdir(join(stage, 'server/config'), { recursive: true });
  await mkdir(join(stage, 'deployment'));
  await writeFile(join(root, '.env'), envFile);
  await writeFile(join(root, 'app.json'), JSON.stringify({ ...app, expo: { ...app.expo, version: '1.0.0' } }));
  await writeFile(join(stage, 'app.json'), JSON.stringify(app));
  await writeFile(join(stage, 'package.json'), JSON.stringify({ name: 'tamaya-members-demo', version: '1.8.1' }));
  await writeFile(join(stage, 'server/config/tamaya.json'), JSON.stringify(store));
  await writeFile(join(stage, 'eas.json'), JSON.stringify(eas));
  await writeFile(join(stage, metadataPath), JSON.stringify(metadata));
  const commands = [], logs = [];
  let stageCalls = 0;
  const request = async url => {
    if (url === `${api}/health`) return { status: 200, data: { status: 'ok', authMode: 'firebase', features: healthFeatures } };
    if (url === `${api}/v1/stores/tamaya`) return { status: 200, data: store };
    if (url === `${api}/v1/stores/tamaya/commerce/capabilities`) return { status: 200, data: capabilities };
    if (url.endsWith('?format=unknown')) return { status: 400, data: { error: { code: 'INVALID_REQUEST' } } };
    if (url.endsWith('?format=stable-v2')) return { status: 401, data: { error: { code: 'UNAUTHENTICATED' } } };
    if (url.startsWith('https://itunes.apple.com/')) return { status: 200, data: { resultCount: 1, results: [{ trackId: 6830628549, bundleId: bundle, version: '1.2.0' }] } };
    assert.fail(`Unexpected test request: ${url}`);
  };
  const execute = async (action, context) => {
    commands.push({ action, context });
    if (action === 'project') return `fullName @oneight/tamaya-members-demo\nID ${project}`;
    if (action === 'build') return JSON.stringify([buildRecord]);
    return 'fixture';
  };
  return { root, stage, commands, logs, request, execute,
    args: { root, ref, inherited: { NORMAL_PC_SETTING: 'keep-normal-runtime' }, log: message => logs.push(message),
      ports: { request, execute, stage: async received => { assert.equal(received, ref); stageCalls++; return { root: stage }; } } },
    stageCalls: () => stageCalls };
}

test('stages the pinned update and queues one build without modifying or exporting source secrets', async t => {
  const f = await fixture(t);
  const before = await readFile(join(f.root, '.env'));
  assert.deepEqual(await publishUpdate(f.args), { state: 'queued', buildId, reused: false });
  assert.deepEqual(await readFile(join(f.root, '.env')), before);
  const context = f.commands.find(command => command.action === 'build').context;
  assert.equal(context.cwd, f.stage);
  assert.equal(context.env.EAS_NO_VCS, '1');
  assert.equal(context.env.EAS_PROJECT_ROOT, f.stage);
  assert.equal(context.env.NORMAL_PC_SETTING, 'keep-normal-runtime');
  assert.equal(context.env.PRIVATE_DB_PASSWORD, undefined);
  assert.equal(context.env.EXPO_PUBLIC_API_URL, api);
  assert.equal(f.logs.join('\n').includes('must-never-be-copied-or-logged'), false);
  assert.match(f.logs.join('\n'), /審査提出と一般公開は、まだ完了していません/);
  assert.deepEqual(f.commands.map(command => command.action), ['install', 'check', 'whoami', 'project', 'build']);
  const history = JSON.parse(await readFile(join(f.root, journalName), 'utf8'));
  assert.equal(history.state, 'queued'); assert.equal(history.buildId, buildId);
  await assert.rejects(readFile(join(f.stage, '.env')), { code: 'ENOENT' });
});

test('a second run reuses its journal and never stages or requests another build', async t => {
  const f = await fixture(t);
  await publishUpdate(f.args);
  const firstCount = f.commands.length;
  const result = await publishUpdate(f.args);
  assert.equal(result.reused, true); assert.equal(result.buildId, buildId);
  assert.equal(f.commands.length, firstCount); assert.equal(f.stageCalls(), 1);
});

test('an uncertain build response retains the requesting journal and prohibits a duplicate', async t => {
  const f = await fixture(t);
  f.args.ports.execute = async (action, context) => { if (action === 'build') throw new Error('secret-upstream-value'); return f.execute(action, context); };
  await assert.rejects(publishUpdate(f.args), /ビルド要求の結果を確認できません/);
  const commands = f.commands.length;
  assert.equal((await publishUpdate(f.args)).state, 'requesting');
  assert.equal(f.commands.length, commands);
  assert.equal(f.logs.join('\n').includes('secret-upstream-value'), false);
});

test('an old backend stops before any npm, authentication, or build command', async t => {
  const f = await fixture(t);
  f.args.ports.request = async url => url.endsWith('?format=unknown')
    ? { status: 401, data: { error: { code: 'UNAUTHENTICATED' } } } : f.request(url);
  await assert.rejects(publishUpdate(f.args), /先にRender/);
  assert.deepEqual(f.commands, []);
  await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
});

test('a server without the amountless migration cannot start a new app build', async t => {
  const f = await fixture(t);
  f.args.ports.request = async url => url === `${api}/health`
    ? { status: 200, data: { status: 'ok', authMode: 'firebase', features: {
      amountlessStampReady: false, noticeDeletion: true, embeddedMemberQr: true, operationalAudit: false,
    } } } : f.request(url);
  await assert.rejects(publishUpdate(f.args), /Supabase.*003_staff_confirmed_visits/);
  assert.deepEqual(f.commands, []);
  await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
});

test('an older server with no new capability flags cannot start a new app build', async t => {
  const f = await fixture(t);
  f.args.ports.request = async url => url === `${api}/health`
    ? { status: 200, data: { status: 'ok', authMode: 'firebase' } } : f.request(url);
  await assert.rejects(publishUpdate(f.args), /更新設定/);
  assert.deepEqual(f.commands, []);
});

test('mismatched source or environment stops without staging any code', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, '.env'), envFile.replace(api, 'https://other-store.example'));
  await assert.rejects(publishUpdate(f.args), /本番設定が玉屋/);
  assert.equal(f.stageCalls(), 0); assert.deepEqual(f.commands, []);
  await writeFile(join(f.root, '.env'), envFile);
  await writeFile(join(f.root, 'app.json'), JSON.stringify({ expo: { ...app.expo, extra: { eas: { projectId: 'different-project' } } } }));
  await assert.rejects(publishUpdate(f.args), /元のフォルダー/);
  assert.equal(f.stageCalls(), 0);
});

test('a staged project or version mismatch cannot run commands', async t => {
  const f = await fixture(t);
  await writeFile(join(f.stage, 'app.json'), JSON.stringify({ expo: { ...app.expo, version: '1.8.0' } }));
  await assert.rejects(publishUpdate(f.args), /更新ソースが今回/);
  assert.deepEqual(f.commands, []);
});

test('already published or unavailable App Store state cannot create a build', async t => {
  for (const version of ['1.8.1', '1.8.2', '2.0.0', null]) {
    const f = await fixture(t);
    f.args.ports.request = async url => url.startsWith('https://itunes.apple.com/')
      ? { status: 200, data: version ? { resultCount: 1, results: [{ trackId: 6830628549, bundleId: bundle, version }] } : { resultCount: 0, results: [] } }
      : f.request(url);
    await assert.rejects(publishUpdate(f.args), version ? /公開済み/ : /一般公開を確認できません/);
    assert.deepEqual(f.commands, []);
  }
});

test('the 1.8.1 binary can be prepared while the public app is 1.2.0 through 1.8.0', async t => {
  // A pending 1.3.0 App Review does not prevent a newer TestFlight upload.
  // This helper reads the public lookup only; it does not cancel an Apple review.
  for (const version of ['1.2.0', '1.3.0', '1.4.0', '1.4.1', '1.5.0', '1.5.1', '1.6.0', '1.6.1', '1.7.0', '1.8.0']) {
    const f = await fixture(t);
    f.args.ports.request = async url => url.startsWith('https://itunes.apple.com/')
      ? { status: 200, data: { resultCount: 1, results: [{ trackId: 6830628549, bundleId: bundle, version }] } }
      : f.request(url);
    assert.deepEqual(await publishUpdate(f.args), { state: 'queued', buildId, reused: false });
    assert.equal(f.commands.filter(command => command.action === 'build').length, 1);
  }
});

test('a signed-in different Expo project cannot receive the build', async t => {
  const f = await fixture(t);
  f.args.ports.execute = async (action, context) => action === 'project' ? 'fullName @other/store\nID wrong' : f.execute(action, context);
  await assert.rejects(publishUpdate(f.args), /ログイン先のExpoプロジェクト/);
  assert.equal(f.commands.some(command => command.action === 'build'), false);
  await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
});

test('expired local login invokes the owner browser login before checking the linked project', async t => {
  const f = await fixture(t);
  let whoami = 0;
  f.args.ports.execute = async (action, context) => {
    if (action === 'whoami' && whoami++ === 0) throw new Error('not-logged-in');
    return f.execute(action, context);
  };
  await publishUpdate(f.args);
  assert.equal(f.commands.filter(command => command.action === 'login').length, 1);
  assert.equal(f.commands.filter(command => command.action === 'build').length, 1);
});

test('credentials are frozen and the explicitly configured update submit profile is used', () => {
  assert.ok(buildArguments.includes('--freeze-credentials'));
  assert.ok(buildArguments.includes('--non-interactive'));
  assert.ok(buildArguments.includes('--no-wait'));
  assert.equal(buildArguments[buildArguments.indexOf('--auto-submit-with-profile') + 1], 'update');
});

test('public configuration rejects a different Firebase project, emulator, or inherited EAS target', () => {
  for (const changed of [envFile.replace('PROJECT_ID=tamayaapp', 'PROJECT_ID=other-store'), envFile + 'EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL=http://localhost:9099\n']) {
    assert.throws(() => publicEnvironment(changed), /本番設定が玉屋/);
  }
  assert.throws(() => publicEnvironment(envFile, { EAS_PROJECT_ID: 'wrong' }), /本番設定が玉屋/);
  assert.equal(compareVersions('1.10.0', '1.3.0'), 1);
});

test('an inherited different store id cannot override the Tamaya target when the file omits it', async t => {
  const f = await fixture(t);
  f.args.inherited.EXPO_PUBLIC_STORE_ID = 'another-store';
  await publishUpdate(f.args);
  const child = f.commands.find(command => command.action === 'build').context.env;
  assert.equal(child.EXPO_PUBLIC_STORE_ID, 'tamaya');
  assert.deepEqual(await readFile(join(f.root, '.env'), 'utf8'), envFile);
});

test('backend preflight rejects policy differences and never accepts HTML or a wrong error code', async t => {
  const f = await fixture(t);
  await assert.rejects(verifyBackend({ ...store, legal: { ...legal, termsText: '違う規約' } }, f.request), /先にRender/);
  await assert.rejects(verifyBackend(store, async url => url.endsWith('?format=unknown')
    ? { status: 400, data: { error: { code: 'GENERIC_PROXY_ERROR' } } } : f.request(url)), /先にRender/);
});

test('the App Store lookup must match the exact app id and bundle', async t => {
  const f = await fixture(t);
  await assert.rejects(verifyPublishedVersion(async () => ({ status: 200, data: { resultCount: 1, results: [{ trackId: 6830628549, bundleId: 'other.app', version: '1.0.0' }] } })), /一般公開を確認できません/);
  assert.equal(await verifyPublishedVersion(f.request), '1.2.0');
});

test('the actual 1.8.1 app, package, submit target and metadata agree', async () => {
  await verifyStagedRelease(fileURLToPath(new URL('..', import.meta.url)));
});

test('missing commerce protocol or migration stops before installation and build reservation', async t => {
  for (const changed of [
    { commerceApiVersion: undefined }, { commerceApiVersion: 0 }, { commerceApiVersion: 1 }, { commerceApiVersion: 2 }, { commerceApiVersion: 4 },
    { commerceSchemaReady: false }, { commerceSchemaReady: undefined },
  ]) {
    const f = await fixture(t);
    f.args.ports.request = async url => url === `${api}/health`
      ? { status: 200, data: { status: 'ok', authMode: 'firebase', features: { ...healthFeatures, ...changed } } }
      : f.request(url);
    await assert.rejects(publishUpdate(f.args), /005_pickup_contacts\.sql/);
    assert.deepEqual(f.commands, []);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  }
});

test('commerce capabilities must match contact-enabled pickup, reservation chat and in-store payment', async t => {
  for (const changed of [
    { schemaReady: false }, { reservationsEnabled: undefined },
    { chatEnabled: false }, { chatEnabled: undefined }, { chatEnabled: 'true' },
    { paymentMode: undefined }, { paymentMode: 'online' }, { paymentMode: 'card' },
    { paymentsReady: true }, { paymentsReady: false }, { paymentMethods: ['card'] }, { paymentMethods: [] },
    { unavailableReason: { private: 'must-not-be-accepted' } },
  ]) {
    const f = await fixture(t);
    f.args.ports.request = async url => url.endsWith('/commerce/capabilities')
      ? { status: 200, data: { ...capabilities, ...changed } } : f.request(url);
    await assert.rejects(publishUpdate(f.args), /先にRender/);
    assert.deepEqual(f.commands, []);
  }
});

test('contact-ready pickup without migration 006 cannot queue the chat-enabled binary', async t => {
  for (const value of [undefined, false, 'true']) {
    const f = await fixture(t);
    f.args.ports.request = async url => url === `${api}/health`
      ? { status: 200, data: { status: 'ok', authMode: 'firebase', features: { ...healthFeatures, commerceChatReady: value } } }
      : f.request(url);
    await assert.rejects(publishUpdate(f.args), /006_pickup_messages\.sql/);
    assert.deepEqual(f.commands, []);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  }
});

test('missing or disabled distinct reservation notifications stops before staging dependencies or a build', async t => {
  for (const value of [undefined, false, 'true']) {
    const f = await fixture(t);
    f.args.ports.request = async url => url === `${api}/health`
      ? { status: 200, data: { status: 'ok', authMode: 'firebase', features: { ...healthFeatures, distinctReservationNotifications: value } } }
      : f.request(url);
    await assert.rejects(publishUpdate(f.args), /受付可否などを区別する通知/);
    assert.deepEqual(f.commands, []);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  }
});

test('birthday readiness and the exact birthday protocol are required before dependencies or build reservation', async t => {
  for (const changed of [
    { birthdayRewardsVersion: undefined }, { birthdayRewardsVersion: 0 }, { birthdayRewardsVersion: 2 },
    { birthdayRewardsVersion: '1' }, { birthdayRewardsReady: undefined },
    { birthdayRewardsReady: false }, { birthdayRewardsReady: 'true' },
  ]) {
    const f = await fixture(t);
    f.args.ports.request = async url => url === `${api}/health`
      ? { status: 200, data: { status: 'ok', authMode: 'firebase', features: { ...healthFeatures, ...changed } } }
      : f.request(url);
    await assert.rejects(publishUpdate(f.args), /更新7.*007_birthday_rewards\.sqlを再実行する必要はありません/);
    assert.deepEqual(f.commands, []);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  }
});

test('pickup lifecycle version and readiness stop before dependencies, authentication, or build', async t => {
  for (const changed of [
    { pickupLifecycleVersion: undefined }, { pickupLifecycleVersion: 0 }, { pickupLifecycleVersion: 2 },
    { pickupLifecycleVersion: '1' }, { pickupLifecycleReady: undefined },
    { pickupLifecycleReady: false }, { pickupLifecycleReady: 'true' },
  ]) {
    const f = await fixture(t);
    f.args.ports.request = async url => url === `${api}/health`
      ? { status: 200, data: { status: 'ok', authMode: 'firebase', features: { ...healthFeatures, ...changed } } }
      : f.request(url);
    await assert.rejects(publishUpdate(f.args), /更新8.*008_pickup_lifecycle\.sqlを再実行する必要はありません/);
    assert.deepEqual(f.commands, []);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  }
});

test('pickup lifecycle capabilities require the exact acknowledged policy before dependencies or login', async t => {
  for (const changed of [
    { pickupLifecycleVersion: undefined }, { pickupLifecycleVersion: 2 }, { pickupLifecycleVersion: '1' },
    { pickupLifecycleReady: undefined }, { pickupLifecycleReady: false }, { pickupLifecycleReady: 'true' },
    { pickupPolicyVersion: undefined }, { pickupPolicyVersion: 'older-policy' },
  ]) {
    const f = await fixture(t);
    f.args.ports.request = async url => url.endsWith('/commerce/capabilities')
      ? { status: 200, data: { ...capabilities, ...changed } } : f.request(url);
    await assert.rejects(publishUpdate(f.args), /同意対象ルール.*008_pickup_lifecycle\.sql/);
    assert.deepEqual(f.commands, []);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  }
});

test('store updates require the exact announcement and calendar readiness before dependencies or a build', async t => {
  for (const changed of [
    { noticePushVersion: undefined }, { noticePushVersion: 0 }, { noticePushVersion: 2 }, { noticePushVersion: '1' },
    { noticePushReady: undefined }, { noticePushReady: false }, { noticePushReady: 'true' },
    { calendarVersion: undefined }, { calendarVersion: 0 }, { calendarVersion: 2 }, { calendarVersion: '1' },
    { calendarReady: undefined }, { calendarReady: false }, { calendarReady: 'true' },
  ]) {
    const f = await fixture(t);
    f.args.ports.request = async url => url === `${api}/health`
      ? { status: 200, data: { status: 'ok', authMode: 'firebase', features: { ...healthFeatures, ...changed } } }
      : f.request(url);
    await assert.rejects(publishUpdate(f.args), /1\.6\.0.*お知らせ通知.*009_store_updates\.sql/);
    assert.deepEqual(f.commands, []);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  }
});

test('store announcement delivery configuration must be enabled before dependencies or build reservation', async t => {
  for (const changed of [
    { pushEnabled: undefined }, { pushEnabled: false }, { pushEnabled: 'true' },
    { noticePushEnabled: undefined }, { noticePushEnabled: false }, { noticePushEnabled: 'true' },
  ]) {
    const f = await fixture(t);
    f.args.ports.request = async url => url.endsWith('/commerce/capabilities')
      ? { status: 200, data: { ...capabilities, ...changed } } : f.request(url);
    await assert.rejects(publishUpdate(f.args), /お知らせプッシュ通知.*更新9/);
    assert.deepEqual(f.commands, []);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  }
});

test('custom menu layout requires exact API and DB readiness before dependencies, login or a new build', async t => {
  for (const changed of [
    { menuLayoutVersion: undefined }, { menuLayoutVersion: 0 }, { menuLayoutVersion: 2 }, { menuLayoutVersion: '1' },
    { menuLayoutReady: undefined }, { menuLayoutReady: false }, { menuLayoutReady: 'true' },
  ]) {
    const f = await fixture(t);
    f.args.ports.request = async url => url === `${api}/health`
      ? { status: 200, data: { status: 'ok', authMode: 'firebase', features: { ...healthFeatures, ...changed } } }
      : f.request(url);
    await assert.rejects(publishUpdate(f.args), /メニューリスト.*tamaya-1\.8\.0-database\.sql/);
    assert.deepEqual(f.commands, []);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  }
});

test('custom menu layout capability must be ready before a new native build is queued', async t => {
  for (const value of [undefined, false, 'true']) {
    const f = await fixture(t);
    f.args.ports.request = async url => url.endsWith('/commerce/capabilities')
      ? { status: 200, data: { ...capabilities, menuLayoutReady: value } } : f.request(url);
    await assert.rejects(publishUpdate(f.args), /メニューリスト.*更新10.*tamaya-1\.8\.0-database\.sql/);
    assert.deepEqual(f.commands, []);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  }
});

test('a compatible backend can keep pickup disabled while store-announcement push is ready', async t => {
  const f = await fixture(t);
  await publishUpdate(f.args);
  assert.match(f.logs.join('\n'), /取り置き受付：準備中、お支払い：商品受取時に店頭、プッシュ通知：接続設定あり/);
  assert.match(f.logs.join('\n'), /通知到達の確認結果ではありません/);
  assert.match(f.logs.join('\n'), /予約チャット：対応API・DBあり/);
  assert.match(f.logs.join('\n'), /メニュー表示設定：対応API・DBあり/);
  assert.equal(f.commands.filter(command => command.action === 'build').length, 1);
});

test('pickup can be enabled without requiring online payments', async t => {
  const f = await fixture(t);
  f.args.ports.request = async url => url.endsWith('/commerce/capabilities')
    ? { status: 200, data: { ...capabilities, reservationsEnabled: true, unavailableReason: null } } : f.request(url);
  await publishUpdate(f.args);
  assert.match(f.logs.join('\n'), /取り置き受付：受付設定あり、お支払い：商品受取時に店頭、プッシュ通知：接続設定あり/);
  assert.equal(f.commands.filter(command => command.action === 'build').length, 1);
});

test('configured push is reported as configuration rather than successful live delivery', async t => {
  const f = await fixture(t);
  f.args.ports.request = async url => url.endsWith('/commerce/capabilities')
    ? { status: 200, data: { ...capabilities, reservationsEnabled: true,
      pushEnabled: true, unavailableReason: null } } : f.request(url);
  await publishUpdate(f.args);
  assert.match(f.logs.join('\n'), /お支払い：商品受取時に店頭、プッシュ通知：接続設定あり/);
  assert.match(f.logs.join('\n'), /通知到達の確認結果ではありません/);
});

test('signup coupons require update 11 readiness and the exact approved program before any build work', async t => {
  for (const changed of [
    { signupRewardsVersion: undefined }, { signupRewardsVersion: 0 }, { signupRewardsVersion: 2 }, { signupRewardsVersion: '1' },
    { signupRewardsReady: undefined }, { signupRewardsReady: false }, { signupRewardsReady: 'true' },
  ]) {
    const f = await fixture(t);
    f.args.ports.request = async url => url === `${api}/health`
      ? { status: 200, data: { status: 'ok', authMode: 'firebase', features: { ...healthFeatures, ...changed } } } : f.request(url);
    await assert.rejects(publishUpdate(f.args), /会員登録100円.*更新11.*tamaya-1\.8\.0-database\.sql/);
    assert.deepEqual(f.commands, []);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  }
  for (const signupReward of [undefined, { enabled: false, version: 'signup-v1' }, { enabled: true, version: 'unknown' }]) {
    const f = await fixture(t);
    f.args.ports.request = async url => url === `${api}/v1/stores/tamaya`
      ? { status: 200, data: { ...store, signupReward } } : f.request(url);
    await assert.rejects(publishUpdate(f.args), /会員登録100円.*配布設定/);
    assert.deepEqual(f.commands, []);
  }
});

test('a stale package, metadata version or submit profile cannot queue the 1.8.1 update', async t => {
  const mutations = [
    ['package.json', { name: 'tamaya-members-demo', version: '1.8.0' }],
    [metadataPath, { ...metadata, apple: { ...metadata.apple, version: '1.8.0' } }],
    ['eas.json', { ...eas, submit: { ...eas.submit, update: { extends: 'production', ios: { metadataPath: 'deployment/store.update-1.8.0.json' } } } }],
    ['package.json', { name: 'tamaya-members-demo', version: '1.0.2' }],
    [metadataPath, { ...metadata, apple: { ...metadata.apple, version: '1.0.2' } }],
    ['eas.json', { ...eas, submit: { ...eas.submit, update: { extends: 'production', ios: { metadataPath: 'deployment/store.update-1.0.2.json' } } } }],
    ['eas.json', { ...eas, submit: { ...eas.submit, update: { extends: 'production', ios: { metadataPath, ascAppId: 'wrong-app' } } } }],
    ['eas.json', { ...eas, submit: { ...eas.submit, update: { extends: 'production', ios: { metadataPath, bundleIdentifier: 'other.app' } } } }],
    ['eas.json', { ...eas, build: { production: { distribution: 'internal' } } }],
  ];
  for (const [path, contents] of mutations) {
    const f = await fixture(t);
    await writeFile(join(f.stage, path), JSON.stringify(contents));
    await assert.rejects(publishUpdate(f.args), /1\.8\.1/);
    assert.deepEqual(f.commands, []);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  }
});

test('old 1.0.2, 1.1.0, 1.2.0, 1.3.0, 1.4.0, 1.4.1, 1.5.0, 1.5.1, 1.6.0, 1.6.1, 1.7.0 and 1.8.0 journals are preserved and do not replace the new update journal', async t => {
  const f = await fixture(t);
  const oldJournals = ['1.0.2', '1.1.0', '1.2.0', '1.3.0', '1.4.0', '1.4.1', '1.5.0', '1.5.1', '1.6.0', '1.6.1', '1.7.0', '1.8.0'].map(version => ({
    file: `.env.tamaya-update-${version}.json`,
    contents: JSON.stringify({ state: 'queued', ref: 'b'.repeat(40), version, buildId }),
  }));
  for (const previous of oldJournals) await writeFile(join(f.root, previous.file), previous.contents);
  await publishUpdate(f.args);
  for (const previous of oldJournals) assert.equal(await readFile(join(f.root, previous.file), 'utf8'), previous.contents);
  assert.equal(JSON.parse(await readFile(join(f.root, journalName), 'utf8')).version, '1.8.1');
});

test('a mismatched journal version or different pinned source cannot be silently reused', async t => {
  const wrongVersion = await fixture(t);
  await writeFile(join(wrongVersion.root, journalName), JSON.stringify({ state: 'queued', ref, version: '1.0.2', buildId }));
  await assert.rejects(publishUpdate(wrongVersion.args), /要求履歴/);
  assert.equal(wrongVersion.stageCalls(), 0);
  const differentRef = await fixture(t);
  await publishUpdate(differentRef.args);
  const commands = differentRef.commands.length;
  await assert.rejects(publishUpdate({ ...differentRef.args, ref: 'b'.repeat(40) }), /別の更新ソース/);
  assert.equal(differentRef.commands.length, commands);
});

test('a build response must prove the exact app version and project or retain its uncertain journal', async t => {
  for (const record of [
    { ...buildRecord, appVersion: '1.0.2' },
    { ...buildRecord, app: { id: 'other-project' } },
    { ...buildRecord, app: undefined },
    { ...buildRecord, appVersion: undefined },
    { ...buildRecord, platform: 'ANDROID' },
    { ...buildRecord, appIdentifier: 'other.app' },
    { ...buildRecord, app: undefined, project: { id: project } },
  ]) {
    const f = await fixture(t);
    f.args.ports.execute = async (action, context) => {
      const output = await f.execute(action, context);
      return action === 'build' ? JSON.stringify([record]) : output;
    };
    await assert.rejects(publishUpdate(f.args), /ビルド要求の結果を確認できません/);
    assert.equal((await publishUpdate(f.args)).state, 'requesting');
    assert.equal(f.commands.filter(command => command.action === 'build').length, 1);
  }
});

test('notification-test requires actual enabled capabilities before npm or interactive credentials', async t => {
  for (const changed of [
    { reservationsEnabled: false }, { pushEnabled: false }, { pushTestEnabled: false },
    { pushTestEnabled: undefined }, { pushTestEnabled: 'true' },
  ]) {
    const f = await fixture(t);
    f.args.notificationTest = true;
    f.args.ports.request = async url => url.endsWith('/commerce/capabilities')
      ? { status: 200, data: { ...readyNotificationCapabilities, ...changed } } : f.request(url);
    await assert.rejects(publishUpdate(f.args), Object.hasOwn(changed, 'pushEnabled') ? /お知らせプッシュ通知/ : /実機通知テストには/);
    assert.deepEqual(f.commands, []);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  }
});

test('notification-test stages both interactive credential steps before its frozen build and preserves source', async t => {
  const f = await fixture(t);
  const originalApp = await readFile(join(f.root, 'app.json'));
  f.args.notificationTest = true;
  f.args.ports.request = async url => url.endsWith('/commerce/capabilities')
    ? { status: 200, data: readyNotificationCapabilities } : f.request(url);
  f.args.ports.execute = async (action, context) => {
    if (action.startsWith('configure-notification-')) {
      await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
      assert.equal(context.cwd, f.stage);
      assert.equal(context.env.EXPO_PUBLIC_API_URL, api);
      assert.equal(context.env.PRIVATE_DB_PASSWORD, undefined);
    }
    return f.execute(action, context);
  };
  assert.deepEqual(await publishUpdate(f.args), { state: 'queued', buildId, reused: false });
  assert.deepEqual(f.commands.map(command => command.action), [
    'install', 'check', 'whoami', 'project', 'configure-notification-security', 'configure-notification-build', 'configure-notification-push', 'build',
  ]);
  assert.deepEqual(await readFile(join(f.root, 'app.json')), originalApp);
  assert.equal(await readFile(join(f.root, '.env'), 'utf8'), envFile);
  assert.match(f.logs.join('\n'), /削除・失効は行いません/);
  assert.match(f.logs.join('\n'), /実際の受信は、TestFlightの実機テストで確認/);
  const count = f.commands.length;
  assert.equal((await publishUpdate(f.args)).reused, true);
  assert.equal(f.commands.length, count);
  assert.equal(f.stageCalls(), 1);
});

test('failed interactive credential setup never creates a build-request journal', async t => {
  for (const failed of ['configure-notification-build', 'configure-notification-push']) {
    const f = await fixture(t);
    f.args.notificationTest = true;
    f.args.ports.request = async url => url.endsWith('/commerce/capabilities')
      ? { status: 200, data: readyNotificationCapabilities } : f.request(url);
    f.args.ports.execute = async (action, context) => {
      if (action === failed) throw new Error('fixture cancelled');
      return f.execute(action, context);
    };
    await assert.rejects(publishUpdate(f.args), /fixture cancelled/);
    assert.equal(f.commands.some(command => command.action === 'build'), false);
    await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
    assert.equal(await readFile(join(f.root, '.env'), 'utf8'), envFile);
  }
});

test('failed app-only push security stops before credentials or build without revealing upstream data', async t => {
  const f = await fixture(t);
  f.args.notificationTest = true;
  f.args.ports.request = async url => url.endsWith('/commerce/capabilities')
    ? { status: 200, data: readyNotificationCapabilities } : f.request(url);
  f.args.ports.execute = async (action, context) => {
    if (action === 'configure-notification-security') throw new Error('private-upstream-token');
    return f.execute(action, context);
  };
  await assert.rejects(publishUpdate(f.args), error => /通知送信保護を確認できません/.test(error.message)
    && !error.message.includes('private-upstream-token'));
  assert.equal(f.commands.some(command => command.action.startsWith('configure-notification-') || command.action === 'build'), false);
  await assert.rejects(readFile(join(f.root, journalName)), { code: 'ENOENT' });
  assert.equal(await readFile(join(f.root, '.env'), 'utf8'), envFile);
});

test('notification setup uses supported EAS interactive commands and keeps noninteractive build frozen', () => {
  assert.deepEqual(notificationSecurityArguments, ['--yes', '--package=eas-cli@25.3.0', '--', 'node', 'scripts/enable-tamaya-push-security.mjs']);
  assert.deepEqual(notificationCredentialArguments['configure-notification-build'],
    ['credentials:configure-build', '--platform', 'ios', '--profile', 'production']);
  assert.deepEqual(notificationCredentialArguments['configure-notification-push'], ['credentials', '--platform', 'ios']);
  for (const args of Object.values(notificationCredentialArguments)) {
    assert.equal(args.includes('--non-interactive'), false);
    assert.equal(args.includes('--json'), false);
  }
  assert.ok(buildArguments.includes('--freeze-credentials'));
  assert.ok(buildArguments.includes('--non-interactive'));
});

test('the CLI accepts only a pinned reference and the explicit optional notification-test flag', () => {
  assert.deepEqual(parseUpdateArguments(['--ref', ref]), { ref, notificationTest: false });
  assert.deepEqual(parseUpdateArguments(['--ref', ref, '--notification-test']), { ref, notificationTest: true });
  for (const args of [[], ['--ref', 'main'], ['--ref', ref, '--unknown'],
    ['--ref', ref, '--notification-test', '--notification-test'], ['--notification-test', '--ref', ref]]) {
    assert.throws(() => parseUpdateArguments(args), /40桁/);
  }
});
