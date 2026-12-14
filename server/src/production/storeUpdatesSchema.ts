import type { PoolClient } from 'pg';

type Connection = Pick<PoolClient, 'query'>;
export async function noticeRevisionSchemaReady(client: Connection): Promise<boolean> {
  const result = await client.query<{ ready: boolean }>(`SELECT EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=9)
    AND (SELECT count(*)=2 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='notices'
      AND column_name IN ('version','last_notified_version') AND is_nullable='NO') AS ready`);
  return result.rows[0]?.ready === true;
}
export async function noticePushSchemaReady(client: Connection): Promise<boolean> {
  const result = await client.query<{ ready: boolean }>(`SELECT EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=9)
    AND (SELECT count(*)=2 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='notices'
      AND column_name IN ('version','last_notified_version') AND is_nullable='NO')
    AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='push_devices'
      AND column_name='notices' AND data_type='boolean' AND is_nullable='NO')
    AND EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('tamaya.push_deliveries')
      AND contype='c' AND pg_get_constraintdef(oid) LIKE '%notices%') AS ready`);
  return result.rows[0]?.ready === true;
}
