import {
  AccountNormalBalance,
  AccountSubledger,
  AccountType,
  AccountingEvent,
  JournalEntryStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SequenceService } from '../common/sequence.service';
import { roundMoney } from './money';

type Db = PrismaService | Prisma.TransactionClient;

/**
 * يربط خزنة تشغيلية بحساب دليل (Asset) تحت 1100 حتى لا تنهار كل الخزن على حساب واحد.
 * لو في رصيد افتتاحي: قيد مدين نقدية / دائن رأس مال (3100).
 */
export async function ensureCashAccountGlLink(
  db: Db,
  cash: { id: string; code: string; name: string; balance?: number },
  opts?: { sequence?: SequenceService; openingBalance?: number },
) {
  const existing = await db.account.findFirst({ where: { cashAccountId: cash.id } });
  if (existing) return existing;

  const parent = await db.account.findUnique({ where: { code: '1100' } });
  const equity = await db.account.findUnique({ where: { code: '3100' } });

  let code = `CA-${cash.code}`.replace(/\s+/g, '').slice(0, 24).toUpperCase();
  const clash = await db.account.findUnique({ where: { code } });
  if (clash) code = `CA-${cash.id.slice(-8)}`.toUpperCase();

  const now = new Date();
  const account = await db.account.create({
    data: {
      code,
      name: cash.name,
      type: AccountType.ASSET,
      // الأب اختياري — لو مفيش دليل كامل تفضل الخزنة حساب جذري ظاهر
      parentId: parent?.id || null,
      isPostable: true,
      isActive: true,
      cashAccountId: cash.id,
      normalBalance: AccountNormalBalance.DEBIT,
      subledger: AccountSubledger.NONE,
      sortOrder: 1100,
      notes: `خزنة/بنك تشغيلي ${cash.code}`,
    },
  });

  if (parent?.isPostable) {
    await db.account.update({ where: { id: parent.id }, data: { isPostable: false } });
  }

  const opening = roundMoney(Number(opts?.openingBalance ?? cash.balance ?? 0));
  if (opening > 0 && equity) {
    const number = opts?.sequence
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
              accountId: account.id,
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

  return account;
}
