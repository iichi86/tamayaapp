import { createECDH } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, open, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { spawn } from 'node:child_process';

const SUBJECT = 'https://tamayaapp.onrender.com/support';
const ORIGIN = 'https://tamayaapp.onrender.com';
const SETTING_KEYS = ['WEB_PUSH_ENABLED', 'WEB_PUSH_VAPID_PUBLIC_KEY', 'WEB_PUSH_VAPID_PRIVATE_KEY', 'WEB_PUSH_VAPID_SUBJECT'];
function validSettings(text) {
  try {
    const values = parseEnv(text);
    if (Object.keys(values).length !== SETTING_KEYS.length || SETTING_KEYS.some(key => !Object.hasOwn(values, key))
      || values.WEB_PUSH_ENABLED !== '1' || values.WEB_PUSH_VAPID_SUBJECT !== SUBJECT) return false;
    const publicKey = Buffer.from(values.WEB_PUSH_VAPID_PUBLIC_KEY, 'base64url');
    const privateKey = Buffer.from(values.WEB_PUSH_VAPID_PRIVATE_KEY, 'base64url');
    if (publicKey.length !== 65 || publicKey[0] !== 4 || privateKey.length !== 32
      || publicKey.toString('base64url') !== values.WEB_PUSH_VAPID_PUBLIC_KEY
      || privateKey.toString('base64url') !== values.WEB_PUSH_VAPID_PRIVATE_KEY) return false;
    const pair = createECDH('prime256v1'); pair.setPrivateKey(privateKey);
    return pair.getPublicKey().equals(publicKey);
  } catch { return false; }
}
export async function prepareWebPushSettings({ project, settingsDirectory, check = false } = {}) {
  if (!project) throw new Error('元の玉屋アプリのフォルダーを --project で指定してください。');
  const root = await realpath(resolve(project));
  let app;
  try { app = JSON.parse(await readFile(join(root, 'app.json'), 'utf8')); }
  catch { throw new Error('元の玉屋アプリの設定を読み取れません。'); }
  if (app.expo?.slug !== 'tamaya-members-demo' || app.expo.owner !== 'oneight'
    || app.expo.extra?.eas?.projectId !== 'b84c88d0-b923-4a2a-b144-9fe5f0528f8d'
    || app.expo.ios?.bundleIdentifier !== 'jp.oneeight.tamaya.members') throw new Error('玉屋アプリの対象が一致しません。');
  let directory = resolve(settingsDirectory ?? join(process.env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'Tamaya', 'WebPush'));
  const requireOutsideSource = (path) => {
    const inside = relative(root, path);
    if (!inside.startsWith('..') && !isAbsolute(inside)) throw new Error('通知の秘密設定はアプリのソースフォルダー外に保存してください。');
  };
  requireOutsideSource(directory);
  try { directory = await realpath(directory); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error('通知設定の保存先を確認してください。');
    if (check) throw new Error('Web通知の保存済み設定はまだありません。');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    directory = await realpath(directory);
  }
  // Resolve parent links before reading or creating any private setting.
  requireOutsideSource(directory);
  const path = join(directory, 'tamaya-web-notifications.env');
  let existing = false;
  try { const stat = await lstat(path); existing = true; if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error('INVALID_SETTINGS_FILE'); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('既存の通知設定ファイルを確認してください。作り直していません。'); }
  if (existing) {
    if (!validSettings(await readFile(path, 'utf8'))) throw new Error('既存の通知設定を確認できません。設定を変更せず停止しました。');
    return { path, created: false };
  }
  if (check) throw new Error('Web通知の保存済み設定はまだありません。');
  await access(directory, constants.W_OK);
  // Standard key generation only. The private value stays in the owner's profile.
  const pair = createECDH('prime256v1'); pair.generateKeys();
  const publicKey = pair.getPublicKey().toString('base64url'), privateKey = pair.getPrivateKey().toString('base64url');
  const text = '# 玉屋Web通知のサーバー設定。GitHubやチャットへ送らないでください。\n'
    + `WEB_PUSH_ENABLED=1\nWEB_PUSH_VAPID_PUBLIC_KEY=${publicKey}\nWEB_PUSH_VAPID_PRIVATE_KEY=${privateKey}\nWEB_PUSH_VAPID_SUBJECT=${SUBJECT}\n`;
  if (!validSettings(text)) throw new Error('Web通知の設定を作成できませんでした。');
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(text, 'utf8'); } finally { await file.close(); }
  return { path, created: true };
}

/** Public read-only checks. Browser receipt still needs the owner's real phone. */
export async function verifyWebApp({ publicKey, fetcher = fetch } = {}) {
  async function read(path, json = false) {
    let response;
    try { response = await fetcher(ORIGIN + path, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000) }); }
    catch { throw new Error('公開Web版へ接続できません。Renderのデプロイ完了後に再実行してください。'); }
    if (!response.ok) throw new Error('公開Web版の準備が未完了です。DB更新とRenderのデプロイ状況を確認してください。');
    try { return { value: json ? await response.json() : await response.text(), headers: response.headers }; }
    catch { throw new Error('公開Web版の応答を確認できません。'); }
  }
  const [shell, manifest, worker, capabilities, store] = await Promise.all([
    read('/app/'), read('/app/manifest.webmanifest', true), read('/app/service-worker.js'),
    read('/v1/stores/tamaya/commerce/capabilities', true), read('/v1/stores/tamaya', true),
  ]);
  if (typeof shell.value !== 'string' || !shell.value.includes('/app/manifest.webmanifest')
    || !shell.value.includes('/app/_expo/static/js/web/') || !shell.headers.get('content-security-policy')?.includes("script-src 'self'")
    || manifest.value.id !== '/app/' || manifest.value.start_url !== '/app/' || manifest.value.scope !== '/app/'
    || manifest.value.display !== 'standalone' || worker.headers.get('service-worker-allowed') !== '/app/'
    || !worker.value.includes('TAMAYA_WEB_PUSH_BINDING')) throw new Error('ホーム画面への追加・通知の公開設定を確認できません。');
  if (capabilities.value.webPushVersion !== 1 || capabilities.value.webPushReady !== true
    || typeof capabilities.value.webPushPublicKey !== 'string'
    || publicKey && capabilities.value.webPushPublicKey !== publicKey) throw new Error('Web通知の設定が一致しません。作成した4項目とDB更新12を確認してください。');
  if (store.value.id !== 'tamaya' || store.value.signupReward?.enabled !== true || store.value.legal?.privacyVersion !== '2026-12-25-1') {
    throw new Error('登録特典・Web版の利用条件の更新を確認できません。今回の更新SQLを確認してください。');
  }
  return { url: ORIGIN + '/app/', webPushReady: true };
}

export async function run(args, ports = {}) {
  let project, check = false, show = false, verify = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--project' && args[i + 1] && !project) project = args[++i];
    else if (args[i] === '--check' && !check) check = true;
    else if (args[i] === '--open' && !show) show = true;
    else if (args[i] === '--verify' && !verify) verify = true;
    else throw new Error('引数は --project フォルダー、--check、--open、--verify のみ指定できます。');
  }
  if (show && verify) throw new Error('--open と --verify は別々に実行してください。');
  const result = await (ports.prepare ?? prepareWebPushSettings)({ project, check: check || verify });
  const log = ports.log ?? console.log;
  if (verify) {
    const values = parseEnv(await readFile(result.path, 'utf8'));
    const verified = await (ports.verify ?? verifyWebApp)({ publicKey: values.WEB_PUSH_VAPID_PUBLIC_KEY });
    log('Web版・ホーム画面への追加・Web通知の接続設定を確認しました。');
    log(verified.url); log('通知の実際の表示は、スマートフォンで通知をオンにして端末宛てテストで確認してください。');
    return verified;
  }
  log(result.created ? 'Web通知の設定ファイルを作成しました。' : '保存済みのWeb通知設定をそのまま再利用します。');
  log('保存先: ' + result.path);
  log('Renderの既存サービスのEnvironmentで、このファイルの4項目を登録してください。');
  log('ファイルの内容はチャット・GitHubへ送らないでください。');
  if (show && (ports.platform ?? process.platform) === 'win32') {
    const child = (ports.open ?? ((path) => spawn('notepad.exe', [path], { detached: true, stdio: 'ignore', windowsHide: false })))(result.path);
    child?.unref?.();
  }
  return { path: result.path, created: result.created };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
