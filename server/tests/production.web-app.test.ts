import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { createProductionApp } from '../src/production/app.js';
import type { ProductionDatabasePort, ProductionVerifier } from '../src/production/types.js';

const roots: string[] = [], apps: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const store = { id: 'tamaya', name: '検証専用店', operator: { name: '検証用', phone: '0000000000' },
  legal: { termsText: '利用規約の検証', privacyText: '個人情報の検証', supportText: '窓口の検証' } };
async function app(directory?: string) {
  const result = await createProductionApp({
    db: { getStore: async () => store } as unknown as ProductionDatabasePort,
    verifier: {} as ProductionVerifier, projectId: 'demo-web-test', storeId: 'tamaya',
    qrSecret: 'web-hosting-test-secret-32-characters', webAppDirectory: directory,
  });
  apps.push(result); return result;
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'tamaya-web-static-')); roots.push(root);
  const files = {
    'index.html': '<!doctype html><html lang="ja"><script>window.fixture=true;</script><body>会員アプリ</body></html>',
    'manifest.webmanifest': '{"id":"/app/","start_url":"/app/","scope":"/app/","display":"standalone"}',
    'service-worker.js': 'self.addEventListener("push",()=>{});',
    'offline.html': '<!doctype html><html lang="ja">インターネット接続を確認してください</html>',
    '_expo/static/js/web/index-0123456789abcdef.js': 'window.fixtureLoaded=true;',
  };
  const manifest = { schemaVersion: 1, basePath: '/app/', version: '1.8.0',
    scriptHashes: [createHash('sha256').update('window.fixture=true;').digest('base64')],
    files: Object.entries(files).map(([path, body]) => ({ path,
      mime: path.endsWith('.html') ? 'text/html; charset=utf-8' : path.endsWith('.webmanifest') ? 'application/manifest+json' : 'application/javascript',
      bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex'), immutable: path.startsWith('_expo/') })) };
  for (const [name, body] of Object.entries(files)) { await mkdir(join(root, name, '..'), { recursive: true }); await writeFile(join(root, name), body); }
  const save = () => writeFile(join(root, 'asset-manifest.json'), JSON.stringify(manifest)); await save();
  return { root, files, manifest, save };
}

describe('production shared-origin web hosting', () => {
  it('serves the real allowlisted shell/assets with app-only CSP and an app-only worker scope', async () => {
    const f = await fixture(), server = await app(f.root);
    const redirect = await server.inject('/app'); expect(redirect.statusCode).toBe(302); expect(redirect.headers.location).toBe('/app/');
    const shell = await server.inject('/app/'); expect(shell.statusCode).toBe(200); expect(shell.body).toBe(f.files['index.html']);
    expect(shell.headers['content-type']).toContain('text/html'); expect(shell.headers['cache-control']).toBe('no-store');
    expect(shell.headers['content-security-policy']).toContain("script-src 'self' 'sha256-");
    expect(shell.headers['content-security-policy']).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline/);
    expect(shell.headers['x-frame-options']).toBe('DENY');
    const worker = await server.inject('/app/service-worker.js'); expect(worker.statusCode).toBe(200);
    expect(worker.headers['service-worker-allowed']).toBe('/app/'); expect(worker.headers['cache-control']).toBe('no-store');
    const manifest = await server.inject('/app/manifest.webmanifest'); expect(manifest.json()).toMatchObject({ id: '/app/', scope: '/app/' });
    const script = await server.inject('/app/_expo/static/js/web/index-0123456789abcdef.js');
    expect(script.body).toBe(f.files['_expo/static/js/web/index-0123456789abcdef.js']);
    expect(script.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const head = await server.inject({ method: 'HEAD', url: '/app/' }); expect(head.statusCode).toBe(200); expect(head.body).toBe('');
  });
  it('keeps API/legal protection and refuses private paths, source maps, dotfiles and SPA fallbacks', async () => {
    const f = await fixture(), server = await app(f.root);
    await writeFile(join(f.root, '.env'), 'PRIVATE_SENTINEL=not-public');
    for (const path of ['/app/.env', '/app/asset-manifest.json', '/app/unknown', '/app/config.json', '/app/v1/stores/tamaya/me',
      '/app/index.js.map', '/app/%2e%2e/.env', '/app/%252e%252e/.env']) {
      const response = await server.inject(path); expect(response.statusCode).toBe(404); expect(response.body).not.toContain('PRIVATE_SENTINEL');
      expect(response.body).not.toContain('会員アプリ');
    }
    for (const path of ['/terms', '/privacy', '/v1/stores/tamaya']) {
      const response = await server.inject(path); expect(response.statusCode).toBe(200);
      expect(response.headers['content-security-policy']).toContain("default-src 'none'");
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expect((await server.inject({ method: 'POST', url: '/app/' })).statusCode).toBe(404);
  });
  it('does not change old API installations which have no web build', async () => {
    const server = await app('/path/not-present/tamaya-web-test');
    expect((await server.inject('/app/')).statusCode).toBe(404);
    expect((await server.inject('/v1/stores/tamaya')).statusCode).toBe(200);
  });
  it('refuses a corrupted static build rather than serving a broken or escaped path', async () => {
    for (const mutation of ['traversal', 'duplicate', 'size', 'hash', 'missing'] as const) {
      const f = await fixture();
      if (mutation === 'traversal') f.manifest.files[0].path = '../private.html';
      if (mutation === 'duplicate') f.manifest.files.push(f.manifest.files[0]);
      if (mutation === 'size') f.manifest.files[0].bytes += 1;
      if (mutation === 'hash') f.manifest.scriptHashes[0] = "unsafe-inline';";
      if (mutation === 'missing') f.manifest.files = f.manifest.files.filter(file => file.path !== 'service-worker.js');
      await f.save(); await expect(app(f.root)).rejects.toThrow(/Web/);
    }
  });
  it('refuses a symlink to an unlisted local file', async () => {
    const f = await fixture(), outside = join(f.root, 'private.txt'); await writeFile(outside, f.files['index.html']);
    await rm(join(f.root, 'index.html')); await symlink(outside, join(f.root, 'index.html'));
    await expect(app(f.root)).rejects.toThrow(/Web/);
    expect(await readFile(outside, 'utf8')).toBe(f.files['index.html']);
  });
});
