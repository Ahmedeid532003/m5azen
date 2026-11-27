import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  AccountingEvent,
  AccountingPartyType,
  CashDirection,
  JournalEntryStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SequenceService } from '../common/sequence.service';
import { assertPeriodsOpen, periodParts } from '../settings/period-lock';
import { assertBalanced, roundMoney, toCents } from './money';
import { assertPartyOnLine } from './party';
import { AuditService } from './audit.service';
import { closedYearSettingKey } from './closing.util';
import { isPrismaUniqueConflict } from './queue-errors';

type DbClient = Prisma.TransactionClient | PrismaService;

export type JournalLineInput = {
  accountId: string;
  debit?: number;
  credit?: number;
  description?: string | null;
  partyType?: AccountingPartyType;
  customerId?: string | null;
  supplierId?: string | null;
  costCenterId?: string | null;
  lineOrder?: number;
};

export type CreateDraftInput = {
  entryDate: Date | string;
  description?: string;
  lines: JournalLineInput[];
  createdById?: string | null;
  sourceType?: AccountingEvent;
  sourceId?: string | null;
};

@Injectable()
export class JournalService {
  constructor(
    private prisma: PrismaService,
    private sequence: SequenceService,
    private audit: AuditService,
  ) {}

  private parseDate(input: Date | string) {
    const date = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(date.getTime())) throw new BadRequestException('تاريخ القيد غير صالح');
    return date;
  }

  private async assertFiscalYearOpen(entryDate: Date) {
    const { year } = periodParts(entryDate);
    const row = await this.prisma.setting.findUnique({
      where: { key: closedYearSettingKey(year) },
    });
    if (row?.value === '1') {
      throw new BadRequestException(`السنة المالية ${year} مقفولة. مش ينفع ترحيل قيود عليها`);
    }
  }

  /**
   * قيد MANUAL على حساب مربوط بخزنة يحدّث الرصيد التشغيلي + حركة خزنة.
   * القيود التلقائية (شراء/بيع/مصروف مالية…) بتحدّث الخزنة قبل الترحيل — متتكررش هنا.
   */
  private async applyOpsCashFromManualLines(
    db: DbClient,
    opts: {
      sourceType: AccountingEvent;
      entryNumber: string;
      description?: string | null;
      createdById?: string | null;
      lines: Array<{ accountId: string; debit: number; credit: number }>;
    },
  ) {
    if (opts.sourceType !== AccountingEvent.MANUAL) return;

    const accountIds = [...new Set(opts.lines.map((l) => l.accountId))];
    const linked = await db.account.findMany({
      where: { id: { in: accountIds }, cashAccountId: { not: null } },
      select: { id: true, cashAccountId: true },
    });
    if (!linked.length) return;

    const cashByGl = new Map(linked.map((a) => [a.id, a.cashAccountId!]));
    const deltas = new Map<string, number>();
    for (const line of opts.lines) {
      const cashId = cashByGl.get(line.accountId);
      if (!cashId) continue;
      const delta = roundMoney(Number(line.debit || 0) - Number(line.credit || 0));
      if (toCents(delta) === 0) continue;
      deltas.set(cashId, roundMoney((deltas.get(cashId) || 0) + delta));
    }

    for (const [cashAccountId, delta] of deltas) {
      const cash = await db.cashAccount.findUnique({ where: { id: cashAccountId } });
      if (!cash) continue;
      if (roundMoney(cash.balance + delta) < -0.005) {
        throw new BadRequestException(`رصيد الخزنة «${cash.name}» غير كافٍ لحركة القيد`);
      }
      await db.cashAccount.update({
        where: { id: cashAccountId },
        data: { balance: { increment: delta } },
      });
      await db.cashTransaction.create({
        data: {
          accountId: cashAccountId,
          direction: delta >= 0 ? CashDirection.IN : CashDirection.OUT,
          amount: Math.abs(delta),
          description: (opts.description?.trim() || `من قيد ${opts.entryNumber}`).slice(0, 500),
          paymentMethod: '',
          reference: opts.entryNumber,
          createdById: opts.createdById || null,
        },
      });
    }
  }

  private async validateLines(lines: JournalLineInput[]) {
    if (!lines || lines.length < 2) {
      throw new BadRequestException('القيد لازم يكون فيه سطرين على الأقل');
    }
    const normalized = lines.map((line, index) => ({
      accountId: line.accountId,
      debit: roundMoney(Number(line.debit || 0)),
      credit: roundMoney(Number(line.credit || 0)),
      description: line.description?.trim() || null,
      partyType: line.partyType ?? AccountingPartyType.NONE,
      customerId: line.customerId || null,
      supplierId: line.supplierId || null,
      costCenterId: line.costCenterId || null,
      lineOrder: line.lineOrder ?? index,
    }));
    assertBalanced(normalized);

    const accountIds = [...new Set(normalized.map((l) => l.accountId))];
    const accounts = await this.prisma.account.findMany({ where: { id: { in: accountIds } } });
    if (accounts.length !== accountIds.length) {
      throw new BadRequestException('حساب في سطور القيد غير موجود');
    }
    const byId = new Map(accounts.map((a) => [a.id, a]));
    for (const line of normalized) {
      const account = byId.get(line.accountId)!;
      const partyType = assertPartyOnLine(account, line);
      line.partyType = partyType;
      if (toCents(line.debit) === 0 && toCents(line.credit) === 0) {
        throw new BadRequestException('السطر لازم يكون فيه مبلغ');
      }
    }
    return normalized;
  }

  async createDraft(data: CreateDraftInput) {
    const entryDate = this.parseDate(data.entryDate);
    const lines = await this.validateLines(data.lines);
    const parts = periodParts(entryDate);
    const sourceType = data.sourceType ?? AccountingEvent.MANUAL;
    const sourceId = sourceType === AccountingEvent.MANUAL ? null : data.sourceId ?? null;
    if (sourceType !== AccountingEvent.MANUAL && !sourceId) {
      throw new BadRequestException('مصدر القيد التلقائي ناقص');
    }
    const number = await this.sequence.next('journal', 'JE');
    const entry = await this.prisma.journalEntry.create({
      data: {
        number,
        entryDate,
        description: data.description?.trim() || '',
        status: JournalEntryStatus.DRAFT,
        sourceType,
        sourceId,
        fiscalYear: parts.year,
        fiscalMonth: parts.month,
        createdById: data.createdById || null,
        lines: { create: lines },
      },
      include: { lines: { include: { account: true }, orderBy: { lineOrder: 'asc' } } },
    });
    await this.audit.log('JOURNAL_DRAFT_CREATE', 'JournalEntry', entry.id, data.createdById, null, entry);
    return entry;
  }

  async updateDraft(
    id: string,
    data: Partial<Omit<CreateDraftInput, 'createdById' | 'sourceType' | 'sourceId'>> & { userId?: string },
  ) {
    const existing = await this.prisma.journalEntry.findUnique({
      where: { id },
      include: { lines: true },
    });
    if (!existing) throw new NotFoundException('القيد غير موجود');
    if (existing.status !== JournalEntryStatus.DRAFT) {
      throw new BadRequestException('تعديل المسودات فقط');
    }
    if (existing.sourceType !== AccountingEvent.MANUAL) {
      throw new BadRequestException('القيد التلقائي مش يتعدل يدوي');
    }

    const entryDate = data.entryDate != null ? this.parseDate(data.entryDate) : existing.entryDate;
    const lines = data.lines ? await this.validateLines(data.lines) : null;
    const parts = periodParts(entryDate);

    const updated = await this.prisma.$transaction(async (tx) => {
      if (lines) {
        await tx.journalLine.deleteMany({ where: { entryId: id } });
      }
      return tx.journalEntry.update({
        where: { id },
        data: {
          entryDate,
          description: data.description != null ? data.description.trim() : undefined,
          fiscalYear: parts.year,
          fiscalMonth: parts.month,
          ...(lines ? { lines: { create: lines } } : {}),
        },
        include: { lines: { include: { account: true }, orderBy: { lineOrder: 'asc' } } },
      });
    });
    await this.audit.log('JOURNAL_DRAFT_UPDATE', 'JournalEntry', id, data.userId, existing, updated);
    return updated;
  }

  async post(id: string, userId?: string) {
    const existing = await this.prisma.journalEntry.findUnique({
      where: { id },
      include: { lines: { include: { account: true } } },
    });
    if (!existing) throw new NotFoundException('القيد غير موجود');
    if (existing.status !== JournalEntryStatus.DRAFT) {
      throw new BadRequestException('ترحيل المسودات فقط');
    }
    await this.validateLines(
      existing.lines.map((l) => ({
        accountId: l.accountId,
        debit: l.debit,
        credit: l.credit,
        description: l.description,
        partyType: l.partyType,
        customerId: l.customerId,
        supplierId: l.supplierId,
        costCenterId: l.costCenterId,
        lineOrder: l.lineOrder,
      })),
    );
    await assertPeriodsOpen(this.prisma, existing.entryDate);
    await this.assertFiscalYearOpen(existing.entryDate);

    const updated = await this.prisma.$transaction(async (tx) => {
      const posted = await tx.journalEntry.update({
        where: { id },
        data: { status: JournalEntryStatus.POSTED, postedAt: new Date() },
        include: { lines: { include: { account: true }, orderBy: { lineOrder: 'asc' } } },
      });
      await this.applyOpsCashFromManualLines(tx, {
        sourceType: existing.sourceType,
        entryNumber: posted.number,
        description: posted.description,
        createdById: userId || null,
        lines: posted.lines,
      });
      return posted;
    });
    await this.audit.log('JOURNAL_POST', 'JournalEntry', id, userId, existing, updated);
    return updated;
  }

  async reverse(
    id: string,
    opts: { entryDate?: Date | string; reason?: string; userId?: string } = {},
  ) {
    const original = await this.prisma.journalEntry.findUnique({
      where: { id },
      include: { lines: true, reversalEntry: true },
    });
    if (!original) throw new NotFoundException('القيد غير موجود');
    if (original.status === JournalEntryStatus.REVERSED || original.reversalEntry) {
      throw new BadRequestException('القيد متعكس بالفعل');
    }
    if (original.status !== JournalEntryStatus.POSTED) {
      throw new BadRequestException('عكس القيود المرحلة فقط');
    }

    const entryDate = opts.entryDate != null ? this.parseDate(opts.entryDate) : original.entryDate;
    const isYearCloseReversal =
      original.sourceType === AccountingEvent.MANUAL
      && Boolean(original.sourceId?.startsWith('YEARCLOSE-'));
    // عكس قيد إقفال السنة نفسه لازم يشتغل والسنة لسه معلّمة مقفولة
    if (!isYearCloseReversal) {
      await assertPeriodsOpen(this.prisma, entryDate);
      await this.assertFiscalYearOpen(entryDate);
    }
    const parts = periodParts(entryDate);
    const number = await this.sequence.next('journal', 'JE');
    const reason = opts.reason?.trim() || '';

    const reversal = await this.prisma.$transaction(async (tx) => {
      const flipped = await tx.journalEntry.updateMany({
        where: { id, status: JournalEntryStatus.POSTED },
        data: { status: JournalEntryStatus.REVERSED },
      });
      if (flipped.count !== 1) {
        throw new BadRequestException('تعذر عكس القيد — ربما اتعكس من قبل');
      }
      const created = await tx.journalEntry.create({
        data: {
          number,
          entryDate,
          description: reason
            ? `عكس ${original.number}: ${reason}`
            : `عكس ${original.number}`,
          status: JournalEntryStatus.POSTED,
          sourceType: original.sourceType,
          sourceId: original.sourceId ? `REV-${original.sourceId}` : null,
          fiscalYear: parts.year,
          fiscalMonth: parts.month,
          createdById: opts.userId || null,
          reversesEntryId: id,
          postedAt: new Date(),
          lines: {
            create: original.lines.map((line, index) => ({
              accountId: line.accountId,
              debit: line.credit,
              credit: line.debit,
              description: line.description,
              partyType: line.partyType,
              customerId: line.customerId,
              supplierId: line.supplierId,
              costCenterId: line.costCenterId,
              lineOrder: line.lineOrder ?? index,
            })),
          },
        },
        include: { lines: { include: { account: true }, orderBy: { lineOrder: 'asc' } } },
      });
      await this.applyOpsCashFromManualLines(tx, {
        sourceType: original.sourceType,
        entryNumber: created.number,
        description: created.description,
        createdById: opts.userId || null,
        lines: created.lines,
      });
      return created;
    });

    // عكس قيد إقفال السنة يزيل قفل السنة حتى لا تبقى مقفولة بلا قيد فعّال
    if (
      original.sourceType === AccountingEvent.MANUAL
      && original.sourceId?.startsWith('YEARCLOSE-')
    ) {
      const year = Number(String(original.sourceId).replace('YEARCLOSE-', ''));
      if (Number.isInteger(year)) {
        await this.prisma.setting.deleteMany({ where: { key: closedYearSettingKey(year) } });
      }
    }

    await this.audit.log('JOURNAL_REVERSE', 'JournalEntry', id, opts.userId, original, reversal, reason || undefined);
    return reversal;
  }

  async findOne(id: string) {
    const entry = await this.prisma.journalEntry.findUnique({
      where: { id },
      include: {
        lines: { include: { account: true, customer: true, supplier: true }, orderBy: { lineOrder: 'asc' } },
        createdBy: { select: { id: true, fullName: true, username: true } },
        reversesEntry: { select: { id: true, number: true } },
        reversalEntry: { select: { id: true, number: true } },
      },
    });
    if (!entry) throw new NotFoundException('القيد غير موجود');
    return entry;
  }

  async list(filters: {
    status?: JournalEntryStatus;
    from?: string;
    to?: string;
    sourceType?: AccountingEvent;
    q?: string;
    number?: string;
    accountId?: string;
    createdById?: string;
    /** دفتر اليومية: تصاعدي زمني — السجل العادي: تنازلي */
    sort?: 'asc' | 'desc';
    page?: number;
    pageSize?: number;
  } = {}) {
    const page = Math.max(1, filters.page || 1);
    const pageSize = Math.min(200, Math.max(1, filters.pageSize || 50));
    const sortAsc = filters.sort === 'asc';
    const where: Prisma.JournalEntryWhereInput = {};
    const and: Prisma.JournalEntryWhereInput[] = [];
    if (filters.status) where.status = filters.status;
    if (filters.createdById) where.createdById = filters.createdById;
    if (filters.number?.trim()) {
      where.number = { contains: filters.number.trim() };
    }
    if (filters.accountId) {
      where.lines = { some: { accountId: filters.accountId } };
    }
    if (filters.from || filters.to) {
      where.entryDate = {};
      if (filters.from) {
        const from = this.parseDate(filters.from);
        from.setHours(0, 0, 0, 0);
        where.entryDate.gte = from;
      }
      if (filters.to) {
        const to = this.parseDate(filters.to);
        to.setHours(23, 59, 59, 999);
        where.entryDate.lte = to;
      }
    }

    // الشراء/البيع النقدي بيتسجل قيد تأكيد واحد فيه السداد/التحصيل مطوي —
    // فلتر «سداد شراء» و«تحصيل بيع» لازم يرجّع القيود دي كمان
    if (filters.sourceType === AccountingEvent.PURCHASE_PAYMENT) {
      and.push({
        OR: [
          { sourceType: AccountingEvent.PURCHASE_PAYMENT },
          {
            sourceType: AccountingEvent.PURCHASE_CONFIRM,
            OR: [
              { description: { contains: 'شراء نقدي' } },
              { description: { contains: 'سداد' } },
              { lines: { some: { description: { contains: 'سداد' } } } },
            ],
          },
        ],
      });
    } else if (filters.sourceType === AccountingEvent.SALE_RECEIPT) {
      and.push({
        OR: [
          { sourceType: AccountingEvent.SALE_RECEIPT },
          {
            sourceType: AccountingEvent.SALE_CONFIRM,
            OR: [
              { description: { contains: 'بيع نقدي' } },
              { description: { contains: 'تحصيل' } },
              { lines: { some: { description: { contains: 'تحصيل' } } } },
            ],
          },
        ],
      });
    } else if (filters.sourceType) {
      where.sourceType = filters.sourceType;
    }

    if (filters.q?.trim()) {
      const q = filters.q.trim();
      and.push({
        OR: [
          { number: { contains: q } },
          { description: { contains: q } },
          { sourceId: { contains: q } },
        ],
      });
    }
    if (and.length) where.AND = and;
    const [total, items] = await Promise.all([
      this.prisma.journalEntry.count({ where }),
      this.prisma.journalEntry.findMany({
        where,
        include: {
          lines: {
            select: {
              debit: true,
              credit: true,
              accountId: true,
              account: { select: { code: true, name: true } },
            },
            orderBy: { lineOrder: 'asc' },
          },
          createdBy: { select: { id: true, fullName: true, username: true } },
        },
        orderBy: sortAsc
          ? [{ entryDate: 'asc' }, { number: 'asc' }, { createdAt: 'asc' }]
          : [{ entryDate: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    return { total, page, pageSize, items };
  }

  async deleteDraft(id: string, userId?: string) {
    const existing = await this.prisma.journalEntry.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('القيد غير موجود');
    if (existing.status !== JournalEntryStatus.DRAFT) {
      throw new BadRequestException('حذف المسودات فقط');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.journalLine.deleteMany({ where: { entryId: id } });
      await tx.journalEntry.delete({ where: { id } });
    });
    await this.audit.log('JOURNAL_DRAFT_DELETE', 'JournalEntry', id, userId, existing, null);
    return { ok: true };
  }

  /** Create a POSTED journal in one shot (for automatic posting / openings / year close). */
  async createPostedDirect(
    data: CreateDraftInput & {
      postedAt?: Date;
      /** Year-close JE may post into already-locked months. */
      skipPeriodLock?: boolean;
      /** Year-close JE itself must write before the closed-year flag is checked. */
      skipClosedYearCheck?: boolean;
    },
    tx?: Prisma.TransactionClient,
  ) {
    const db = tx || this.prisma;
    const entryDate = this.parseDate(data.entryDate);
    const lines = await this.validateLines(data.lines);
    if (!data.skipPeriodLock) {
      await assertPeriodsOpen(this.prisma, entryDate);
    }
    if (!data.skipClosedYearCheck) {
      await this.assertFiscalYearOpen(entryDate);
    }
    const parts = periodParts(entryDate);
    const sourceType = data.sourceType ?? AccountingEvent.MANUAL;
    // MANUAL may carry an explicit sourceId (e.g. YEARCLOSE-{year}) for idempotency.
    const sourceId = data.sourceId?.trim() || null;
    if (sourceType !== AccountingEvent.MANUAL && !sourceId) {
      throw new BadRequestException('مصدر القيد التلقائي ناقص');
    }
    const existing = sourceId
      ? await db.journalEntry.findUnique({
          where: { sourceType_sourceId: { sourceType, sourceId } },
          include: { lines: true },
        })
      : null;
    // Idempotent فقط للقيود المرحلة النشطة — المتعكسة تحتل المفتاح ولا يُعاد استخدامها
    if (existing?.status === JournalEntryStatus.POSTED) return existing;
    if (existing) {
      throw new BadRequestException(
        `مصدر القيد مستخدم لحالة ${existing.status} — استخدم إصداراً جديداً للمصدر`,
      );
    }

    // استخدم نفس عميل المعاملة حتى لا يتقدّم Sequence خارج الـ rollback
    const seq = await db.sequence.upsert({
      where: { key: 'journal' },
      create: { key: 'journal', value: 1 },
      update: { value: { increment: 1 } },
    });
    const number = `JE-${String(seq.value).padStart(6, '0')}`;
    try {
      const created = await db.journalEntry.create({
        data: {
          number,
          entryDate,
          description: data.description?.trim() || '',
          status: JournalEntryStatus.POSTED,
          sourceType,
          sourceId,
          fiscalYear: parts.year,
          fiscalMonth: parts.month,
          createdById: data.createdById || null,
          postedAt: data.postedAt || new Date(),
          lines: { create: lines },
        },
        include: { lines: { include: { account: true }, orderBy: { lineOrder: 'asc' } } },
      });
      await this.applyOpsCashFromManualLines(db, {
        sourceType,
        entryNumber: created.number,
        description: created.description,
        createdById: data.createdById || null,
        lines: created.lines,
      });
      return created;
    } catch (err) {
      // سباق متزامن على (sourceType, sourceId) أو رقم القيد — أعد قراءة الصف الفائز
      if (isPrismaUniqueConflict(err) && sourceId) {
        const raced = await db.journalEntry.findUnique({
          where: { sourceType_sourceId: { sourceType, sourceId } },
          include: { lines: { include: { account: true }, orderBy: { lineOrder: 'asc' } } },
        });
        if (raced) return raced;
      }
      throw err;
    }
  }
}
