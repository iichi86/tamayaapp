import { ProductionConfigurationError } from './config.js';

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
  return {
    reservationsEnabled: reservationsRequested,
    pushEnabled, accessToken,
  };
}
