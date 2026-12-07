import type { PaymentMethod } from '../../../shared/commerce.js';
import { ProductionConfigurationError } from './config.js';
import { createKomojuPaymentGateway, disabledPaymentGateway } from './paymentGateway.js';

/** Configuration only: does not contact the merchant or enable a payment contract. */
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
  const provider = env.PAYMENT_PROVIDER?.trim() || 'disabled';
  if (!['disabled', 'airpay', 'komoju'].includes(provider)) {
    throw new ProductionConfigurationError('PAYMENT_PROVIDERはdisabled、airpay、komojuのいずれかを指定してください。');
  }
  // Airpay is the owner's choice. Until its actual online contract/API is
  // verified and an adapter exists, stay closed; never fall back to KOMOJU.
  let gateway = disabledPaymentGateway();
  if (reservationsRequested && provider === 'komoju') {
    const names = (env.KOMOJU_APPROVED_METHODS ?? '').split(',').map(value => value.trim()).filter(Boolean);
    if (names.some(value => !['card', 'paypay'].includes(value))) {
      throw new ProductionConfigurationError('KOMOJU_APPROVED_METHODSには承認済みのcard、paypayだけを指定してください。');
    }
    gateway = createKomojuPaymentGateway({
      secretKey: env.KOMOJU_SECRET_KEY?.trim(),
      // HMAC uses the exact secret bytes, including any intentional whitespace.
      webhookSecret: env.KOMOJU_WEBHOOK_SECRET,
      returnOrigin: context.publicBaseUrl ?? undefined, liveApproved: flag('KOMOJU_LIVE_APPROVED'),
      approvedMethods: [...new Set(names)] as PaymentMethod[],
    });
  }
  const accessToken = env.EXPO_PUSH_ACCESS_TOKEN?.trim() || undefined;
  // Missing new credentials keeps old membership/stamp operations available.
  // Production delivery uses Expo's access-token security, never an owner's login.
  const pushEnabled = pushRequested && (context.environment === 'local' || Boolean(accessToken));
  return {
    gateway, reservationsEnabled: reservationsRequested && gateway.ready,
    pushEnabled, accessToken, returnOrigin: context.publicBaseUrl ?? undefined,
  };
}
