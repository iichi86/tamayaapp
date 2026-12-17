import type { PickupOffer } from '../../shared/commerce';
import type { MenuColumns, MenuLayout } from '../../shared/menuLayout';

export interface MenuProductGroup {
  id: string;
  title: string;
  description: string;
  columns: MenuColumns;
  offers: PickupOffer[];
}

const columnsOrDefault = (columns: unknown): MenuColumns => columns === 1 || columns === 3 ? columns : 2;

/** Join layout references with the current catalog; new products never disappear. */
export function menuProductGroups(offers: readonly PickupOffer[], layout: MenuLayout | null, staffView = false): MenuProductGroup[] {
  const catalog = new Map<string, PickupOffer>();
  for (const offer of offers) {
    if ((staffView || offer.published) && !catalog.has(offer.id)) catalog.set(offer.id, offer);
  }
  const remaining = new Map(catalog);
  const groups: MenuProductGroup[] = [];
  const sections = layout?.ready ? layout.sections : [];
  const seenSections = new Set<string>();
  for (const section of sections) {
    if (seenSections.has(section.id)) continue;
    seenSections.add(section.id);
    const sectionOffers: PickupOffer[] = [];
    for (const id of section.offerIds) {
      const offer = remaining.get(id);
      if (!offer) continue;
      sectionOffers.push(offer); remaining.delete(id);
    }
    if (!sectionOffers.length) continue;
    groups.push({ id: section.id, title: section.title, description: section.description,
      columns: columnsOrDefault(section.columns), offers: sectionOffers });
  }
  if (remaining.size) {
    groups.push({ id: 'unassigned', title: groups.length ? staffView ? '未分類' : 'その他のお菓子' : 'お菓子の一覧', description: '',
      columns: columnsOrDefault(layout?.ready ? layout.unassignedColumns : 2), offers: [...remaining.values()] });
  }
  return groups;
}

/** Each row has the requested number of slots, including the last partial row. */
export function menuProductRows(offers: readonly PickupOffer[], columns: MenuColumns): (PickupOffer | null)[][] {
  const count = columnsOrDefault(columns);
  return Array.from({ length: Math.ceil(offers.length / count) }, (_, row) =>
    Array.from({ length: count }, (_, column) => offers[row * count + column] ?? null));
}
