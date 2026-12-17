import type { PoolClient } from 'pg';
import {
  emptyMenuLayout, MENU_LAYOUT_DESCRIPTION_LENGTH, MENU_LAYOUT_MAX_OFFERS, MENU_LAYOUT_MAX_SECTIONS,
  MENU_LAYOUT_TITLE_LENGTH, type MenuLayout, type MenuLayoutSection, type SaveMenuLayout,
} from '../../../shared/menuLayout.js';
import { DomainError } from '../types.js';

type Connection = Pick<PoolClient, 'query'>;
type StoredLayout = { layout: { unassignedColumns: MenuLayout['unassignedColumns']; sections: MenuLayoutSection[] }; version: number };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (code: string, status: number, message: string): never => { throw new DomainError(code, status, message); };
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const keysAre = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/** No reference to the new table is parsed before both its marker and columns exist. */
export async function menuLayoutSchemaReady(connection: Connection): Promise<boolean> {
  const result = await connection.query<{ ready: boolean }>(`SELECT
    to_regclass('tamaya.menu_layouts') IS NOT NULL AND to_regclass('tamaya.pickup_offers') IS NOT NULL
    AND EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=10)
    AND EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='tamaya' AND c.relname='menu_layouts' AND c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity)
    AND (SELECT count(*)=4 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='menu_layouts' AND is_nullable='NO'
      AND ((column_name='store_id' AND data_type='text') OR (column_name='layout' AND data_type='jsonb')
        OR (column_name='version' AND data_type='integer') OR (column_name='updated_at' AND data_type='timestamp with time zone'))) AS ready`);
  return result.rows[0]?.ready === true;
}

export function normalizeMenuLayout(input: unknown): SaveMenuLayout {
  const invalid = (): never => fail('INVALID_MENU_LAYOUT', 400, '分類名、表示列数、商品の並びを確認してください。');
  if (!object(input) || !keysAre(input, ['expectedVersion', 'unassignedColumns', 'sections'])
    || !Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion) < 0 || Number(input.expectedVersion) >= 2_147_483_647
    || ![1, 2, 3].includes(Number(input.unassignedColumns)) || typeof input.unassignedColumns !== 'number'
    || !Array.isArray(input.sections) || input.sections.length > MENU_LAYOUT_MAX_SECTIONS) return invalid();
  const sectionIds = new Set<string>(), offerIds = new Set<string>();
  const sections: MenuLayoutSection[] = input.sections.map(section => {
    if (!object(section) || !keysAre(section, ['id', 'title', 'description', 'columns', 'offerIds'])
      || typeof section.id !== 'string' || !uuid.test(section.id)
      || typeof section.title !== 'string' || typeof section.description !== 'string'
      || typeof section.columns !== 'number' || ![1, 2, 3].includes(section.columns)
      || !Array.isArray(section.offerIds)) return invalid();
    const id = section.id.toLowerCase(), title = section.title.trim(), description = section.description.trim();
    if (sectionIds.has(id) || !title || [...title].length > MENU_LAYOUT_TITLE_LENGTH || /[\u0000-\u001f\u007f-\u009f]/.test(title)
      || [...description].length > MENU_LAYOUT_DESCRIPTION_LENGTH || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(description)) return invalid();
    sectionIds.add(id);
    const ids = section.offerIds.map(value => {
      if (typeof value !== 'string' || !uuid.test(value)) return invalid();
      const offerId = value.toLowerCase();
      if (offerIds.has(offerId) || offerIds.size >= MENU_LAYOUT_MAX_OFFERS) return invalid();
      offerIds.add(offerId); return offerId;
    });
    return { id, title, description, columns: section.columns as MenuLayoutSection['columns'], offerIds: ids };
  });
  return { expectedVersion: Number(input.expectedVersion), unassignedColumns: input.unassignedColumns as MenuLayout['unassignedColumns'], sections };
}

function storedInput(row: StoredLayout): SaveMenuLayout {
  try { return normalizeMenuLayout({ ...row.layout, expectedVersion: 0 }); }
  catch { return fail('MENU_LAYOUT_UNAVAILABLE', 503, 'メニューの分類を確認できません。時間をおいて、もう一度ご確認ください。'); }
}

/** Public projection never includes unpublished IDs or draft-only category labels. */
export async function readMenuLayout(connection: Connection, storeId: string, staffView = false): Promise<MenuLayout> {
  if (!await menuLayoutSchemaReady(connection)) return emptyMenuLayout();
  const row = (await connection.query<StoredLayout>('SELECT layout,version FROM tamaya.menu_layouts WHERE store_id=$1', [storeId])).rows[0];
  if (!row) return emptyMenuLayout(true);
  const value = storedInput(row);
  const offers = new Set((await connection.query<{ id: string }>(`SELECT id FROM tamaya.pickup_offers WHERE store_id=$1${staffView ? '' : ' AND published'}`, [storeId])).rows.map(offer => offer.id));
  const sections = value.sections.map(section => ({ ...section, offerIds: section.offerIds.filter(id => offers.has(id)) }))
    .filter(section => staffView || section.offerIds.length > 0);
  return { ready: true, version: row.version, unassignedColumns: value.unassignedColumns, sections };
}

/** Called only inside the existing authorized, idempotent staff transaction. */
export async function saveMenuLayoutInTransaction(connection: Connection, storeId: string, input: unknown, now: Date): Promise<MenuLayout> {
  const value = normalizeMenuLayout(input);
  if (!await menuLayoutSchemaReady(connection)) fail('MENU_LAYOUT_NOT_READY', 503, 'メニューの分類設定は現在準備中です。');
  await connection.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`menu-layout:${storeId}`]);
  const previous = (await connection.query<StoredLayout>('SELECT layout,version FROM tamaya.menu_layouts WHERE store_id=$1 FOR UPDATE', [storeId])).rows[0];
  if ((previous?.version ?? 0) !== value.expectedVersion) fail('MENU_LAYOUT_CHANGED', 409, 'ほかの端末でメニューの分類が変更されました。画面を引いて最新の内容を確認してから、もう一度保存してください。');
  const ids = value.sections.flatMap(section => section.offerIds);
  const found = await connection.query<{ id: string }>('SELECT id FROM tamaya.pickup_offers WHERE store_id=$1 AND id=ANY($2::uuid[]) FOR SHARE', [storeId, ids]);
  if (found.rowCount !== ids.length) fail('MENU_OFFER_NOT_FOUND', 400, '分類する商品を確認できません。画面を引いて商品一覧を確認してください。');
  const layout = { unassignedColumns: value.unassignedColumns, sections: value.sections };
  if (previous && JSON.stringify(storedInput(previous).sections) === JSON.stringify(layout.sections)
    && previous.layout.unassignedColumns === layout.unassignedColumns) {
    return { ready: true, version: previous.version, ...layout };
  }
  const row = (await connection.query<StoredLayout>(`INSERT INTO tamaya.menu_layouts(store_id,layout,version,updated_at) VALUES($1,$2::jsonb,1,$3)
    ON CONFLICT(store_id) DO UPDATE SET layout=EXCLUDED.layout,version=tamaya.menu_layouts.version+1,updated_at=EXCLUDED.updated_at
    RETURNING layout,version`, [storeId, JSON.stringify(layout), now])).rows[0];
  return { ready: true, version: row.version, ...layout };
}
