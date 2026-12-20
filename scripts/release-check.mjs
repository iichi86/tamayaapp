import { readFileSync } from 'node:fs';
const android = process.env.EAS_BUILD_PLATFORM === 'android';
const androidPreview = android && process.env.EAS_BUILD_PROFILE === 'preview';
if (process.argv.includes('--build') && process.env.EAS_BUILD_PROFILE !== 'production' && !androidPreview) process.exit(0);
if (process.loadEnvFile) { try { process.loadEnvFile('.env'); } catch { /* Remote EAS variables take precedence. */ } }
const required = ['EXPO_PUBLIC_API_URL', 'EXPO_PUBLIC_FIREBASE_API_KEY', 'EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN',
  'EXPO_PUBLIC_FIREBASE_PROJECT_ID', 'EXPO_PUBLIC_FIREBASE_APP_ID', ...(android ? [] : ['EXPO_IOS_BUNDLE_IDENTIFIER'])];
const issues = required.filter((name) => !process.env[name]).map((name) => `${name} が未設定`);
if (process.env.EXPO_PUBLIC_APP_MODE !== 'production') issues.push('EXPO_PUBLIC_APP_MODE は production が必要');
if (process.env.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_URL || process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID?.startsWith('demo-')) issues.push('検証用の認証設定は配布できません');
try { if (new URL(process.env.EXPO_PUBLIC_API_URL).protocol !== 'https:') issues.push('管理APIにはHTTPSが必要'); } catch { issues.push('管理APIのURLが未設定または無効'); }
const bundle = process.env.EXPO_IOS_BUNDLE_IDENTIFIER ?? '';
if (!android && (!/^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9-]+){2,}$/.test(bundle) || bundle.includes('demo'))) issues.push('正式な一意のiOS Bundle Identifierが必要');
if (process.env.RELEASE_BUSINESS_APPROVED !== '1') issues.push('正式な運用条件・法的表示の運営者確認が必要（RELEASE_BUSINESS_APPROVED）');
const app = JSON.parse(readFileSync(new URL('../app.json', import.meta.url), 'utf8')).expo;
if (android) {
  if (app.android?.package !== 'jp.oneeight.tamaya.members' || process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID !== 'tamayaapp') {
    issues.push('AndroidパッケージとFirebaseプロジェクトは玉屋アプリの本番設定が必要');
  }
  try {
    if (!process.env.GOOGLE_SERVICES_JSON) throw new Error();
    const source = JSON.parse(readFileSync(process.env.GOOGLE_SERVICES_JSON, 'utf8'));
    const projectNumber = source.project_info?.project_number;
    const clients = Array.isArray(source.client) ? source.client.filter(client => client?.client_info?.android_client_info?.package_name === app.android?.package) : [];
    const client = clients[0];
    if (source.type === 'service_account' || ['private_key', 'private_key_id', 'client_email'].some(key => Object.hasOwn(source, key)) || source.project_info?.project_id !== process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID
      || typeof projectNumber !== 'string' || !/^[1-9][0-9]{5,29}$/.test(projectNumber)
      || clients.length !== 1 || typeof client?.client_info?.mobilesdk_app_id !== 'string'
      || !new RegExp(`^1:${projectNumber}:android:[a-f0-9]{16,64}$`, 'i').test(client.client_info.mobilesdk_app_id)
      || !Array.isArray(client.api_key) || !client.api_key.length
      || !client.api_key.every(key => typeof key?.current_key === 'string' && /^AIza[A-Za-z0-9_-]{35}$/.test(key.current_key))) throw new Error();
  } catch {
    issues.push('Androidアプリ用GOOGLE_SERVICES_JSONの店舗・パッケージ・公開クライアント設定を確認してください。管理者用JSONは使用できません');
  }
}
const cameraPlugins = (app.plugins ?? []).filter(plugin => (Array.isArray(plugin) ? plugin[0] : plugin) === 'expo-camera');
const camera = cameraPlugins.length === 1 && Array.isArray(cameraPlugins[0]) ? cameraPlugins[0][1] : null;
if (camera?.microphonePermission !== false || camera?.recordAudioAndroid !== false
  || typeof camera?.cameraPermission !== 'string' || !camera.cameraPermission.includes('QR')) {
  issues.push('QR読取り用のカメラ説明と、未使用のマイク権限の無効化が必要');
}
const store = JSON.parse(readFileSync(new URL('../server/config/tamaya.json', import.meta.url), 'utf8'));
if (!store.reward.operationsEnabled || !store.reward.benefit || !store.reward.combinationRule) issues.push('特典内容と併用条件の確定・運用有効化が必要');
if (!store.address || !store.phone || !store.informationSource) issues.push('店舗住所・電話番号を根拠付きで確認する必要があります');
if (store.legal.termsVersion.includes('draft') || store.legal.privacyVersion.includes('draft')
  || /公開前|確認用|未確定|追記します/.test(store.legal.privacyText + store.legal.termsText)) issues.push('規約・プライバシー方針を正式版に改訂する必要があります');
if (issues.length) { console.error('配布前チェック：\n' + issues.map((issue) => `・${issue}`).join('\n')); process.exitCode = 1; }
else console.log(android ? '設定チェック成功。続けて実サービスの疎通、Android実機の通知、Google Play登録情報を確認してください。'
  : '設定チェック成功。続けて実サービスの疎通、実機確認、Apple登録情報を確認してください。');
