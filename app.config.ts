import type { ConfigContext, ExpoConfig } from 'expo/config';
import { withAndroidManifest } from 'expo/config-plugins';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export default ({ config }: ConfigContext): ExpoConfig => {
  // EAS reads the config with Expo's dotenv loader disabled. Native loading
  // also preserves values already supplied by the EAS build environment.
  const webBuild = process.env.TAMAYA_WEB_BUILD === '1';
  if (process.loadEnvFile && !webBuild) {
    try { process.loadEnvFile('.env'); } catch { /* The file is optional in EAS builds. */ }
  }
  // Expo supplies the latest app.json values after EAS saves a project link.
  const base = config as ExpoConfig;
  const androidBuild = process.env.EAS_BUILD_PLATFORM === 'android';
  const androidRelease = androidBuild && ['production', 'preview'].includes(process.env.EAS_BUILD_PROFILE ?? '');
  const productionBuild = process.env.EAS_BUILD_PROFILE === 'production' || androidRelease;
  if (productionBuild && !androidBuild && (process.env.EXPO_PUBLIC_APP_MODE !== 'production' || !process.env.EXPO_IOS_BUNDLE_IDENTIFIER)) {
    throw new Error('本番の接続設定とiOS Bundle Identifierが未設定です。npm run production:checkを実行してください。');
  }
  if (androidRelease && (process.env.EXPO_PUBLIC_APP_MODE !== 'production'
    || process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID !== 'tamayaapp' || base.android?.package !== 'jp.oneeight.tamaya.members')) {
    throw new Error('Android配布用の本番設定・Firebaseプロジェクト・パッケージが玉屋アプリと一致しません。npm run production:checkを実行してください。');
  }
  // EAS file variables remain on its build worker; never bundle an admin key.
  const googleServicesPath = process.env.GOOGLE_SERVICES_JSON;
  if (androidBuild && !googleServicesPath) {
    throw new Error('Android通知用のGOOGLE_SERVICES_JSONを、EASのファイル型環境変数として設定してください。');
  }
  let googleServicesFile: string | undefined;
  if (googleServicesPath) {
    try {
      googleServicesFile = resolve(googleServicesPath);
      const source = JSON.parse(readFileSync(googleServicesFile, 'utf8'));
      const projectNumber = source.project_info?.project_number;
      const clients = Array.isArray(source.client) ? source.client.filter((client: { client_info?: { android_client_info?: { package_name?: string } } }) =>
        client?.client_info?.android_client_info?.package_name === base.android?.package) : [];
      const client = clients[0];
      if (source.type === 'service_account' || ['private_key', 'private_key_id', 'client_email'].some(key => Object.hasOwn(source, key)) || !source.project_info || !Array.isArray(source.client)
        || source.project_info.project_id !== (process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID || 'tamayaapp')
        || typeof projectNumber !== 'string' || !/^[1-9][0-9]{5,29}$/.test(projectNumber)
        || clients.length !== 1 || typeof client?.client_info?.mobilesdk_app_id !== 'string'
        || !new RegExp(`^1:${projectNumber}:android:[a-f0-9]{16,64}$`, 'i').test(client.client_info.mobilesdk_app_id)
        || !Array.isArray(client.api_key) || !client.api_key.length
        || !client.api_key.every((key: { current_key?: unknown }) => typeof key?.current_key === 'string' && /^AIza[A-Za-z0-9_-]{35}$/.test(key.current_key))) {
        throw new Error();
      }
    } catch {
      throw new Error('Androidアプリ用google-services.jsonの店舗・パッケージ・Firebaseプロジェクトを確認してください。管理者用JSONは使用できません。');
    }
  }
  return withAndroidManifest({
    ...base,
    ...(webBuild ? { experiments: { ...base.experiments, baseUrl: '/app' }, web: { ...base.web, output: 'single' as const } } : {}),
    icon: './assets/app-icon.png',
    ios: { ...base.ios, bundleIdentifier: process.env.EXPO_IOS_BUNDLE_IDENTIFIER ?? base.ios?.bundleIdentifier,
      config: { usesNonExemptEncryption: false } },
    android: { ...base.android, ...(googleServicesFile ? { googleServicesFile } : {}) },
    extra: {
      ...base.extra,
      ...(process.env.EAS_PROJECT_ID ? { eas: { ...base.extra?.eas, projectId: process.env.EAS_PROJECT_ID } } : {}),
    },
  }, mod => {
    // Customers can use membership/menu features without a staff QR camera.
    const optionalFeatures = ['android.hardware.camera', 'android.hardware.camera.autofocus'];
    mod.modResults.manifest['uses-feature'] = [
      ...(mod.modResults.manifest['uses-feature'] ?? []).filter(feature => !optionalFeatures.includes(feature.$['android:name'])),
      ...optionalFeatures.map(name => ({ $: { 'android:name': name, 'android:required': 'false' as const } })),
    ];
    return mod;
  });
};
