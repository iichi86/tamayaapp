import type { Pool, PoolClient } from 'pg';
import type { WebPushSubscription } from '../../../shared/commerce.js';

export const WEB_PUSH_VERSION = 1;
const endpointHosts = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com']);
/** Subscriptions are untrusted client input, never arbitrary outbound destinations. */
export function validWebPushEndpoint(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 20 || value.length > 4096) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.port
      && (endpointHosts.has(url.hostname) || /^[a-z0-9-]+\.notify\.windows\.com$/.test(url.hostname))
      && url.pathname !== '/' && url.href === value;
  } catch { return false; }
}
function encodedBytes(value: unknown, length: number): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > 128) return false;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === length && bytes.toString('base64url') === value;
}
export function validWebPushSubscription(value: unknown): value is WebPushSubscription {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const keys = row.keys as Record<string, unknown> | undefined;
  return Object.keys(row).every(key => ['endpoint', 'expirationTime', 'keys'].includes(key))
    && validWebPushEndpoint(row.endpoint)
    && (row.expirationTime === undefined || row.expirationTime === null || (typeof row.expirationTime === 'number' && Number.isSafeInteger(row.expirationTime) && row.expirationTime > 0))
    && Boolean(keys && typeof keys === 'object' && !Array.isArray(keys) && Object.keys(keys).length === 2
      && encodedBytes(keys.p256dh, 65) && Buffer.from(keys.p256dh as string, 'base64url')[0] === 4 && encodedBytes(keys.auth, 16));
}
export async function webPushSchemaReady(connection: Pick<Pool | PoolClient, 'query'>): Promise<boolean> {
  const result = await connection.query<{ ready: boolean }>(`SELECT
    to_regclass('tamaya.web_push_subscriptions') IS NOT NULL
    AND EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=12)
    AND (SELECT count(*)=4 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='web_push_subscriptions')
    AND (SELECT count(*)=4 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='web_push_subscriptions' AND is_nullable='NO'
      AND ((column_name IN ('device_id','binding_id') AND data_type='uuid') OR (column_name='subscription' AND data_type='jsonb')
        OR (column_name='created_at' AND data_type='timestamp with time zone')))
    AND EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='tamaya' AND c.relname='web_push_subscriptions' AND c.relrowsecurity AND c.relforcerowsecurity) AS ready`);
  return result.rows[0]?.ready === true;
}
