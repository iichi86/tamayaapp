import type { WebPushSubscription } from '../../../shared/commerce.js';
import { WebPushProviderError, type WebPushProvider } from './webPushProvider.js';

/** Tickets acknowledge Expo acceptance. An OK receipt confirms handoff to APNs/FCM,
 * not presentation on a handset or that the customer has read the notification. */
export interface PushDeliveryJob {
  id: string;
  leaseId: string;
  token: string;
  title: string;
  body: string;
  data: Record<string, string>;
  attempts: number;
  ticketId?: string | null;
  transport?: 'web';
  subscription?: WebPushSubscription;
  bindingId?: string;
}

/** Claims must recheck the recipient, active role, deletion state, and current opt-in. */
export interface PushDeliveryStore {
  claimPushJobs(limit: number, leaseSeconds: number, transports?: Array<'expo' | 'web'>): Promise<PushDeliveryJob[]>;
  markPushAccepted(id: string, leaseId: string, input: { ticketId: string; checkAfter: Date }): Promise<void>;
  completePushJob(id: string, leaseId: string): Promise<void>;
  completeWebPushJob?(id: string, leaseId: string): Promise<void>;
  retryPushJob(id: string, leaseId: string, input: { code: string; notBefore: Date; resetTicket?: boolean }): Promise<void>;
  failPushJob(id: string, leaseId: string, code: string): Promise<void>;
  disablePushDevice(token: string): Promise<void>;
}

export interface PushDispatchSummary {
  /** delivered counts successful provider receipts, not handset/read acknowledgements. */
  enabled: boolean; claimed: number; accepted: number; delivered: number; retried: number; failed: number;
}
export interface ExpoPushDispatcherOptions {
  store: PushDeliveryStore;
  enabled?: boolean;
  accessToken?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  maxAttempts?: number;
  nativeEnabled?: boolean;
  webPush?: WebPushProvider;
}
export interface PushDispatcher {
  readonly enabled: boolean;
  flush(): Promise<PushDispatchSummary>;
}

const SEND_URL = 'https://exp.host/--/api/v2/push/send';
const RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const DATA_KEYS = new Set(['type', 'storeId', 'eventId', 'reservationId', 'category', 'noticeId', 'noticeVersion']);
const NOTICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID = /^[a-z\d]{8}-[a-z\d]{4}-[a-z\d]{4}-[a-z\d]{4}-[a-z\d]{12}$/i;
export function isExpoPushToken(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 300
    && (/^(?:ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{8,256}\]$/.test(value) || UUID.test(value));
}
class PushProviderError extends Error {
  constructor(readonly code: string, readonly retryable: boolean) { super(code); }
}
type ProviderResult = { status: 'ok'; id?: string } | { status: 'error'; details?: { error?: string } };
function providerResult(value: unknown): ProviderResult | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (row.status === 'ok') return { status: 'ok', ...(typeof row.id === 'string' ? { id: row.id } : {}) };
  if (row.status !== 'error') return null;
  const details = row.details && typeof row.details === 'object' ? row.details as Record<string, unknown> : null;
  return { status: 'error', ...(typeof details?.error === 'string' ? { details: { error: details.error } } : {}) };
}
function validateMessage(job: PushDeliveryJob) {
  if (!job.id || job.id.length > 64 || !job.leaseId) throw new PushProviderError('INVALID_PUSH_JOB', false);
  if (!job.title.trim() || job.title.length > 80 || !job.body.trim() || job.body.length > 1000) throw new PushProviderError('INVALID_PUSH_MESSAGE', false);
  if (!job.data || Object.entries(job.data).some(([key, value]) =>
    !DATA_KEYS.has(key) || typeof value !== 'string' || !value || value.length > 128)
    || !['reservation', 'time_sale', 'notice', 'test'].includes(job.data.type) || !job.data.storeId || !job.data.eventId
    || (job.data.type === 'test' ? !['booking', 'marketing', 'notices'].includes(job.data.category) || Boolean(job.data.reservationId)
      || job.data.eventId !== 'push-test:' + job.id : Boolean(job.data.category))
    || (job.data.type === 'notice' ? !NOTICE_ID.test(job.data.noticeId ?? '') || Boolean(job.data.reservationId)
      || !/^[1-9][0-9]{0,9}$/.test(job.data.noticeVersion ?? '') || Number(job.data.noticeVersion) > 2_147_483_647
      || job.data.eventId !== `notice:${job.data.noticeId}:${job.data.noticeVersion}` : Boolean(job.data.noticeId || job.data.noticeVersion))) {
    throw new PushProviderError('INVALID_PUSH_DATA', false);
  }
}
function message(job: PushDeliveryJob) {
  validateMessage(job);
  if (!isExpoPushToken(job.token)) throw new PushProviderError('INVALID_PUSH_JOB', false);
  const result = {
    to: job.token, title: job.title, body: job.body, data: job.data,
    sound: 'default', channelId: job.data.type === 'notice' || (job.data.type === 'test' && job.data.category === 'notices') ? 'store-notices'
      : job.data.type === 'time_sale' || (job.data.type === 'test' && job.data.category === 'marketing') ? 'time-sales' : 'reservations',
    priority: 'high', collapseId: job.id,
  };
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 4096) throw new PushProviderError('MESSAGE_TOO_BIG', false);
  return result;
}
function empty(enabled: boolean): PushDispatchSummary {
  return { enabled, claimed: 0, accepted: 0, delivered: 0, retried: 0, failed: 0 };
}

export function createExpoPushDispatcher(options: ExpoPushDispatcherOptions): PushDispatcher {
  const enabled = options.enabled === true;
  const fetcher = options.fetchImpl ?? fetch;
  const clock = options.now ?? (() => new Date());
  const maxAttempts = Math.max(1, Math.min(50, options.maxAttempts ?? 12));
  const timeoutMs = Math.max(100, Math.min(30_000, options.timeoutMs ?? 8_000));
  let inFlight: Promise<PushDispatchSummary> | null = null;
  async function post(url: string, body: unknown): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          const response = await fetcher(url, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            headers: { accept: 'application/json', 'content-type': 'application/json',
              ...(options.accessToken ? { authorization: 'Bearer ' + options.accessToken } : {}) },
            body: JSON.stringify(body),
          });
          if (!response.ok) throw new PushProviderError('EXPO_HTTP_' + response.status, response.status === 429 || response.status >= 500);
          const text = await response.text();
          if (text.length > 512_000) throw new PushProviderError('EXPO_INVALID_RESPONSE', true);
          let envelope: unknown;
          try { envelope = JSON.parse(text); } catch { throw new PushProviderError('EXPO_INVALID_RESPONSE', true); }
          if (!envelope || typeof envelope !== 'object' || !('data' in envelope)) throw new PushProviderError('EXPO_INVALID_RESPONSE', true);
          const row = envelope as { data?: unknown; errors?: unknown };
          if (Array.isArray(row.errors) && row.errors.length) throw new PushProviderError('EXPO_REQUEST_FAILED', true);
          return row.data;
        })(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new PushProviderError('EXPO_TIMEOUT', true)); }, timeoutMs);
        }),
      ]);
    } catch (error) {
      if (error instanceof PushProviderError) throw error;
      throw new PushProviderError('EXPO_NETWORK_ERROR', true);
    } finally { if (timer) clearTimeout(timer); }
  }
  async function defer(job: PushDeliveryJob, code: string, retryable: boolean, summary: PushDispatchSummary, resetTicket = false) {
    if (!retryable || job.attempts >= maxAttempts) {
      await options.store.failPushJob(job.id, job.leaseId, code); summary.failed += 1; return;
    }
    const delay = Math.min(15 * 60_000, 30_000 * 2 ** Math.min(Math.max(0, job.attempts - 1), 5));
    await options.store.retryPushJob(job.id, job.leaseId, {
      code, notBefore: new Date(clock().getTime() + delay), ...(resetTicket ? { resetTicket: true } : {}),
    });
    summary.retried += 1;
  }
  async function failure(job: PushDeliveryJob, result: ProviderResult, summary: PushDispatchSummary) {
    const code = result.status === 'error' ? result.details?.error ?? 'UnknownProviderError' : 'InvalidProviderResult';
    if (code === 'DeviceNotRegistered') {
      await options.store.disablePushDevice(job.token);
      await options.store.failPushJob(job.id, job.leaseId, 'DEVICE_NOT_REGISTERED'); summary.failed += 1;
    } else {
      const safeCode = ['MessageTooBig', 'MessageRateExceeded', 'InvalidCredentials', 'DeveloperError', 'ProviderError', 'ExpoError'].includes(code)
        ? 'EXPO_' + code.toUpperCase() : 'EXPO_PROVIDER_ERROR';
      await defer(job, safeCode, !['MessageTooBig', 'DeveloperError'].includes(code), summary, Boolean(job.ticketId));
    }
  }
  async function send(jobs: PushDeliveryJob[], summary: PushDispatchSummary) {
    const valid: PushDeliveryJob[] = [];
    const messages: ReturnType<typeof message>[] = [];
    for (const job of jobs) {
      try { messages.push(message(job)); valid.push(job); }
      catch (error) { await defer(job, error instanceof PushProviderError ? error.code : 'INVALID_PUSH_JOB', false, summary); }
    }
    if (!valid.length) return;
    let data: unknown;
    try {
      data = await post(SEND_URL, messages);
      if (!Array.isArray(data) || data.length !== valid.length) throw new PushProviderError('EXPO_INVALID_RESPONSE', true);
    } catch (error) {
      const e = error instanceof PushProviderError ? error : new PushProviderError('EXPO_PROVIDER_ERROR', true);
      for (const job of valid) await defer(job, e.code, e.retryable, summary);
      return;
    }
    for (let i = 0; i < valid.length; i++) {
      const job = valid[i], result = providerResult((data as unknown[])[i]);
      if (result?.status === 'ok' && result.id && result.id.length <= 256) {
        await options.store.markPushAccepted(job.id, job.leaseId, { ticketId: result.id, checkAfter: new Date(clock().getTime() + 15_000) });
        summary.accepted += 1;
      } else if (result?.status === 'error') await failure(job, result, summary);
      else await defer(job, 'EXPO_INVALID_TICKET', true, summary);
    }
  }
  async function receipts(jobs: PushDeliveryJob[], summary: PushDispatchSummary) {
    if (!jobs.length) return;
    let data: unknown;
    try {
      data = await post(RECEIPTS_URL, { ids: jobs.map(job => job.ticketId) });
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new PushProviderError('EXPO_INVALID_RESPONSE', true);
    } catch (error) {
      const e = error instanceof PushProviderError ? error : new PushProviderError('EXPO_PROVIDER_ERROR', true);
      for (const job of jobs) await defer(job, e.code, e.retryable, summary);
      return;
    }
    for (const job of jobs) {
      const result = providerResult((data as Record<string, unknown>)[job.ticketId!]);
      if (result?.status === 'ok') {
        await options.store.completePushJob(job.id, job.leaseId); summary.delivered += 1;
      } else if (result?.status === 'error') await failure(job, result, summary);
      else await defer(job, 'EXPO_RECEIPT_PENDING', true, summary);
    }
  }
  async function sendWeb(jobs: PushDeliveryJob[], summary: PushDispatchSummary) {
    // The queue retains recipient/store/consent checks for both transports.
    const deliver = async (job: PushDeliveryJob) => {
      try {
        validateMessage(job);
        if (!options.webPush?.enabled || !options.store.completeWebPushJob) throw new WebPushProviderError('WEB_PUSH_NOT_CONFIGURED', true);
        if (!job.subscription || !job.bindingId || !UUID.test(job.bindingId)) throw new WebPushProviderError('INVALID_WEB_PUSH_SUBSCRIPTION', false);
        await options.webPush.send(job.subscription, { title: job.title, body: job.body, data: job.data, bindingId: job.bindingId });
        // Standard Web Push has provider acceptance, without Expo-style receipt polling.
        await options.store.completeWebPushJob(job.id, job.leaseId); summary.delivered += 1;
      } catch (error) {
        if (error instanceof WebPushProviderError && error.deviceGone) {
          await options.store.disablePushDevice(job.token);
          await options.store.failPushJob(job.id, job.leaseId, 'DEVICE_NOT_REGISTERED'); summary.failed += 1;
        } else {
          const known = error instanceof WebPushProviderError || error instanceof PushProviderError;
          await defer(job, known ? error.code : 'WEB_PUSH_NETWORK_ERROR', known ? error.retryable : true, summary);
        }
      }
    };
    // At most 100 jobs under a 60-second lease: bound parallel network time.
    for (let offset = 0; offset < jobs.length; offset += 20) await Promise.all(jobs.slice(offset, offset + 20).map(deliver));
  }
  async function run() {
    const summary = empty(enabled);
    if (!enabled) return summary;
    const jobs = options.webPush?.enabled
      ? await options.store.claimPushJobs(100, 60, options.nativeEnabled === false ? ['web'] : ['expo', 'web'])
      : await options.store.claimPushJobs(100, 60);
    summary.claimed = jobs.length;
    const native = jobs.filter(job => job.transport !== 'web');
    if (options.nativeEnabled === false) {
      for (const job of native) await defer(job, 'EXPO_NOT_CONFIGURED', true, summary);
    } else {
      await send(native.filter(job => !job.ticketId), summary);
      await receipts(native.filter(job => Boolean(job.ticketId)), summary);
    }
    await sendWeb(jobs.filter(job => job.transport === 'web'), summary);
    return summary;
  }
  return {
    enabled,
    flush() {
      if (inFlight) return inFlight;
      const pending = run().finally(() => { if (inFlight === pending) inFlight = null; });
      inFlight = pending; return pending;
    },
  };
}

/** Background work never blocks listening or the member-information request. */
export function startPushWorker(dispatcher: PushDispatcher, options: { intervalMs?: number; onError?: () => void } = {}) {
  let stopped = false;
  let active: Promise<unknown> | null = null;
  let scheduled: ReturnType<typeof setTimeout> | null = null;
  const run = () => {
    if (stopped || active || !dispatcher.enabled) return;
    active = dispatcher.flush().catch(() => { try { options.onError?.(); } catch { /* A logger must not stop delivery retries. */ } }).finally(() => { active = null; });
  };
  const timer = setInterval(run, Math.max(1000, Math.min(60_000, options.intervalMs ?? 5000)));
  timer.unref?.();
  const wake = () => {
    if (stopped || scheduled || !dispatcher.enabled) return;
    scheduled = setTimeout(() => { scheduled = null; run(); }, 0); scheduled.unref?.();
  };
  wake();
  return {
    wake,
    async stop() { stopped = true; clearInterval(timer); if (scheduled) clearTimeout(scheduled); await active; },
  };
}
