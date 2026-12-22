import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { ServerCoupon, StoreInfo } from '../../../shared/contracts.js';
import {
  SIGNUP_REWARD_DISCOUNT_YEN, SIGNUP_REWARD_LABEL, SIGNUP_REWARD_MINIMUM_PURCHASE_YEN,
  SIGNUP_REWARD_POLICY_VERSION,
} from '../../../shared/signupReward.js';
import { DomainError } from '../types.js';

type Connection = Pick<PoolClient, 'query'>;
export interface SignupRewardRow {
  id: string; store_id: string; member_id: string | null; issued_at: Date; used_at: Date | null;
  benefit: ServerCoupon['benefit']; eligible_products: string[]; combination_rule: string;
  policy_version: string; redemption_minimum_purchase_yen: number; used_purchase_amount_yen: null;
}
export const isSignupRewardId = (id: unknown): id is string => typeof id === 'string'
  && /^signup-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

export function signupRewardPolicyEnabled(store: StoreInfo): boolean {
  return store.signupReward?.enabled === true && store.signupReward.version === SIGNUP_REWARD_POLICY_VERSION;
}
export function signupRewardOperationsEnabled(store: StoreInfo): boolean {
  return signupRewardPolicyEnabled(store) && store.reward.operationsEnabled === true
    && typeof store.reward.combinationRule === 'string' && store.reward.combinationRule.trim().length > 0;
}

/** A different table keeps existing servers' finite coupon readers compatible. */
export async function signupRewardSchemaReady(connection: Connection): Promise<boolean> {
  const result = await connection.query<{ ready: boolean }>(`SELECT
    to_regclass('tamaya.signup_reward_tickets') IS NOT NULL
    AND EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=11)
    AND EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='tamaya' AND c.relname='signup_reward_tickets' AND c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity)
    AND (SELECT count(*)=11 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='signup_reward_tickets')
    AND (SELECT count(*)=11 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='signup_reward_tickets'
      AND ((column_name IN ('id','store_id','combination_rule','policy_version') AND data_type='text' AND is_nullable='NO')
        OR (column_name='member_id' AND data_type='uuid' AND is_nullable='YES')
        OR (column_name='issued_at' AND data_type='timestamp with time zone' AND is_nullable='NO')
        OR (column_name='used_at' AND data_type='timestamp with time zone' AND is_nullable='YES')
        OR (column_name IN ('benefit','eligible_products') AND data_type='jsonb' AND is_nullable='NO')
        OR (column_name='redemption_minimum_purchase_yen' AND data_type='integer' AND is_nullable='NO')
        OR (column_name='used_purchase_amount_yen' AND data_type='integer' AND is_nullable='YES')))
    AND NOT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='signup_reward_tickets' AND column_name='expires_at') AS ready`);
  return result.rows[0]?.ready === true;
}

export function signupRewardView(row: SignupRewardRow): ServerCoupon {
  return { id: row.id, issuedAt: new Date(row.issued_at).toISOString(), expiresAt: null,
    usedAt: row.used_at ? new Date(row.used_at).toISOString() : null, status: row.used_at ? 'used' : 'available',
    benefit: row.benefit, eligibleProducts: row.eligible_products, combinationRule: row.combination_rule,
    policyVersion: row.policy_version, redemptionMinimumPurchaseYen: row.redemption_minimum_purchase_yen, source: 'signup' };
}

/** The containing registration/member transaction also protects membership state. */
export async function ensureSignupReward(client: Connection, store: StoreInfo, memberId: string, now: Date): Promise<void> {
  if (!signupRewardOperationsEnabled(store)) return;
  await client.query(`INSERT INTO tamaya.signup_reward_tickets
    (id,store_id,member_id,issued_at,benefit,eligible_products,combination_rule,policy_version,redemption_minimum_purchase_yen)
    SELECT $1,m.store_id,m.id,$4,$5::jsonb,$6::jsonb,$7,$8,$9 FROM tamaya.members m
    JOIN tamaya.stores s ON s.id=m.store_id
    WHERE m.store_id=$2 AND m.id=$3 AND m.state='active'
      AND NOT EXISTS(SELECT 1 FROM tamaya.deletion_jobs d WHERE d.firebase_project_id=s.firebase_project_id AND d.uid=m.uid AND d.state='pending')
    ON CONFLICT(store_id,member_id) DO NOTHING`, [
    `signup-${randomUUID()}`, store.id, memberId, now,
    JSON.stringify({ kind: 'yen', value: SIGNUP_REWARD_DISCOUNT_YEN, label: SIGNUP_REWARD_LABEL }),
    JSON.stringify(['店頭の商品']), store.reward.combinationRule, SIGNUP_REWARD_POLICY_VERSION, SIGNUP_REWARD_MINIMUM_PURCHASE_YEN,
  ]);
}

export async function readSignupReward(client: Connection, storeId: string, memberId: string, id?: string, lock = false): Promise<SignupRewardRow | null> {
  return (await client.query<SignupRewardRow>(`SELECT * FROM tamaya.signup_reward_tickets
    WHERE store_id=$1 AND member_id=$2${id ? ' AND id=$3' : ''}${lock ? ' FOR UPDATE' : ''}`,
  id ? [storeId, memberId, id] : [storeId, memberId])).rows[0] ?? null;
}

export function requireSignupRewardOperations(store: StoreInfo): void {
  if (!signupRewardOperationsEnabled(store)) throw new DomainError('RULES_NOT_READY', 409, '会員登録特典の利用を停止しています。店舗へお問い合わせください。');
}
