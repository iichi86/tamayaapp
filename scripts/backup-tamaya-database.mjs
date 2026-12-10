// Owner-PC backup only. A password is either read from saved settings or entered directly into pg_dump.
import { spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename } from 'node:fs/promises';
import { devNull } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const DATABASE = Object.freeze({ host: 'aws-0-ap-northeast-2.pooler.supabase.com',
  port: '5432', user: 'postgres.ohpbgirqcfxinhntmavk', name: 'postgres' });
const PROJECT = 'b84c88d0-b923-4a2a-b144-9fe5f0528f8d';
const BUNDLE = 'jp.oneeight.tamaya.members';
const TABLES = ['schema_migrations', 'stores', 'staff', 'members', 'stamp_events', 'coupons', 'notices', 'audit_log', 'idempotency', 'deletion_jobs'];
export class BackupError extends Error {}
const fail = message => new BackupError(message);
const inside = (base, path) => { const part = relative(base, path); return part !== '..' && !part.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) && !isAbsolute(part); };

export function parseArguments(args) {
  const promptPassword = args.length === 3 && args[2] === '--prompt-password';
  if ((!promptPassword && args.length !== 2) || args[0] !== '--project' || !args[1] || args[1].startsWith('--')) throw fail('--project に既存の玉屋フォルダーを指定してください。必要な場合だけ末尾に --prompt-password を指定できます。');
  return { root: resolve(args[1]), ...(promptPassword ? { promptPassword: true } : {}) };
}
async function regular(path, max = 1_000_000) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > max) throw fail('必要な設定ファイルの形式を確認できません。');
  return info;
}
async function textFile(path) { await regular(path); return readFile(path, 'utf8'); }

export function savedOwnerPassword(contents) {
  try {
    const value = parseEnv(contents).DATABASE_MIGRATION_URL?.trim();
    if (!value) throw new Error();
    const url = new URL(value);
    const password = decodeURIComponent(url.password);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== DATABASE.host
      || url.port !== DATABASE.port || decodeURIComponent(url.username) !== DATABASE.user
      || url.pathname !== '/' + DATABASE.name || url.hash || !password || password.length > 1024
      || /[\x00-\x1f\x7f]/.test(password) || /YOUR[ _-]?PASSWORD|\[.*PASSWORD.*\]|<.*PASSWORD.*>/i.test(password)
      || [...url.searchParams].some(([name, option]) => name !== 'sslmode' || !['require', 'verify-full'].includes(option))
      || url.searchParams.getAll('sslmode').length > 1) throw new Error();
    return password;
  } catch { throw fail('保存済みの管理用DB接続設定を確認できません。未入力・仮の値・接続先を確認してください。設定内容はチャットへ送らないでください。'); }
}

async function inspect(root, inherited, promptPassword) {
  try {
    root = await realpath(root);
    const app = JSON.parse(await textFile(join(root, 'app.json')))?.expo;
    const values = parseEnv(await textFile(join(root, '.env')));
    if (app?.owner !== 'oneight' || app.slug !== 'tamaya-members-demo' || app.extra?.eas?.projectId !== PROJECT
      || app.ios?.bundleIdentifier !== BUNDLE || values.EXPO_PUBLIC_API_URL?.replace(/\/$/, '') !== 'https://tamayaapp.onrender.com'
      || values.EXPO_PUBLIC_APP_MODE !== 'production' || values.EXPO_PUBLIC_FIREBASE_PROJECT_ID !== 'tamayaapp'
      || values.EXPO_IOS_BUNDLE_IDENTIFIER !== BUNDLE || (values.EXPO_PUBLIC_STORE_ID && values.EXPO_PUBLIC_STORE_ID !== 'tamaya')
      || values.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL || inherited.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL
      || [values.EAS_PROJECT_ID, inherited.EAS_PROJECT_ID].some(value => value && value !== PROJECT)) throw new Error();
  } catch { throw fail('玉屋の元フォルダーと本番接続先が一致するか確認してください。'); }
  let password;
  if (!promptPassword) {
    try { password = savedOwnerPassword(await textFile(join(root, 'server', '.env.production'))); }
    catch (error) { if (error instanceof BackupError) throw error; throw fail('server\\.env.production の保存済み管理用DB設定を読み取れません。'); }
  }
  const ca = join(root, 'server', 'supabase-ca.crt');
  try { new X509Certificate(await textFile(ca)); }
  catch { throw fail('接続用の証明書 server\\supabase-ca.crt が見つからないか、証明書の形式を確認できません。'); }
  return { root, ca, password };
}

export function connectionEnvironment(inherited, ca, password) {
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) => !/^PG/i.test(name)));
  return { ...env, PGSSLMODE: 'verify-full', PGSSLROOTCERT: ca, PGCONNECT_TIMEOUT: '20',
    PGAPPNAME: 'tamaya-owner-backup', ...(password === undefined ? {} : { PGPASSWORD: password }) };
}

function runProgram(program, args, env, { interactiveStdin = false } = {}) {
  return new Promise((accept, reject) => {
    // pg_dump itself controls terminal echo; Node never receives the typed password.
    // Keep stderr captured so a failed connection is still reported without upstream details.
    const child = spawn(program, args, { env, stdio: [interactiveStdin ? 'inherit' : 'ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10 * 60_000 });
    let stdout = '', stderr = '', oversized = false;
    child.stdout.on('data', chunk => { if (stdout.length + chunk.length > 2_000_000) { oversized = true; child.kill(); } else stdout += chunk; });
    child.stderr.on('data', chunk => { if (stderr.length + chunk.length > 200_000) { oversized = true; child.kill(); } else stderr += chunk; });
    child.once('error', () => reject(fail('バックアップ用ツールを起動できませんでした。')));
    child.once('close', code => accept({ code: oversized ? -1 : code, stdout, stderr }));
  });
}
async function checkedRun(run, program, args, env, message, options) {
  let result;
  try { result = await run(program, args, env, options); }
  catch { throw fail(message); }
  if (result?.code !== 0) {
    if (/password authentication failed|no password supplied/i.test(result?.stderr ?? '')) throw fail('DBパスワードで接続できませんでした。バックアップは未完了です。パスワードは表示していません。');
    if (/certificate|SSL|TLS/i.test(result?.stderr ?? '')) throw fail('証明書とTLS接続を確認できませんでした。検証を無効化せず停止しました。');
    throw fail(message);
  }
  return result.stdout;
}

async function privateDirectory(path) {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw fail('保存先にリンクを使用できません。');
  return realpath(path);
}
async function backupDirectory(localAppData, root) {
  if (!localAppData || !isAbsolute(localAppData)) throw fail('Windowsの個人用保存先を確認できません。');
  const info = await lstat(localAppData);
  if (!info.isDirectory() || info.isSymbolicLink()) throw fail('Windowsの個人用保存先を確認できません。');
  const base = await realpath(localAppData);
  if (inside(root, base)) throw fail('アプリの外にある個人用保存先を確認できません。');
  const parent = await privateDirectory(join(base, 'Tamaya'));
  const backups = await privateDirectory(join(parent, 'Backups'));
  if (!inside(base, backups) || inside(root, backups)) throw fail('アプリの外にある個人用保存先を確認できません。');
  return mkdtemp(join(backups, 'tamaya-' + new Date().toISOString().replace(/[-:.TZ]/g, '') + '-'));
}

/** Archives the fixed owner database. No SQL migration, restore, app build or deployment occurs. */
export async function backupDatabase({ root, promptPassword = false, inherited = process.env, log = console.log, ports = {} } = {}) {
  const project = await inspect(root, inherited, promptPassword);
  if (promptPassword && !(ports.isInteractive?.() ?? Boolean(process.stdin.isTTY))) throw fail('--prompt-password は本人のパソコンのコマンドプロンプトで実行してください。パスワードをコマンドやチャットへ書かないでください。');
  const programFiles = inherited.ProgramFiles ?? inherited.PROGRAMFILES;
  if (!programFiles || !isAbsolute(programFiles)) throw fail('PostgreSQL 17の保存場所を確認できません。');
  const bin = join(programFiles, 'PostgreSQL', '17', 'bin');
  const dump = join(bin, 'pg_dump.exe'), restore = join(bin, 'pg_restore.exe');
  try { await regular(dump, Infinity); await regular(restore, Infinity); }
  catch { throw fail('PostgreSQL 17のバックアップ用ツールが見つかりません。'); }
  const run = ports.run ?? runProgram;
  const readEnv = connectionEnvironment(inherited, project.ca);
  for (const [program, name] of [[dump, 'pg_dump'], [restore, 'pg_restore']]) {
    const version = await checkedRun(run, program, ['--version'], readEnv, 'PostgreSQLツールの版を確認できません。');
    if (!new RegExp(`^${name} \\(PostgreSQL\\) 17\\.\\d+(?:[^\\r\\n]*)?\\s*$`).test(version)) throw fail('PostgreSQL 17のツールを使用してください。');
  }
  let directory;
  try { directory = await backupDirectory(inherited.LOCALAPPDATA, project.root); }
  catch (error) { if (error instanceof BackupError) throw error; throw fail('個人用のバックアップ保存先を準備できません。'); }
  const partial = join(directory, 'tamaya.dump.partial'), finished = join(directory, 'tamaya.dump');
  const file = await open(partial, 'wx', 0o600); await file.close();
  log(promptPassword
    ? 'SupabaseのDBパスワードを入力し、Enterを押してください。入力文字は表示されず、設定ファイルにも保存しません。'
    : '保存済みの管理用設定でバックアップを取得します。パスワードの入力・表示はありません。');
  const dumpArgs = ['--host=' + DATABASE.host, '--port=' + DATABASE.port, '--username=' + DATABASE.user,
    '--dbname=' + DATABASE.name, promptPassword ? '--password' : '--no-password', '--schema=tamaya', '--format=custom', '--no-owner', '--no-acl', '--enable-row-security', '--file=' + partial];
  await checkedRun(run, dump, dumpArgs, connectionEnvironment(inherited, project.ca, project.password), 'バックアップを取得できませんでした。未完了ファイルを残し、更新は行っていません。', promptPassword ? { interactiveStdin: true } : undefined);
  const info = await regular(partial, Infinity);
  if (!info.size) throw fail('バックアップが空のため停止しました。');
  const toc = await checkedRun(run, restore, ['--list', partial], readEnv, 'バックアップの目録を確認できませんでした。');
  const tables = new Set([...toc.matchAll(/\bTABLE DATA tamaya ([a-z_]+)\b/g)].map(match => match[1]));
  if (TABLES.some(name => !tables.has(name))) throw fail('必要なテーブルがバックアップに揃っていません。未完了ファイルとして保持します。');
  await checkedRun(run, restore, ['--file=' + devNull, partial], readEnv, 'バックアップ全体を読み取れませんでした。未完了ファイルとして保持します。');
  await regular(partial, Infinity);
  try { await lstat(finished); throw fail('保存先が使用済みのため、既存のバックアップを上書きせず停止しました。'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await rename(partial, finished);
  log('バックアップ保存・読み取り確認が完了しました。');
  log('保存先: ' + finished);
  log('実際のDBへの復元テストは未実施です。バックアップファイル自体はチャットへ送らないでください。');
  return { path: finished, size: info.size, archiveReadable: true, restoreVerified: false };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  Promise.resolve().then(() => backupDatabase(parseArguments(process.argv.slice(2)))).catch(error => {
    console.error(error instanceof BackupError ? error.message : 'バックアップ処理を完了できませんでした。秘密の設定値は表示していません。');
    process.exitCode = 1;
  });
}
