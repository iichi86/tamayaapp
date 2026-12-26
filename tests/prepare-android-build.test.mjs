import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { TARGET, buildArguments, parseAndroidArguments, prepareAndroidBuild } from '../scripts/prepare-android-build.mjs';

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
const ref = 'a'.repeat(40);
const buildId = '11111111-2222-4333-8444-555555555555';
const google = (project = 'tamayaapp', packageName = 'jp.oneeight.tamaya.members') => ({
  project_info: { project_id: project, project_number: '111111111111' },
  client: [{ client_info: { mobilesdk_app_id: '1:111111111111:android:' + '0'.repeat(32), android_client_info: { package_name: packageName } }, api_key: [{ current_key: 'AIza' + 'a'.repeat(35) }] }],
});
const env = [
  'EXPO_PUBLIC_APP_MODE=production', 'EXPO_PUBLIC_API_URL=https://tamayaapp.onrender.com',
  'EXPO_PUBLIC_FIREBASE_PROJECT_ID=tamayaapp', 'EXPO_PUBLIC_FIREBASE_API_KEY=public-js-fixture',
  'EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN=tamayaapp.firebaseapp.com', 'EXPO_PUBLIC_FIREBASE_APP_ID=fixture-js-app',
  'RELEASE_BUSINESS_APPROVED=1', 'PRIVATE_DB_PASSWORD=never-copy-this-fixture-secret', '',
].join('\n');

async function fixture(t, profile = 'preview') {
  const temporary = await mkdtemp(join(tmpdir(), 'tamaya-android-build-test-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = join(temporary, 'original'), stage = join(temporary, 'staged');
  await mkdir(root); await mkdir(join(stage, 'server/config'), { recursive: true });
  const source = JSON.parse(await readFile(join(repository, 'app.json'), 'utf8'));
  const legacy = structuredClone(source); legacy.expo.version = '1.0.0'; delete legacy.expo.android;
  await writeFile(join(root, 'app.json'), JSON.stringify(legacy));
  await writeFile(join(root, '.env'), env);
  for (const file of ['app.json', 'package.json', 'eas.json', 'server/config/tamaya.json']) await copyFile(join(repository, file), join(stage, file));
  const googleServices = join(temporary, 'owner-public-config.json');
  const googleText = JSON.stringify(google()); await writeFile(googleServices, googleText);
  const calls = [], logs = []; let staged = 0, cleaned = 0;
  const record = { id: buildId, app: { id: TARGET.projectId }, platform: 'ANDROID', appIdentifier: TARGET.packageName, appVersion: TARGET.version, buildProfile: profile };
  const execute = async (action, context) => {
    calls.push({ action, context });
    if (action === 'project') return `${TARGET.owner}/${TARGET.slug} ${TARGET.projectId}`;
    if (action === 'build') return JSON.stringify([record]);
    return '';
  };
  const args = { root, ref, googleServices, profile, inherited: {}, log: line => logs.push(line), ports: {
    stage: async () => { staged++; return { root: stage, cleanup: async () => { cleaned++; } }; },
    verifyBackend: async expected => { assert.equal(expected.id, 'tamaya'); return { responseMs: 100, signupRewardsReady: true, commerce: { schemaReady: true, reservationsEnabled: true, pushEnabled: true, chatEnabled: true, menuLayoutReady: true } }; },
    execute,
  } };
  return { root, stage, googleServices, googleText, args, calls, logs, record, execute,
    counts: () => ({ staged, cleaned }), journal: () => join(root, `.env.tamaya-android-${TARGET.version}-${profile}.json`) };
}

test('Android arguments require the exact pinned revision and local Firebase client file', () => {
  assert.deepEqual(parseAndroidArguments(['--ref', ref, '--google-services', 'C:\\Owner File\\google-services.json']), {
    ref, googleServices: 'C:\\Owner File\\google-services.json', profile: 'preview', configure: false, check: false,
  });
  assert.equal(parseAndroidArguments(['--project', 'C:\\Tamaya', '--profile', 'production', '--ref', ref, '--google-services', 'config.json', '--configure']).configure, true);
  for (const args of [[], ['--ref', 'main', '--google-services', 'x'], ['--ref', ref], ['--ref', ref, '--google-services', 'x', '--profile', 'ios'],
    ['--ref', ref, '--google-services', 'x', '--auto-submit'], ['--ref', ref, '--google-services', 'x', '--check', '--configure'],
    ['--ref', ref, '--google-services', 'x', '--profile', 'preview', '--profile', 'production']]) assert.throws(() => parseAndroidArguments(args));
});

test('both Android build commands preserve existing signing credentials and never publish to Google Play', () => {
  for (const profile of ['preview', 'production']) {
    const args = buildArguments(profile);
    assert.deepEqual(args, ['build', '--platform', 'android', '--profile', profile, '--freeze-credentials', '--non-interactive', '--no-wait', '--json']);
    assert.equal(args.some(value => /submit|ios|apple/.test(value)), false);
  }
  assert.throws(() => buildArguments('foreign'));
});

test('check mode stages only public settings and does not modify cloud credentials or create a build journal', async t => {
  const f = await fixture(t);
  f.args.check = true;
  f.args.inherited = { EXPO_PUBLIC_OTHER_APP_SECRET: 'must-not-be-forwarded', GOOGLE_SERVICES_JSON: 'unrelated-other-app.json' };
  const result = await prepareAndroidBuild(f.args);
  assert.equal(result.state, 'checked');
  assert.equal(f.calls.some(call => /configure|build|login/.test(call.action)), false);
  assert.deepEqual(f.counts(), { staged: 1, cleaned: 1 });
  assert.equal(await readFile(join(f.root, '.env'), 'utf8'), env);
  assert.equal(await readFile(f.googleServices, 'utf8'), f.googleText);
  const copied = await readFile(join(f.stage, '.env'), 'utf8');
  assert.equal(copied.includes('never-copy-this-fixture-secret'), false);
  assert.equal(copied.includes('PRIVATE_DB_PASSWORD'), false);
  assert.equal(copied.includes('must-not-be-forwarded'), false);
  for (const call of f.calls) {
    assert.equal(call.context.env.EXPO_PUBLIC_OTHER_APP_SECRET, undefined);
    assert.equal(call.context.env.PRIVATE_DB_PASSWORD, undefined);
    assert.equal(call.context.env.EAS_BUILD_PLATFORM, 'android');
    assert.equal(call.context.env.EAS_BUILD_PROFILE, 'preview');
    assert.equal(call.context.env.EXPO_PUBLIC_API_URL, TARGET.api);
  }
  await assert.rejects(readFile(f.journal()), { code: 'ENOENT' });
});

test('Android 1.8.1 cannot build without the signup ticket readiness confirmed by the shared backend verifier', async t => {
  for (const signupRewardsReady of [undefined, false, 'true']) {
    const f = await fixture(t);
    f.args.ports.verifyBackend = async () => ({ responseMs: 100, signupRewardsReady,
      commerce: { schemaReady: true, reservationsEnabled: true, pushEnabled: true, chatEnabled: true, menuLayoutReady: true } });
    await assert.rejects(prepareAndroidBuild(f.args), /更新11/);
    assert.equal(f.calls.length, 0);
    await assert.rejects(readFile(f.journal()), { code: 'ENOENT' });
  }
});

test('explicit configuration precedes a single preview APK request and duplicate execution reuses its journal', async t => {
  const f = await fixture(t); f.args.configure = true;
  const result = await prepareAndroidBuild(f.args);
  assert.equal(result.state, 'queued'); assert.equal(result.buildId, buildId); assert.equal(result.reused, false);
  const names = f.calls.map(call => call.action);
  assert(names.indexOf('configure-file') > names.indexOf('project'));
  assert(names.indexOf('configure-build') > names.indexOf('configure-file'));
  assert(names.indexOf('configure-push') > names.indexOf('configure-build'));
  assert(names.indexOf('build') > names.indexOf('configure-push'));
  assert.equal(names.filter(name => name === 'build').length, 1);
  const journal = JSON.parse(await readFile(f.journal(), 'utf8'));
  assert.equal(journal.ref, ref); assert.equal(journal.profile, 'preview'); assert.equal(journal.version, TARGET.version);
  const count = f.calls.length; const reused = await prepareAndroidBuild(f.args);
  assert.equal(reused.reused, true); assert.equal(f.calls.length, count);
  assert(f.logs.join('\n').includes(buildId)); assert.equal(f.logs.join('\n').includes('never-copy-this-fixture-secret'), false);
});

test('the first production AAB remains independent of APK and iOS update request histories', async t => {
  const f = await fixture(t, 'production');
  const old = { state: 'queued', version: TARGET.version, ref, profile: 'preview', buildId };
  const apk = join(f.root, `.env.tamaya-android-${TARGET.version}-preview.json`);
  const ios = join(f.root, `.env.tamaya-update-${TARGET.version}.json`);
  await writeFile(apk, JSON.stringify(old)); await writeFile(ios, JSON.stringify({ ...old, profile: undefined }));
  const before = await readFile(ios, 'utf8');
  await prepareAndroidBuild(f.args);
  assert.equal(f.calls.some(call => call.action.startsWith('configure')), false);
  assert.equal(f.calls.filter(call => call.action === 'build').length, 1);
  assert.equal(await readFile(ios, 'utf8'), before); assert.equal(await readFile(apk, 'utf8'), JSON.stringify(old));
});

test('an uncertain Android request is never automatically repeated', async t => {
  const f = await fixture(t);
  f.args.ports.execute = async (action, context) => {
    if (action === 'build') throw new Error('sensitive-provider-fixture-must-not-escape');
    return f.execute(action, context);
  };
  await assert.rejects(prepareAndroidBuild(f.args), error => !error.message.includes('sensitive-provider-fixture'));
  assert.equal(JSON.parse(await readFile(f.journal(), 'utf8')).state, 'requesting');
  const count = f.calls.length; const repeated = await prepareAndroidBuild(f.args);
  assert.equal(repeated.state, 'requesting'); assert.equal(repeated.reused, true); assert.equal(f.calls.length, count);
});

test('foreign project, platform, package or version results cannot be reported as successful Android builds', async t => {
  for (const patch of [{ platform: 'IOS' }, { app: { id: '11111111-1111-4111-8111-111111111111' } }, { appIdentifier: 'example.foreign' }, { appVersion: '1.0.0' }]) {
    const f = await fixture(t); Object.assign(f.record, patch);
    await assert.rejects(prepareAndroidBuild(f.args));
    assert.equal(JSON.parse(await readFile(f.journal(), 'utf8')).state, 'requesting');
  }
});

test('service-account files and mismatched public Android files stop before any EAS upload or build', async t => {
  for (const contents of [{ type: 'service_account', private_key: 'never-print-private-key-fixture' }, google('other-project'), google('tamayaapp', 'example.other.app'), '{not-json']) {
    const f = await fixture(t); f.args.configure = true;
    await writeFile(f.googleServices, typeof contents === 'string' ? contents : JSON.stringify(contents));
    await assert.rejects(prepareAndroidBuild(f.args), error => !error.message.includes('never-print-private-key-fixture'));
    assert.equal(f.calls.some(call => call.action.startsWith('configure') || call.action === 'build'), false);
    assert.equal(f.logs.join('\n').includes('never-print-private-key-fixture'), false);
  }
});

test('foreign source identity, wrong AAB profile and unsafe local settings never reach a build request', async t => {
  for (const mode of ['original-project', 'staged-package', 'aab-profile', 'emulator', 'foreign-eas']) {
    const f = await fixture(t);
    if (mode === 'original-project' || mode === 'staged-package') {
      const file = join(mode === 'original-project' ? f.root : f.stage, 'app.json'); const data = JSON.parse(await readFile(file, 'utf8'));
      if (mode === 'original-project') data.expo.extra.eas.projectId = '11111111-1111-4111-8111-111111111111'; else data.expo.android.package = 'example.other.app';
      await writeFile(file, JSON.stringify(data));
    } else if (mode === 'aab-profile') {
      const file = join(f.stage, 'eas.json'); const data = JSON.parse(await readFile(file, 'utf8')); data.build.production.android.buildType = 'apk'; await writeFile(file, JSON.stringify(data));
    } else if (mode === 'emulator') await writeFile(join(f.root, '.env'), env + 'EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL=http://localhost:9099\n');
    else f.args.inherited = { EAS_PROJECT_ID: '11111111-1111-4111-8111-111111111111' };
    await assert.rejects(prepareAndroidBuild(f.args)); assert.equal(f.calls.some(call => call.action === 'build' || call.action.startsWith('configure')), false);
  }
});

test('settings changed during setup stop the Android request before upload or the request journal is written', async t => {
  for (const mode of ['env', 'google', 'staged-google']) {
    const f = await fixture(t);
    f.args.configure = true;
    f.args.ports.execute = async (action, context) => {
      if (action === 'project') await writeFile(mode === 'env' ? join(f.root, '.env') : mode === 'google' ? f.googleServices : join(f.stage, '.env.android-google-services.json'), 'changed-by-owner');
      return f.execute(action, context);
    };
    await assert.rejects(prepareAndroidBuild(f.args));
    assert.equal(f.calls.some(call => call.action === 'build' || call.action.startsWith('configure')), false);
    await assert.rejects(readFile(f.journal()), { code: 'ENOENT' });
  }
});

test('check mode never logs in automatically or performs configuration when authentication is missing', async t => {
  const f = await fixture(t); f.args.check = true;
  f.args.ports.execute = async (action, context) => { if (action === 'whoami') throw new Error('not logged in'); return f.execute(action, context); };
  await assert.rejects(prepareAndroidBuild(f.args)); assert.equal(f.calls.some(call => call.action === 'login' || call.action.startsWith('configure') || call.action === 'build'), false);
});

test('mismatched and symlinked request histories stop without creating another build', async t => {
  const f = await fixture(t);
  await writeFile(f.journal(), JSON.stringify({ state: 'queued', ref: 'b'.repeat(40), version: TARGET.version, profile: 'preview', buildId }));
  await assert.rejects(prepareAndroidBuild(f.args)); assert.equal(f.calls.length, 0);
  await rm(f.journal()); const linked = join(f.root, 'old-history.json'); await writeFile(linked, '{}');
  await symlink(linked, f.journal()); await assert.rejects(prepareAndroidBuild(f.args)); assert.equal(f.calls.length, 0);
});

test('symlinked and oversized Google inputs stop before source staging or any upload', async t => {
  for (const mode of ['symlink', 'oversized']) {
    const f = await fixture(t); f.args.configure = true;
    if (mode === 'symlink') {
      const linked = join(f.root, 'linked-client.json'); await symlink(f.googleServices, linked); f.args.googleServices = linked;
    } else await writeFile(f.googleServices, 'x'.repeat(1_000_001));
    await assert.rejects(prepareAndroidBuild(f.args));
    assert.deepEqual(f.counts(), { staged: 0, cleaned: 0 }); assert.equal(f.calls.length, 0);
  }
});
