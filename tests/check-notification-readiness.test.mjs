import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkReadiness, easArguments, inspectBuild, parseArguments, TARGET } from '../scripts/check-notification-readiness.mjs';

const healthy = { status: 200, data: { status: 'ok', authMode: 'firebase', features: {
  commerceApiVersion: 3, commerceSchemaReady: true, commerceChatReady: true, pushTestVersion: 1,
} } };
const capable = { status: 200, data: { schemaReady: true, reservationsEnabled: true, chatEnabled: true,
  paymentMode: 'in_store', pushEnabled: true, pushTestEnabled: true } };
const build = { app: { id: TARGET.projectId, slug: TARGET.slug, ownerAccount: { name: TARGET.owner } },
  appIdentifier: TARGET.bundleId, appVersion: '1.1.0', platform: 'IOS', distribution: 'STORE',
  buildProfile: 'production', status: 'FINISHED', artifacts: { buildUrl: 'https://must-never-show.invalid/private-signed-artifact' } };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'tamaya-notification-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.json'), JSON.stringify({ expo: { owner: TARGET.owner, slug: TARGET.slug,
    version: '1.0.0', ios: { bundleIdentifier: TARGET.bundleId }, extra: { eas: { projectId: TARGET.projectId } } } }));
  await writeFile(join(root, '.env'), `EXPO_PUBLIC_API_URL=${TARGET.api}\nEXPO_PUBLIC_APP_MODE=production\nEXPO_PUBLIC_STORE_ID=tamaya\nEXPO_PUBLIC_FIREBASE_PROJECT_ID=tamayaapp\nEXPO_IOS_BUNDLE_IDENTIFIER=${TARGET.bundleId}\nPRIVATE_DATABASE_PASSWORD=never-show-this-db-secret\n`);
  const logs = [], calls = [];
  const args = { root, inherited: {}, log: value => logs.push(value), ports: {
    request: async url => { calls.push(url); return url.endsWith('/health') ? healthy : capable; },
    execute: async (action, context) => {
      calls.push(action);
      assert.equal(context.root, root);
      assert.equal(context.environment.PRIVATE_DATABASE_PASSWORD, undefined);
      if (action === 'account') return 'oneight\nnever-print-personal-email@example.invalid';
      if (action === 'project') return `fullName  @oneight/tamaya-members-demo\nID  ${TARGET.projectId}`;
      if (action === 'build') return JSON.stringify([build]);
      assert.fail('Unexpected mutation command');
    },
  } };
  return { root, logs, calls, args };
}

test('reads the correct project and remote status without changing files or exposing secrets/PII/artifacts', async t => {
  const f = await fixture(t);
  const envBefore = await readFile(join(f.root, '.env'));
  const appBefore = await readFile(join(f.root, 'app.json'));
  const result = await checkReadiness(f.args);
  assert.equal(result.preflightReady, true);
  assert.equal(result.checks.find(check => check.name === '実機').status, 'unverified');
  assert.match(result.checks.find(check => check.name === 'iOSビルド').message, /TestFlight.*別途確認/);
  assert.equal(f.calls.length, 5);
  assert.deepEqual(await readdir(f.root), ['.env', 'app.json']);
  assert.deepEqual(await readFile(join(f.root, '.env')), envBefore);
  assert.deepEqual(await readFile(join(f.root, 'app.json')), appBefore);
  const output = `${JSON.stringify(result)}\n${f.logs.join('\n')}`;
  for (const forbidden of ['never-show-this-db-secret', 'never-print-personal-email', 'private-signed-artifact']) assert.equal(output.includes(forbidden), false);
});

test('foreign API or EAS identity stops before network calls and commands', async t => {
  for (const [from, to] of [[TARGET.api, 'https://another-shop.invalid'], ['tamayaapp', 'other-firebase'],
    [TARGET.bundleId, 'jp.other.members']]) {
    const f = await fixture(t);
    const text = await readFile(join(f.root, '.env'), 'utf8');
    await writeFile(join(f.root, '.env'), text.replace(from, to));
    assert.equal((await checkReadiness(f.args)).preflightReady, false);
    assert.deepEqual(f.calls, []);
  }
  const f = await fixture(t);
  f.args.inherited.EAS_PROJECT_ID = 'different-project';
  assert.equal((await checkReadiness(f.args)).preflightReady, false);
  assert.deepEqual(f.calls, []);
});

test('emulator overrides and symlinked config cannot target a live diagnostic', async t => {
  const f = await fixture(t);
  f.args.inherited.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL = 'http://localhost:9099';
  assert.equal((await checkReadiness(f.args)).preflightReady, false);
  assert.deepEqual(f.calls, []);
  delete f.args.inherited.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL;
  await writeFile(join(f.root, 'env-source'), await readFile(join(f.root, '.env')));
  await rm(join(f.root, '.env'));
  await symlink(join(f.root, 'env-source'), join(f.root, '.env'));
  assert.equal((await checkReadiness(f.args)).preflightReady, false);
  assert.deepEqual(f.calls, []);
});

test('wrong Expo account never proceeds to a project query or build list and never prints the account', async t => {
  const f = await fixture(t);
  f.args.ports.execute = async action => { f.calls.push(action); return 'foreign-owner\nprivate-email@example.invalid'; };
  const result = await checkReadiness(f.args);
  assert.equal(result.preflightReady, false);
  assert.equal(f.calls.includes('project'), false);
  assert.equal(f.calls.includes('build'), false);
  assert.equal(f.logs.join('\n').includes('private-email'), false);
  assert.equal(f.logs.join('\n').includes('foreign-owner'), false);
});

test('wrong Expo project ID never proceeds to the build list', async t => {
  const f = await fixture(t);
  const original = f.args.ports.execute;
  f.args.ports.execute = async (action, context) => {
    if (action === 'project') return 'fullName  @oneight/tamaya-members-demo\nID  another-project';
    return original(action, context);
  };
  const result = await checkReadiness(f.args);
  assert.equal(result.preflightReady, false);
  assert.equal(f.calls.includes('build'), false);
});

test('old backend, disabled push or missing scoped-test support do not pass readiness', async t => {
  for (const changed of [
    { health: { ...healthy, data: { ...healthy.data, features: {} } } },
    { capabilities: { ...capable, data: { ...capable.data, pushEnabled: false } } },
    { capabilities: { ...capable, data: { ...capable.data, pushTestEnabled: false } } },
    { capabilities: { ...capable, data: { ...capable.data, paymentMode: 'online' } } },
  ]) {
    const f = await fixture(t);
    f.args.ports.request = async url => url.endsWith('/health') ? (changed.health ?? healthy) : (changed.capabilities ?? capable);
    assert.equal((await checkReadiness(f.args)).preflightReady, false);
  }
});

test('HTTP and command errors remain unverified/blocked and cannot leak raw data', async t => {
  const f = await fixture(t);
  f.args.ports.request = async () => { throw new Error('secret-token-in-proxy-error'); };
  f.args.ports.execute = async () => { throw new Error('secret-token-in-eas-error'); };
  const result = await checkReadiness(f.args);
  assert.equal(result.preflightReady, false);
  assert.equal(result.checks.find(check => check.name === 'DB・チャット').status, 'unverified');
  assert.match(result.checks.find(check => check.name === 'DB・チャット').message, /SQLはこの結果だけで実行しません/);
  assert.equal(JSON.stringify(result).includes('secret-token'), false);
  assert.equal(f.logs.join('\n').includes('secret-token'), false);
});

test('build success on an old version does not prove a notification-ready binary', () => {
  assert.equal(inspectBuild(JSON.stringify([{ ...build, appVersion: '1.0.2' }])).status, 'blocked');
  assert.equal(inspectBuild(JSON.stringify([{ ...build, status: 'IN_PROGRESS' }])).status, 'blocked');
  assert.equal(inspectBuild('[]').status, 'blocked');
  for (const changed of [{ appIdentifier: 'jp.other.members' }, { app: { ...build.app, id: 'wrong-project' } },
    { platform: 'ANDROID' }, { status: 'FINISHED\nsecret' }, { appVersion: '1.1.0\nprivate-token' }]) {
    assert.throws(() => inspectBuild(JSON.stringify([{ ...build, ...changed }])));
  }
});

test('Expo can be explicitly skipped without misreporting full readiness', async t => {
  const f = await fixture(t);
  const result = await checkReadiness({ ...f.args, eas: false });
  assert.equal(result.preflightReady, false);
  assert.equal(f.calls.length, 2);
  assert.equal(result.checks.find(check => check.name === 'Expo・ビルド').status, 'unverified');
});

test('diagnostic argument surface cannot request a send, build, migration or custom host', () => {
  for (const args of [['--send'], ['--build'], ['--url', 'https://another-shop.invalid'], ['--project']]) assert.throws(() => parseArguments(args));
  assert.deepEqual(Object.keys(easArguments), ['account', 'project', 'build']);
  assert.deepEqual(easArguments.account, ['whoami']);
  assert.deepEqual(easArguments.project, ['project:info']);
  assert.equal(easArguments.build[0], 'build:list');
  assert.equal(easArguments.build.includes('--non-interactive'), true);
  assert.equal(parseArguments(['--without-eas']).eas, false);
});
