import { AccountingEvent, JournalEntryStatus, Prisma } from '@prisma/client';
import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SequenceService } from '../common/sequence.service';
import { roundMoney } from './money';

type Db = PrismaService | Prisma.TransactionClient;

/**
 * يرجّع حساب الدليل المربوط بالخزنة إن وُجد.
 * التهيئة التلقائية ملغاة — مفيش إنشاء حسابات من هنا.
 */
export async function ensureCashAccountGlLink(
  db: Db,
  cash: { id: string; code: string; name: string; balance?: number },
  opts?: { sequence?: SequenceService; openingBalance?: number },
) {
  const existing = await db.account.findFirst({ where: { cashAccountId: cash.id } });
  if (!existing) {
    throw new BadRequestException(
      `الخزنة ${cash.code} مش مربوطة بدليل الحسابات — أنشئ حسابًا في الدليل واربطه بالخزنة يدويًا`,
    );
  }
  if (opts?.openingBalance != null && Number(opts.openingBalance) > 0) {
    await maybePostOpening(db, existing.id, cash, opts);
  }
  return existing;
}

async function maybePostOpening(
  db: Db,
  accountId: string,
  cash: { id: string; code: string; name: string },
  opts: { sequence?: SequenceService; openingBalance?: number },
) {
  const equity = await db.account.findUnique({ where: { code: '3100' } });
  const opening = roundMoney(Number(opts.openingBalance || 0));
  if (!(opening > 0) || !equity) return;

  const already = await db.journalEntry.findFirst({
    where: {
      sourceType: AccountingEvent.OPENING_BALANCE,
      sourceId: `CASHOPEN-${cash.id}`,
      status: JournalEntryStatus.POSTED,
    },
  });
  if (already) return;

  const now = new Date();
  const number = opts.sequence
    ? await opts.sequence.next('JOURNAL', 'JO')
    : `JO-OPEN-${cash.code}-${Date.now().toString(36)}`;
  await db.journalEntry.create({
    data: {
      number,
      entryDate: now,
      description: `رصيد افتتاحي — ${cash.name}`,
      status: JournalEntryStatus.POSTED,
      sourceType: AccountingEvent.OPENING_BALANCE,
      sourceId: `CASHOPEN-${cash.id}`,
      postedAt: now,
      fiscalYear: now.getFullYear(),
      fiscalMonth: now.getMonth() + 1,
      lines: {
        create: [
          {
            accountId,
            debit: opening,
            credit: 0,
            description: 'رصيد افتتاحي نقدية',
            lineOrder: 0,
          },
          {
            accountId: equity.id,
            debit: 0,
            credit: opening,
            description: 'رأس مال / حقوق ملكية',
            lineOrder: 1,
          },
        ],
      },
    },
  });
}
