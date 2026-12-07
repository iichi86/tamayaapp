/** Per-reservation contact details; these never change the account nickname. */
export function normalizePickupName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name.length >= 1 && name.length <= 80 && !/[\p{Cc}\p{Cf}]/u.test(name) ? name : null;
}

/** Accept domestic Japanese numbers and international +country numbers. No ownership claim. */
export function normalizePickupPhone(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const normalized = value.normalize('NFKC').trim();
  if (!/^[+\d\s()\-‐‑‒–—―ー−]+$/u.test(normalized)) return null;
  const compact = normalized.replace(/[\s()\-‐‑‒–—―ー−]/gu, '');
  if (/^0\d{9,10}$/.test(compact)) return compact;
  if (/^\+[1-9]\d{7,14}$/.test(compact)) return compact;
  return null;
}
