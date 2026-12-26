import { spawn } from 'node:child_process';
import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const UPDATE_VERSION = '1.8.1';
export const UPDATE_METADATA_PATH = `deployment/store.update-${UPDATE_VERSION}.json`;
export const COMMERCE_API_VERSION = 3;
export const BIRTHDAY_REWARDS_VERSION = 1;
export const PICKUP_LIFECYCLE_VERSION = 1;
export const NOTICE_PUSH_VERSION = 1;
export const STORE_CALENDAR_VERSION = 1;
export const MENU_LAYOUT_VERSION = 1;
export const SIGNUP_REWARDS_VERSION = 1;
export const PICKUP_POLICY_VERSION = '2026-12-10-1';
export const PROJECT_ID = 'b84c88d0-b923-4a2a-b144-9fe5f0528f8d';
export const BUNDLE_ID = 'jp.oneeight.tamaya.members';
export const API_URL = 'https://tamayaapp.onrender.com';
export const APP_ID = '6830628549';
export const JOURNAL_FILE = `.env.tamaya-update-${UPDATE_VERSION}.json`;
const EAS = 'eas-cli@25.3.0';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const PUBLIC_NAMES = ['EXPO_PUBLIC_API_URL', 'EXPO_PUBLIC_FIREBASE_API_KEY', 'EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN',
  'EXPO_PUBLIC_FIREBASE_PROJECT_ID', 'EXPO_PUBLIC_FIREBASE_APP_ID', 'EXPO_PUBLIC_APP_MODE', 'EXPO_PUBLIC_STORE_ID',
  'EXPO_IOS_BUNDLE_IDENTIFIER', 'RELEASE_BUSINESS_APPROVED'];

export class UpdatePreparationError extends Error {}
const fail = message => new UpdatePreparationError(message);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

async function regularFile(path, missing = false) {
  try { const info = await lstat(path); if (!info.isFile() || info.isSymbolicLink()) throw fail('必要なファイルが通常のファイルではないため停止しました。'); }
  catch (error) {
    if (missing && error.code === 'ENOENT') return false;
    if (error instanceof UpdatePreparationError) throw error;
    throw fail('玉屋アプリのフォルダーと必要なファイルを確認してください。');
  }
  return true;
}
async function jsonFile(path) {
  await regularFile(path);
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch { throw fail('設定ファイルを読み取れません。内容を変更せず停止しました。'); }
}
function projectMatches(app) {
  return app?.expo?.owner === 'oneight' && app.expo.slug === 'tamaya-members-demo'
    && app.expo.extra?.eas?.projectId === PROJECT_ID && app.expo.ios?.bundleIdentifier === BUNDLE_ID;
}

export function publicEnvironment(contents, inherited = {}) {
  let values;
  try { values = parseEnv(contents); } catch { throw fail('.envを読み取れません。内容は変更していません。'); }
  if (values.EXPO_PUBLIC_API_URL?.replace(/\/$/, '') !== API_URL
    || values.EXPO_PUBLIC_APP_MODE !== 'production'
    || values.EXPO_PUBLIC_FIREBASE_PROJECT_ID !== 'tamayaapp'
    || values.EXPO_IOS_BUNDLE_IDENTIFIER !== BUNDLE_ID
    || values.RELEASE_BUSINESS_APPROVED !== '1'
    || (values.EXPO_PUBLIC_STORE_ID && values.EXPO_PUBLIC_STORE_ID !== 'tamaya')
    || values.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL || inherited.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL
    || [values.EAS_PROJECT_ID, inherited.EAS_PROJECT_ID].some(value => value && value !== PROJECT_ID)
    || ['EXPO_PUBLIC_FIREBASE_API_KEY', 'EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN', 'EXPO_PUBLIC_FIREBASE_APP_ID'].some(name => !values[name])) {
    throw fail('既存の本番設定が玉屋アプリと一致しません。.envは変更していません。');
  }
  return { ...Object.fromEntries(PUBLIC_NAMES.filter(name => values[name] !== undefined).map(name => [name, values[name]])), EXPO_PUBLIC_STORE_ID: 'tamaya' };
}

export function compareVersions(left, right) {
  if (![left, right].every(version => typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version))) throw fail('公開バージョンの形式を確認できませんでした。');
  const a = left.split('.').map(Number), b = right.split('.').map(Number);
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return Math.sign(a[index] - b[index]);
  return 0;
}

async function requestJson(url) {
  try {
    const requestStartedAt = Date.now();
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(65_000), headers: { accept: 'application/json' } });
    const data = await response.json();
    return { status: response.status, data, elapsedMs: Date.now() - requestStartedAt };
  } catch { throw fail('外部サービスへの接続を確認できませんでした。通信が戻ってから再実行してください。'); }
}

export async function verifyBackend(expectedStore, request = requestJson) {
  try {
    const health = await request(`${API_URL}/health`);
    if (health.status === 200 && health.data?.status === 'ok'
      && (health.data.features?.amountlessStampReady !== true || health.data.features?.noticeDeletion !== true
        || health.data.features?.embeddedMemberQr !== true || health.data.features?.operationalAudit !== false)) {
      throw fail('Supabaseの既存の003_staff_confirmed_visits.sqlの適用状況と、Renderの既存サービスの最新版を確認してください。適用済みのSQLは再実行せず、更新設定を確認するまでビルドは開始しません。');
    }
    if (health.status === 200 && health.data?.status === 'ok'
      && (health.data.features?.commerceApiVersion !== COMMERCE_API_VERSION
        || health.data.features?.commerceSchemaReady !== true)) {
      throw fail('Supabaseの既存の004_commerce.sql、005_pickup_contacts.sql、006_pickup_messages.sqlの適用状況と、Renderの既存サービスの最新版を確認してください。適用済みのSQLは再実行せず、取り置き・予約チャットのAPIとDBの互換性を確認するまでビルドは開始しません。');
    }
    if (health.status === 200 && health.data?.status === 'ok'
      && health.data.features?.commerceChatReady !== true) {
      throw fail('Supabaseの既存の006_pickup_messages.sqlの適用状況と、Renderの既存サービスの最新版を確認してください。適用済みのSQLは再実行せず、チャット用DBの準備を確認するまでビルドは開始しません。');
    }
    if (health.status === 200 && health.data?.status === 'ok'
      && health.data.features?.distinctReservationNotifications !== true) {
      throw fail('既存のRenderサービスで受付可否などを区別する通知の準備を確認してください。1.3.0で確認したサーバー機能が必要です。適用済みの更新SQLを再実行する必要はありません。確認できるまでビルドは開始しません。');
    }
    if (health.status === 200 && health.data?.status === 'ok'
      && (health.data.features?.birthdayRewardsVersion !== BIRTHDAY_REWARDS_VERSION
        || health.data.features?.birthdayRewardsReady !== true)) {
      throw fail('既存の誕生日特典API・DBの準備を確認できません。1.3.0で適用したSupabaseの更新7とRenderの接続・準備状態を確認してください。適用済みの007_birthday_rewards.sqlを再実行する必要はありません。確認できるまでビルドは開始しません。');
    }
    if (health.status === 200 && health.data?.status === 'ok'
      && (health.data.features?.pickupLifecycleVersion !== PICKUP_LIFECYCLE_VERSION
        || health.data.features?.pickupLifecycleReady !== true)) {
      throw fail('既存の取り置きの再通知・自動キャンセル用APIとDBの準備を確認できません。1.3.0で適用したSupabaseの更新8とRenderの接続・準備状態を確認してください。適用済みの008_pickup_lifecycle.sqlを再実行する必要はありません。確認できるまでビルドは開始しません。');
    }
    if (health.status === 200 && health.data?.status === 'ok'
      && (health.data.features?.noticePushVersion !== NOTICE_PUSH_VERSION
        || health.data.features?.noticePushReady !== true
        || health.data.features?.calendarVersion !== STORE_CALENDAR_VERSION
        || health.data.features?.calendarReady !== true)) {
      throw fail('1.6.0で追加したお知らせ通知・営業日カレンダーの準備を確認できません。既存のSupabase更新9（009_store_updates.sql）の適用状況と、既存Renderサービスのデプロイ・通知接続を確認してください。今回必要な更新11とは別に、適用済みのSQLは再実行せず、準備が整うまでビルドは開始しません。');
    }
    if (health.status === 200 && health.data?.status === 'ok'
      && (health.data.features?.menuLayoutVersion !== MENU_LAYOUT_VERSION
        || health.data.features?.menuLayoutReady !== true)) {
      throw fail('メニューリストの分類・表示設定を保存する準備を確認できません。新しいDBバックアップを保存してからSupabaseで所有者用の deployment/tamaya-1.8.0-database.sql を実行してください。未適用の更新10と更新11をまとめて準備します。適用済みの更新1〜9は再実行せず、既存Renderサービスの最新版を確認してください。');
    }
    if (health.status === 200 && health.data?.status === 'ok'
      && (health.data.features?.signupRewardsVersion !== SIGNUP_REWARDS_VERSION
        || health.data.features?.signupRewardsReady !== true)) {
      throw fail('会員登録100円引きチケットの更新11を確認できません。新しいDBバックアップを保存してからSupabaseで所有者用の deployment/tamaya-1.8.0-database.sql を実行し、Renderの最新版を確認してください。店舗設定・利用規約と、未適用の更新10・11をまとめて準備します。適用済みのSQLは再実行しません。');
    }
    const store = await request(`${API_URL}/v1/stores/tamaya`);
    if (store.status === 200 && (store.data?.signupReward?.enabled !== true || store.data?.signupReward?.version !== 'signup-v1')) {
      throw fail('会員登録100円引きチケットの配布設定を確認できません。バックアップ取得後に所有者用の deployment/tamaya-1.8.0-database.sql で更新11と店舗設定を準備し、Renderの最新版を確認してください。');
    }
    const commerce = await request(`${API_URL}/v1/stores/tamaya/commerce/capabilities`);
    if (commerce.status === 200 && commerce.data?.menuLayoutReady !== true) {
      throw fail('メニューリストの分類・表示設定APIを確認できません。更新10を含む所有者用の deployment/tamaya-1.8.0-database.sql の適用状況と、既存Renderサービスの最新版を確認してください。更新1〜9の再実行は不要です。');
    }
    if (commerce.status === 200 && (commerce.data?.pushEnabled !== true || commerce.data?.noticePushEnabled !== true)) {
      throw fail('1.6.0のお知らせプッシュ通知の接続設定を確認できません。更新9（009_store_updates.sql）と既存Renderサービスの通知接続を確認してください。通知の準備が整うまでビルドは開始しません。');
    }
    if (commerce.status === 200 && (commerce.data?.pickupLifecycleVersion !== PICKUP_LIFECYCLE_VERSION
      || commerce.data?.pickupLifecycleReady !== true || commerce.data?.pickupPolicyVersion !== PICKUP_POLICY_VERSION)) {
      throw fail('既存の取り置きの同意対象ルールと再通知・自動キャンセルAPIを確認できません。1.3.0で確認したルール2026-12-10-1と、更新8・Renderの準備状態を確認してください。適用済みの008_pickup_lifecycle.sqlを再実行する必要はありません。npm・認証・ビルドは開始していません。');
    }
    const invalid = await request(`${API_URL}/v1/stores/tamaya/me/qr?format=unknown`);
    const stable = await request(`${API_URL}/v1/stores/tamaya/me/qr?format=stable-v2`);
    if (health.status !== 200 || health.data?.status !== 'ok' || health.data.authMode !== 'firebase'
      || store.status !== 200 || store.data?.id !== 'tamaya'
      || commerce.status !== 200 || !validCommerceCapabilities(commerce.data)
      || ['termsVersion', 'privacyVersion', 'termsText', 'privacyText', 'supportText'].some(key =>
        typeof expectedStore.legal?.[key] !== 'string' || store.data.legal?.[key] !== expectedStore.legal[key])
      || invalid.status !== 400 || invalid.data?.error?.code !== 'INVALID_REQUEST'
      || stable.status !== 401 || stable.data?.error?.code !== 'UNAUTHENTICATED') throw new Error();
    return { responseMs: health.elapsedMs, commerce: commerce.data, signupRewardsReady: true };
  } catch (error) {
    if (error instanceof UpdatePreparationError) throw error;
    throw fail('先にRenderで既存の tamayaapp.onrender.com のサービスを開き、Manual Deploy → Deploy latest commit を実行してください。完了後にこのコマンドを再実行します。新しいサービスや署名キーの作成は不要です。');
  }
}

function validCommerceCapabilities(value) {
  return object(value) && value.schemaReady === true
    && typeof value.reservationsEnabled === 'boolean' && value.pushEnabled === true && value.noticePushEnabled === true
    && value.chatEnabled === true && value.menuLayoutReady === true
    && value.pickupLifecycleReady === true && value.pickupLifecycleVersion === PICKUP_LIFECYCLE_VERSION
    && value.pickupPolicyVersion === PICKUP_POLICY_VERSION
    && value.paymentMode === 'in_store'
    && !Object.hasOwn(value, 'paymentsReady') && !Object.hasOwn(value, 'paymentMethods')
    && (value.unavailableReason === null || typeof value.unavailableReason === 'string');
}

/** Reject an old app, package, submit profile, or metadata before any build work. */
export async function verifyStagedRelease(root) {
  const app = await jsonFile(join(root, 'app.json'));
  const pkg = await jsonFile(join(root, 'package.json'));
  if (!projectMatches(app) || app.expo.version !== UPDATE_VERSION
    || pkg.name !== 'tamaya-members-demo' || pkg.version !== UPDATE_VERSION) {
    throw fail('取得した更新ソースが今回の玉屋アプリ1.8.1と一致しません。');
  }
  const eas = await jsonFile(join(root, 'eas.json'));
  const production = eas.submit?.production?.ios;
  const update = eas.submit?.update;
  if (eas.build?.production?.distribution !== 'store'
    || production?.ascAppId !== APP_ID || production.bundleIdentifier !== BUNDLE_ID
    || update?.extends !== 'production' || update.ios?.metadataPath !== UPDATE_METADATA_PATH
    || (update.ios.ascAppId && update.ios.ascAppId !== APP_ID)
    || (update.ios.bundleIdentifier && update.ios.bundleIdentifier !== BUNDLE_ID)) {
    throw fail('1.8.1の提出先と掲載情報の設定が一致しません。ビルドは開始していません。');
  }
  const metadata = await jsonFile(join(root, UPDATE_METADATA_PATH));
  if (metadata.configVersion !== 0 || metadata.apple?.version !== UPDATE_VERSION
    || metadata.apple.info?.ja?.title !== 'むさしの玉屋'
    || typeof metadata.apple.info.ja.releaseNotes !== 'string' || !metadata.apple.info.ja.releaseNotes.trim()) {
    throw fail('1.8.1の掲載情報と更新内容を確認できません。旧版の提出を避けるため停止しました。');
  }
}

export async function verifyPublishedVersion(request = requestJson) {
  let response;
  try { response = await request(`https://itunes.apple.com/lookup?id=${APP_ID}&country=jp`); }
  catch { throw fail('App Storeの公開済みバージョンを確認できません。ビルドは開始していません。'); }
  const result = response.data?.results?.find(item => String(item.trackId) === APP_ID && item.bundleId === BUNDLE_ID);
  if (response.status !== 200 || response.data?.resultCount !== 1 || !result?.version) {
    throw fail('App Storeで現在の一般公開を確認できません。App Store Connectの既存バージョンの状態を担当者へ伝えてください。ビルドは開始していません。');
  }
  if (compareVersions(result.version, UPDATE_VERSION) >= 0) throw fail('同じ、または新しいバージョンが公開済みです。二重ビルドを開始しません。');
  return result.version;
}

function processResult(command, args, { cwd, env, inherit = false } = {}) {
  return new Promise((accept, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: !inherit, stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout?.on('data', chunk => { if (output.length < 2_000_000) output += chunk; });
    // SDK/proxy errors can contain headers. Never replay their raw output.
    child.stderr?.on('data', () => {});
    child.once('error', () => reject(fail('必要なコマンドを起動できません。Node.jsとnpmを確認してください。')));
    child.once('exit', code => code === 0 ? accept(output.trim()) : reject(fail('外部コマンドが停止しました。秘密情報は表示していません。')));
  });
}
export const buildArguments = ['build', '--platform', 'ios', '--profile', 'production', '--auto-submit-with-profile', 'update',
  '--freeze-credentials', '--non-interactive', '--no-wait', '--json'];
export const notificationCredentialArguments = {
  'configure-notification-build': ['credentials:configure-build', '--platform', 'ios', '--profile', 'production'],
  'configure-notification-push': ['credentials', '--platform', 'ios'],
};
export const notificationSecurityArguments = ['--yes', `--package=${EAS}`, '--', 'node', 'scripts/enable-tamaya-push-security.mjs'];

async function execute(action, context) {
  if (action === 'check') return processResult(process.execPath, ['scripts/release-check.mjs'], context);
  const args = action === 'install' ? ['ci', '--no-audit', '--no-fund']
    : action === 'configure-notification-security' ? notificationSecurityArguments
    : ['--yes', EAS, ...(action === 'whoami' ? ['whoami'] : action === 'login' ? ['login', '--browser']
      : action === 'project' ? ['project:info'] : notificationCredentialArguments[action] ?? buildArguments)];
  const program = action === 'install' ? 'npm' : 'npx';
  const inherit = action === 'login' || action === 'configure-notification-security' || Object.hasOwn(notificationCredentialArguments, action);
  // Every command argument here is fixed by this script; paths and secrets are
  // passed via cwd/env, never interpolated into Windows command text.
  return process.platform === 'win32'
    ? processResult('cmd.exe', ['/d', '/s', '/c', `${program} ${args.join(' ')}`], { ...context, inherit })
    : processResult(program, args, { ...context, inherit });
}

async function stageRelease(ref) {
  const temporary = await mkdtemp(join(tmpdir(), 'tamaya-update-'));
  const archive = join(temporary, 'source.zip');
  try {
    const response = await fetch(`https://codeload.github.com/iichi86/tamayaapp/zip/${ref}`, { signal: AbortSignal.timeout(180_000), redirect: 'error' });
    if (!response.ok || Number(response.headers.get('content-length')) > 100_000_000) throw new Error();
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > 100_000_000) throw new Error();
    await writeFile(archive, bytes, { flag: 'wx', mode: 0o600 });
    if (process.platform === 'win32') await processResult('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ProgressPreference='SilentlyContinue'; Expand-Archive -LiteralPath $env:TAMAYA_UPDATE_ARCHIVE -DestinationPath $env:TAMAYA_UPDATE_DIRECTORY -ErrorAction Stop"],
    { env: { ...process.env, TAMAYA_UPDATE_ARCHIVE: archive, TAMAYA_UPDATE_DIRECTORY: temporary } });
    else await processResult('unzip', ['-q', archive, '-d', temporary]);
    return { root: join(temporary, `tamayaapp-${ref}`), cleanup: () => rm(temporary, { recursive: true, force: true }) };
  } catch {
    await rm(temporary, { recursive: true, force: true });
    throw fail('更新ソースを取得・展開できませんでした。元のフォルダーは変更していません。');
  }
}

async function journal(root) {
  const path = join(root, JOURNAL_FILE);
  if (!await regularFile(path, true)) return null;
  const value = await jsonFile(path);
  if (!object(value) || value.version !== UPDATE_VERSION || !['requesting', 'queued'].includes(value.state) || !/^[a-f0-9]{40}$/.test(value.ref)
    || (value.state === 'queued' && !uuid.test(value.buildId ?? ''))) throw fail('ビルド要求履歴を確認できません。新しいビルドは開始しません。');
  return value;
}

/** No source-file writes. Only a private, exclusive build-request journal is stored. */
export async function publishUpdate({ root = process.cwd(), ref, notificationTest = false, inherited = process.env, log = console.log, ports = {} } = {}) {
  if (compareVersions(process.versions.node, '24.3.0') < 0) throw fail('この更新にはNode.js 24.3.0以上が必要です。ビルドは開始していません。');
  if (!/^[a-f0-9]{40}$/.test(ref ?? '')) throw fail('今回案内された40桁の更新コミットを指定してください。');
  root = await realpath(root);
  const previous = await journal(root);
  if (previous) {
    if (previous.ref !== ref) throw fail('同じバージョンの別の更新ソースで要求履歴が残っています。EASの履歴を担当者と確認してください。二重ビルドは開始しません。');
    log(previous.state === 'queued' ? `既にビルドを予約しています：https://expo.dev/accounts/oneight/projects/tamaya-members-demo/builds/${previous.buildId}`
      : 'ビルド要求の履歴が残っています。EASのビルド履歴を担当者と確認してください。二重作成を避けるため停止します。');
    return { state: previous.state, buildId: previous.buildId, reused: true };
  }
  const source = await jsonFile(join(root, 'app.json'));
  if (!projectMatches(source)) throw fail('玉屋アプリの元のフォルダーで実行してください。');
  await regularFile(join(root, '.env'));
  const originalEnv = await readFile(join(root, '.env'), 'utf8');
  const publicValues = publicEnvironment(originalEnv, inherited);
  const request = ports.request ?? requestJson;
  const run = ports.execute ?? execute;
  log('1/4 更新ソースを別フォルダーへ準備します。元のアプリと.envは変更しません。');
  const stage = await (ports.stage ?? stageRelease)(ref);
  try {
    await verifyStagedRelease(stage.root);
    const expected = await jsonFile(join(stage.root, 'server/config/tamaya.json'));
    log('2/4 既存サーバー・DBの互換性と、App Storeの現在のバージョンを確認します。');
    const readiness = await verifyBackend(expected, request);
    if (Number.isFinite(readiness.responseMs) && readiness.responseMs >= 0) {
      log(`公開サーバーの応答確認：${(readiness.responseMs / 1000).toFixed(1)}秒（回線・サーバー起動待ちを含む）`);
    }
    log(`取り置き受付：${readiness.commerce.reservationsEnabled ? '受付設定あり' : '準備中'}、お支払い：商品受取時に店頭、プッシュ通知：${readiness.commerce.pushEnabled ? '接続設定あり' : '無効'}、予約チャット：対応API・DBあり、メニュー表示設定：対応API・DBあり。通知到達の確認結果ではありません。`);
    if (notificationTest && (readiness.commerce.reservationsEnabled !== true
      || readiness.commerce.pushEnabled !== true || readiness.commerce.pushTestEnabled !== true)) {
      throw fail('実機通知テストには、Renderの既存サービスで取り置き・プッシュ通知と自分の端末だけへのテスト通知APIを有効にする必要があります。接続設定を確認するまでビルドは開始しません。');
    }
    await verifyPublishedVersion(request);
    const childEnv = { ...inherited, ...publicValues, EAS_NO_VCS: '1', EAS_PROJECT_ROOT: stage.root };
    const context = { cwd: stage.root, env: childEnv };
    log('3/4 必要なライブラリーと既存のExpoログイン・プロジェクトを確認します。');
    await run('install', context);
    await run('check', context);
    try { await run('whoami', context); }
    catch { await run('login', context); await run('whoami', context); }
    const project = await run('project', context);
    if (typeof project !== 'string' || !project.includes(PROJECT_ID) || !project.includes('oneight/tamaya-members-demo')) throw fail('ログイン先のExpoプロジェクトを確認できません。ビルドは開始していません。');
    if (notificationTest) {
      log('玉屋アプリだけの通知送信保護を確認します。');
      try { await run('configure-notification-security', context); }
      catch { throw fail('玉屋の通知送信保護を確認できませんでした。Expoのログイン・権限・接続を確認してください。ビルドはまだ開始していません。'); }
      log('実機通知の署名設定を確認します。Appleへのログイン・2段階認証は、このパソコンのEAS画面で入力してください。');
      await run('configure-notification-build', context);
      log('次のEAS画面では production → Push Notifications: Manage your Apple Push Notifications Key → Set up your project to use Push Notifications を選びます。既存キーが使える場合は再利用し、削除・失効は行いません。設定確認後は Go back → Exit で戻ります。');
      await run('configure-notification-push', context);
      // The interactive command can also exit without setup. Successful exit is
      // not APNs readiness or handset-delivery proof; the own-device test follows.
      log('EASの通知設定操作を終えました。配信設定と実際の受信は、TestFlightの実機テストで確認します。');
    }
    if (await readFile(join(root, '.env'), 'utf8') !== originalEnv) throw fail('実行中に元の.envが変わったため、ビルドを開始せず停止しました。');
    const history = { state: 'requesting', ref, version: UPDATE_VERSION };
    try { await writeFile(join(root, JOURNAL_FILE), `${JSON.stringify(history)}\n`, { flag: 'wx', mode: 0o600 }); }
    catch { throw fail('要求履歴を安全に保存できません。二重作成を避けるためビルドを開始しません。'); }
    log('4/4 既存の署名情報を使って、ビルドとAppleへのアップロードを予約します。');
    let record;
    try {
      const parsed = JSON.parse(await run('build', context));
      const records = Array.isArray(parsed) ? parsed : [parsed];
      if (records.length !== 1) throw new Error();
      record = records[0];
      // EAS 25.3.0 emits BuildFragment (also when --auto-submit is used):
      // its linked EAS project is `app.id`, not `project.id`.
      if (!uuid.test(record?.id ?? '') || record.app?.id !== PROJECT_ID
        || record.platform !== 'IOS' || record.appIdentifier !== BUNDLE_ID
        || record.appVersion !== UPDATE_VERSION) throw new Error();
    } catch {
      throw fail('ビルド要求の結果を確認できませんでした。要求履歴を残しており、再実行しても新規作成しません。EASの履歴を担当者へ伝えてください。');
    }
    const temporary = join(root, `${JOURNAL_FILE}.tmp`);
    await writeFile(temporary, `${JSON.stringify({ ...history, state: 'queued', buildId: record.id })}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(root, JOURNAL_FILE));
    log(`ビルド状況：https://expo.dev/accounts/oneight/projects/tamaya-members-demo/builds/${record.id}`);
    log('ビルド・アップロードを予約しました。App Reviewへの審査提出と一般公開は、まだ完了していません。');
    return { state: 'queued', buildId: record.id, reused: false };
  } finally { await stage.cleanup?.(); }
}

export function parseUpdateArguments(args) {
  if (args[0] !== '--ref' || !/^[a-f0-9]{40}$/.test(args[1] ?? '')
    || !((args.length === 2) || (args.length === 3 && args[2] === '--notification-test'))) {
    throw fail('案内された --ref と40桁の更新コミットを指定してください。実機通知の準備には --notification-test を追加します。');
  }
  return { ref: args[1], notificationTest: args.length === 3 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  Promise.resolve().then(() => publishUpdate(parseUpdateArguments(process.argv.slice(2)))).catch(error => {
    console.error(error instanceof UpdatePreparationError ? error.message : '更新準備で停止しました。秘密情報は表示していません。担当者へこの状態をお知らせください。');
    process.exitCode = 1;
  });
}
