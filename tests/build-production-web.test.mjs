import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { finalizeWebExport, productionWebEnvironment, PUBLIC_KEYS } from '../scripts/build-production-web.mjs';

const text = await readFile(new URL('../deployment/eas-production.env', import.meta.url), 'utf8');
test('web build uses only approved public configuration and tool environment, never inherited secrets or dotenv', () => {
  const env = productionWebEnvironment(text, { PATH: '/tools', DATABASE_URL: 'private-db-sentinel',
    FIREBASE_PRIVATE_KEY: 'private-key-sentinel', EXPO_PUBLIC_API_URL: 'https://wrong.example.test',
    EXPO_PUBLIC_PRIVATE_SENTINEL: 'private-client-sentinel', EAS_BUILD_PLATFORM: 'android', GOOGLE_SERVICES_JSON: '/private/admin.json' });
  assert.equal(env.PATH, '/tools'); assert.equal(env.EXPO_PUBLIC_API_URL, 'https://tamayaapp.onrender.com');
  assert.equal(env.TAMAYA_WEB_BUILD, '1'); assert.equal(env.EXPO_NO_DOTENV, '1');
  for (const name of ['DATABASE_URL', 'FIREBASE_PRIVATE_KEY', 'EXPO_PUBLIC_PRIVATE_SENTINEL', 'EAS_BUILD_PLATFORM', 'GOOGLE_SERVICES_JSON']) assert.equal(env[name], undefined);
  assert.equal(Object.keys(env).filter(name => name.startsWith('EXPO_PUBLIC_')).length, PUBLIC_KEYS.length);
  assert(!JSON.stringify(env).includes('private-'));
});
test('a mismatched API, project, auth domain, app ID or demo mode cannot create a public production bundle', () => {
  const env = productionWebEnvironment(text);
  for (const [name, value] of [['EXPO_PUBLIC_API_URL', 'https://wrong.example.test'], ['EXPO_PUBLIC_FIREBASE_PROJECT_ID', 'wrong'],
    ['EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN', 'other.firebaseapp.com'], ['EXPO_PUBLIC_STORE_ID', 'other'],
    ['EXPO_PUBLIC_FIREBASE_API_KEY', 'invalid'], ['EXPO_PUBLIC_FIREBASE_APP_ID', '1:123456:ios:abcdef1234567890'], ['EXPO_PUBLIC_APP_MODE', 'local']]) {
    const changed = PUBLIC_KEYS.map(key => `${key}=${key === name ? value : env[key]}`).join('\n');
    assert.throws(() => productionWebEnvironment(changed), /一致しません/);
  }
});
test('finalized artifact publishes only static files, fixed install paths, inline-script hashes and real byte sizes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tamaya-web-build-')); t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, 'dist-web'); await mkdir(join(output, '_expo/static/js/web'), { recursive: true });
  await writeFile(join(root, 'app.json'), '{"expo":{"version":"1.8.0"}}');
  await writeFile(join(output, 'index.html'), '<html><head></head><body><script>window.test=true;</script><script src="/app/_expo/static/js/web/index-abc.js"></script></body></html>');
  await writeFile(join(output, '_expo/static/js/web/index-abc.js'), 'window.bundle=true;');
  for (const name of ['manifest.webmanifest', 'service-worker.js', 'offline.html']) await writeFile(join(output, name), name.endsWith('html') ? '<html>offline</html>' : '{}');
  await writeFile(join(output, 'metadata.json'), '{"privateBuildMetadata":true}');
  await writeFile(join(output, '.env'), 'DATABASE_URL=private-sentinel');
  await writeFile(join(output, 'index.js.map'), 'private-source-sentinel');
  const manifest = await finalizeWebExport({ root, output, icons: false });
  assert.equal(manifest.basePath, '/app/');
  assert.equal(manifest.files.some(file => /\.env|metadata\.json|\.map$/.test(file.path)), false);
  assert.deepEqual(manifest.scriptHashes, [createHash('sha256').update('window.test=true;').digest('base64')]);
  const html = await readFile(join(output, 'index.html'), 'utf8'); assert(html.includes('<html lang="ja">'));
  assert(html.includes('href="/app/manifest.webmanifest"')); assert(html.includes('apple-touch-icon'));
  for (const file of manifest.files) assert.equal((await readFile(join(output, file.path))).length, file.bytes);
  const disk = JSON.parse(await readFile(join(output, 'asset-manifest.json'), 'utf8')); assert.deepEqual(disk, manifest);
});
