// Owner-PC diagnostic. Reads the existing project and remote public status only.
// Does not create builds, change credentials/settings, migrate SQL, or send pushes.
import { spawn } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv, stripVTControlCharacters } from 'node:util';

export const TARGET = Object.freeze({ owner: 'oneight', slug: 'tamaya-members-demo',
  projectId: 'b84c88d0-b923-4a2a-b144-9fe5f0528f8d', bundleId: 'jp.oneeight.tamaya.members',
  api: 'https://tamayaapp.onrender.com', storeId: 'tamaya', firebaseProject: 'tamayaapp', version: '1.1.0' });
const EAS = 'eas-cli@25.3.0';
const publicRoutes = [`${TARGET.api}/health`, `${TARGET.api}/v1/stores/tamaya/commerce/capabilities`];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const failure = message => new Error(message);

export function parseArguments(args) {
  let project = process.cwd(), eas = true;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--project' && args[index + 1] && !args[index + 1].startsWith('--')) project = args[++index];
    else if (args[index] === '--without-eas') eas = false;
    else throw failure('使い方: node check-notification-readiness.mjs --project "玉屋アプリのフォルダー" [--without-eas]');
  }
  return { root: resolve(project), eas };
}

async function readRegular(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1_000_000) throw failure('設定ファイルの形式を確認できません。');
  return readFile(path, 'utf8');
}

export async function inspectProject(root, inherited = process.env) {
  try {
    root = await realpath(root);
    const [appText, envText] = await Promise.all([readRegular(join(root, 'app.json')), readRegular(join(root, '.env'))]);
    const app = JSON.parse(appText)?.expo, values = parseEnv(envText);
    if (app?.owner !== TARGET.owner || app.slug !== TARGET.slug || app.extra?.eas?.projectId !== TARGET.projectId
      || app.ios?.bundleIdentifier !== TARGET.bundleId || values.EXPO_PUBLIC_API_URL?.replace(/\/$/, '') !== TARGET.api
      || values.EXPO_PUBLIC_APP_MODE !== 'production' || values.EXPO_PUBLIC_FIREBASE_PROJECT_ID !== TARGET.firebaseProject
      || values.EXPO_IOS_BUNDLE_IDENTIFIER !== TARGET.bundleId
      || (values.EXPO_PUBLIC_STORE_ID && values.EXPO_PUBLIC_STORE_ID !== TARGET.storeId)
      || values.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL || inherited.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL
      || [values.EAS_PROJECT_ID, inherited.EAS_PROJECT_ID].some(value => value && value !== TARGET.projectId)) throw new Error();
    // The original folder can legitimately retain 1.0.0: the publisher stages a
    // separate release. Its version must never be reported as the installed app.
    return { root, environment: {
      EXPO_PUBLIC_API_URL: TARGET.api, EXPO_PUBLIC_APP_MODE: 'production', EXPO_PUBLIC_STORE_ID: TARGET.storeId,
      EXPO_PUBLIC_FIREBASE_PROJECT_ID: TARGET.firebaseProject, EXPO_IOS_BUNDLE_IDENTIFIER: TARGET.bundleId,
      EAS_PROJECT_ID: TARGET.projectId,
    } };
  } catch {
    throw failure('玉屋の既存フォルダー・app.json・.envの接続先を確認できません。内容は変更していません。');
  }
}

async function requestPublicStatus(url) {
  if (!publicRoutes.includes(url)) throw failure('診断対象外の通信を停止しました。');
  try {
    const response = await fetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { accept: 'application/json' } });
    // Never print or retain raw server errors: they can include internal details.
    if (Number(response.headers.get('content-length')) > 200_000) throw new Error();
    const body = await response.text();
    if (body.length > 200_000) throw new Error();
    return { status: response.status, data: JSON.parse(body) };
  } catch { throw failure('公開サーバーの応答を確認できません。'); }
}

export const easArguments = Object.freeze({
  account: ['whoami'], project: ['project:info'],
  build: ['build:list', '--platform', 'ios', '--distribution', 'store', '--build-profile', 'production',
    '--app-identifier', TARGET.bundleId, '--limit', '1', '--non-interactive', '--json'],
});

async function runEas(action, { root, environment }, inherited) {
  const args = ['--yes', EAS, ...easArguments[action]];
  const env = { ...inherited, ...environment, CI: '1', EAS_NO_VCS: '1', EAS_PROJECT_ROOT: root,
    EXPO_NO_TELEMETRY: '1', DISABLE_EAS_ANALYTICS: '1', FORCE_COLOR: '0',
    EAS_BUILD_PLATFORM: 'ios' };
  // Do not read Android-only files left by unrelated projects on this PC.
  delete env.GOOGLE_SERVICES_JSON;
  delete env.EAS_BUILD_PROFILE;
  return new Promise((accept, reject) => {
    const child = process.platform === 'win32'
      ? spawn('cmd.exe', ['/d', '/s', '/c', `npx ${args.join(' ')}`], { cwd: root, env, windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
      : spawn('npx', args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
    let output = '', oversized = false;
    child.stdout.on('data', chunk => {
      if (output.length + chunk.length > 2_000_000) { oversized = true; child.kill(); }
      else output += chunk;
    });
    child.stderr.on('data', () => {});
    child.once('error', () => reject(failure('Expoの読み取り診断を完了できません。')));
    child.once('exit', code => code === 0 && !oversized ? accept(stripVTControlCharacters(output).trim())
      : reject(failure('Expoの読み取り診断を完了できません。')));
  });
}

export function inspectBuild(output) {
  let builds;
  try { builds = JSON.parse(output); } catch { throw failure('Expoのビルド情報を確認できません。'); }
  if (!Array.isArray(builds) || builds.length > 1) throw failure('Expoのビルド情報を確認できません。');
  if (!builds.length) return { status: 'blocked', message: 'iOS製品版のビルドがありません。' };
  const build = builds[0];
  if (!object(build) || build.app?.id !== TARGET.projectId || build.app?.slug !== TARGET.slug
    || build.app?.ownerAccount?.name !== TARGET.owner || build.appIdentifier !== TARGET.bundleId
    || build.platform !== 'IOS' || build.distribution !== 'STORE' || build.buildProfile !== 'production'
    || !['NEW', 'IN_QUEUE', 'IN_PROGRESS', 'PENDING_CANCEL', 'FINISHED', 'ERRORED', 'CANCELED'].includes(build.status)
    || !/^\d+\.\d+\.\d+$/.test(build.appVersion ?? '')) throw failure('Expoのビルドの対象を確認できません。');
  return { status: build.status === 'FINISHED' && build.appVersion === TARGET.version ? 'ok' : 'blocked',
    message: `最新iOS製品版: ${build.appVersion} / ${build.status}。TestFlight反映・端末へのインストールは別途確認。` };
}

export async function checkReadiness({ root = process.cwd(), eas = true, inherited = process.env,
  log = console.log, ports = {} } = {}) {
  const checks = [];
  const add = (name, status, message) => {
    checks.push({ name, status, message });
    log(`${status === 'ok' ? 'OK' : status === 'blocked' ? '要対応' : '未確認'} ${name}: ${message}`);
  };
  // Identity must pass before any remote requests or subprocesses.
  let project;
  try { project = await inspectProject(root, inherited); }
  catch { add('対象', 'blocked', '玉屋の既存フォルダーと本番接続先を確認してください。ファイルは変更していません。'); return { preflightReady: false, checks }; }
  add('対象', 'ok', '玉屋のアプリ・店舗・Firebase・ExpoのIDが一致。元フォルダーの版は端末の版を示しません。');
  log('公開サーバーを確認中…（通知は送信しません）');
  const request = ports.request ?? requestPublicStatus;
  const results = await Promise.allSettled(publicRoutes.map(url => request(url)));
  const health = results[0].status === 'fulfilled' ? results[0].value : null;
  const capabilities = results[1].status === 'fulfilled' ? results[1].value : null;
  const healthy = health?.status === 200 && health.data?.status === 'ok' && health.data?.authMode === 'firebase';
  add('サーバー', healthy ? 'ok' : 'blocked', healthy ? '本番APIは応答しました。' : '応答・認証方式を確認できません。');
  const feature = healthy && object(health.data.features) ? health.data.features : {};
  const schema = feature.commerceApiVersion === 3 && feature.commerceSchemaReady === true && feature.commerceChatReady === true;
  add('DB・チャット', !healthy ? 'unverified' : schema ? 'ok' : 'blocked', !healthy ? 'サーバー状態を取得できないため未確認。SQLはこの結果だけで実行しません。'
    : schema ? 'API第3版・取り置きDB・チャットDBの準備済み。'
      : '対応サーバーとSQL 004→005→006の準備状態を確認します。SQL適用前にバックアップが必要です。');
  const capsKnown = capabilities?.status === 200 && object(capabilities.data);
  const caps = capsKnown ? capabilities.data : {};
  add('取り置き', caps.schemaReady === true && caps.reservationsEnabled === true && caps.chatEnabled === true
    && caps.paymentMode === 'in_store' ? 'ok' : capsKnown ? 'blocked' : 'unverified', !capsKnown ? '受付状態を取得できないため未確認。'
      : caps.schemaReady === true && caps.reservationsEnabled === true && caps.chatEnabled === true && caps.paymentMode === 'in_store'
        ? '店頭払いの取り置き・チャットが有効。' : '取り置き・チャットの受付状態を確認してください。');
  add('通知送信', caps.pushEnabled === true ? 'ok' : capsKnown ? 'blocked' : 'unverified', !capsKnown ? '通知機能の状態を取得できないため未確認。'
    : caps.pushEnabled === true ? 'サーバーの通知機能は有効。APNsの認証成功・実機到達は未確認。'
      : 'PUSH_ENABLED・Expo送信用秘密設定などのサーバー側確認が必要です。値はチャットへ送らないでください。');
  add('自分宛てテスト', caps.pushTestEnabled === true && feature.pushTestVersion === 1 ? 'ok'
    : capsKnown && healthy ? 'blocked' : 'unverified', !capsKnown || !healthy ? '対応状態を取得できないため未確認。'
      : caps.pushTestEnabled === true && feature.pushTestVersion === 1 ? '自分の登録端末だけに送るテスト機能が利用可能。'
        : '自分宛てテスト対応サーバーの反映が必要です。タイムセールの一斉送信では代用しません。');

  if (eas) {
    log('既存のExpoログインとiOSビルドを読み取り中…（初回だけ診断用CLIの取得があります）');
    const execute = ports.execute ?? ((action, context) => runEas(action, context, inherited));
    try {
      const account = await execute('account', project);
      if (!/^oneight(?: \(authenticated using EXPO_TOKEN\))?$/.test(account.split(/\r?\n/)[0]?.trim() ?? '')) {
        add('Expo', 'blocked', '既存のExpoログインが玉屋の所有者と一致しません。切り替えは行っていません。');
      } else {
        const info = await execute('project', project);
        if (!new RegExp(`^fullName\\s+@oneight/tamaya-members-demo\\s*$`, 'm').test(info)
          || !new RegExp(`^ID\\s+${TARGET.projectId}\\s*$`, 'm').test(info)) throw new Error();
        add('Expo', 'ok', '既存ログインと対象プロジェクトが一致。');
        const build = inspectBuild(await execute('build', project));
        add('iOSビルド', build.status, build.message);
      }
    } catch { add('Expo・ビルド', 'unverified', '読み取りを完了できません。未ログイン・通信・診断用CLIの取得状況を確認してください。生の出力は表示していません。'); }
  } else add('Expo・ビルド', 'unverified', 'Expoの確認を省略しました。');
  add('実機', 'unverified', 'APNs署名・TestFlightの1.1.0・iPhoneの受信許可と実際の通知表示を、次に確認します。');
  log('診断終了。ビルド・設定変更・SQL実行・通知送信は行っていません。');
  return { preflightReady: checks.filter(check => check.name !== '実機').every(check => check.status === 'ok'), checks };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await checkReadiness(parseArguments(process.argv.slice(2)));
    process.exitCode = result.preflightReady ? 0 : 2;
  } catch { console.error('診断を開始できません。Node.js 24.3.0以上と --project の指定を確認してください。秘密値は表示していません。'); process.exitCode = 2; }
}
