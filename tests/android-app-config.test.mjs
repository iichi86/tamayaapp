import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const packageName = 'jp.oneeight.tamaya.members';
const projectId = '11111111-1111-4111-8111-111111111111';
const fileContents = (project = 'tamayaapp', application = packageName) => ({
  project_info: { project_id: project, project_number: '111111111111' },
  client: [{ client_info: { mobilesdk_app_id: '1:111111111111:android:fixture', android_client_info: { package_name: application } },
    api_key: [{ current_key: 'public-android-fixture-not-a-real-key' }] }],
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'tamaya-android-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const file of ['app.config.ts', 'package.json']) {
    await copyFile(join(projectRoot, file), join(root, file));
  }
  const app = JSON.parse(await readFile(join(projectRoot, 'app.json'), 'utf8'));
  app.expo.extra = { ...app.expo.extra, customMarker: 'preserved', eas: { ...app.expo.extra.eas, customEasMarker: 'also-preserved' } };
  await writeFile(join(root, 'app.json'), JSON.stringify(app));
  for (const directory of ['node_modules', 'assets']) {
    await symlink(join(projectRoot, directory), join(root, directory), process.platform === 'win32' ? 'junction' : 'dir');
  }
  return root;
}

function run(root, source, environment = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('EAS_') || key.startsWith('EXPO_PUBLIC_') || key === 'GOOGLE_SERVICES_JSON'
      || key === 'EXPO_IOS_BUNDLE_IDENTIFIER' || key === 'RELEASE_BUSINESS_APPROVED') delete env[key];
  }
  Object.assign(env, {
    EXPO_NO_DOTENV: '1', EXPO_OFFLINE: '1', EXPO_NO_TELEMETRY: '1', DISABLE_EAS_ANALYTICS: '1', CI: '1',
    ...environment,
  });
  // Isolated fixture + child process: Expo's real config loader must select the
  // TypeScript config; neither caches nor native dotenv loading touch .env or
  // process.env in this test runner or in the real app project.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: root, env, encoding: 'utf8', timeout: 30_000, maxBuffer: 2_000_000,
  });
  assert.equal(child.error, undefined, 'The Expo configuration child process must finish');
  assert.equal(child.status, 0, child.stderr || child.stdout || 'Expo configuration check failed');
  return child;
}

const configImports = `
  import assert from 'node:assert/strict';
  import { join } from 'node:path';
  import config from '@expo/config';
  const load = () => {
    const result = config.getConfig(process.cwd());
    assert.equal(result.dynamicConfigPath, join(process.cwd(), 'app.config.ts'));
    return result.exp;
  };
`;
const productionEnv = {
  EAS_BUILD_PROFILE: 'production', EXPO_PUBLIC_APP_MODE: 'production',
  EXPO_IOS_BUNDLE_IDENTIFIER: packageName, EAS_PROJECT_ID: projectId,
};

test('real Expo local and iOS configuration need no Android file and preserve identity', async t => {
  const root = await fixture(t);
  const source = configImports + `
    const exp = load();
    assert.equal(exp.android.googleServicesFile, undefined);
    assert.equal(exp.android.package, '${packageName}');
    assert.equal(exp.ios.bundleIdentifier, '${packageName}');
    assert.equal(exp.scheme, 'tamaya-members');
    assert.equal(exp.extra.customMarker, 'preserved');
    assert.equal(exp.extra.eas.customEasMarker, 'also-preserved');
    assert.equal(exp.extra.eas.projectId, '${projectId}');
  `;
  run(root, source, { EAS_PROJECT_ID: projectId });
  run(root, source, { ...productionEnv, EAS_BUILD_PLATFORM: 'ios' });
});

test('real Expo Android cloud configuration stops before build when the file variable is absent', async t => {
  const root = await fixture(t);
  run(root, configImports + `
    assert.throws(load, error => /GOOGLE_SERVICES_JSON/.test(error.message));
  `, { ...productionEnv, EAS_BUILD_PLATFORM: 'android' });
});

test('matching Android public file configuration is accepted by real Expo with other identity settings intact', async t => {
  const root = await fixture(t);
  const file = join(root, 'google-services.json');
  await writeFile(file, JSON.stringify(fileContents()));
  run(root, configImports + `
    const exp = load();
    assert.equal(exp.android.googleServicesFile, process.env.GOOGLE_SERVICES_JSON);
    assert.equal(exp.android.package, '${packageName}');
    assert.equal(exp.ios.bundleIdentifier, '${packageName}');
    assert.equal(exp.extra.eas.projectId, '${projectId}');
    assert.equal(exp.extra.customMarker, 'preserved');
    assert.equal(exp.extra.eas.customEasMarker, 'also-preserved');
    assert.ok(exp.plugins.some(plugin => Array.isArray(plugin) && plugin[0] === 'expo-notifications'));
  `, { ...productionEnv, EAS_BUILD_PLATFORM: 'android', GOOGLE_SERVICES_JSON: file });
});

test('an explicitly configured Firebase project is checked instead of silently using the default', async t => {
  const root = await fixture(t);
  const file = join(root, 'google-services.json');
  await writeFile(file, JSON.stringify(fileContents('fixture-firebase-project')));
  run(root, configImports + `
    assert.equal(load().android.googleServicesFile, process.env.GOOGLE_SERVICES_JSON);
  `, {
    ...productionEnv, EAS_BUILD_PLATFORM: 'android', GOOGLE_SERVICES_JSON: file,
    EXPO_PUBLIC_FIREBASE_PROJECT_ID: 'fixture-firebase-project',
  });
});

for (const [name, contents] of [
  ['a different Firebase project', fileContents('another-project')],
  ['a different Android application package', fileContents('tamayaapp', 'example.other.app')],
  ['malformed JSON', '{not-json'],
  ['a missing client list', { project_info: { project_id: 'tamayaapp' } }],
  ['an administration service account', { type: 'service_account', private_key: 'never-print-this-fixture-private-value' }],
  ['an administration key disguised as a public Android file', { ...fileContents(), private_key: 'never-print-this-fixture-private-value' }],
]) {
  test(`real Expo rejects ${name} without leaking file content`, async t => {
    const root = await fixture(t);
    const file = join(root, 'google-services.json');
    await writeFile(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
    const child = run(root, configImports + `
      assert.throws(load, error => {
        assert.match(error.message, /パッケージ.*Firebaseプロジェクト/);
        assert.match(error.message, /管理者用JSON/);
        assert.equal(error.message.includes('never-print-this-fixture-private-value'), false);
        assert.equal(error.message.includes('{not-json'), false);
        return true;
      });
    `, { ...productionEnv, EAS_BUILD_PLATFORM: 'android', GOOGLE_SERVICES_JSON: file });
    assert.equal((child.stdout + child.stderr).includes('never-print-this-fixture-private-value'), false);
  });
}

test('a missing file path yields a safe configuration error without printing the path', async t => {
  const root = await fixture(t);
  const file = join(root, 'do-not-print-this-private-file-path.json');
  run(root, configImports + `
    assert.throws(load, error => {
      assert.match(error.message, /管理者用JSON/);
      assert.equal(error.message.includes('do-not-print-this-private-file-path'), false);
      return true;
    });
  `, { ...productionEnv, EAS_BUILD_PLATFORM: 'android', GOOGLE_SERVICES_JSON: file });
});

const nativeSource = `
  import assert from 'node:assert/strict';
  import { existsSync } from 'node:fs';
  import prebuild from '@expo/prebuild-config';
  import plugins from '@expo/config-plugins';
  const platform = process.env.FIXTURE_PLATFORM;
  const { exp } = await prebuild.getPrebuildConfigAsync(process.cwd(), { platforms: [platform] });
  const compiled = await plugins.compileModsAsync(exp, {
    projectRoot: process.cwd(), platforms: [platform], introspect: true,
  });
  assert.equal(existsSync('android'), false, 'Introspection must not write an Android project');
  assert.equal(existsSync('ios'), false, 'Introspection must not write an iOS project');
`;

test('native Android introspection includes notification permission and channel while blocking microphone access', async t => {
  const root = await fixture(t);
  const file = join(root, 'google-services.json');
  await writeFile(file, JSON.stringify(fileContents()));
  run(root, nativeSource + `
    const manifest = compiled._internal.modResults.android.manifest.manifest;
    const permissions = manifest['uses-permission'] ?? [];
    const active = permissions.filter(item => item.$['tools:node'] !== 'remove').map(item => item.$['android:name']);
    assert.ok(active.includes('android.permission.POST_NOTIFICATIONS'));
    assert.ok(active.includes('android.permission.CAMERA'), 'Staff QR scanning must remain supported');
    assert.equal(active.includes('android.permission.RECORD_AUDIO'), false);
    assert.ok(permissions.some(item => item.$['android:name'] === 'android.permission.RECORD_AUDIO' && item.$['tools:node'] === 'remove'),
      'The final Android merge must explicitly exclude dependency microphone permissions');
    const metadata = manifest.application[0]['meta-data'] ?? [];
    const channel = metadata.find(item => item.$['android:name'] === 'com.google.firebase.messaging.default_notification_channel_id');
    assert.equal(channel?.$['android:value'], 'reservations');
    const activities = manifest.application[0].activity ?? [];
    const schemes = activities.flatMap(activity => activity['intent-filter'] ?? []).flatMap(filter => filter.data ?? []).map(data => data.$['android:scheme']);
    assert.ok(schemes.includes('tamaya-members'), 'Hosted checkout must be able to link back to the app');
  `, { ...productionEnv, EAS_BUILD_PLATFORM: 'android', GOOGLE_SERVICES_JSON: file, FIXTURE_PLATFORM: 'android' });
});

test('native iOS introspection compiles push entitlement without Android file, microphone or silent background mode', async t => {
  const root = await fixture(t);
  run(root, nativeSource + `
    const ios = compiled._internal.modResults.ios;
    // The plugin creates the APNs capability. EAS/App Store signing selects the
    // distribution entitlement; this is not proof of live push credentials.
    assert.equal(ios.entitlements['aps-environment'], 'development');
    assert.equal(Object.hasOwn(ios.infoPlist, 'NSMicrophoneUsageDescription'), false);
    assert.equal(ios.infoPlist.NSCameraUsageDescription, '店頭スタッフが会員証のQRコードを読み取り、来店スタンプを付与するためにカメラを使用します。');
    assert.equal((ios.infoPlist.UIBackgroundModes ?? []).includes('remote-notification'), false);
    assert.equal(ios.infoPlist.ITSAppUsesNonExemptEncryption, false);
    const schemes = (ios.infoPlist.CFBundleURLTypes ?? []).flatMap(value => value.CFBundleURLSchemes ?? []);
    assert.ok(schemes.includes('tamaya-members'));
  `, { ...productionEnv, EAS_BUILD_PLATFORM: 'ios', FIXTURE_PLATFORM: 'ios' });
});
