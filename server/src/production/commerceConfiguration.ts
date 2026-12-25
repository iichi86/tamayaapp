import { ProductionConfigurationError } from './config.js';
import { createECDH } from 'node:crypto';
import type { WebPushConfiguration } from './webPushProvider.js';

/** Pickup is paid at the shop and does not require an online payment provider. */
export function commerceConfiguration(
  env: NodeJS.ProcessEnv, context: { environment: 'local' | 'production'; publicBaseUrl: string | null },
) {
  const flag = (name: string) => {
    const value = env[name]?.trim() ?? '';
    if (!['', '0', '1'].includes(value)) throw new ProductionConfigurationError(`${name}は0か1を指定してください。`);
    return value === '1';
  };
  const reservationsRequested = flag('RESERVATIONS_ENABLED');
  const pushRequested = flag('PUSH_ENABLED');
  const accessToken = env.EXPO_PUSH_ACCESS_TOKEN?.trim() || undefined;
  // Missing new credentials keeps old membership/stamp operations available.
  // Production delivery uses Expo's access-token security, never an owner's login.
  const pushEnabled = pushRequested && (context.environment === 'local' || Boolean(accessToken));
  const webPushRequested = flag('WEB_PUSH_ENABLED');
  const publicKey = env.WEB_PUSH_VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.WEB_PUSH_VAPID_PRIVATE_KEY?.trim();
  const subject = env.WEB_PUSH_VAPID_SUBJECT?.trim();
  const key = (value: string | undefined, size: number) => Boolean(value && /^[A-Za-z0-9_-]+$/.test(value)
    && Buffer.from(value, 'base64url').length === size && Buffer.from(value, 'base64url').toString('base64url') === value);
  let validSubject = false;
  try { const url = new URL(subject ?? ''); validSubject = ['https:', 'mailto:'].includes(url.protocol) && !url.username && !url.password && !url.hash; } catch { /* Missing setup affects browser push only. */ }
  let validPair = false;
  if (key(publicKey, 65) && key(privateKey, 32)) {
    try {
      // Functional configuration validation through the platform's standard P-256 API.
      const configured = createECDH('prime256v1'); configured.setPrivateKey(Buffer.from(privateKey!, 'base64url'));
      validPair = configured.getPublicKey().equals(Buffer.from(publicKey!, 'base64url'));
    } catch { /* Invalid browser credentials never disable native delivery. */ }
  }
  const webPush: WebPushConfiguration = { enabled: webPushRequested && validPair && validSubject,
    ...(publicKey ? { publicKey } : {}), ...(privateKey ? { privateKey } : {}), ...(subject ? { subject } : {}) };
  return {
    reservationsEnabled: reservationsRequested,
    pushEnabled, accessToken, webPush,
  };
}
