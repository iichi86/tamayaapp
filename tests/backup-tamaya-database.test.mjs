import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, devNull } from 'node:os';
import { join, basename } from 'node:path';
import { rootCertificates } from 'node:tls';
import { test } from 'node:test';
import { backupDatabase, BackupError, connectionEnvironment, DATABASE, parseArguments, savedOwnerPassword } from '../scripts/backup-tamaya-database.mjs';

const projectId = 'b84c88d0-b923-4a2a-b144-9fe5f0528f8d', bundle = 'jp.oneeight.tamaya.members';
const password = 'test-only:@%saved-secret';
const ownerUrl = `postgresql://${DATABASE.user}:${encodeURIComponent(password)}@${DATABASE.host}:5432/postgres`;
const tables = ['schema_migrations', 'stores', 'staff', 'members', 'stamp_events', 'coupons', 'notices', 'audit_log', 'idempotency', 'deletion_jobs'];
const toc = tables.map((name, index) => `${3589 + index}; 0 ${16419 + index} TABLE DATA tamaya ${name} postgres`).join('\n');

async function fixture(t) {
  const temporary = await mkdtemp(join(tmpdir(), 'tamaya-saved-backup-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = join(temporary, 'project'), local = join(temporary, 'private'), programFiles = join(temporary, 'programs');
  await mkdir(join(root, 'server'), { recursive: true }); await mkdir(local);
  const bin = join(programFiles, 'PostgreSQL', '17', 'bin'); await mkdir(bin, { recursive: true });
  for (const name of ['pg_dump', 'pg_restore']) await writeFile(join(bin, name + '.exe'), 'test-placeholder-not-executed');
  await writeFile(join(root, 'app.json'), JSON.stringify({ expo: { owner: 'oneight', slug: 'tamaya-members-demo',
    extra: { eas: { projectId } }, ios: { bundleIdentifier: bundle } } }));
  await writeFile(join(root, '.env'), `EXPO_PUBLIC_API_URL=https://tamayaapp.onrender.com\nEXPO_PUBLIC_APP_MODE=production\nEXPO_PUBLIC_FIREBASE_PROJECT_ID=tamayaapp\nEXPO_PUBLIC_STORE_ID=tamaya\nEXPO_IOS_BUNDLE_IDENTIFIER=${bundle}\nUNRELATED_PRIVATE_KEY=never-export-public-env-secret\n`);
  const envFile = join(root, 'server', '.env.production');
  await writeFile(envFile, `DATABASE_MIGRATION_URL="${ownerUrl}"\nDATABASE_URL=postgresql://runtime:never-use-runtime-password@runtime.invalid/db\nQR_SIGNING_SECRET=never-export-qr-secret\n`);
  await writeFile(join(root, 'server', 'supabase-ca.crt'), rootCertificates[0]);
  const logs = [], calls = [];
  const args = { root, inherited: { ProgramFiles: programFiles, LOCALAPPDATA: local,
    PGHOST: 'wrong-host.invalid', pgpassword: 'never-use-inherited-password', PGSERVICE: 'wrong-service',
    PGOPTIONS: '-c dangerous_option=1', HTTPS_PROXY: 'http://normal-proxy.invalid', NORMAL_PC_SETTING: 'preserve' },
    log: value => logs.push(value), ports: { run: async (program, arguments_, env, options) => {
      calls.push({ program, args: [...arguments_], env: { ...env }, options });
      if (arguments_[0] === '--version') return { code: 0, stdout: `${basename(program, '.exe')} (PostgreSQL) 17.12\n`, stderr: '' };
      if (basename(program) === 'pg_dump.exe') await writeFile(arguments_.find(value => value.startsWith('--file=')).slice(7), 'synthetic-test-archive');
      return { code: 0, stdout: arguments_[0] === '--list' ? toc : '', stderr: '' };
    } } };
  return { root, local, programFiles, envFile, logs, calls, args };
}

test('uses saved owner password only in pg_dump child environment and preserves project files', async t => {
  const f = await fixture(t);
  const names = ['app.json', '.env', 'server/.env.production'];
  const before = await Promise.all(names.map(name => readFile(join(f.root, name))));
  const result = await backupDatabase(f.args);
  assert.equal(result.archiveReadable, true); assert.equal(result.restoreVerified, false);
  assert.equal(await readFile(result.path, 'utf8'), 'synthetic-test-archive');
  assert.equal(result.size, Buffer.byteLength('synthetic-test-archive'));
  const dump = f.calls.find(call => call.args.includes('--format=custom'));
  assert.equal(dump.env.PGPASSWORD, password);
  assert.equal(dump.env.PGSSLMODE, 'verify-full');
  assert.equal(dump.env.PGSSLROOTCERT, join(f.root, 'server', 'supabase-ca.crt'));
  assert.equal(dump.env.pgpassword, undefined); assert.equal(dump.env.PGSERVICE, undefined); assert.equal(dump.env.PGOPTIONS, undefined);
  assert.equal(dump.env.HTTPS_PROXY, 'http://normal-proxy.invalid');
  assert.equal(dump.env.NORMAL_PC_SETTING, 'preserve');
  assert.equal(dump.env.QR_SIGNING_SECRET, undefined);
  for (const flag of ['--no-password', '--schema=tamaya', '--enable-row-security', '--no-owner', '--no-acl']) assert.ok(dump.args.includes(flag));
  assert.ok(dump.args.includes('--host=' + DATABASE.host)); assert.ok(dump.args.includes('--port=5432'));
  for (const call of f.calls.filter(call => call !== dump)) assert.equal(call.env.PGPASSWORD, undefined);
  assert.ok(f.calls.some(call => call.args[0] === '--list'));
  const validation = f.calls.find(call => call.args[0] === '--file=' + devNull);
  assert.ok(validation); assert.equal(validation.args.length, 2);
  assert.ok(f.calls.every(call => !call.args.some(value => value.includes(ownerUrl) || value.includes(password))));
  const output = f.logs.join('\n') + JSON.stringify(result);
  for (const secret of [password, encodeURIComponent(password), ownerUrl, 'never-export-qr-secret', 'never-use-runtime-password', 'never-export-public-env-secret']) assert.equal(output.includes(secret), false);
  assert.match(output, /復元テストは未実施/);
  assert.deepEqual(await Promise.all(names.map(name => readFile(join(f.root, name)))), before);
  assert.deepEqual(await readdir(join(result.path, '..')), ['tamaya.dump']);
  assert.equal(f.args.inherited.pgpassword, 'never-use-inherited-password');
});

test('each run gets its own new directory and retains the previous successful archive', async t => {
  const f = await fixture(t);
  const first = await backupDatabase(f.args), second = await backupDatabase(f.args);
  assert.notEqual(first.path, second.path);
  assert.equal(await readFile(first.path, 'utf8'), 'synthetic-test-archive');
  if (process.platform !== 'win32') {
    assert.equal((await lstat(join(first.path, '..'))).mode & 0o777, 0o700);
    assert.equal((await lstat(first.path)).mode & 0o777, 0o600);
  }
});

test('saved settings reject missing, runtime fallback, placeholders, foreign targets and unsafe URL options without leaking values', () => {
  const invalid = [ '', `DATABASE_URL=${ownerUrl}`, `DATABASE_MIGRATION_URL=${ownerUrl.replace(encodeURIComponent(password), '[YOUR-PASSWORD]')}`,
    `DATABASE_MIGRATION_URL=${ownerUrl.replace(DATABASE.host, 'other-shop.invalid')}`,
    `DATABASE_MIGRATION_URL=${ownerUrl.replace(':5432/', ':6543/')}`, `DATABASE_MIGRATION_URL=${ownerUrl.replace(DATABASE.user, 'tamaya_runtime')}`,
    `DATABASE_MIGRATION_URL=${ownerUrl}?sslmode=disable`, `DATABASE_MIGRATION_URL=${ownerUrl}?sslmode=prefer`,
    `DATABASE_MIGRATION_URL=${ownerUrl}?sslrootcert=some-other-cert`, `DATABASE_MIGRATION_URL=${ownerUrl}?options=-c%20row_security=off`,
    `DATABASE_MIGRATION_URL=${ownerUrl}?sslmode=require&sslmode=verify-full`,
    `DATABASE_MIGRATION_URL=${ownerUrl.replace(encodeURIComponent(password), '%0Asecret')}` ];
  for (const content of invalid) assert.throws(() => savedOwnerPassword(content), error => error instanceof BackupError
    && !error.message.includes(password) && !error.message.includes(ownerUrl));
  for (const suffix of ['', '?sslmode=require', '?sslmode=verify-full']) assert.equal(savedOwnerPassword(`DATABASE_MIGRATION_URL=${ownerUrl}${suffix}`), password);
});

test('wrong public identity and emulator settings stop before any subprocess or output directory', async t => {
  for (const change of ['foreign', 'emulator']) {
    const f = await fixture(t);
    if (change === 'foreign') await writeFile(join(f.root, '.env'), (await readFile(join(f.root, '.env'), 'utf8')).replace('https://tamayaapp.onrender.com', 'https://other-shop.invalid'));
    else f.args.inherited.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL = 'http://localhost:9099';
    await assert.rejects(backupDatabase(f.args), BackupError);
    assert.deepEqual(f.calls, []); assert.deepEqual(await readdir(f.local), []);
  }
});

test('missing owner config never falls back to runtime credentials', async t => {
  const f = await fixture(t); await writeFile(f.envFile, `DATABASE_URL=${ownerUrl}\n`);
  await assert.rejects(backupDatabase(f.args), /管理用DB接続設定/);
  assert.deepEqual(f.calls, []);
});

test('explicit prompt mode bypasses placeholder or missing saved passwords without changing settings or passing a password', async t => {
  for (const saved of ['placeholder', 'missing']) {
    const f = await fixture(t);
    if (saved === 'missing') await rm(f.envFile);
    else await writeFile(f.envFile, `DATABASE_MIGRATION_URL=${ownerUrl.replace(encodeURIComponent(password), '[YOUR-PASSWORD]')}\n`);
    const before = saved === 'missing' ? null : await readFile(f.envFile);
    f.args.promptPassword = true;
    f.args.ports.isInteractive = () => true;
    const result = await backupDatabase(f.args);
    assert.equal(result.archiveReadable, true);
    assert.equal(await readFile(result.path, 'utf8'), 'synthetic-test-archive');
    const dump = f.calls.find(call => call.args.includes('--format=custom'));
    assert.ok(dump.args.includes('--password'));
    assert.equal(dump.args.includes('--no-password'), false);
    assert.deepEqual(dump.options, { interactiveStdin: true });
    assert.equal(dump.env.PGSSLMODE, 'verify-full');
    assert.equal(dump.env.PGSSLROOTCERT, join(f.root, 'server', 'supabase-ca.crt'));
    assert.ok(dump.args.includes('--host=' + DATABASE.host));
    assert.ok(dump.args.includes('--username=' + DATABASE.user));
    assert.ok(dump.args.includes('--port=5432'));
    assert.ok(f.calls.every(call => !Object.keys(call.env).some(name => /^pgpassword$/i.test(name))));
    assert.ok(f.calls.filter(call => call !== dump).every(call => !call.options?.interactiveStdin));
    const output = f.logs.join('\n') + JSON.stringify(f.calls) + JSON.stringify(result);
    for (const secret of [password, encodeURIComponent(password), ownerUrl, 'never-use-inherited-password', 'never-use-runtime-password']) assert.equal(output.includes(secret), false);
    assert.match(f.logs.join('\n'), /入力文字は表示されず/);
    assert.deepEqual(saved === 'missing' ? null : await readFile(f.envFile), before);
    if (saved === 'missing') await assert.rejects(lstat(f.envFile), { code: 'ENOENT' });
  }
});

test('prompt mode requires an interactive owner terminal and retains identity and certificate checks', async t => {
  const nonInteractive = await fixture(t);
  nonInteractive.args.promptPassword = true;
  nonInteractive.args.ports.isInteractive = () => false;
  await assert.rejects(backupDatabase(nonInteractive.args), /コマンドプロンプト/);
  assert.deepEqual(nonInteractive.calls, []);
  assert.deepEqual(await readdir(nonInteractive.local), []);
  for (const invalid of ['identity', 'certificate']) {
    const f = await fixture(t);
    f.args.promptPassword = true; f.args.ports.isInteractive = () => true;
    if (invalid === 'identity') await writeFile(join(f.root, '.env'), (await readFile(join(f.root, '.env'), 'utf8')).replace('https://tamayaapp.onrender.com', 'https://other-shop.invalid'));
    else await rm(join(f.root, 'server', 'supabase-ca.crt'));
    await assert.rejects(backupDatabase(f.args), BackupError);
    assert.deepEqual(f.calls, []); assert.deepEqual(await readdir(f.local), []);
  }
});

test('a prompted authentication failure keeps an incomplete archive and does not finalize or disclose errors', async t => {
  const f = await fixture(t), run = f.args.ports.run;
  f.args.promptPassword = true; f.args.ports.isInteractive = () => true;
  f.args.ports.run = (program, args, env, options) => args.includes('--format=custom')
    ? { code: 1, stdout: '', stderr: `password authentication failed: ${ownerUrl}` } : run(program, args, env, options);
  await assert.rejects(backupDatabase(f.args), error => /DBパスワードで接続できません/.test(error.message) && !error.message.includes(password));
  const dirs = await readdir(join(f.local, 'Tamaya', 'Backups'));
  assert.deepEqual(await readdir(join(f.local, 'Tamaya', 'Backups', dirs[0])), ['tamaya.dump.partial']);
  assert.equal(f.logs.join('\n').includes(password), false);
  assert.equal(f.logs.join('\n').includes('保存・読み取り確認が完了'), false);
});

test('missing or invalid certificate stops before any tool or database connection', async t => {
  for (const invalid of [null, 'not a certificate']) {
    const f = await fixture(t), ca = join(f.root, 'server', 'supabase-ca.crt');
    if (invalid === null) await rm(ca); else await writeFile(ca, invalid);
    await assert.rejects(backupDatabase(f.args), /証明書/); assert.deepEqual(f.calls, []);
  }
});

test('wrong tool major version stops before creating backup data', async t => {
  const f = await fixture(t);
  f.args.ports.run = async () => ({ code: 0, stdout: 'pg_dump (PostgreSQL) 16.8\n', stderr: '' });
  await assert.rejects(backupDatabase(f.args), /PostgreSQL 17/); assert.deepEqual(await readdir(f.local), []);
});

test('authentication failures retain only incomplete file and sanitize upstream error text', async t => {
  const f = await fixture(t), run = f.args.ports.run;
  f.args.ports.run = (program, args, env) => args.includes('--format=custom') ? { code: 1, stdout: '', stderr: `password authentication failed: ${ownerUrl}` } : run(program, args, env);
  await assert.rejects(backupDatabase(f.args), error => /パスワードで接続できません/.test(error.message) && !error.message.includes(password));
  const dirs = await readdir(join(f.local, 'Tamaya', 'Backups'));
  assert.deepEqual(await readdir(join(f.local, 'Tamaya', 'Backups', dirs[0])), ['tamaya.dump.partial']);
  assert.equal(f.logs.join('\n').includes('保存・読み取り確認が完了'), false);
});

test('missing tables or failed full archive read never finalizes the partial file', async t => {
  for (const failure of ['toc', 'full']) {
    const f = await fixture(t), run = f.args.ports.run;
    f.args.ports.run = (program, args, env) => args[0] === '--list' && failure === 'toc'
      ? { code: 0, stdout: toc.replace('TABLE DATA tamaya members', 'TABLE DATA public members'), stderr: '' }
      : args[0] === '--file=' + devNull && failure === 'full' ? { code: 1, stdout: '', stderr: 'corrupt compressed data' } : run(program, args, env);
    await assert.rejects(backupDatabase(f.args), BackupError);
    const dirs = await readdir(join(f.local, 'Tamaya', 'Backups'));
    assert.deepEqual(await readdir(join(f.local, 'Tamaya', 'Backups', dirs[0])), ['tamaya.dump.partial']);
    assert.equal(f.logs.join('\n').includes('保存・読み取り確認が完了'), false);
  }
});

test('symlinked config and private output paths cannot escape to another location', async t => {
  const f = await fixture(t);
  const target = join(f.local, 'outside'); await mkdir(target);
  await symlink(target, join(f.local, 'Tamaya'), 'dir');
  await assert.rejects(backupDatabase(f.args), /リンク/);
  assert.deepEqual(await readdir(target), []);
  await rm(join(f.local, 'Tamaya'));
  const original = await readFile(f.envFile); await rm(f.envFile);
  const external = join(f.local, 'saved-env'); await writeFile(external, original); await symlink(external, f.envFile);
  const before = f.calls.length;
  await assert.rejects(backupDatabase(f.args), BackupError); assert.equal(f.calls.length, before);
});

test('the strict CLI has no restore, alternate host, destination, or command options', () => {
  assert.deepEqual(parseArguments(['--project', '/tmp/existing-project']), { root: '/tmp/existing-project' });
  assert.deepEqual(parseArguments(['--project', '/tmp/existing-project', '--prompt-password']), { root: '/tmp/existing-project', promptPassword: true });
  for (const args of [[], ['--restore'], ['--project', '/tmp/a', '--dbname', 'postgres'], ['--project', '/tmp/a', '--destination', '/tmp/b'],
    ['--project', '/tmp/a', '--password', password], ['--project', '/tmp/a', '--prompt-password', password],
    ['--project', '/tmp/a', '--prompt-password', '--prompt-password']]) assert.throws(() => parseArguments(args), BackupError);
  const env = connectionEnvironment({ PGHOST: 'wrong', pgpassword: 'wrong', PgSslMode: 'disable', HTTPS_PROXY: 'keep' }, '/test/ca');
  assert.deepEqual(env, { HTTPS_PROXY: 'keep', PGSSLMODE: 'verify-full', PGSSLROOTCERT: '/test/ca', PGCONNECT_TIMEOUT: '20', PGAPPNAME: 'tamaya-owner-backup' });
});

test('a private output base inside the source repository is rejected before creating directories', async t => {
  const f = await fixture(t);
  const insideProject = join(f.root, 'localdata'); await mkdir(insideProject);
  f.args.inherited.LOCALAPPDATA = insideProject;
  await assert.rejects(backupDatabase(f.args), /アプリの外/);
  assert.deepEqual(await readdir(insideProject), []);
  assert.equal(f.calls.filter(call => call.args.includes('--format=custom')).length, 0);
});
