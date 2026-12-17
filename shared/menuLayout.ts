/** Presentation for existing pickup offers. Prices and reservation snapshots are separate. */
export const MENU_LAYOUT_VERSION = 1;
export const MENU_LAYOUT_MAX_SECTIONS = 100;
export const MENU_LAYOUT_MAX_OFFERS = 1000;
export const MENU_LAYOUT_TITLE_LENGTH = 80;
export const MENU_LAYOUT_DESCRIPTION_LENGTH = 300;

export type MenuColumns = 1 | 2 | 3;
export interface MenuLayoutSection {
  id: string;
  title: string;
  description: string;
  columns: MenuColumns;
  offerIds: string[];
}
export interface MenuLayout {
  ready: boolean;
  version: number;
  unassignedColumns: MenuColumns;
  sections: MenuLayoutSection[];
}
export interface SaveMenuLayout {
  expectedVersion: number;
  unassignedColumns: MenuColumns;
  sections: MenuLayoutSection[];
}

export function emptyMenuLayout(ready = false): MenuLayout {
  return { ready, version: 0, unassignedColumns: 2, sections: [] };
}
