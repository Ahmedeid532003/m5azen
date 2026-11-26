import { BadRequestException, Injectable } from '@nestjs/common';
import {
  AccountingEvent,
  AccountingPostQueueStatus,
  AccountType,
  InvoiceStatus,
  JournalEntryStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { normalBalanceForType } from './party';
import { fromCents, roundMoney, toCents } from './money';
import { JournalService } from './journal.service';
import { AuditService } from './audit.service';
import { AccountingReportsService } from './reports.service';
import { closedYearSettingKey, yearCloseSourceId } from './closing.util';
import { periodLabel, periodParts } from '../settings/period-lock';

const POSTED_STATUSES: JournalEntryStatus[] = [
  JournalEntryStatus.POSTED,
  JournalEntryStatus.REVERSED,
];

export { closedYearSettingKey, yearCloseSourceId } from './closing.util';

type CheckStatus = 'ok' | 'warn' | 'block' | 'info';

@Injectable()
export class ClosingService {
  constructor(
    private prisma: PrismaService,
    private journal: JournalService,
    private audit: AuditService,
    private reports: AccountingReportsService,
  ) {}

  private assertYear(year: number) {
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw new BadRequestException('السنة المالية غير صالحة');
    }
  }

  private assertMonth(year: number, month: number) {
    this.assertYear(year);
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw new BadRequestException('الشهر غير صالح');
    }
  }

  private monthBounds(year: number, month: number) {
    const from = new Date(year, month - 1, 1, 0, 0, 0, 0);
    const to = new Date(year, month, 0, 23, 59, 59, 999);
    const fromIso = `${year}-${String(month).padStart(2, '0')}-01`;
    const toIso = `${year}-${String(month).padStart(2, '0')}-${String(to.getDate()).padStart(2, '0')}`;
    return { from, to, fromIso, toIso };
  }

  async listPeriods() {
    const now = periodParts(new Date());
    const months: { year: number; month: number }[] = [];
    let year = now.year;
    let month = now.month;
    for (let i = 0; i < 18; i++) {
      months.push({ year, month });
      month -= 1;
      if (month === 0) {
        month = 12;
        year -= 1;
      }
    }
    const closed = await this.prisma.fiscalPeriod.findMany({
      where: { closedAt: { not: null } },
      include: { closedBy: { select: { fullName: true } } },
    });
    for (const row of closed) {
      if (!months.some((item) => item.year === row.year && item.month === row.month)) {
        months.push({ year: row.year, month: row.month });
      }
    }
    const closedMap = new Map(closed.map((row) => [`${row.year}-${row.month}`, row]));
    const log = await this.prisma.fiscalPeriodLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: 40,
      include: { user: { select: { fullName: true } } },
    });
    const yearClosed = await this.isYearClosed(now.year);
    return {
      now,
      periods: months.map((item) => {
        const row = closedMap.get(`${item.year}-${item.month}`);
        return {
          year: item.year,
          month: item.month,
          label: periodLabel(item.year, item.month),
          closed: !!row?.closedAt,
          closedAt: row?.closedAt || null,
          closedBy: row?.closedBy?.fullName || '',
        };
      }),
      log: log.map((row) => ({
        id: row.id,
        label: periodLabel(row.year, row.month),
        action: row.action,
        reason: row.reason || '',
        userName: row.user.fullName,
        createdAt: row.createdAt,
      })),
      currentYearClosed: yearClosed,
    };
  }

  async closeMonth(year: number, month: number, userId: string) {
    this.assertMonth(year, month);
    const now = periodParts(new Date());
    if (year > now.year || (year === now.year && month > now.month)) {
      throw new BadRequestException('الشهر لسه ما جاش');
    }
    const existing = await this.prisma.fiscalPeriod.findUnique({
      where: { year_month: { year, month } },
    });
    if (existing?.closedAt) throw new BadRequestException('الشهر مقفول بالفعل');

    const checklist = await this.monthChecklist(year, month);
    const blockers = checklist.steps.filter((s) => s.status === 'block');
    if (blockers.length) {
      throw new BadRequestException(
        `مفيش إقفال لسه: ${blockers.map((b) => b.title).join(' · ')}`,
      );
    }

    await this.prisma.$transaction([
      this.prisma.fiscalPeriod.upsert({
        where: { year_month: { year, month } },
        create: { year, month, closedAt: new Date(), closedById: userId },
        update: { closedAt: new Date(), closedById: userId },
      }),
      this.prisma.fiscalPeriodLog.create({
        data: { year, month, action: 'CLOSE', userId },
      }),
    ]);
    await this.audit.log(
      'PERIOD_CLOSE',
      'FiscalPeriod',
      `${year}-${month}`,
      userId,
      null,
      { year, month },
      `إقفال ${periodLabel(year, month)}`,
    );
    return this.listPeriods();
  }

  async reopenMonth(year: number, month: number, reason: string, userId: string) {
    this.assertMonth(year, month);
    const text = (reason || '').trim();
    if (text.length < 3) throw new BadRequestException('اكتب سبب فتح الشهر (٣ حروف على الأقل)');
    const existing = await this.prisma.fiscalPeriod.findUnique({
      where: { year_month: { year, month } },
    });
    if (!existing?.closedAt) throw new BadRequestException('الشهر مفتوح بالفعل');
    await this.prisma.$transaction([
      this.prisma.fiscalPeriod.update({
        where: { year_month: { year, month } },
        data: { closedAt: null, closedById: null },
      }),
      this.prisma.fiscalPeriodLog.create({
        data: { year, month, action: 'REOPEN', reason: text, userId },
      }),
    ]);
    await this.audit.log(
      'PERIOD_REOPEN',
      'FiscalPeriod',
      `${year}-${month}`,
      userId,
      null,
      { year, month, reason: text },
      `إعادة فتح ${periodLabel(year, month)}`,
    );
    return this.listPeriods();
  }

  /**
   * قائمة تحقق إقفال الشهر — جاهزية قبل اعتماد الفترة
   */
  async monthChecklist(year: number, month: number) {
    this.assertMonth(year, month);
    const { from, to, fromIso, toIso } = this.monthBounds(year, month);
    const label = periodLabel(year, month);

    const period = await this.prisma.fiscalPeriod.findUnique({
      where: { year_month: { year, month } },
      include: { closedBy: { select: { fullName: true } } },
    });
    const closed = !!period?.closedAt;
    const yearClosed = await this.isYearClosed(year);

    const invoiceDate = { gte: from, lte: to };
    const [
      salesDraft,
      salesPosted,
      purchaseDraft,
      purchasePosted,
      draftJournals,
      adjCount,
      dirtyCogs,
      queuePending,
      tb,
      income,
      balance,
    ] = await Promise.all([
      this.prisma.salesInvoice.count({
        where: { status: InvoiceStatus.DRAFT, invoiceDate },
      }),
      this.prisma.salesInvoice.count({
        where: {
          status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.CANCELLED] },
          invoiceDate,
        },
      }),
      this.prisma.purchaseInvoice.count({
        where: { status: InvoiceStatus.DRAFT, invoiceDate },
      }),
      this.prisma.purchaseInvoice.count({
        where: {
          status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.CANCELLED] },
          invoiceDate,
        },
      }),
      this.prisma.journalEntry.count({
        where: {
          status: JournalEntryStatus.DRAFT,
          entryDate: { gte: from, lte: to },
        },
      }),
      this.prisma.journalEntry.count({
        where: {
          status: JournalEntryStatus.POSTED,
          entryDate: { gte: from, lte: to },
          description: { contains: '[قيد تسوية]' },
        },
      }),
      this.prisma.accountingCogsDirty.count(),
      this.prisma.accountingPostQueue.count({
        where: {
          status: {
            in: [
              AccountingPostQueueStatus.PENDING,
              AccountingPostQueueStatus.PROCESSING,
              AccountingPostQueueStatus.FAILED,
            ],
          },
        },
      }),
      this.reports.trialBalance(undefined, toIso, { mode: 'adjusted', onlyWithMovement: true }),
      this.reports.incomeStatement(fromIso, toIso),
      this.reports.balanceSheet(toIso),
    ]);

    const steps: {
      key: string;
      step: number;
      title: string;
      how: string;
      status: CheckStatus;
      detail: string;
      count?: number;
    }[] = [];

    const push = (
      key: string,
      step: number,
      title: string,
      how: string,
      status: CheckStatus,
      detail: string,
      count?: number,
    ) => steps.push({ key, step, title, how, status, detail, count });

    push(
      'sales',
      1,
      'فواتير البيع',
      'تأكد إن كل فواتير الشهر متسجّلة ومتأكدة — مش مسودات.',
      salesDraft > 0 ? 'block' : 'ok',
      salesDraft > 0
        ? `${salesDraft} فاتورة بيع مسودة لسه محتاجة تأكيد أو حذف`
        : `${salesPosted} فاتورة بيع مؤكدة في ${label}`,
      salesDraft || salesPosted,
    );

    push(
      'purchases',
      2,
      'فواتير الشراء',
      'راجع مشتريات الشهر والموردين قبل الإقفال.',
      purchaseDraft > 0 ? 'block' : 'ok',
      purchaseDraft > 0
        ? `${purchaseDraft} فاتورة شراء مسودة`
        : `${purchasePosted} فاتورة شراء مؤكدة في ${label}`,
      purchaseDraft || purchasePosted,
    );

    push(
      'cash_journals',
      3,
      'المقبوضات والمدفوعات والقيود',
      'راجع الخزنة والقيود — اترحّل المسودات أو احذفها.',
      draftJournals > 0 ? 'block' : queuePending > 0 ? 'warn' : 'ok',
      draftJournals > 0
        ? `${draftJournals} قيد مسودة في الشهر`
        : queuePending > 0
          ? `${queuePending} عملية ترحيل معلّقة/فاشلة في الطابور`
          : 'لا مسودات قيود في الشهر',
      draftJournals || queuePending,
    );

    push(
      'parties',
      4,
      'العملاء والموردون',
      'راجع أرصدة الذمم من الأستاذ المساعد وتقارير التقادم.',
      'info',
      'خطوة مراجعة يدوية — افتح الأستاذ المساعد / تقارير AR و AP',
    );

    push(
      'inventory',
      5,
      'المخزون والتكلفة',
      'خلّص الجرد وفروق التكلفة قبل اعتماد النتائج.',
      dirtyCogs > 0 ? 'warn' : 'ok',
      dirtyCogs > 0
        ? `${dirtyCogs} فاتورة تحتاج إعادة احتساب تكلفة (COGS dirty)`
        : 'لا توجد تكاليف بيع معلّقة لإعادة الحساب',
      dirtyCogs,
    );

    push(
      'adjustments',
      6,
      'التسويات',
      'سجّل المستحقات والمقدمات من تبويب التسويات.',
      adjCount === 0 ? 'warn' : 'ok',
      `تسويات: ${adjCount} في ${label}`,
      adjCount,
    );

    const tbOk = Boolean(
      (tb as { balanced?: boolean })?.balanced ??
        (tb as { totals?: { balanced?: boolean } })?.totals?.balanced ??
        toCents(Number((tb as { totals?: { debit?: number } })?.totals?.debit || 0)) ===
          toCents(Number((tb as { totals?: { credit?: number } })?.totals?.credit || 0)),
    );

    push(
      'trial',
      7,
      'ميزان المراجعة',
      'الميزان لازم يكون متوازن قبل اعتماد النتائج.',
      tbOk ? 'ok' : 'block',
      tbOk ? 'ميزان المراجعة (معدّل) متوازن حتى نهاية الشهر' : 'ميزان المراجعة غير متوازن — راجع القيود',
    );

    const bsOk = Boolean(balance?.totals?.balanced);
    push(
      'statements',
      8,
      'قائمة الدخل والمركز المالي',
      'استخرج القوائم وراجع صافي الربح والسيولة قبل الاعتماد.',
      bsOk ? 'ok' : 'warn',
      `صافي ربح الفترة: ${roundMoney(Number(income?.netIncome || 0))} · المركز المالي ${bsOk ? 'متوازن' : 'غير متوازن'}`,
    );

    push(
      'lock',
      9,
      'اعتماد وإغلاق الفترة',
      'بعد المراجعة: اقفل الشهر. التصحيح بعدين = إعادة فتح بسبب أو قيد تسوية في فترة مفتوحة.',
      closed ? 'ok' : yearClosed ? 'block' : 'info',
      closed
        ? `الشهر مقفول${period?.closedBy?.fullName ? ` بواسطة ${period.closedBy.fullName}` : ''}`
        : yearClosed
          ? `السنة ${year} مقفولة — مش ينفع إقفال شهور منفصلة بنفس الطريقة بعد إقفال السنة`
          : 'الشهر لسه مفتوح — اضغط إقفال بعد ما الخطوات الحرجة تخلص',
    );

    const blockers = steps.filter((s) => s.status === 'block' && s.key !== 'lock').length;
    const warnings = steps.filter((s) => s.status === 'warn').length;
    const ready = !closed && blockers === 0 && !yearClosed;

    return {
      title: 'إقفال الشهر',
      year,
      month,
      label,
      from: fromIso,
      to: toIso,
      closed,
      closedAt: period?.closedAt || null,
      closedBy: period?.closedBy?.fullName || null,
      yearClosed,
      ready,
      blockers,
      warnings,
      steps,
      summary: {
        salesPosted,
        purchasePosted,
        draftJournals,
        netIncome: roundMoney(Number(income?.netIncome || 0)),
        assets: roundMoney(Number(balance?.totals?.assets || 0)),
        trialBalanced: tbOk,
        balanceBalanced: bsOk,
      },
      tip: 'بعد الإقفال مش هتقدر تعدّل مستندات الشهر مباشرة — افتح الفترة بسبب مكتوب أو سجّل تسوية في شهر مفتوح.',
    };
  }

  async isYearClosed(year: number) {
    const key = closedYearSettingKey(year);
    const [setting, entry] = await Promise.all([
      this.prisma.setting.findUnique({ where: { key } }),
      this.prisma.journalEntry.findUnique({
        where: {
          sourceType_sourceId: {
            sourceType: AccountingEvent.MANUAL,
            sourceId: yearCloseSourceId(year),
          },
        },
        select: { id: true, status: true },
      }),
    ]);
    // قيد الإقفال المعكوس لا يُبقي السنة مقفولة
    const activeClose = entry?.status === JournalEntryStatus.POSTED;
    return Boolean(setting?.value === '1' || activeClose);
  }

  async assertYearNotClosed(year: number) {
    if (await this.isYearClosed(year)) {
      throw new BadRequestException(`السنة المالية ${year} مقفولة. مش ينفع ترحيل قيود عليها`);
    }
  }

  private async plBalances(year: number) {
    const lines = await this.prisma.journalLine.findMany({
      where: {
        entry: {
          fiscalYear: year,
          status: { in: POSTED_STATUSES },
        },
        account: { type: { in: [AccountType.REVENUE, AccountType.EXPENSE] } },
      },
      include: { account: true },
    });

    const map = new Map<
      string,
      {
        accountId: string;
        code: string;
        name: string;
        type: AccountType;
        debitCents: number;
        creditCents: number;
      }
    >();

    for (const line of lines) {
      const row = map.get(line.accountId) || {
        accountId: line.accountId,
        code: line.account.code,
        name: line.account.name,
        type: line.account.type,
        debitCents: 0,
        creditCents: 0,
      };
      row.debitCents += toCents(line.debit);
      row.creditCents += toCents(line.credit);
      map.set(line.accountId, row);
    }

    const revenue: {
      accountId: string;
      code: string;
      name: string;
      balance: number;
    }[] = [];
    const expense: {
      accountId: string;
      code: string;
      name: string;
      balance: number;
    }[] = [];
    let revenueTotal = 0;
    let expenseTotal = 0;

    for (const row of [...map.values()].sort((a, b) => a.code.localeCompare(b.code))) {
      if (row.type === AccountType.REVENUE) {
        // Credit-nature: credit − debit
        const balance = fromCents(row.creditCents - row.debitCents);
        if (toCents(balance) === 0) continue;
        revenue.push({
          accountId: row.accountId,
          code: row.code,
          name: row.name,
          balance,
        });
        revenueTotal = roundMoney(revenueTotal + balance);
      } else {
        // Debit-nature: debit − credit
        const balance = fromCents(row.debitCents - row.creditCents);
        if (toCents(balance) === 0) continue;
        expense.push({
          accountId: row.accountId,
          code: row.code,
          name: row.name,
          balance,
        });
        expenseTotal = roundMoney(expenseTotal + balance);
      }
    }

    return {
      year,
      revenue,
      expense,
      revenueTotal,
      expenseTotal,
      netIncome: roundMoney(revenueTotal - expenseTotal),
    };
  }

  async previewClose(year: number) {
    this.assertYear(year);
    const preview = await this.plBalances(year);
    const alreadyClosed = await this.isYearClosed(year);
    return { ...preview, alreadyClosed };
  }

  private async ensureRetainedEarningsAccount() {
    let retained = await this.prisma.account.findUnique({ where: { code: '3200' } });
    if (retained) return retained;
    const openingEquity = await this.prisma.account.findUnique({ where: { code: '3100' } });
    if (openingEquity) return openingEquity;

    retained = await this.prisma.account.create({
      data: {
        code: '3200',
        name: 'أرباح مرحّلة',
        type: AccountType.EQUITY,
        normalBalance: normalBalanceForType(AccountType.EQUITY),
        isPostable: true,
        isActive: true,
        sortOrder: 320,
      },
    });
    return retained;
  }

  async closeYear(year: number, userId?: string) {
    this.assertYear(year);

    if (await this.isYearClosed(year)) {
      throw new BadRequestException(`السنة المالية ${year} مقفولة بالفعل`);
    }

    const preview = await this.plBalances(year);
    if (preview.revenue.length === 0 && preview.expense.length === 0) {
      throw new BadRequestException('مفيش أرصدة إيرادات أو مصروفات لإقفالها في السنة دي');
    }

    const equityAccount = await this.ensureRetainedEarningsAccount();
    const sourceId = yearCloseSourceId(year);
    const entryDate = new Date(Date.UTC(year, 11, 31, 12, 0, 0));

    const lines: {
      accountId: string;
      debit: number;
      credit: number;
      description: string;
      lineOrder: number;
    }[] = [];
    let order = 0;

    // Debit each REVENUE balance (credit nature → debit to zero)
    for (const row of preview.revenue) {
      lines.push({
        accountId: row.accountId,
        debit: row.balance,
        credit: 0,
        description: `إقفال إيراد ${row.code}`,
        lineOrder: order++,
      });
    }
    // Credit each EXPENSE balance (debit nature → credit to zero)
    for (const row of preview.expense) {
      lines.push({
        accountId: row.accountId,
        debit: 0,
        credit: row.balance,
        description: `إقفال مصروف ${row.code}`,
        lineOrder: order++,
      });
    }

    // Difference to retained earnings (3200) or opening equity (3100)
    const net = preview.netIncome;
    if (toCents(net) > 0) {
      lines.push({
        accountId: equityAccount.id,
        debit: 0,
        credit: net,
        description: 'صافي الربح → أرباح مرحّلة',
        lineOrder: order++,
      });
    } else if (toCents(net) < 0) {
      lines.push({
        accountId: equityAccount.id,
        debit: roundMoney(-net),
        credit: 0,
        description: 'صافي الخسارة → أرباح مرحّلة',
        lineOrder: order++,
      });
    }

    if (lines.length < 2) {
      throw new BadRequestException('قيد الإقفال مش متوازن أو ناقص سطور');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.journalEntry.findUnique({
        where: {
          sourceType_sourceId: {
            sourceType: AccountingEvent.MANUAL,
            sourceId,
          },
        },
      });
      if (existing) {
        throw new BadRequestException(`فيه قيد إقفال بالفعل لسنة ${year}`);
      }

      const entry = await this.journal.createPostedDirect(
        {
          entryDate,
          description: `إقفال السنة المالية ${year}`,
          createdById: userId,
          sourceType: AccountingEvent.MANUAL,
          sourceId,
          skipPeriodLock: true,
          skipClosedYearCheck: true,
          lines,
        },
        tx,
      );

      await tx.setting.upsert({
        where: { key: closedYearSettingKey(year) },
        create: { key: closedYearSettingKey(year), value: '1' },
        update: { value: '1' },
      });

      return entry;
    });

    await this.audit.log(
      'YEAR_CLOSE',
      'JournalEntry',
      result.id,
      userId,
      null,
      { year, netIncome: preview.netIncome, entryId: result.id, sourceId },
      `إقفال سنة ${year}`,
    );

    return {
      year,
      netIncome: preview.netIncome,
      revenueTotal: preview.revenueTotal,
      expenseTotal: preview.expenseTotal,
      retainedEarningsAccount: { id: equityAccount.id, code: equityAccount.code, name: equityAccount.name },
      entry: result,
    };
  }

  /** إعادة فتح السنة عبر عكس قيد YEARCLOSE (يمسح علامة الإقفال) */
  async reopenYear(year: number, reason: string, userId?: string) {
    this.assertYear(year);
    const text = (reason || '').trim();
    if (text.length < 3) throw new BadRequestException('اكتب سبب إعادة فتح السنة');
    if (!(await this.isYearClosed(year))) {
      throw new BadRequestException(`السنة ${year} مش مقفولة`);
    }
    const sourceId = yearCloseSourceId(year);
    const entry = await this.prisma.journalEntry.findUnique({
      where: {
        sourceType_sourceId: {
          sourceType: AccountingEvent.MANUAL,
          sourceId,
        },
      },
    });
    if (!entry || entry.status !== JournalEntryStatus.POSTED) {
      // إعداد فقط بدون قيد — امسح الإعداد
      await this.prisma.setting.deleteMany({ where: { key: closedYearSettingKey(year) } });
      await this.audit.log('YEAR_REOPEN', 'Setting', closedYearSettingKey(year), userId, null, { year, reason: text });
      return { year, reopened: true, entryId: null };
    }
    const reversed = await this.journal.reverse(entry.id, {
      entryDate: entry.entryDate,
      reason: text,
      userId,
    });
    await this.audit.log(
      'YEAR_REOPEN',
      'JournalEntry',
      entry.id,
      userId,
      null,
      { year, reason: text, reverseId: reversed.id },
      `إعادة فتح سنة ${year}`,
    );
    return { year, reopened: true, entryId: entry.id, reverseEntry: reversed };
  }
}
