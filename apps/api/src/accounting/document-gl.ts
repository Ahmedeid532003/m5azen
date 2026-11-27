import { JournalEntryStatus, Prisma, type AccountingEvent, type JournalEntry } from '@prisma/client';
import { toCents } from './money';

type Db = Prisma.TransactionClient | {
  journalEntry: {
    findMany: (...args: any[]) => Promise<any[]>;
    findUnique: (...args: any[]) => Promise<any>;
  };
};

/** مفاتيح مستند: `id` أو `id#vN` — العكوس تستخدم `REV-...` ولا تُعدّ نشطة. */
export function documentSourcePrefix(documentId: string) {
  return documentId;
}

export function isDocumentSourceId(documentId: string, sourceId: string | null | undefined) {
  if (!sourceId) return false;
  if (sourceId.startsWith('REV-')) return false;
  return sourceId === documentId || sourceId.startsWith(`${documentId}#v`);
}

export function nextDocumentSourceId(documentId: string, existingSourceIds: string[]) {
  let max = 0;
  for (const id of existingSourceIds) {
    if (!isDocumentSourceId(documentId, id)) continue;
    if (id === documentId) {
      max = Math.max(max, 1);
      continue;
    }
    const m = /^#v(\d+)$/.exec(id.slice(documentId.length));
    if (m) max = Math.max(max, Number(m[1]) || 0);
  }
  if (max <= 0) return documentId;
  return `${documentId}#v${max + 1}`;
}

export async function listDocumentSourceIds(
  db: Db,
  event: AccountingEvent,
  documentId: string,
): Promise<string[]> {
  const rows = await db.journalEntry.findMany({
    where: {
      sourceType: event,
      OR: [
        { sourceId: documentId },
        { sourceId: { startsWith: `${documentId}#v` } },
        { sourceId: { startsWith: `REV-${documentId}` } },
      ],
    },
    select: { sourceId: true },
  });
  return rows.map((r) => r.sourceId).filter((id): id is string => !!id);
}

export async function findActiveDocumentEntry(
  db: Db,
  event: AccountingEvent,
  documentId: string,
): Promise<(JournalEntry & { lines?: { debit: number; credit: number; accountId: string; description?: string | null }[] }) | null> {
  const rows = await db.journalEntry.findMany({
    where: {
      sourceType: event,
      status: JournalEntryStatus.POSTED,
      reversesEntryId: null,
      OR: [
        { sourceId: documentId },
        { sourceId: { startsWith: `${documentId}#v` } },
      ],
    },
    include: { lines: true },
    orderBy: { createdAt: 'desc' },
    take: 5,
  });
  return (rows[0] as any) || null;
}

/** يختار مصدر القيد التالي: يعيد النشط إن وُجد، وإلا يصدر مفتاحاً جديداً بعد العكوس. */
export async function allocateDocumentSourceId(
  db: Db,
  event: AccountingEvent,
  documentId: string,
): Promise<{ sourceId: string; active: JournalEntry | null }> {
  const active = await findActiveDocumentEntry(db, event, documentId);
  if (active?.sourceId) return { sourceId: active.sourceId, active };
  const all = await listDocumentSourceIds(db, event, documentId);
  return { sourceId: nextDocumentSourceId(documentId, all), active: null };
}

export function moneyChanged(a: number, b: number) {
  return Math.abs(toCents(Number(a || 0)) - toCents(Number(b || 0))) >= 1;
}

export type SaleFinancialSnapshot = {
  customerId: string;
  warehouseId: string;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  scrapAmount?: number;
  lines: { productId: string; quantity: number; unitPrice: number; unitCost: number; discount: number }[];
};

export function isSaleFinancialChange(before: SaleFinancialSnapshot, after: SaleFinancialSnapshot) {
  if (before.customerId !== after.customerId) return true;
  if (before.warehouseId !== after.warehouseId) return true;
  if (moneyChanged(before.subtotal, after.subtotal)) return true;
  if (moneyChanged(before.discount, after.discount)) return true;
  if (moneyChanged(before.tax, after.tax)) return true;
  if (moneyChanged(before.total, after.total)) return true;
  if (moneyChanged(before.scrapAmount || 0, after.scrapAmount || 0)) return true;
  if (before.lines.length !== after.lines.length) return true;
  const norm = (rows: SaleFinancialSnapshot['lines']) =>
    [...rows]
      .map((l) => `${l.productId}:${l.quantity}:${l.unitPrice}:${l.unitCost}:${l.discount}`)
      .sort()
      .join('|');
  return norm(before.lines) !== norm(after.lines);
}

export type PurchaseFinancialSnapshot = {
  supplierId: string;
  warehouseId: string;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  scrapAmount?: number;
  lines: { productId: string; quantity: number; unitCost: number; discount: number }[];
};

export function isPurchaseFinancialChange(before: PurchaseFinancialSnapshot, after: PurchaseFinancialSnapshot) {
  if (before.supplierId !== after.supplierId) return true;
  if (before.warehouseId !== after.warehouseId) return true;
  if (moneyChanged(before.subtotal, after.subtotal)) return true;
  if (moneyChanged(before.discount, after.discount)) return true;
  if (moneyChanged(before.tax, after.tax)) return true;
  if (moneyChanged(before.total, after.total)) return true;
  if (moneyChanged(before.scrapAmount || 0, after.scrapAmount || 0)) return true;
  if (before.lines.length !== after.lines.length) return true;
  const norm = (rows: PurchaseFinancialSnapshot['lines']) =>
    [...rows]
      .map((l) => `${l.productId}:${l.quantity}:${l.unitCost}:${l.discount}`)
      .sort()
      .join('|');
  return norm(before.lines) !== norm(after.lines);
}
