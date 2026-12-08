import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const server = join(root, 'server');

test('compiled production modules load under the deployed package scope without TypeScript loaders', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'tamaya-compiled-runtime-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const runtime = join(temporary, 'server');
  await mkdir(runtime);
  await copyFile(join(server, 'package.json'), join(runtime, 'package.json'));
  await symlink(join(server, 'node_modules'), join(runtime, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');

  // NodeNext classifies source files by their own package scope. Emit into a
  // clean runtime tree whose only package.json is the one shipped by Docker.
  const compiled = spawnSync(process.execPath, [join(server, 'node_modules', 'typescript', 'bin', 'tsc'),
    '--project', join(server, 'tsconfig.json'), '--outDir', join(runtime, 'dist')], {
    cwd: root, encoding: 'utf8', timeout: 90_000,
  });
  assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout || compiled.error?.message);
  assert.deepEqual((await readdir(temporary)).sort(), ['server']);
  assert.deepEqual((await readdir(join(runtime, 'dist', 'shared'))).filter(name => name === 'package.json'), []);

  const environment = {
    PATH: process.env.PATH,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    APP_ENV: 'production', AUTH_MODE: 'firebase',
    FIREBASE_PROJECT_ID: 'demo-tamaya-compiled-runtime',
    QR_SIGNING_SECRET: 'compiled-runtime-check-only-' + 'a'.repeat(40),
  };
  const imported = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    const shared = await import('./dist/shared/commerce.js');
    assert.equal(shared.commerceRoutes.capabilities, '/commerce/capabilities');
    assert.equal(shared.commerceRoutes.pushTests, '/commerce/me/push-tests');
    const app = await import('./dist/server/src/production/app.js');
    assert.equal(typeof app.createProductionApp, 'function');
    const commerce = await import('./dist/server/src/production/commerceDatabase.js');
    assert.equal(typeof commerce.PostgresCommerceDatabase, 'function');
    const contact = await import('./dist/shared/pickupContact.js');
    assert.equal(contact.normalizePickupName('  テスト  '), 'テスト');
    assert.equal(contact.normalizePickupPhone('０９０－１２３４－５６７８'), '09012345678');
    const contracts = await import('./dist/shared/contracts.js');
    assert.equal(contracts.routes.me, '/me');
    console.log('compiled-production-imports-ok');
  `], { cwd: runtime, env: environment, encoding: 'utf8', timeout: 30_000 });
  assert.equal(imported.status, 0, imported.stderr || imported.stdout || imported.error?.message);
  assert.equal(imported.stdout.trim(), 'compiled-production-imports-ok');

  // Importing the entry point must get through module linking and reach normal
  // configuration validation. No real DB, Firebase account or secret is used.
  const started = spawnSync(process.execPath, ['dist/server/src/production/index.js'], {
    cwd: runtime, env: environment, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(started.status, 1, started.stderr || started.stdout || started.error?.message);
  assert.match(started.stderr, /DATABASE_URLにPostgreSQLの接続情報を設定してください。/);
  assert.doesNotMatch(started.stderr, /SyntaxError|ReferenceError|ERR_MODULE_NOT_FOUND|does not provide an export|exports is not defined/);
});
