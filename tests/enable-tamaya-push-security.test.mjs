import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { ENABLE_SECURITY, READ_SECURITY, TARGET, enableTamayaPushSecurity, findPinnedEasPackage, loadEasContext, runCli } from '../scripts/enable-tamaya-push-security.mjs';

const identity = { id: TARGET.appId, fullName: TARGET.fullName, slug: TARGET.slug,
  ownerAccount: { id: 'owner-account', name: TARGET.owner, pushSecurityEnabled: false } };
const response = enabled => ({ data: { app: { byId: { ...identity, pushSecurityEnabled: enabled } } } });
const mutation = { data: { app: { setPushSecurityEnabled: { ...identity, pushSecurityEnabled: true } } } };
function fixture({ reads = [response(false), response(true)], write = mutation } = {}) {
  const queries = [], writes = [];
  const args = { environment: {}, loadContext: async () => ({ graphqlClient: {
    query(document, variables, context) {
      queries.push({ document, variables, context });
      return { async toPromise() { const value = reads.shift(); if (value instanceof Error) throw value; return value; } };
    },
    mutation(document, variables, context) {
      writes.push({ document, variables, context });
      return { async toPromise() { if (write instanceof Error) throw write; return write; } };
    },
  } }) };
  return { args, queries, writes };
}

test('enables only the verified Tamaya app, true only, and reads fresh state', async () => {
  const f = fixture();
  assert.deepEqual(await enableTamayaPushSecurity(f.args), { ok: true, changed: true });
  assert.equal(f.queries.length, 2);
  for (const query of f.queries) {
    assert.equal(query.document, READ_SECURITY);
    assert.deepEqual(query.variables, { appId: TARGET.appId });
    assert.deepEqual(query.context, { requestPolicy: 'network-only', noRetry: true });
  }
  assert.deepEqual(f.writes, [{ document: ENABLE_SECURITY, variables: { appId: TARGET.appId, enabled: true }, context: { noRetry: true } }]);
  assert.match(READ_SECURITY, /\$appId: String!/);
  assert.match(ENABLE_SECURITY, /\$appId: ID!/);
  assert.doesNotMatch(ENABLE_SECURITY, /account|Account/);
});

test('an already enabled app is idempotent, including when the account setting is enabled', async () => {
  const ready = response(true);
  ready.data.app.byId.ownerAccount = { ...identity.ownerAccount, pushSecurityEnabled: true };
  const f = fixture({ reads: [ready] });
  assert.deepEqual(await enableTamayaPushSecurity(f.args), { ok: true, changed: false });
  assert.equal(f.queries.length, 1);
  assert.deepEqual(f.writes, []);
});

test('foreign id, name, slug, owner, or invalid state means no write', async () => {
  for (const changes of [{ id: 'foreign' }, { fullName: '@foreign/tamaya-members-demo' }, { slug: 'foreign' },
    { ownerAccount: { name: 'foreign' } }, { pushSecurityEnabled: null }]) {
    const initial = response(false);
    Object.assign(initial.data.app.byId, changes);
    const f = fixture({ reads: [initial] });
    assert.deepEqual(await enableTamayaPushSecurity(f.args), { ok: false, changed: false });
    assert.deepEqual(f.writes, []);
  }
});

test('missing or denied read and authentication failure never write', async () => {
  for (const denied of [{ error: new Error('private-session') }, { data: { app: { byId: null } } }, new Error('private-email')]) {
    const f = fixture({ reads: [denied] });
    assert.equal((await enableTamayaPushSecurity(f.args)).ok, false);
    assert.deepEqual(f.writes, []);
  }
  const f = fixture();
  f.args.loadContext = async () => { throw new Error('private-token'); };
  assert.deepEqual(await enableTamayaPushSecurity(f.args), { ok: false, changed: false });
  assert.deepEqual(f.queries, []);
  assert.deepEqual(f.writes, []);
});

test('failed mutations never fall back to an account-wide mutation or claim success', async () => {
  for (const failed of [{ error: new Error('denied'), ...mutation }, { data: { app: {} } },
    { data: { app: { setPushSecurityEnabled: { id: 'foreign', fullName: TARGET.fullName, pushSecurityEnabled: true } } } },
    { data: { app: { setPushSecurityEnabled: { ...identity, pushSecurityEnabled: false } } } }, new Error('denied')]) {
    const f = fixture({ write: failed });
    assert.deepEqual(await enableTamayaPushSecurity(f.args), { ok: false, changed: false });
    assert.equal(f.queries.length, 1);
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].document, ENABLE_SECURITY);
  }
});

test('fresh read-back errors, false, or changed identity all fail closed', async () => {
  for (const readback of [response(false), { error: new Error('readback-denied') }, new Error('network'),
    { data: { app: { byId: { ...identity, id: 'foreign', pushSecurityEnabled: true } } } },
    { data: { app: { byId: { ...identity, ownerAccount: { name: 'foreign' }, pushSecurityEnabled: true } } } }]) {
    const f = fixture({ reads: [response(false), readback] });
    assert.deepEqual(await enableTamayaPushSecurity(f.args), { ok: false, changed: false });
    assert.equal(f.queries.length, 2);
    assert.equal(f.writes.length, 1);
  }
});

test('production guard stops before loading a session or sending requests', async () => {
  for (const variable of ['EXPO_STAGING', 'EXPO_LOCAL']) {
    let loaded = false;
    const result = await enableTamayaPushSecurity({ environment: { [variable]: '1' }, loadContext: async () => { loaded = true; } });
    assert.equal(result.ok, false);
    assert.equal(loaded, false);
  }
});

async function packageFixture(t, metadata = {}) {
  const root = await mkdtemp(join(tmpdir(), 'tamaya-push-security-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'node_modules', '.bin'), packageRoot = join(root, 'node_modules', 'eas-cli');
  await mkdir(bin, { recursive: true });
  await mkdir(packageRoot, { recursive: true });
  const file = join(packageRoot, 'package.json');
  await writeFile(file, JSON.stringify({ name: 'eas-cli', version: '25.3.0', bin: { eas: './bin/run' }, ...metadata }));
  return { root, bin, packageRoot, file };
}

test('SDK resolution uses only absolute adjacent pinned npm-exec packages', async t => {
  const f = await packageFixture(t);
  assert.equal(await findPinnedEasPackage(['/usr/bin', f.bin].join(delimiter)), f.file);
  await assert.rejects(findPinnedEasPackage(['', 'node_modules/.bin', join(f.root, 'bin')].join(delimiter)));
  await assert.rejects(findPinnedEasPackage(''));
  for (const metadata of [{ version: '25.4.0' }, { name: 'foreign-sdk' }, { bin: { eas: '../elsewhere' } }]) {
    const bad = await packageFixture(t, metadata);
    await assert.rejects(findPinnedEasPackage([bad.bin, f.bin].join(delimiter)));
  }
  await writeFile(f.file, '{bad json');
  await assert.rejects(findPinnedEasPackage(f.bin));
});

test('SDK loader uses official noninteractive context and SessionManager signatures', async t => {
  const f = await packageFixture(t);
  await mkdir(join(f.packageRoot, 'build', 'commandUtils', 'context'), { recursive: true });
  await mkdir(join(f.packageRoot, 'build', 'user'), { recursive: true });
  await writeFile(join(f.packageRoot, 'build', 'user', 'SessionManager.js'), `exports.default = class SessionManager { constructor(analytics) { this.analytics = analytics; } };`);
  await writeFile(join(f.packageRoot, 'build', 'commandUtils', 'context', 'LoggedInContextField.js'), `exports.default = class LoggedInContextField { async getValueAsync(options) { return { nonInteractive: options.nonInteractive, manager: options.sessionManager.constructor.name, analytics: options.analytics === options.sessionManager.analytics, device: options.analytics.getDeviceId() }; } };`);
  const oldPath = process.env.PATH;
  process.env.PATH = f.bin;
  try { assert.deepEqual(await loadEasContext(), { nonInteractive: true, manager: 'SessionManager', analytics: true, device: null }); }
  finally { process.env.PATH = oldPath; }
});

test('CLI suppresses SDK stdout, stderr, warnings and malicious errors, with static output only', () => {
  const helper = new URL('../scripts/enable-tamaya-push-security.mjs', import.meta.url).href;
  const script = `import {runCli} from ${JSON.stringify(helper)};
    process.exitCode = await runCli({environment:{},loadContext:async()=>{
      console.log('SECRET-token'); console.error('SECRET-email@example.invalid');
      process.stdout.write('SECRET-session'); process.stderr.write('SECRET-stack');
      process.emitWarning('SECRET-warning'); throw new Error('SECRET-password');
    }}) ? 0 : 1;`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^玉屋アプリ専用の通知送信保護を確認できませんでした。/);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout + result.stderr, /SECRET|example\.invalid/);
});

test('unexpected CLI arguments never load credentials, mutate a project, or echo argument values', async () => {
  for (const args of [['--help'], ['--app-id', 'other-project'], ['--token', 'SECRET-token']]) {
    let loaded = 0; const output = [];
    assert.equal(await runCli({ args, loadContext: async () => { loaded++; throw new Error('unexpected SDK'); } }, value => output.push(value)), false);
    assert.equal(loaded, 0);
    assert.match(output.join(''), /追加の引数を受け付けません/);
    assert.doesNotMatch(output.join(''), /SECRET|other-project/);
  }
});
