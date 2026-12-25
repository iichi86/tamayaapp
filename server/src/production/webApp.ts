import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyContextConfig { tamayaWebApp?: boolean; tamayaWebCsp?: string }
}

interface Asset { path: string; mime: string; bytes: number; sha256: string; immutable: boolean }
interface Manifest { schemaVersion: 1; basePath: '/app/'; version: string; scriptHashes: string[]; files: Asset[] }
export const WEB_APP_CSP = "default-src 'self'; script-src 'self' HASHES; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' https://tamayaapp.onrender.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";

/** Serve only the build's public allowlist. Private API data never becomes an offline/static response. */
export async function registerWebApp(app: FastifyInstance, directory?: string): Promise<boolean> {
  if (!directory) return false;
  const root = resolve(directory);
  let manifest: Manifest;
  try { manifest = JSON.parse(await readFile(join(root, 'asset-manifest.json'), 'utf8')) as Manifest; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new Error('Web版の公開ファイル一覧を読み取れません。');
  }
  if (manifest.schemaVersion !== 1 || manifest.basePath !== '/app/' || !Array.isArray(manifest.files)
    || !Array.isArray(manifest.scriptHashes) || manifest.scriptHashes.some(value => typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value))
    || manifest.files.length < 3 || manifest.files.length > 2000) throw new Error('Web版の公開ファイル一覧を確認してください。');
  const rootReal = await realpath(root), assets = new Map<string, Asset>();
  for (const asset of manifest.files) {
    if (!asset || typeof asset.path !== 'string' || !/^[A-Za-z0-9_@./-]+$/.test(asset.path)
      || asset.path.split('/').some(part => part.startsWith('.') || !part) || assets.has(asset.path)
      || !/^[a-f0-9]{64}$/.test(asset.sha256) || !Number.isSafeInteger(asset.bytes) || asset.bytes < 0 || asset.bytes > 20_000_000
      || typeof asset.immutable !== 'boolean' || typeof asset.mime !== 'string' || /[\r\n]/.test(asset.mime)) throw new Error('Web公開物のファイル情報を確認してください。');
    const path = join(root, asset.path), info = await lstat(path), actual = await realpath(path), inside = relative(rootReal, actual);
    if (!info.isFile() || info.isSymbolicLink() || inside.startsWith('..') || isAbsolute(inside) || info.size !== asset.bytes) throw new Error('Web公開物の保存先・サイズを確認してください。');
    assets.set(asset.path, asset);
  }
  for (const required of ['index.html', 'manifest.webmanifest', 'service-worker.js', 'offline.html']) {
    if (!assets.has(required)) throw new Error('Web版の起動に必要なファイルがありません。');
  }
  const csp = WEB_APP_CSP.replace('HASHES', manifest.scriptHashes.map(hash => `'sha256-${hash}'`).join(' '));
  const config = { tamayaWebApp: true, tamayaWebCsp: csp };
  app.get('/app', { config }, async (_request, reply) => reply.redirect('/app/'));
  app.get<{ Params: { '*': string } }>('/app/*', { config }, async (request, reply) => {
    const name = request.params['*'] || 'index.html', asset = assets.get(name);
    if (!asset) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '指定されたページが見つかりません。' } });
    reply.header('content-type', asset.mime).header('content-length', asset.bytes)
      .header('cache-control', asset.immutable ? 'public, max-age=31536000, immutable' : 'no-store');
    if (name === 'service-worker.js') reply.header('service-worker-allowed', '/app/');
    return reply.send(createReadStream(join(root, name)));
  });
  return true;
}
