import { spawn } from 'node:child_process';
import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

export const TARGET = Object.freeze({
  version: '1.8.0', owner: 'oneight', slug: 'tamaya-members-demo',
  projectId: 'b84c88d0-b923-4a2a-b144-9fe5f0528f8d', packageName: 'jp.oneeight.tamaya.members',
  firebaseProject: 'tamayaapp', api: 'https://tamayaapp.onrender.com',
});
const EAS = 'eas-cli@25.3.0';
const GOOGLE_FILE = '.env.android-google-services.json';
const REF = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const PUBLIC_NAMES = ['EXPO_PUBLIC_API_URL', 'EXPO_PUBLIC_FIREBASE_API_KEY', 'EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN',
  'EXPO_PUBLIC_FIREBASE_PROJECT_ID', 'EXPO_PUBLIC_FIREBASE_APP_ID', 'EXPO_PUBLIC_APP_MODE',
  'EXPO_PUBLIC_STORE_ID', 'RELEASE_BUSINESS_APPROVED'];
const PROCESS_NAMES = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'USERNAME', 'USER',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'CI', 'EXPO_TOKEN',
  'EXPO_NO_TELEMETRY', 'EXPO_OFFLINE', 'DISABLE_EAS_ANALYTICS']);
class AndroidPreparationError extends Error {}
const fail = message => new AndroidPreparationError(message);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const journalName = profile => `.env.tamaya-android-${TARGET.version}-${profile}.json`;

function validProfile(profile) {
  if (profile !== 'preview' && profile !== 'production') throw fail('Androidのprofileは preview または production を指定してください。');
  return profile;
}
export function buildArguments(profile) {
  return ['build', '--platform', 'android', '--profile', validProfile(profile), '--freeze-credentials',
    '--non-interactive', '--no-wait', '--json'];
}

export function parseAndroidArguments(args) {
  const values = { profile: 'preview', configure: false, check: false };
  const seen = new Set();
  const fields = { '--ref': 'ref', '--google-services': 'googleServices', '--project': 'root', '--profile': 'profile' };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (seen.has(flag)) throw fail('同じオプションを重複して指定しないでください。');
    seen.add(flag);
    if (flag === '--configure' || flag === '--check') values[flag.slice(2)] = true;
    else if (Object.hasOwn(fields, flag) && typeof args[index + 1] === 'string' && args[index + 1].trim()
      && !args[index + 1].startsWith('--')) values[fields[flag]] = args[++index];
    else throw fail('案内された --ref、--google-services、必要な --project と --profile を指定してください。');
  }
  if (!REF.test(values.ref ?? '') || !values.googleServices || (values.configure && values.check)) {
    throw fail('40桁の更新コミットとAndroid用google-services.jsonを指定してください。--configure と --check は同時に使えません。');
  }
  validProfile(values.profile);
  return values;
}

async function regularFile(path, missing = false, maximum = null) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || (maximum !== null && info.size > maximum)) {
      throw fail('必要なファイルが通常のファイルではないか、大きすぎるため停止しました。');
    }
  } catch (error) {
    if (missing && error.code === 'ENOENT') return false;
    if (error instanceof AndroidPreparationError) throw error;
    throw fail('玉屋アプリのフォルダーと必要なファイルを確認してください。');
  }
  return true;
}
async function jsonFile(path) {
  await regularFile(path, false, 2_000_000);
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch { throw fail('設定ファイルを読み取れません。内容は表示せず停止しました。'); }
}
function sourceIdentity(app) {
  const value = app?.expo;
  return value?.owner === TARGET.owner && value.slug === TARGET.slug && value.extra?.eas?.projectId === TARGET.projectId
    && (value.ios?.bundleIdentifier === undefined || value.ios.bundleIdentifier === TARGET.packageName)
    && (value.android?.package === undefined || value.android.package === TARGET.packageName);
}
function publicEnvironment(contents, inherited) {
  let values;
  try { values = parseEnv(contents.replace(/^\uFEFF/, '')); }
  catch { throw fail('.envを読み取れません。内容は変更していません。'); }
  if (values.EXPO_PUBLIC_API_URL?.replace(/\/$/, '') !== TARGET.api
    || values.EXPO_PUBLIC_APP_MODE !== 'production' || values.EXPO_PUBLIC_FIREBASE_PROJECT_ID !== TARGET.firebaseProject
    || values.RELEASE_BUSINESS_APPROVED !== '1' || (values.EXPO_PUBLIC_STORE_ID && values.EXPO_PUBLIC_STORE_ID !== 'tamaya')
    || (values.EXPO_IOS_BUNDLE_IDENTIFIER && values.EXPO_IOS_BUNDLE_IDENTIFIER !== TARGET.packageName)
    || values.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL || inherited.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL
    || [values.EAS_PROJECT_ID, inherited.EAS_PROJECT_ID].some(value => value && value !== TARGET.projectId)
    || ['EXPO_PUBLIC_FIREBASE_API_KEY', 'EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN', 'EXPO_PUBLIC_FIREBASE_APP_ID'].some(name => !values[name])
    || PUBLIC_NAMES.some(name => values[name] !== undefined && /[\u0000-\u001f\u007f]/.test(values[name]))) {
    throw fail('既存の本番接続設定が玉屋アプリと一致しません。.envは変更していません。');
  }
  return { ...Object.fromEntries(PUBLIC_NAMES.filter(name => values[name] !== undefined).map(name => [name, values[name]])),
    EXPO_PUBLIC_API_URL: TARGET.api, EXPO_PUBLIC_STORE_ID: 'tamaya' };
}
async function googleFile(path) {
  await regularFile(path, false, 1_000_000);
  const bytes = await readFile(path);
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    const number = value.project_info?.project_number;
    const clients = Array.isArray(value.client) ? value.client.filter(client => client?.client_info?.android_client_info?.package_name === TARGET.packageName) : [];
    const client = clients[0];
    if (value.type === 'service_account' || ['private_key', 'private_key_id', 'client_email'].some(key => Object.hasOwn(value, key))
      || value.project_info?.project_id !== TARGET.firebaseProject || typeof number !== 'string' || !/^[1-9][0-9]{5,29}$/.test(number)
      || clients.length !== 1 || typeof client?.client_info?.mobilesdk_app_id !== 'string'
      || !new RegExp(`^1:${number}:android:[a-f0-9]{16,64}$`, 'i').test(client.client_info.mobilesdk_app_id)
      || !Array.isArray(client.api_key) || !client.api_key.length
      || !client.api_key.every(key => typeof key?.current_key === 'string' && /^AIza[A-Za-z0-9_-]{35}$/.test(key.current_key))) throw new Error();
  } catch { throw fail('玉屋のAndroidアプリ用google-services.jsonを確認してください。管理者用JSONや別アプリの設定は使用できません。内容は表示していません。'); }
  return bytes;
}
function childEnvironment(inherited, publicValues, root, profile) {
  const safe = Object.fromEntries(Object.entries(inherited).filter(([key, value]) => typeof value === 'string'
    && (PROCESS_NAMES.has(key.toUpperCase()) || /^npm_config_(?:cache|registry|proxy|https_proxy|cafile|strict_ssl|userconfig)$/i.test(key))));
  return { ...safe, ...publicValues, GOOGLE_SERVICES_JSON: GOOGLE_FILE,
    EAS_PROJECT_ID: TARGET.projectId, EAS_NO_VCS: '1', EAS_PROJECT_ROOT: root,
    EAS_BUILD_PLATFORM: 'android', EAS_BUILD_PROFILE: profile };
}

async function verifyStagedRelease(root) {
  const app = await jsonFile(join(root, 'app.json')), pkg = await jsonFile(join(root, 'package.json'));
  if (!sourceIdentity(app) || app.expo.version !== TARGET.version || app.expo.android?.package !== TARGET.packageName
    || pkg.name !== TARGET.slug || pkg.version !== TARGET.version) throw fail('取得したAndroid更新ソースが玉屋アプリ1.8.0と一致しません。');
  const eas = await jsonFile(join(root, 'eas.json'));
  const production = eas.build?.production, preview = eas.build?.preview;
  if (eas.cli?.appVersionSource !== 'remote' || production?.distribution !== 'store' || production?.environment !== 'production'
    || production?.env?.EXPO_PUBLIC_APP_MODE !== 'production' || production?.android?.buildType !== 'app-bundle'
    || preview?.extends !== 'production' || preview?.distribution !== 'internal' || preview?.android?.buildType !== 'apk'
    || (preview.environment !== undefined && preview.environment !== 'production')
    || (preview.env?.EXPO_PUBLIC_APP_MODE !== undefined && preview.env.EXPO_PUBLIC_APP_MODE !== 'production')) {
    throw fail('Androidの本番AAB・実機確認用APK・production環境の設定が一致しません。');
  }
  const store = await jsonFile(join(root, 'server/config/tamaya.json'));
  if (store.id !== 'tamaya' || ['termsVersion', 'privacyVersion', 'termsText', 'privacyText', 'supportText'].some(key => typeof store.legal?.[key] !== 'string' || !store.legal[key])) {
    throw fail('玉屋の店舗情報と公開規約を確認できません。');
  }
  return store;
}

function processResult(command, args, { cwd, env, inherit = false } = {}) {
  return new Promise((accept, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: !inherit, stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout?.on('data', chunk => { if (output.length < 2_000_000) output += chunk; });
    child.stderr?.on('data', () => {});
    child.once('error', () => reject(fail('必要なコマンドを起動できません。Node.jsとnpmを確認してください。')));
    child.once('exit', code => code === 0 ? accept(output.trim()) : reject(fail('外部コマンドが停止しました。秘密情報は表示していません。')));
  });
}
async function execute(action, context) {
  if (action === 'check') return processResult(process.execPath, ['scripts/release-check.mjs', '--build'], context);
  const operations = {
    whoami: ['whoami'], login: ['login', '--browser'], project: ['project:info'],
    'configure-file': ['env:set', '--environment', 'production', '--scope', 'project', '--name', 'GOOGLE_SERVICES_JSON',
      '--type', 'file', '--value', GOOGLE_FILE, '--visibility', 'secret', '--non-interactive'],
    'configure-build': ['credentials:configure-build', '--platform', 'android', '--profile', context.profile],
    'configure-push': ['credentials', '--platform', 'android'],
    build: buildArguments(context.profile),
  };
  if (action !== 'install' && !Object.hasOwn(operations, action)) throw fail('Android準備の操作を確認できません。');
  const program = action === 'install' ? 'npm' : 'npx';
  const args = action === 'install' ? ['ci', '--no-audit', '--no-fund'] : ['--yes', EAS, ...operations[action]];
  const inherit = ['login', 'configure-build', 'configure-push'].includes(action);
  // Only static validated arguments enter the Windows command text. Owner paths
  // and public configuration use cwd/env and are never shell-interpolated.
  return process.platform === 'win32'
    ? processResult('cmd.exe', ['/d', '/s', '/c', `${program} ${args.join(' ')}`], { ...context, inherit })
    : processResult(program, args, { ...context, inherit });
}
async function stageRelease(ref) {
  const temporary = await mkdtemp(join(tmpdir(), 'tamaya-android-'));
  const archive = join(temporary, 'source.zip');
  try {
    const response = await fetch(`https://codeload.github.com/iichi86/tamayaapp/zip/${ref}`, { redirect: 'error', signal: AbortSignal.timeout(180_000) });
    if (!response.ok || Number(response.headers.get('content-length')) > 100_000_000) throw new Error();
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > 100_000_000) throw new Error();
    await writeFile(archive, bytes, { flag: 'wx', mode: 0o600 });
    if (process.platform === 'win32') await processResult('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ProgressPreference='SilentlyContinue'; Expand-Archive -LiteralPath $env:TAMAYA_ANDROID_ARCHIVE -DestinationPath $env:TAMAYA_ANDROID_DIRECTORY -ErrorAction Stop"],
    { env: { ...process.env, TAMAYA_ANDROID_ARCHIVE: archive, TAMAYA_ANDROID_DIRECTORY: temporary } });
    else await processResult('unzip', ['-q', archive, '-d', temporary]);
    return { root: join(temporary, `tamayaapp-${ref}`), cleanup: () => rm(temporary, { recursive: true, force: true }) };
  } catch {
    await rm(temporary, { recursive: true, force: true });
    throw fail('Android更新ソースを取得・展開できませんでした。元のフォルダーは変更していません。');
  }
}
async function defaultBackend(root, expectedStore) {
  try {
    const module = await import(pathToFileURL(join(root, 'scripts/publish-ios-update.mjs')).href);
    return await module.verifyBackend(expectedStore);
  } catch { throw fail('既存サーバーと更新11までのDBの準備を確認できません。Renderの最新版と適用状況を確認してください。'); }
}
async function journal(root, profile) {
  const path = join(root, journalName(profile));
  if (!await regularFile(path, true, 10_000)) return null;
  const value = await jsonFile(path);
  const fields = value?.state === 'queued' ? ['state', 'ref', 'version', 'profile', 'buildId'] : ['state', 'ref', 'version', 'profile'];
  if (!object(value) || value.version !== TARGET.version || value.profile !== profile || !REF.test(value.ref ?? '')
    || !['requesting', 'queued'].includes(value.state) || (value.state === 'queued' && !UUID.test(value.buildId ?? ''))
    || Object.keys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value, key))) {
    throw fail('Androidビルドの要求履歴を確認できません。新しい要求は作成しません。');
  }
  return value;
}

/** Produces an APK/AAB request only; no Google Play upload or publication. */
export async function prepareAndroidBuild({ root = process.cwd(), ref, googleServices, profile = 'preview', configure = false,
  check = false, inherited = process.env, log = console.log, ports = {} } = {}) {
  let stage;
  try {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 24 || (major === 24 && minor < 3)) throw fail('Android準備にはNode.js 24.3.0以上が必要です。');
    validProfile(profile);
    if (!REF.test(ref ?? '') || typeof googleServices !== 'string' || !googleServices.trim() || (configure && check)) {
      throw fail('40桁の更新コミットとAndroid用google-services.jsonを指定してください。--configure と --check は同時に使えません。');
    }
    root = await realpath(root);
    if (!check) {
      const previous = await journal(root, profile);
      if (previous) {
        if (previous.ref !== ref) throw fail('同じAndroid版に別の更新ソースの要求履歴があります。EASの履歴を確認するまで二重作成しません。');
        log(previous.state === 'queued' ? `既にAndroidビルドを予約しています：https://expo.dev/accounts/${TARGET.owner}/projects/${TARGET.slug}/builds/${previous.buildId}`
          : 'Androidビルド要求の履歴が残っています。EASのビルド履歴を確認するまで二重作成しません。');
        return { state: previous.state, buildId: previous.buildId, reused: true, profile };
      }
    }
    const source = await jsonFile(join(root, 'app.json'));
    if (!sourceIdentity(source)) throw fail('既存の玉屋アプリのフォルダーで実行してください。');
    await regularFile(join(root, '.env'), false, 2_000_000);
    const originalEnv = await readFile(join(root, '.env'));
    const publicValues = publicEnvironment(originalEnv.toString('utf8'), inherited);
    const googlePath = resolve(googleServices), originalGoogle = await googleFile(googlePath);
    log('1/4 Android用のソースを別フォルダーへ準備します。');
    stage = await (ports.stage ?? stageRelease)(ref);
    if (!stage || typeof stage.root !== 'string' || await realpath(stage.root) === root) throw fail('Android用の一時フォルダーを確認できません。');
    const expectedStore = await verifyStagedRelease(stage.root);
    await writeFile(join(stage.root, '.env'), Object.entries(publicValues).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join('\n') + '\n', { flag: 'wx', mode: 0o600 });
    await writeFile(join(stage.root, GOOGLE_FILE), originalGoogle, { flag: 'wx', mode: 0o600 });
    log('2/4 玉屋の既存API・DBの互換性を読み取りで確認します。');
    let readiness;
    try { readiness = await (ports.verifyBackend ?? (expected => defaultBackend(stage.root, expected)))(expectedStore); }
    catch { throw fail('既存サーバーと更新11までのDBの準備を確認できません。Renderの最新版と適用状況を確認してください。'); }
    if (readiness?.signupRewardsReady !== true || !object(readiness?.commerce) || readiness.commerce.schemaReady !== true || typeof readiness.commerce.reservationsEnabled !== 'boolean'
      || readiness.commerce.pushEnabled !== true || readiness.commerce.chatEnabled !== true || readiness.commerce.menuLayoutReady !== true) {
      throw fail('Android版に必要な登録特典の更新11・既存API・通知接続・メニュー表示設定の準備を確認できません。');
    }
    const context = { cwd: stage.root, env: childEnvironment(inherited, publicValues, stage.root, profile), profile };
    const run = ports.execute ?? execute;
    log('3/4 ライブラリー・配布設定・Expoのログイン先を確認します。');
    await run('install', context); await run('check', context);
    try { await run('whoami', context); }
    catch {
      if (check) throw fail('Expoへのログインを確認できません。確認モードではログインや設定変更を開始しません。');
      await run('login', context); await run('whoami', context);
    }
    const project = await run('project', context);
    if (typeof project !== 'string' || !project.includes(TARGET.projectId) || !project.includes(`${TARGET.owner}/${TARGET.slug}`)) {
      throw fail('Expoの対象プロジェクトを確認できません。Androidの設定変更・ビルドは開始していません。');
    }
    const unchanged = async () => {
      await regularFile(join(root, '.env'), false, 2_000_000);
      await regularFile(googlePath, false, 1_000_000);
      if (!(await readFile(join(root, '.env'))).equals(originalEnv) || !(await readFile(googlePath)).equals(originalGoogle)
        || !(await googleFile(join(stage.root, GOOGLE_FILE))).equals(originalGoogle)) {
        throw fail('実行中に元の.envまたはAndroid設定ファイルが変わったため、ビルドを開始せず停止しました。');
      }
    };
    await unchanged();
    if (configure) {
      log('検証済みのAndroid公開設定を、玉屋のEAS production環境へ登録します。');
      await run('configure-file', context);
      log('Android署名を確認します。既存の玉屋の署名がある場合は再利用し、削除・失効しないでください。');
      await run('configure-build', context);
      log('次のAndroid credentials画面で、玉屋のFirebaseプロジェクトに対応するFCM v1を確認します。既存の資格情報がある場合は再利用し、削除・失効せず、確認後は戻って終了してください。');
      await run('configure-push', context);
      log('設定操作を終了しました。FCM配信の成功はAndroid実機で確認します。');
    }
    await unchanged();
    if (check) {
      log('Android準備チェックが完了しました。設定変更・ビルド・Google Playへの提出は行っていません。');
      return { state: 'checked', profile, ref };
    }
    const history = { state: 'requesting', ref, version: TARGET.version, profile };
    try { await writeFile(join(root, journalName(profile)), JSON.stringify(history) + '\n', { flag: 'wx', mode: 0o600 }); }
    catch { throw fail('要求履歴を安全に保存できません。二重作成を避けるためビルドを開始しません。'); }
    log(`4/4 ${profile === 'preview' ? '実機確認用APK' : 'Google Play用AAB'}のビルドを予約します。`);
    let record;
    try {
      const parsed = JSON.parse(await run('build', context)), records = Array.isArray(parsed) ? parsed : [parsed];
      if (records.length !== 1) throw new Error();
      record = records[0];
      if (!UUID.test(record?.id ?? '') || record.app?.id !== TARGET.projectId || record.platform !== 'ANDROID'
        || record.appIdentifier !== TARGET.packageName || record.appVersion !== TARGET.version
        || (record.buildProfile !== undefined && record.buildProfile !== profile)) throw new Error();
    } catch { throw fail('Androidビルド要求の結果を確認できません。要求履歴を保持しているため自動で再作成しません。EASのビルド履歴を確認してください。'); }
    const temporary = join(root, `${journalName(profile)}.tmp`);
    await writeFile(temporary, JSON.stringify({ ...history, state: 'queued', buildId: record.id }) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(root, journalName(profile)));
    log(`ビルド状況：https://expo.dev/accounts/${TARGET.owner}/projects/${TARGET.slug}/builds/${record.id}`);
    log('Androidビルドを予約しました。APK・AABの完成、通知の実機確認、Google Playへの審査提出・一般公開は、それぞれ別に確認してください。');
    return { state: 'queued', buildId: record.id, reused: false, profile };
  } catch (error) {
    if (error instanceof AndroidPreparationError) throw error;
    throw fail('Android準備で停止しました。設定内容や秘密情報は表示していません。');
  } finally {
    try { await stage?.cleanup?.(); } catch { log('一時フォルダーの削除を確認できませんでした。元のアプリ設定は変更していません。'); }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  Promise.resolve().then(() => prepareAndroidBuild(parseAndroidArguments(process.argv.slice(2)))).catch(error => {
    console.error(error instanceof AndroidPreparationError ? error.message : 'Android準備で停止しました。秘密情報は表示していません。');
    process.exitCode = 1;
  });
}
