/** مخازن نظامية متخفية من الواجهة (مستعمل/سيرفس) */
export const HIDDEN_WAREHOUSE_CODES = new Set(['USED']);

export function visibleWarehouses<T extends { code: string }>(rows: T[]) {
  return rows.filter((row) => !HIDDEN_WAREHOUSE_CODES.has(String(row.code || '').toUpperCase()));
}
