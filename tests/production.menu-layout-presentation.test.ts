import { describe, expect, it } from 'vitest';
import type { PickupOffer } from '../shared/commerce';
import type { MenuLayout } from '../shared/menuLayout';
import { menuProductGroups, menuProductRows } from '../src/production/menuLayoutPresentation';

const offer = (id: string, published = true): PickupOffer => ({ id, name: `お菓子${id}`, description: '', priceYen: 300, published, version: 1, updatedAt: '2026-12-15T00:00:00Z' });
const layout: MenuLayout = { ready: true, version: 1, unassignedColumns: 2, sections: [
  { id: 'first', title: '焼菓子', description: '焼きたてをご用意', columns: 3, offerIds: ['c', 'missing', 'a'] },
  { id: 'second', title: 'お団子', description: '', columns: 1, offerIds: ['b'] },
] };

describe('menu presentation', () => {
  it('keeps category order, each product order and independent column counts', () => {
    const groups = menuProductGroups([offer('a'), offer('b'), offer('c')], layout);
    expect(groups.map(group => [group.title, group.columns, group.offers.map(row => row.id)])).toEqual([
      ['焼菓子', 3, ['c', 'a']], ['お団子', 1, ['b']],
    ]);
    expect(groups[0].description).toBe('焼きたてをご用意');
  });
  it('shows newly added and unassigned products at the end without losing any catalog entry', () => {
    const groups = menuProductGroups([offer('a'), offer('b'), offer('new'), offer('c')], { ...layout, unassignedColumns: 3 });
    expect(groups.at(-1)).toMatchObject({ id: 'unassigned', title: 'その他のお菓子', columns: 3 });
    expect(groups.at(-1)!.offers.map(row => row.id)).toEqual(['new']);
    expect(groups.flatMap(group => group.offers.map(row => row.id)).sort()).toEqual(['a', 'b', 'c', 'new']);
  });
  it('shows each product only once when a layout has stale or duplicate references', () => {
    const duplicate = { ...layout, sections: [...layout.sections, { ...layout.sections[0], id: 'third', offerIds: ['a', 'b', 'a'] }, layout.sections[1]] };
    const groups = menuProductGroups([offer('a'), offer('a'), offer('b'), offer('c')], duplicate);
    expect(groups.flatMap(group => group.offers.map(row => row.id))).toEqual(['c', 'a', 'b']);
    expect(groups).toHaveLength(2);
  });
  it('never shows draft products to customers, while staff can edit classified and unclassified drafts', () => {
    const products = [offer('a', false), offer('b'), offer('draft', false)];
    expect(menuProductGroups(products, layout).flatMap(group => group.offers.map(row => row.id))).toEqual(['b']);
    const staff = menuProductGroups(products, layout, true);
    expect(staff.flatMap(group => group.offers.map(row => row.id))).toEqual(['a', 'b', 'draft']);
    expect(staff.at(-1)!.title).toBe('未分類');
  });
  it('falls back to a two-column current catalog while the layout service is unavailable', () => {
    for (const config of [null, { ...layout, ready: false }]) {
      const groups = menuProductGroups([offer('b'), offer('a')], config);
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({ title: 'お菓子の一覧', columns: 2 });
      expect(groups[0].offers.map(row => row.id)).toEqual(['b', 'a']);
    }
  });
  it('omits empty categories, and an empty catalog has no false product cards', () => {
    expect(menuProductGroups([], layout)).toEqual([]);
    expect(menuProductGroups([offer('new')], layout)[0].title).toBe('お菓子の一覧');
  });
  it('allocates equal one-, two- or three-column rows including trailing empty slots', () => {
    const products = ['a', 'b', 'c', 'd'].map(id => offer(id));
    expect(menuProductRows(products, 1).map(row => row.map(value => value?.id ?? null))).toEqual([['a'], ['b'], ['c'], ['d']]);
    expect(menuProductRows(products, 2).map(row => row.map(value => value?.id ?? null))).toEqual([['a', 'b'], ['c', 'd']]);
    expect(menuProductRows(products, 3).map(row => row.map(value => value?.id ?? null))).toEqual([['a', 'b', 'c'], ['d', null, null]]);
    expect(menuProductRows([], 3)).toEqual([]);
  });
});
