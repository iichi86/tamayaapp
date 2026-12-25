import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
export const WEB_BASE = '/app/';
export const PUBLIC_KEYS = [
  'EXPO_PUBLIC_APP_MODE', 'EXPO_PUBLIC_API_URL', 'EXPO_PUBLIC_STORE_ID',
  'EXPO_PUBLIC_FIREBASE_API_KEY', 'EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN',
  'EXPO_PUBLIC_FIREBASE_PROJECT_ID', 'EXPO_PUBLIC_FIREBASE_APP_ID',
];

/** Public native client settings are also the web client's settings. Never import server secrets. */
export function productionWebEnvironment(text, inherited = process.env) {
  const values = parseEnv(text);
  if (values.EXPO_PUBLIC_APP_MODE !== 'production'
    || values.EXPO_PUBLIC_API_URL !== 'https://tamayaapp.onrender.com'
    || values.EXPO_PUBLIC_STORE_ID !== 'tamaya'
    || values.EXPO_PUBLIC_FIREBASE_PROJECT_ID !== 'tamayaapp'
    || values.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN !== 'tamayaapp.firebaseapp.com'
    || !/^AIza[A-Za-z0-9_-]{35}$/.test(values.EXPO_PUBLIC_FIREBASE_API_KEY ?? '')
    || !/^1:[1-9]\d{5,29}:web:[a-f0-9]{16,64}$/i.test(values.EXPO_PUBLIC_FIREBASE_APP_ID ?? '')) {
    throw new Error('Web版の接続先が玉屋の本番アプリと一致しません。公開用の設定を確認してください。');
  }
  const env = {};
  // Tool/runtime settings only; neither dotenv nor arbitrary EXPO_PUBLIC values may enter the bundle.
  for (const name of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'LANG', 'LC_ALL', 'CI']) {
    if (typeof inherited[name] === 'string') env[name] = inherited[name];
  }
  for (const name of PUBLIC_KEYS) env[name] = values[name];
  Object.assign(env, { TAMAYA_WEB_BUILD: '1', NODE_ENV: 'production', EXPO_NO_DOTENV: '1',
    EXPO_NO_TELEMETRY: '1', EXPO_OFFLINE: '1', CI: '1' });
  return env;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.ttf': 'font/ttf', '.woff': 'font/woff', '.woff2': 'font/woff2' };
export function assetMime(name) { return MIME[name.slice(name.lastIndexOf('.')).toLowerCase()]; }

export async function finalizeWebExport({ root = repositoryRoot, output = join(root, 'dist-web'), icons = true } = {}) {
  let html = await readFile(join(output, 'index.html'), 'utf8');
  if (!html.includes('/app/_expo/') || /<script[^>]+src=["'](?:https?:)?\/\//i.test(html)) {
    throw new Error('Web版のスクリプト・公開パスを確認してください。');
  }
  html = html.replace(/<html(?:\s[^>]*)?>/i, '<html lang="ja">');
  html = html.replace(/<meta\s+name=["']viewport["'][^>]*>/i,
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">');
  const additions = '<link rel="manifest" href="/app/manifest.webmanifest">'
    + '<link rel="apple-touch-icon" href="/app/apple-touch-icon.png">'
    + '<meta name="theme-color" content="#FFFFFF">'
    + '<meta name="apple-mobile-web-app-capable" content="yes">'
    + '<meta name="apple-mobile-web-app-status-bar-style" content="default">';
  html = html.replace('</head>', additions + '</head>');
  await writeFile(join(output, 'index.html'), html);
  if (icons) {
    const { generateImageAsync } = await import('@expo/image-utils');
    await mkdir(join(output, 'icons'), { recursive: true });
    for (const [size, name] of [[192, 'icons/icon-192.png'], [512, 'icons/icon-512.png'], [180, 'apple-touch-icon.png']]) {
      const { source } = await generateImageAsync({ projectRoot: root, cacheType: 'tamaya-web-icons' },
        { src: join(root, 'assets/app-icon.png'), width: size, height: size, resizeMode: 'contain', backgroundColor: '#FFFFFF' });
      await writeFile(join(output, name), source);
    }
  }
  for (const required of ['manifest.webmanifest', 'service-worker.js', 'offline.html']) {
    await readFile(join(output, required));
  }
  const files = [];
  async function walk(directory, prefix = '') {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const name = prefix + item.name;
      if (item.isSymbolicLink()) throw new Error('Web公開物にシンボリックリンクは使用できません。');
      if (item.isDirectory()) { await walk(join(directory, item.name), name + '/'); continue; }
      const mime = assetMime(name);
      if (!mime || name === 'asset-manifest.json') continue;
      if (!/^[A-Za-z0-9_@./-]+$/.test(name) || name.split('/').some(part => part.startsWith('.') || !part)) {
        throw new Error('Web公開物のファイル名を確認してください。');
      }
      const bytes = await readFile(join(directory, item.name));
      files.push({ path: name, mime, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
        immutable: /^_expo\/static\//.test(name) || /^assets\/.*[a-f0-9]{16,}/.test(name) });
    }
  }
  await walk(output);
  const scriptHashes = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(match => !/\bsrc\s*=/i.test(match[1]) && match[2].trim())
    .map(match => createHash('sha256').update(match[2]).digest('base64'));
  const app = JSON.parse(await readFile(join(root, 'app.json'), 'utf8'));
  const manifest = { schemaVersion: 1, basePath: WEB_BASE, version: app.expo.version, scriptHashes, files };
  await writeFile(join(output, 'asset-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

function execute(cmd, args, options) {
  return new Promise((done, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: 'inherit', windowsHide: true });
    child.once('error', reject); child.once('exit', code => code === 0 ? done() : reject(new Error('Web版のビルドが完了しませんでした。')));
  });
}
export async function buildProductionWeb({ root = repositoryRoot, run = execute } = {}) {
  const env = productionWebEnvironment(await readFile(join(root, 'deployment/eas-production.env'), 'utf8'));
  env.__UNSAFE_EXPO_HOME_DIRECTORY = join(root, '.expo-user-web');
  await run(process.execPath, [join(root, 'node_modules/expo/bin/cli'), 'export', '--platform', 'web',
    '--output-dir', join(root, 'dist-web'), '--max-workers', '2'], { cwd: root, env });
  return finalizeWebExport({ root });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) throw new Error('Web版のビルドには追加引数を指定しません。');
  const manifest = await buildProductionWeb();
  console.log(`玉屋Web版 ${manifest.version}: ${manifest.files.length}個の公開ファイルを準備しました。`);
}
