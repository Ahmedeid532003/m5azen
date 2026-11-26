/**
 * مفاتيح Idempotency لتعديل COGS.
 *
 * القيد والطابور يستخدمان نفس الشكل: `${invoiceId}#e${cogsEpoch}`
 * حتى يعمل healIfPosted وإعادة المحاولة دون تكرار أو إسقاط إصدارات جديدة.
 *
 * الصيغة القديمة للطابور `COGSADJ:${invoiceId}:baseline->target` ما زالت تُفهم للقراءة فقط.
 */

export function cogsAdjustSourceId(invoiceId: string, epoch: number): string {
  return `${invoiceId}#e${Math.max(0, Math.trunc(epoch))}`;
}

export function parseCogsAdjustSourceId(sourceId: string): {
  invoiceId: string;
  epoch: number | null;
  legacy: boolean;
} {
  const raw = String(sourceId || '').trim();
  if (!raw) return { invoiceId: '', epoch: null, legacy: false };

  if (raw.startsWith('COGSADJ:')) {
    const parts = raw.split(':');
    return { invoiceId: parts[1] || '', epoch: null, legacy: true };
  }

  const hash = raw.indexOf('#');
  if (hash > 0) {
    const invoiceId = raw.slice(0, hash);
    const rest = raw.slice(hash + 1);
    if (rest.startsWith('e')) {
      const epoch = Number(rest.slice(1));
      return {
        invoiceId,
        epoch: Number.isFinite(epoch) ? epoch : null,
        legacy: false,
      };
    }
    return { invoiceId, epoch: null, legacy: false };
  }

  return { invoiceId: raw, epoch: null, legacy: false };
}
