import type { ConfigContext, ExpoConfig } from 'expo/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export default ({ config }: ConfigContext): ExpoConfig => {
  // EAS reads the config with Expo's dotenv loader disabled. Native loading
  // also preserves values already supplied by the EAS build environment.
  if (process.loadEnvFile) {
    try { process.loadEnvFile('.env'); } catch { /* The file is optional in EAS builds. */ }
  }
  // Expo supplies the latest app.json values after EAS saves a project link.
  const base = config as ExpoConfig;
  const productionBuild = process.env.EAS_BUILD_PROFILE === 'production';
  if (productionBuild && (process.env.EXPO_PUBLIC_APP_MODE !== 'production' || !process.env.EXPO_IOS_BUNDLE_IDENTIFIER)) {
    throw new Error('本番の接続設定とiOS Bundle Identifierが未設定です。npm run production:checkを実行してください。');
  }
  // EAS file variables remain on its build worker; never bundle an admin key.
  const googleServicesPath = process.env.GOOGLE_SERVICES_JSON;
  if (process.env.EAS_BUILD_PLATFORM === 'android' && !googleServicesPath) {
    throw new Error('Android通知用のGOOGLE_SERVICES_JSONを、EASのファイル型環境変数として設定してください。');
  }
  let googleServicesFile: string | undefined;
  if (googleServicesPath) {
    try {
      googleServicesFile = resolve(googleServicesPath);
      const source = JSON.parse(readFileSync(googleServicesFile, 'utf8'));
      if (source.type === 'service_account' || source.private_key || !source.project_info || !Array.isArray(source.client)
        || source.project_info.project_id !== (process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID || 'tamayaapp')
        || !source.client.some((client: { client_info?: { android_client_info?: { package_name?: string } } }) =>
          client?.client_info?.android_client_info?.package_name === base.android?.package)) {
        throw new Error();
      }
    } catch {
      throw new Error('Androidアプリ用google-services.jsonの店舗・パッケージ・Firebaseプロジェクトを確認してください。管理者用JSONは使用できません。');
    }
  }
  return {
    ...base,
    icon: './assets/app-icon.png',
    ios: { ...base.ios, bundleIdentifier: process.env.EXPO_IOS_BUNDLE_IDENTIFIER ?? base.ios?.bundleIdentifier,
      config: { usesNonExemptEncryption: false } },
    android: { ...base.android, ...(googleServicesFile ? { googleServicesFile } : {}) },
    extra: {
      ...base.extra,
      ...(process.env.EAS_PROJECT_ID ? { eas: { ...base.extra?.eas, projectId: process.env.EAS_PROJECT_ID } } : {}),
    },
  };
};
