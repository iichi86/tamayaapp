import * as webpush from 'web-push';
import type { WebPushSubscription } from '../../../shared/commerce.js';
import { validWebPushSubscription } from './webPush.js';

export interface WebPushMessage {
  title: string; body: string; data: Record<string, string>; bindingId: string;
}
export class WebPushProviderError extends Error {
  constructor(readonly code: string, readonly retryable: boolean, readonly deviceGone = false) { super(code); }
}
export interface WebPushProvider {
  readonly enabled: boolean;
  send(subscription: WebPushSubscription, message: WebPushMessage): Promise<void>;
}
export interface WebPushConfiguration { enabled: boolean; publicKey?: string; privateKey?: string; subject?: string }
/** Protocol generation stays in web-push; the bounded transport never follows redirects or buffers provider bodies. */
export async function sendWebPushRequest(subscription: webpush.PushSubscription, payload?: string | Buffer,
  options?: webpush.RequestOptions, fetcher: typeof fetch = fetch): Promise<webpush.SendResult> {
  const request = webpush.generateRequestDetails(subscription, payload, options);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetcher(request.endpoint, { method: request.method, redirect: 'error', signal: controller.signal,
          headers: Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, String(value)])),
          ...(request.body ? { body: new Uint8Array(request.body) } : {}) });
        // A push service's HTTP acceptance is sufficient; no personal/error response body is needed.
        void response.body?.cancel().catch(() => undefined);
        if (!response.ok) throw { statusCode: response.status };
        return { statusCode: response.status, body: '', headers: {} };
      })(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('WEB_PUSH_TIMEOUT')); }, 8000);
      }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}
/** Established web-push handles the standard protocol and VAPID signatures. */
export function createWebPushProvider(config: WebPushConfiguration, send = sendWebPushRequest): WebPushProvider {
  return {
    enabled: config.enabled,
    async send(subscription, message) {
      if (!config.enabled || !config.publicKey || !config.privateKey || !config.subject) throw new WebPushProviderError('WEB_PUSH_NOT_CONFIGURED', true);
      if (!validWebPushSubscription(subscription)) throw new WebPushProviderError('INVALID_WEB_PUSH_SUBSCRIPTION', false);
      const payload = JSON.stringify(message);
      if (Buffer.byteLength(payload, 'utf8') > 3800) throw new WebPushProviderError('MESSAGE_TOO_BIG', false);
      try {
        // Like the existing native transport, use the provider/library expiry default.
        await send(subscription, payload, { urgency: 'high', timeout: 8000,
          vapidDetails: { subject: config.subject, publicKey: config.publicKey, privateKey: config.privateKey } });
      } catch (error) {
        const status = error && typeof error === 'object' && 'statusCode' in error ? Number(error.statusCode) : NaN;
        if ([404, 410].includes(status)) throw new WebPushProviderError('WEB_PUSH_SUBSCRIPTION_GONE', false, true);
        if (Number.isInteger(status)) throw new WebPushProviderError('WEB_PUSH_HTTP_' + status, status === 429 || status >= 500);
        throw new WebPushProviderError('WEB_PUSH_NETWORK_ERROR', true);
      }
    },
  };
}
