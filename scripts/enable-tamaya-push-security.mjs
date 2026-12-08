import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const TARGET = Object.freeze({
  appId: 'b84c88d0-b923-4a2a-b144-9fe5f0528f8d',
  fullName: '@oneight/tamaya-members-demo', slug: 'tamaya-members-demo', owner: 'oneight',
});
const EAS_VERSION = '25.3.0';
export const READ_SECURITY = `query TamayaPushSecurity($appId: String!) {
  app { byId(appId: $appId) {
    id fullName slug pushSecurityEnabled
    ownerAccount { id name }
  } }
}`;
export const ENABLE_SECURITY = `mutation EnableTamayaPushSecurity($appId: ID!, $enabled: Boolean!) {
  app { setPushSecurityEnabled(appId: $appId, pushSecurityEnabled: $enabled) {
    id fullName pushSecurityEnabled
  } }
}`;

// npm exec supplies this adjacent node_modules/.bin. Never resolve an arbitrary global SDK.
export async function findPinnedEasPackage(pathValue = process.env.PATH ?? '') {
  for (const rawEntry of pathValue.split(delimiter)) {
    const entry = rawEntry.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(entry) || basename(entry) !== '.bin' || basename(resolve(entry, '..')) !== 'node_modules') continue;
    const candidate = join(entry, '..', 'eas-cli', 'package.json');
    let file;
    try { file = await realpath(candidate); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue; throw new Error('SDK'); }
    try {
      const metadata = JSON.parse(await readFile(file, 'utf8'));
      if (metadata.name !== 'eas-cli' || metadata.version !== EAS_VERSION || metadata.bin?.eas !== './bin/run') throw new Error('SDK');
      return file;
    } catch { throw new Error('SDK'); }
  }
  throw new Error('SDK');
}

export async function loadEasContext() {
  const sdk = createRequire(await findPinnedEasPackage());
  const LoggedInContextField = sdk('./build/commandUtils/context/LoggedInContextField.js').default;
  const SessionManager = sdk('./build/user/SessionManager.js').default;
  // SessionManager only needs setActor on this path; do not modify analytics preferences.
  const analytics = { setActor() {}, logEvent() {}, async flushAsync() {}, getDeviceId() { return null; } };
  return new LoggedInContextField().getValueAsync({
    nonInteractive: true, sessionManager: new SessionManager(analytics), analytics,
  });
}

function verifyTarget(app) {
  if (app?.id !== TARGET.appId || app.fullName !== TARGET.fullName || app.slug !== TARGET.slug ||
      app.ownerAccount?.name !== TARGET.owner || typeof app.pushSecurityEnabled !== 'boolean') throw new Error('Target');
}

export async function enableTamayaPushSecurity({ loadContext = loadEasContext, environment = process.env } = {}) {
  try {
    // The SDK otherwise redirects authenticated requests to staging or localhost.
    if (environment.EXPO_STAGING || environment.EXPO_LOCAL) throw new Error('Environment');
    const { graphqlClient: client } = await loadContext();
    const read = async () => {
      const result = await client.query(READ_SECURITY, { appId: TARGET.appId }, {
        requestPolicy: 'network-only', noRetry: true,
      }).toPromise();
      if (result.error) throw new Error('Read');
      const app = result.data?.app?.byId;
      verifyTarget(app);
      return app;
    };
    if ((await read()).pushSecurityEnabled) return { ok: true, changed: false };
    const result = await client.mutation(ENABLE_SECURITY, { appId: TARGET.appId, enabled: true }, { noRetry: true }).toPromise();
    const app = result.data?.app?.setPushSecurityEnabled;
    if (result.error || app?.id !== TARGET.appId || app.fullName !== TARGET.fullName || app.pushSecurityEnabled !== true) throw new Error('Write');
    if (!(await read()).pushSecurityEnabled) throw new Error('Readback');
    return { ok: true, changed: true };
  } catch {
    // SDK errors can contain account details or credentials. Never propagate them.
    return { ok: false, changed: false };
  }
}

async function withoutSdkOutput(task) {
  const original = [process.stdout.write, process.stderr.write];
  const discard = (...args) => {
    const callback = args.find(value => typeof value === 'function');
    if (callback) queueMicrotask(callback);
    return true;
  };
  process.stdout.write = discard;
  process.stderr.write = discard;
  try { return await task(); }
  finally {
    // Flush pending Node warnings while output is still suppressed.
    await new Promise(done => setImmediate(done));
    [process.stdout.write, process.stderr.write] = original;
  }
}

export async function runCli(options = {}, log = console.log) {
  if (options.args?.length) {
    log('このツールは追加の引数を受け付けません。玉屋アプリ専用の準備コマンドから実行してください。');
    return false;
  }
  const result = await withoutSdkOutput(() => enableTamayaPushSecurity(options));
  log(result.ok
    ? (result.changed ? '玉屋アプリ専用の通知送信保護を有効にし、再確認しました。' : '玉屋アプリ専用の通知送信保護は有効です。')
    : '玉屋アプリ専用の通知送信保護を確認できませんでした。EASのログイン・権限・接続と指定バージョンを確認してください。');
  return result.ok;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = (await runCli({ args: process.argv.slice(2) })) ? 0 : 1;
}
