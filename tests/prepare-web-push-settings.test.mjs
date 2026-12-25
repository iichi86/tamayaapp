import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { createRequire } from 'node:module';
import { prepareWebPushSettings, run, verifyWebApp } from '../scripts/prepare-web-push-settings.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'tamaya-web-push-setup-')); t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'source'), settingsDirectory = join(root, 'private-profile'); await mkdir(project);
  const original = await readFile(new URL('../app.json', import.meta.url), 'utf8'); await writeFile(join(project, 'app.json'), original);
  return { root, project, settingsDirectory, original };
}
test('creates a reusable matching standard VAPID pair outside source and keeps secret values out of output', async t => {
  const f = await fixture(t), first = await prepareWebPushSettings(f), text = await readFile(first.path, 'utf8');
  const values = parseEnv(text); assert(first.created); assert.equal(Object.keys(values).length, 4);
  const require = createRequire(new URL('../server/package.json', import.meta.url)); const webpush = require('web-push');
  assert.doesNotThrow(() => webpush.generateRequestDetails({ endpoint: 'https://fcm.googleapis.com/fcm/send/test-only',
    keys: { p256dh: values.WEB_PUSH_VAPID_PUBLIC_KEY, auth: Buffer.alloc(16, 3).toString('base64url') } }, 'test-only',
  { vapidDetails: { subject: values.WEB_PUSH_VAPID_SUBJECT, publicKey: values.WEB_PUSH_VAPID_PUBLIC_KEY, privateKey: values.WEB_PUSH_VAPID_PRIVATE_KEY } }));
  const second = await prepareWebPushSettings({ ...f, check: true }); assert.equal(second.created, false);
  assert.equal(await readFile(first.path, 'utf8'), text); assert.equal(await readFile(join(f.project, 'app.json'), 'utf8'), f.original);
  const lines = []; await run(['--project', f.project], { prepare: async () => second, log: value => lines.push(value) });
  assert(!lines.join('\n').includes(values.WEB_PUSH_VAPID_PRIVATE_KEY)); assert(!lines.join('\n').includes(values.WEB_PUSH_VAPID_PUBLIC_KEY));
});
test('refuses a wrong project, a missing check-only setting and an in-source secret destination', async t => {
  const f = await fixture(t);
  await assert.rejects(prepareWebPushSettings({ ...f, check: true }), /まだありません/);
  await assert.rejects(prepareWebPushSettings({ ...f, settingsDirectory: join(f.project, 'settings') }), /ソースフォルダー外/);
  const app = JSON.parse(f.original); app.expo.extra.eas.projectId = '11111111-1111-4111-8111-111111111111';
  await writeFile(join(f.project, 'app.json'), JSON.stringify(app)); await assert.rejects(prepareWebPushSettings(f), /対象が一致/);
});
test('never replaces malformed, mismatched, or redirected existing secret settings', async t => {
  const f = await fixture(t), result = await prepareWebPushSettings(f), original = await readFile(result.path, 'utf8');
  await writeFile(result.path, original.replace('WEB_PUSH_ENABLED=1', 'WEB_PUSH_ENABLED=0'));
  await assert.rejects(prepareWebPushSettings(f), /変更せず/);
  assert.equal((await readFile(result.path, 'utf8')).includes('WEB_PUSH_ENABLED=0'), true);
  const other = await fixture(t), otherSettings = await prepareWebPushSettings(other);
  const privateKey = parseEnv(await readFile(otherSettings.path, 'utf8')).WEB_PUSH_VAPID_PRIVATE_KEY;
  await writeFile(result.path, original.replace(/^WEB_PUSH_VAPID_PRIVATE_KEY=.*$/m, 'WEB_PUSH_VAPID_PRIVATE_KEY=' + privateKey));
  await assert.rejects(prepareWebPushSettings(f), /変更せず/);
  await rm(result.path); await symlink(otherSettings.path, result.path);
  await assert.rejects(prepareWebPushSettings(f), /作り直していません/);
});
test('resolves directory links before creating any key file and refuses a redirect into source', async t => {
  const f = await fixture(t), sourceSettings = join(f.project, 'private-settings'); await mkdir(sourceSettings);
  await symlink(sourceSettings, f.settingsDirectory, 'dir');
  await assert.rejects(prepareWebPushSettings(f), /ソースフォルダー外/);
  await assert.rejects(access(join(sourceSettings, 'tamaya-web-notifications.env')));
});
test('parses only supported arguments and opens a local file without putting credentials on a command line', async () => {
  const opened = [], path = 'C:\\profile\\tamaya-web-notifications.env';
  await run(['--project', 'C:\\source', '--open'], { platform: 'win32', prepare: async input => {
    assert.equal(input.project, 'C:\\source'); return { path, created: false };
  }, log: () => {}, open: value => { opened.push(value); return { unref() {} }; } });
  assert.deepEqual(opened, [path]);
  await assert.rejects(run(['--private-key', 'never-accepted']), /引数/);
});
test('public verification reads only fixed public endpoints and detects missing/mismatched deployment readiness', async () => {
  const paths = [], publicKey = 'PUBLIC_TEST_KEY_ONLY';
  const values = {
    '/app/': '<link rel="manifest" href="/app/manifest.webmanifest"><script src="/app/_expo/static/js/web/index-test.js"></script>',
    '/app/manifest.webmanifest': { id: '/app/', start_url: '/app/', scope: '/app/', display: 'standalone' },
    '/app/service-worker.js': 'TAMAYA_WEB_PUSH_BINDING',
    '/v1/stores/tamaya/commerce/capabilities': { webPushVersion: 1, webPushReady: true, webPushPublicKey: publicKey },
    '/v1/stores/tamaya': { id: 'tamaya', signupReward: { enabled: true }, legal: { privacyVersion: '2026-12-25-1' } },
  };
  const fetcher = async (url, options) => {
    const parsed = new URL(url); assert.equal(parsed.origin, 'https://tamayaapp.onrender.com'); paths.push(parsed.pathname);
    assert.equal(options.redirect, 'error'); assert.equal(options.headers, undefined); assert.equal(options.body, undefined);
    const value = values[parsed.pathname]; return new Response(typeof value === 'string' ? value : JSON.stringify(value), {
      headers: { 'content-security-policy': "script-src 'self'", 'service-worker-allowed': '/app/' },
    });
  };
  assert.deepEqual(await verifyWebApp({ publicKey, fetcher }), { url: 'https://tamayaapp.onrender.com/app/', webPushReady: true });
  assert.equal(paths.length, 5); assert(!paths.some(path => /\/me|staff/.test(path)));
  await assert.rejects(verifyWebApp({ publicKey: 'OTHER_PUBLIC_KEY', fetcher }), /設定が一致/);
  values['/v1/stores/tamaya/commerce/capabilities'].webPushReady = false;
  await assert.rejects(verifyWebApp({ publicKey, fetcher }), /DB更新12/);
  await assert.rejects(verifyWebApp({ fetcher: async () => new Response('not deployed', { status: 404 }) }), /準備が未完了/);
});
