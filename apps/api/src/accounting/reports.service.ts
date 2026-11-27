import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AccountSubledger, AccountType, JournalEntryStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { fromCents, roundMoney, toCents } from './money';

const POSTED_STATUSES: JournalEntryStatus[] = [
  JournalEntryStatus.POSTED,
  JournalEntryStatus.REVERSED,
];

@Injectable()
export class AccountingReportsService {
  constructor(private prisma: PrismaService) {}

  private parseBound(input?: string | Date | null, endOfDay = false) {
    if (input == null || input === '') return undefined;
    const date = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(date.getTime())) throw new BadRequestException('نطاق التاريخ غير صالح');
    if (endOfDay && typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input)) {
      date.setHours(23, 59, 59, 999);
    }
    return date;
  }

  private dateFilter(from?: string, to?: string): Prisma.DateTimeFilter | undefined {
    const gte = this.parseBound(from);
    const lte = this.parseBound(to, true);
    if (!gte && !lte) return undefined;
    return { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) };
  }

  /**
   * ميزان المراجعة:
   * - opening: أرصدة قبل بداية الفترة
   * - movement: إجمالي حركة المدين/الدائن خلال الفترة
   * - closing: الأرصدة الختامية (افتتاحي + حركة)
   * - adjusted: الختامي بعد إدراج قيود التسوية (كل القيود المرحلة؛ يستبعد وضع «قبل التسوية» إن وُجدت)
   */
  async trialBalance(
    from?: string,
    to?: string,
    opts: {
      mode?: 'opening' | 'movement' | 'closing' | 'adjusted';
      costCenterId?: string;
      parentId?: string;
      onlyWithMovement?: boolean | string;
      includeNonPostable?: boolean | string;
    } = {},
  ) {
    const mode = opts.mode || 'movement';
    const onlyWithMovement = opts.onlyWithMovement === true || opts.onlyWithMovement === '1' || opts.onlyWithMovement === 'true';
    const includeNonPostable = opts.includeNonPostable === true || opts.includeNonPostable === '1' || opts.includeNonPostable === 'true';
    const fromDate = this.parseBound(from);
    const toDate = this.parseBound(to, true);

    const accounts = await this.prisma.account.findMany({
      where: { isActive: true },
      select: {
        id: true,
        code: true,
        name: true,
        type: true,
        parentId: true,
        isPostable: true,
        normalBalance: true,
        costCenterId: true,
      },
      orderBy: [{ code: 'asc' }],
    });

    let allowedIds: Set<string> | null = null;
    if (opts.parentId) {
      const children = new Map<string, string[]>();
      for (const a of accounts) {
        if (!a.parentId) continue;
        const list = children.get(a.parentId) || [];
        list.push(a.id);
        children.set(a.parentId, list);
      }
      allowedIds = new Set<string>([opts.parentId]);
      const stack = [opts.parentId];
      while (stack.length) {
        const id = stack.pop()!;
        for (const child of children.get(id) || []) {
          if (!allowedIds.has(child)) {
            allowedIds.add(child);
            stack.push(child);
          }
        }
      }
    }

    // POSTED + REVERSED: قيد العكس POSTED والأصل REVERSED → الصافي صفر بعد الإلغاء
    const lineWhere: Prisma.JournalLineWhereInput = {
      entry: { status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] } },
    };
    if (opts.costCenterId) lineWhere.costCenterId = opts.costCenterId;
    if (allowedIds) lineWhere.accountId = { in: [...allowedIds] };

    const allLines = await this.prisma.journalLine.findMany({
      where: lineWhere,
      select: {
        accountId: true,
        debit: true,
        credit: true,
        entry: { select: { entryDate: true, description: true, sourceType: true } },
      },
    });

    type Accu = {
      accountId: string;
      code: string;
      name: string;
      type: AccountType;
      parentId: string | null;
      isPostable: boolean;
      openDebit: number;
      openCredit: number;
      moveDebit: number;
      moveCredit: number;
    };

    const map = new Map<string, Accu>();
    const ensure = (accountId: string) => {
      let row = map.get(accountId);
      if (row) return row;
      const acc = accounts.find((a) => a.id === accountId);
      if (!acc) return null;
      row = {
        accountId: acc.id,
        code: acc.code,
        name: acc.name,
        type: acc.type,
        parentId: acc.parentId,
        isPostable: acc.isPostable,
        openDebit: 0,
        openCredit: 0,
        moveDebit: 0,
        moveCredit: 0,
      };
      map.set(accountId, row);
      return row;
    };

    const isAdjustment = (description: string | null, sourceType: string) => {
      if (sourceType === 'MANUAL' && (description || '').includes('[قيد تسوية]')) return true;
      return false;
    };

    for (const line of allLines) {
      const entryDate = line.entry.entryDate;
      const adj = isAdjustment(line.entry.description, line.entry.sourceType);

      const beforeFrom = fromDate ? entryDate < fromDate : false;
      const inPeriod =
        (!fromDate || entryDate >= fromDate) && (!toDate || entryDate <= toDate);

      if (mode === 'opening') {
        if (!fromDate || !beforeFrom) continue;
      } else if (mode === 'movement') {
        if (!inPeriod) continue;
      } else if (mode === 'closing') {
        // ختامي قبل قيود التسوية المعلّمة
        if (toDate && entryDate > toDate) continue;
        if (adj) continue;
      } else {
        // adjusted: كل القيود حتى نهاية الفترة (بعد التسويات)
        if (toDate && entryDate > toDate) continue;
      }

      const row = ensure(line.accountId);
      if (!row) continue;

      if (mode === 'opening') {
        row.openDebit += toCents(line.debit);
        row.openCredit += toCents(line.credit);
      } else if (mode === 'movement') {
        row.moveDebit += toCents(line.debit);
        row.moveCredit += toCents(line.credit);
      } else {
        // closing / adjusted: رصيد متراكم حتى to (+ حركة الفترة للمعلومة)
        row.openDebit += toCents(line.debit);
        row.openCredit += toCents(line.credit);
        if (inPeriod) {
          row.moveDebit += toCents(line.debit);
          row.moveCredit += toCents(line.credit);
        }
      }
    }

    let rows = [...map.values()]
      .filter((row) => includeNonPostable || row.isPostable)
      .map((row) => {
        let debitCents = 0;
        let creditCents = 0;
        let balanceNet = 0;

        if (mode === 'movement') {
          debitCents = row.moveDebit;
          creditCents = row.moveCredit;
          balanceNet = debitCents - creditCents;
        } else {
          // opening / closing / adjusted: عمود واحد للرصيد (مدين أو دائن)
          balanceNet = row.openDebit - row.openCredit;
          debitCents = balanceNet > 0 ? balanceNet : 0;
          creditCents = balanceNet < 0 ? -balanceNet : 0;
        }

        const balanceDebit = balanceNet > 0 ? fromCents(balanceNet) : 0;
        const balanceCredit = balanceNet < 0 ? fromCents(-balanceNet) : 0;

        return {
          accountId: row.accountId,
          code: row.code,
          name: row.name,
          type: row.type,
          parentId: row.parentId,
          isPostable: row.isPostable,
          openingDebit: fromCents(row.openDebit),
          openingCredit: fromCents(row.openCredit),
          movementDebit: fromCents(row.moveDebit),
          movementCredit: fromCents(row.moveCredit),
          debit: fromCents(debitCents),
          credit: fromCents(creditCents),
          balanceDebit,
          balanceCredit,
        };
      })
      .filter((row) => {
        if (!onlyWithMovement) return true;
        if (mode === 'movement') return row.movementDebit > 0 || row.movementCredit > 0 || row.debit > 0 || row.credit > 0;
        return row.debit > 0 || row.credit > 0 || row.movementDebit > 0 || row.movementCredit > 0 || row.openingDebit > 0 || row.openingCredit > 0;
      })
      .sort((a, b) => a.code.localeCompare(b.code));

    // لو مفيش حركات لكن عايزين كل الحسابات (not onlyWithMovement) — أضف حسابات صفرية؟ المستخدم قال "جميع الحسابات" option
    if (!onlyWithMovement && (mode === 'closing' || mode === 'adjusted' || mode === 'opening')) {
      const have = new Set(rows.map((r) => r.accountId));
      for (const acc of accounts) {
        if (have.has(acc.id)) continue;
        if (!includeNonPostable && !acc.isPostable) continue;
        if (allowedIds && !allowedIds.has(acc.id)) continue;
        rows.push({
          accountId: acc.id,
          code: acc.code,
          name: acc.name,
          type: acc.type,
          parentId: acc.parentId,
          isPostable: acc.isPostable,
          openingDebit: 0,
          openingCredit: 0,
          movementDebit: 0,
          movementCredit: 0,
          debit: 0,
          credit: 0,
          balanceDebit: 0,
          balanceCredit: 0,
        });
      }
      rows.sort((a, b) => a.code.localeCompare(b.code));
    }

    const totals = rows.reduce(
      (acc, row) => {
        acc.debit = roundMoney(acc.debit + row.debit);
        acc.credit = roundMoney(acc.credit + row.credit);
        acc.balanceDebit = roundMoney(acc.balanceDebit + row.balanceDebit);
        acc.balanceCredit = roundMoney(acc.balanceCredit + row.balanceCredit);
        acc.movementDebit = roundMoney(acc.movementDebit + row.movementDebit);
        acc.movementCredit = roundMoney(acc.movementCredit + row.movementCredit);
        return acc;
      },
      { debit: 0, credit: 0, balanceDebit: 0, balanceCredit: 0, movementDebit: 0, movementCredit: 0 },
    );

    const balanced = Math.abs(toCents(totals.debit) - toCents(totals.credit)) < 1;

    return {
      from: from || null,
      to: to || null,
      mode,
      balanced,
      rows,
      totals,
    };
  }

  /** رصيد طبيعي: مدين للحسابات ذات normalBalance=DEBIT، ودائن لـ CREDIT */
  private signedDeltaCents(
    normalBalance: string,
    debit: number,
    credit: number,
  ) {
    const d = toCents(debit) - toCents(credit);
    return normalBalance === 'CREDIT' ? -d : d;
  }

  async generalLedger(accountId: string, from?: string, to?: string) {
    if (!accountId?.trim()) throw new BadRequestException('اختار حسابًا');
    const account = await this.prisma.account.findUnique({ where: { id: accountId } });
    if (!account) throw new NotFoundException('الحساب غير موجود');

    const fromDate = this.parseBound(from);
    const toDate = this.parseBound(to, true);
    const entryDate = this.dateFilter(from, to);

    // رصيد ما قبل الفترة = افتتاحي
    let openingCents = 0;
    if (fromDate) {
      const prior = await this.prisma.journalLine.findMany({
        where: {
          accountId,
          entry: {
            status: { in: POSTED_STATUSES },
            entryDate: { lt: fromDate },
          },
        },
        select: { debit: true, credit: true },
      });
      for (const line of prior) {
        openingCents += this.signedDeltaCents(account.normalBalance, line.debit, line.credit);
      }
    }

    const lines = await this.prisma.journalLine.findMany({
      where: {
        accountId,
        entry: {
          status: { in: POSTED_STATUSES },
          ...(entryDate ? { entryDate } : {}),
        },
      },
      include: {
        entry: {
          select: {
            id: true,
            number: true,
            entryDate: true,
            description: true,
            status: true,
            sourceType: true,
            sourceId: true,
          },
        },
        customer: { select: { id: true, name: true } },
        supplier: { select: { id: true, name: true } },
      },
      orderBy: [{ entry: { entryDate: 'asc' } }, { entry: { number: 'asc' } }, { lineOrder: 'asc' }],
    });

    let running = openingCents;
    let periodDebitCents = 0;
    let periodCreditCents = 0;

    const movementRows = lines.map((line) => {
      periodDebitCents += toCents(line.debit);
      periodCreditCents += toCents(line.credit);
      running += this.signedDeltaCents(account.normalBalance, line.debit, line.credit);
      return {
        kind: 'movement' as const,
        entryId: line.entry.id,
        number: line.entry.number,
        entryDate: line.entry.entryDate,
        description: line.description || line.entry.description,
        status: line.entry.status,
        sourceType: line.entry.sourceType,
        sourceId: line.entry.sourceId,
        debit: line.debit,
        credit: line.credit,
        balance: fromCents(running),
        customer: line.customer,
        supplier: line.supplier,
      };
    });

    const openingDebit = openingCents > 0 ? fromCents(openingCents) : 0;
    const openingCredit = openingCents < 0 ? fromCents(-openingCents) : 0;
    const openingRow = fromDate
      ? {
          kind: 'opening' as const,
          entryId: null as string | null,
          number: '—',
          entryDate: fromDate,
          description: 'رصيد افتتاحي',
          status: null as string | null,
          sourceType: null as string | null,
          sourceId: null as string | null,
          debit: account.normalBalance === 'DEBIT' ? openingDebit : openingCredit,
          credit: account.normalBalance === 'DEBIT' ? openingCredit : openingDebit,
          balance: fromCents(openingCents),
          customer: null,
          supplier: null,
        }
      : null;

    const rows = openingRow ? [openingRow, ...movementRows] : movementRows;
    const closingCents = running;

    return {
      account: {
        id: account.id,
        code: account.code,
        name: account.name,
        type: account.type,
        normalBalance: account.normalBalance,
        isPostable: account.isPostable,
      },
      from: from || null,
      to: to || null,
      openingBalance: fromCents(openingCents),
      closingBalance: fromCents(closingCents),
      totals: {
        periodDebit: fromCents(periodDebitCents),
        periodCredit: fromCents(periodCreditCents),
        movementCount: movementRows.length,
      },
      rows,
    };
  }

  async accountStatement(accountId: string, from?: string, to?: string) {
    return this.generalLedger(accountId, from, to);
  }

  async dashboardTotals(from?: string, to?: string) {
    const tb = await this.trialBalance(from, to);
    const byType = {
      assets: 0,
      liabilities: 0,
      equity: 0,
      revenue: 0,
      expense: 0,
    };
    for (const row of tb.rows) {
      const net = roundMoney(row.balanceDebit - row.balanceCredit);
      if (row.type === AccountType.ASSET) byType.assets = roundMoney(byType.assets + net);
      if (row.type === AccountType.LIABILITY) byType.liabilities = roundMoney(byType.liabilities + -net);
      if (row.type === AccountType.EQUITY) byType.equity = roundMoney(byType.equity + -net);
      if (row.type === AccountType.REVENUE) byType.revenue = roundMoney(byType.revenue + -net);
      if (row.type === AccountType.EXPENSE) byType.expense = roundMoney(byType.expense + net);
    }
    const draftEntries = await this.prisma.journalEntry.count({ where: { status: 'DRAFT' } });
    const postedEntries = await this.prisma.journalEntry.count({
      where: { status: { in: ['POSTED', 'REVERSED'] } },
    });
    const dirtyCogs = await this.prisma.accountingCogsDirty.count();

    // أرصدة الخزن الظاهرة في الحسابات (مربوطة بقيود الدليل)
    const vaultAccounts = await this.prisma.account.findMany({
      where: { cashAccountId: { not: null }, isActive: true },
      select: {
        id: true,
        code: true,
        name: true,
        cashAccountId: true,
        cashAccount: { select: { code: true, name: true, balance: true } },
      },
      orderBy: { code: 'asc' },
    });
    const vaultSums = vaultAccounts.length
      ? await this.prisma.journalLine.groupBy({
          by: ['accountId'],
          where: {
            accountId: { in: vaultAccounts.map((a) => a.id) },
            entry: { status: { in: ['POSTED', 'REVERSED'] } },
          },
          _sum: { debit: true, credit: true },
        })
      : [];
    const vaultGl = new Map(
      vaultSums.map((s) => [
        s.accountId,
        roundMoney((s._sum.debit || 0) - (s._sum.credit || 0)),
      ]),
    );
    const cashVaults = vaultAccounts.map((a) => ({
      accountId: a.id,
      code: a.code,
      name: a.name,
      cashCode: a.cashAccount?.code || null,
      cashName: a.cashAccount?.name || a.name,
      operationalBalance: roundMoney(a.cashAccount?.balance || 0),
      glBalance: vaultGl.get(a.id) ?? 0,
    }));

    // الإيرادات الفعلية = الفلوس المحصّلة فعلاً من العملاء (سندات القبض)
    const receiptDate: { gte?: Date; lte?: Date } = {};
    if (from) {
      const d = new Date(from);
      d.setHours(0, 0, 0, 0);
      receiptDate.gte = d;
    }
    if (to) {
      const d = new Date(to);
      d.setHours(23, 59, 59, 999);
      receiptDate.lte = d;
    }
    const receiptsSum = await this.prisma.receipt.aggregate({
      _sum: { amount: true },
      where: Object.keys(receiptDate).length ? { receivedAt: receiptDate } : undefined,
    });
    const actualRevenue = roundMoney(receiptsSum._sum.amount || 0);

    return {
      from: from || null,
      to: to || null,
      ...byType,
      netIncome: roundMoney(byType.revenue - byType.expense),
      actualRevenue,
      draftEntries,
      postedEntries,
      dirtyCogs,
      trialBalance: tb.totals,
      cashVaults,
      cashVaultsTotal: roundMoney(cashVaults.reduce((s, v) => s + v.glBalance, 0)),
    };
  }

  /** تصنيف أصل/التزام: متداول أو غير متداول حسب كود الحساب */
  private classifyBalanceSheetBucket(type: AccountType, code: string): 'current' | 'noncurrent' {
    if (type === AccountType.ASSET) {
      // 15xx أصول ثابتة وما شابه → غير متداول
      if (code.startsWith('15') || code.startsWith('16') || code.startsWith('17')) return 'noncurrent';
      return 'current';
    }
    if (type === AccountType.LIABILITY) {
      // 24xx+ قروض طويلة غالباً
      if (code.startsWith('24') || code.startsWith('25') || code.startsWith('26')) return 'noncurrent';
      return 'current';
    }
    return 'current';
  }

  /**
   * قائمة المركز المالي (الميزانية) في تاريخ محدد
   * أصول = التزامات + حقوق الملكية (+ صافي ربح الفترة حتى التاريخ)
   */
  async balanceSheet(asOf?: string) {
    const tb = await this.trialBalance(undefined, asOf, {
      mode: 'adjusted',
      onlyWithMovement: true,
    });

    type Line = {
      accountId: string;
      code: string;
      name: string;
      type: AccountType;
      amount: number;
      bucket: 'current' | 'noncurrent';
      balanceDebit: number;
      balanceCredit: number;
    };

    const assets: Line[] = [];
    const liabilities: Line[] = [];
    const equity: Line[] = [];
    let revenue = 0;
    let expense = 0;

    for (const row of tb.rows) {
      const debitNet = roundMoney(row.balanceDebit - row.balanceCredit);
      if (row.type === AccountType.ASSET) {
        assets.push({
          accountId: row.accountId,
          code: row.code,
          name: row.name,
          type: row.type,
          amount: debitNet,
          bucket: this.classifyBalanceSheetBucket(row.type, row.code),
          balanceDebit: row.balanceDebit,
          balanceCredit: row.balanceCredit,
        });
      } else if (row.type === AccountType.LIABILITY) {
        const amount = roundMoney(row.balanceCredit - row.balanceDebit);
        liabilities.push({
          accountId: row.accountId,
          code: row.code,
          name: row.name,
          type: row.type,
          amount,
          bucket: this.classifyBalanceSheetBucket(row.type, row.code),
          balanceDebit: row.balanceDebit,
          balanceCredit: row.balanceCredit,
        });
      } else if (row.type === AccountType.EQUITY) {
        const amount = roundMoney(row.balanceCredit - row.balanceDebit);
        equity.push({
          accountId: row.accountId,
          code: row.code,
          name: row.name,
          type: row.type,
          amount,
          bucket: 'current',
          balanceDebit: row.balanceDebit,
          balanceCredit: row.balanceCredit,
        });
      } else if (row.type === AccountType.REVENUE) {
        revenue = roundMoney(revenue + -debitNet);
      } else if (row.type === AccountType.EXPENSE) {
        expense = roundMoney(expense + debitNet);
      }
    }

    const nonzero = <T extends { amount: number }>(rows: T[]) =>
      rows.filter((r) => toCents(r.amount) !== 0);

    const assetLines = nonzero(assets);
    const liabilityLines = nonzero(liabilities);
    const equityLines = nonzero(equity);

    const netIncome = roundMoney(revenue - expense);
    const currentAssets = roundMoney(assetLines.filter((a) => a.bucket === 'current').reduce((s, a) => s + a.amount, 0));
    const nonCurrentAssets = roundMoney(assetLines.filter((a) => a.bucket === 'noncurrent').reduce((s, a) => s + a.amount, 0));
    const totalAssets = roundMoney(currentAssets + nonCurrentAssets);

    const currentLiabilities = roundMoney(
      liabilityLines.filter((a) => a.bucket === 'current').reduce((s, a) => s + a.amount, 0),
    );
    const nonCurrentLiabilities = roundMoney(
      liabilityLines.filter((a) => a.bucket === 'noncurrent').reduce((s, a) => s + a.amount, 0),
    );
    const totalLiabilities = roundMoney(currentLiabilities + nonCurrentLiabilities);

    const equityCapital = roundMoney(equityLines.reduce((s, a) => s + a.amount, 0));
    const totalEquity = roundMoney(equityCapital + netIncome);
    const liabilitiesAndEquity = roundMoney(totalLiabilities + totalEquity);

    const workingCapital = roundMoney(currentAssets - currentLiabilities);
    const ratioOrNull = (n: number, d: number) => (Math.abs(d) < 0.005 ? null : roundMoney(n / d));

    return {
      title: 'قائمة المركز المالي',
      asOf: asOf || null,
      assets: assetLines,
      liabilities: liabilityLines,
      equity: equityLines,
      netIncome,
      groups: {
        currentAssets: assetLines.filter((a) => a.bucket === 'current'),
        nonCurrentAssets: assetLines.filter((a) => a.bucket === 'noncurrent'),
        currentLiabilities: liabilityLines.filter((a) => a.bucket === 'current'),
        nonCurrentLiabilities: liabilityLines.filter((a) => a.bucket === 'noncurrent'),
        equityLines,
      },
      subtotals: {
        currentAssets,
        nonCurrentAssets,
        currentLiabilities,
        nonCurrentLiabilities,
        equityCapital,
      },
      totals: {
        assets: totalAssets,
        liabilities: totalLiabilities,
        equity: totalEquity,
        liabilitiesAndEquity,
        balanced: toCents(totalAssets) === toCents(liabilitiesAndEquity),
      },
      analysis: {
        workingCapital,
        currentRatio: ratioOrNull(currentAssets, currentLiabilities),
        quickHint: 'نسبة التداول = أصول متداولة ÷ التزامات متداولة',
        debtToAssets: ratioOrNull(totalLiabilities, totalAssets),
        equityRatio: ratioOrNull(totalEquity, totalAssets),
        debtToEquity: ratioOrNull(totalLiabilities, totalEquity),
      },
    };
  }

  /** تصنيف بند قائمة الدخل حسب كود/اسم الحساب */
  private classifyIncomeLine(code: string, name: string):
    | 'sales'
    | 'other_income'
    | 'cogs'
    | 'admin'
    | 'operating'
    | 'marketing'
    | 'finance'
    | 'tax' {
    const n = name.replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه');
    if (code.startsWith('41')) return 'sales';
    if (code.startsWith('42') || code.startsWith('43') || code.startsWith('44')) return 'other_income';
    if (code === '5100' || code.startsWith('51')) return 'cogs';
    if (code === '5230' || code === '5240' || code === '5320' || code === '5330') return 'cogs';
    if (code === '5220' || /عمول|تسويق|اعلان|دعايه|دعاية/.test(n)) return 'marketing';
    if (/فائد|تمويل|قرض|بنكي/.test(n) || code.startsWith('54')) return 'finance';
    if (/ضريبه دخل|ضريبه الدخل|ضريبة دخل/.test(n) || code.startsWith('55')) return 'tax';
    if (code === '5210' || /راتب|ادار|مكتب|عموم/.test(n)) return 'admin';
    if (code.startsWith('5')) return 'operating';
    if (code.startsWith('4')) return 'other_income';
    return 'operating';
  }

  /**
   * قائمة دخل بمراحل الربح (مبيعات → مجمل → تشغيلي → قبل ضريبة → صافي)
   * فلتر costCenterId = مصنع/فرع/قطاع عبر مراكز التكلفة (التكاليف المشتركة تحتاج سياسة توزيع منفصلة)
   */
  async incomeStatement(
    from?: string,
    to?: string,
    opts: { costCenterId?: string } = {},
  ) {
    const entryDate = this.dateFilter(from, to);
    const lines = await this.prisma.journalLine.findMany({
      where: {
        ...(opts.costCenterId ? { costCenterId: opts.costCenterId } : {}),
        account: { type: { in: [AccountType.REVENUE, AccountType.EXPENSE] }, isPostable: true },
        entry: {
          status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] },
          ...(entryDate ? { entryDate } : {}),
        },
      },
      include: { account: { select: { id: true, code: true, name: true, type: true } } },
    });

    type Acc = {
      accountId: string;
      code: string;
      name: string;
      type: AccountType;
      debitCents: number;
      creditCents: number;
    };
    const map = new Map<string, Acc>();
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

    const detailRows = [...map.values()]
      .map((row) => {
        const amountCents =
          row.type === AccountType.REVENUE
            ? row.creditCents - row.debitCents
            : row.debitCents - row.creditCents;
        return {
          accountId: row.accountId,
          code: row.code,
          name: row.name,
          type: row.type,
          section: this.classifyIncomeLine(row.code, row.name),
          amount: fromCents(amountCents),
          balanceDebit: row.debitCents > row.creditCents ? fromCents(row.debitCents - row.creditCents) : 0,
          balanceCredit: row.creditCents > row.debitCents ? fromCents(row.creditCents - row.debitCents) : 0,
        };
      })
      .filter((r) => toCents(r.amount) !== 0)
      .sort((a, b) => a.code.localeCompare(b.code));

    const sumSection = (section: string) =>
      roundMoney(detailRows.filter((r) => r.section === section).reduce((s, r) => s + r.amount, 0));

    const sales = sumSection('sales');
    const otherIncome = sumSection('other_income');
    const cogs = sumSection('cogs');
    const admin = sumSection('admin');
    const operating = sumSection('operating');
    const marketing = sumSection('marketing');
    const finance = sumSection('finance');
    const tax = sumSection('tax');

    const netSales = roundMoney(sales + otherIncome);
    const grossProfit = roundMoney(sales - cogs);
    const operatingExpenses = roundMoney(admin + operating + marketing);
    const operatingProfit = roundMoney(grossProfit + otherIncome - operatingExpenses);
    const profitBeforeTax = roundMoney(operatingProfit - finance);
    const netIncome = roundMoney(profitBeforeTax - tax);

    const revenue = roundMoney(sales + otherIncome);
    const expense = roundMoney(cogs + admin + operating + marketing + finance + tax);

    const pct = (n: number, base: number) =>
      Math.abs(base) < 0.005 ? null : roundMoney((n / base) * 100);

    const stages = [
      { key: 'sales', label: 'صافي المبيعات', amount: sales, emphasis: 'normal' as const },
      { key: 'cogs', label: 'تكلفة البضاعة المباعة', amount: -cogs, emphasis: 'normal' as const },
      { key: 'gross', label: 'مجمل الربح', amount: grossProfit, emphasis: 'subtotal' as const, pctOfSales: pct(grossProfit, sales) },
      { key: 'other_income', label: 'إيرادات أخرى', amount: otherIncome, emphasis: 'normal' as const },
      { key: 'admin', label: 'مصروفات إدارية', amount: -admin, emphasis: 'normal' as const },
      { key: 'operating', label: 'مصروفات تشغيلية', amount: -operating, emphasis: 'normal' as const },
      { key: 'marketing', label: 'مصروفات تسويقية', amount: -marketing, emphasis: 'normal' as const },
      { key: 'operating_profit', label: 'الربح التشغيلي', amount: operatingProfit, emphasis: 'subtotal' as const, pctOfSales: pct(operatingProfit, sales) },
      { key: 'finance', label: 'مصروفات تمويلية', amount: -finance, emphasis: 'normal' as const },
      { key: 'pbt', label: 'الربح قبل الضريبة', amount: profitBeforeTax, emphasis: 'subtotal' as const, pctOfSales: pct(profitBeforeTax, sales) },
      { key: 'tax', label: 'ضريبة الدخل', amount: -tax, emphasis: 'normal' as const },
      { key: 'net', label: 'صافي الربح', amount: netIncome, emphasis: 'total' as const, pctOfSales: pct(netIncome, sales) },
    ];

    const revenueRows = detailRows.filter((r) => r.type === AccountType.REVENUE);
    const expenseRows = detailRows.filter((r) => r.type === AccountType.EXPENSE);

    let costCenter: { id: string; code: string; name: string } | null = null;
    if (opts.costCenterId) {
      costCenter = await this.prisma.costCenter.findUnique({
        where: { id: opts.costCenterId },
        select: { id: true, code: true, name: true },
      });
    }

    return {
      from: from || null,
      to: to || null,
      costCenter,
      allocationNote:
        'ربحية المصنع/الفرع عبر مركز التكلفة تعرض الإيرادات والمصروفات المربوطة مباشرة فقط. التكاليف المشتركة والمركزية تحتاج سياسة توزيع واضحة قبل الاعتماد على المقارنة.',
      stages,
      sections: {
        sales,
        otherIncome,
        cogs,
        admin,
        operating,
        marketing,
        finance,
        tax,
        grossProfit,
        operatingProfit,
        profitBeforeTax,
        netIncome,
      },
      margins: {
        grossPct: pct(grossProfit, sales),
        operatingPct: pct(operatingProfit, sales),
        netPct: pct(netIncome, sales),
      },
      detailRows,
      // توافق خلفي مع الواجهة القديمة / التدفقات النقدية
      revenueRows,
      expenseRows,
      revenue,
      expense,
      netIncome,
      netSales,
    };
  }

  private isCashGlAccount(account: {
    code: string;
    cashAccountId?: string | null;
  }) {
    return Boolean(account.cashAccountId) || account.code.startsWith('11');
  }

  /**
   * تصنيف الطرف المقابل لحركة نقدية → تشغيل / استثمار / تمويل + بند تفصيلي
   */
  private classifyCashCounterpart(account: {
    code: string;
    name: string;
    type: AccountType;
    subledger: AccountSubledger;
  }): { section: 'operating' | 'investing' | 'financing'; key: string; label: string } {
    const code = account.code;
    const name = account.name.replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه');

    // استثمار: أصول ثابتة (ما عدا مجمع الإهلاك)
    if ((code.startsWith('15') && code !== '1510') || /ماكينة|معدات|سياره|سيارة|اصل ثابت|أصل ثابت/.test(name)) {
      return { section: 'investing', key: 'fixed_assets', label: 'شراء / بيع أصول ثابتة ومعدات' };
    }

    // تمويل: قروض طويلة + حقوق ملكية (غير إقفال السنة)
    if (
      code.startsWith('24') ||
      code.startsWith('25') ||
      code.startsWith('26') ||
      /قرض|تمويل طويل/.test(name)
    ) {
      return { section: 'financing', key: 'loans', label: 'قروض وتمويل' };
    }
    if (code.startsWith('31') || code.startsWith('32') || /راس المال|رأس المال|توزيعات|ارباح مرحل/.test(name)) {
      return { section: 'financing', key: 'equity', label: 'رأس المال وتوزيعات الأرباح' };
    }

    // تشغيل — تفصيل شائع
    if (code.startsWith('12') || account.subledger === AccountSubledger.AR || /عملاء|ذمم مدينه/.test(name)) {
      return { section: 'operating', key: 'collections', label: 'تحصيلات العملاء' };
    }
    if (code.startsWith('21') || account.subledger === AccountSubledger.AP || /مورد|ذمم دائنه|دائنون/.test(name)) {
      return { section: 'operating', key: 'suppliers', label: 'مدفوعات الموردين' };
    }
    if (code === '5210' || code === '2300' || /راتب|اجور|أجور/.test(name)) {
      return { section: 'operating', key: 'salaries', label: 'المرتبات والأجور' };
    }
    if (code.startsWith('13') || /مخزون/.test(name)) {
      return { section: 'operating', key: 'inventory', label: 'مشتريات / حركة المخزون النقدية' };
    }
    if (account.type === AccountType.REVENUE || code.startsWith('4')) {
      return { section: 'operating', key: 'cash_sales', label: 'مبيعات ومقبوضات تشغيلية' };
    }
    if (code === '5300' || code === '1510') {
      return { section: 'operating', key: 'noncash', label: 'بنود غير نقدية (إهلاك)' };
    }
    if (account.type === AccountType.EXPENSE || code.startsWith('5')) {
      return { section: 'operating', key: 'opex', label: 'مصروفات تشغيلية مدفوعة' };
    }
    if (code.startsWith('14') || code.startsWith('22') || /ضريبه|ضريبة/.test(name)) {
      return { section: 'operating', key: 'tax', label: 'ضرائب ومدفوعات حكومية' };
    }
    return { section: 'operating', key: 'other_operating', label: 'تشغيل أخرى' };
  }

  /**
   * قائمة التدفقات النقدية — طريقة مباشرة أو غير مباشرة (IAS 7 مبسّطة من الدفتر)
   * المباشر: تصنيف حركات حسابات النقد حسب الطرف المقابل في القيد
   * غير المباشر: صافي الربح + بنود غير نقدية + تغيّر رأس المال العامل
   * الاستثمار والتمويل من تصنيف الحركات النقدية في الطريقتين
   */
  async cashFlowStatement(
    from?: string,
    to?: string,
    opts: { method?: 'direct' | 'indirect' } = {},
  ) {
    const method = opts.method === 'direct' ? 'direct' : 'indirect';
    const income = await this.incomeStatement(from, to);
    const entryDate = this.dateFilter(from, to);
    const fromDate = this.parseBound(from);

    const [periodLines, openingCashLines] = await Promise.all([
      this.prisma.journalLine.findMany({
        where: {
          entry: {
            status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] },
            ...(entryDate ? { entryDate } : {}),
          },
        },
        include: {
          account: {
            select: {
              id: true,
              code: true,
              name: true,
              type: true,
              subledger: true,
              cashAccountId: true,
            },
          },
          entry: { select: { id: true, sourceId: true, sourceType: true, number: true } },
        },
      }),
      fromDate
        ? this.prisma.journalLine.findMany({
            where: {
              entry: {
                status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] },
                entryDate: { lt: fromDate },
              },
              OR: [
                { account: { cashAccountId: { not: null } } },
                { account: { code: { startsWith: '11' } } },
              ],
            },
            include: {
              account: { select: { id: true, code: true, name: true, cashAccountId: true } },
            },
          })
        : Promise.resolve([]),
    ]);

    type CfLine = { key: string; label: string; amount: number; section: 'operating' | 'investing' | 'financing' };
    const bucket = new Map<string, CfLine>();
    const addBucket = (
      section: CfLine['section'],
      key: string,
      label: string,
      amountCents: number,
    ) => {
      if (amountCents === 0) return;
      const id = `${section}:${key}`;
      const row = bucket.get(id) || { section, key, label, amount: 0 };
      row.amount = roundMoney(row.amount + fromCents(amountCents));
      bucket.set(id, row);
    };

    // —— تحليل القيود ذات الطرف النقدي (للطريقة المباشرة + استثمار/تمويل)
    const byEntry = new Map<string, typeof periodLines>();
    for (const line of periodLines) {
      const list = byEntry.get(line.entryId) || [];
      list.push(line);
      byEntry.set(line.entryId, list);
    }

    let cashNetChangeCents = 0;
    const cashAccountMove = new Map<string, { accountId: string; code: string; name: string; cents: number }>();

    for (const lines of byEntry.values()) {
      const cashLines = lines.filter((l) => this.isCashGlAccount(l.account));
      const nonCash = lines.filter((l) => !this.isCashGlAccount(l.account));
      if (!cashLines.length) continue;

      const cashNet = cashLines.reduce((s, l) => s + toCents(l.debit) - toCents(l.credit), 0);
      cashNetChangeCents += cashNet;
      for (const cl of cashLines) {
        const delta = toCents(cl.debit) - toCents(cl.credit);
        const row = cashAccountMove.get(cl.accountId) || {
          accountId: cl.accountId,
          code: cl.account.code,
          name: cl.account.name,
          cents: 0,
        };
        row.cents += delta;
        cashAccountMove.set(cl.accountId, row);
      }

      // تحويل بين خزائن/بنوك فقط — لا يظهر في الأنشطة
      if (!nonCash.length) continue;

      // استبعاد إقفال السنة من حقوق الملكية في التمويل النقدي
      const usable = nonCash.filter((l) => {
        if (!(l.account.code.startsWith('31') || l.account.code.startsWith('32'))) return true;
        return !Boolean(l.entry.sourceId?.startsWith('YEARCLOSE-'));
      });
      if (!usable.length) continue;

      const weights = usable.map((l) => Math.abs(toCents(l.debit) - toCents(l.credit)));
      const totalW = weights.reduce((s, w) => s + w, 0);
      if (totalW === 0) continue;

      usable.forEach((l, i) => {
        const share = Math.round((cashNet * weights[i]) / totalW);
        const cls = this.classifyCashCounterpart(l.account);
        addBucket(cls.section, cls.key, cls.label, share);
      });
    }

    // —— تغيّرات رأس المال العامل + إهلاك (للطريقة غير المباشرة)
    let depreciationAddBack = 0;
    let arChange = 0;
    let apChange = 0;
    let inventoryChange = 0;
    let accrualsChange = 0; // زيادة المستحقات → + نقد تشغيلي

    for (const line of periodLines) {
      const netDebit = toCents(line.debit) - toCents(line.credit);
      const code = line.account.code;
      if (code === '5300') depreciationAddBack += toCents(line.debit);
      if (code.startsWith('12') || line.account.subledger === AccountSubledger.AR) arChange += netDebit;
      if (code.startsWith('21') || line.account.subledger === AccountSubledger.AP) {
        apChange += -netDebit; // زيادة دائنين (دائن) موجبة
      }
      if (code.startsWith('13')) inventoryChange += netDebit;
      if (code === '2300' || code === '2310') accrualsChange += -netDebit;
    }

    const sumSection = (section: CfLine['section']) =>
      roundMoney(
        [...bucket.values()].filter((r) => r.section === section).reduce((s, r) => s + r.amount, 0),
      );

    const investingCash = sumSection('investing');
    const financingCash = sumSection('financing');

    const netIncomeCents = toCents(income.netIncome);
    const indirectOperatingCents =
      netIncomeCents + depreciationAddBack - arChange - inventoryChange + apChange + accrualsChange;

    const directOperating = sumSection('operating');
    const operatingCash =
      method === 'direct' ? directOperating : fromCents(indirectOperatingCents);

    const openingCash = fromCents(
      openingCashLines.reduce((s, l) => s + toCents(l.debit) - toCents(l.credit), 0),
    );
    const netCashChange = fromCents(cashNetChangeCents);
    const closingCash = roundMoney(openingCash + netCashChange);

    const operatingLines: CfLine[] =
      method === 'direct'
        ? [...bucket.values()]
            .filter((r) => r.section === 'operating' && toCents(r.amount) !== 0)
            .sort((a, b) => a.label.localeCompare(b.label, 'ar'))
        : [
            { section: 'operating' as const, key: 'net_income', label: 'صافي الربح / الخسارة', amount: income.netIncome },
            {
              section: 'operating' as const,
              key: 'depreciation',
              label: 'إضافة الإهلاك (غير نقدي)',
              amount: fromCents(depreciationAddBack),
            },
            {
              section: 'operating' as const,
              key: 'ar',
              label: 'نقص (زيادة) العملاء',
              amount: fromCents(-arChange),
            },
            {
              section: 'operating' as const,
              key: 'inventory',
              label: 'نقص (زيادة) المخزون',
              amount: fromCents(-inventoryChange),
            },
            {
              section: 'operating' as const,
              key: 'ap',
              label: 'زيادة (نقص) الموردين',
              amount: fromCents(apChange),
            },
            {
              section: 'operating' as const,
              key: 'accruals',
              label: 'زيادة (نقص) المستحقات',
              amount: fromCents(accrualsChange),
            },
          ].filter((r) => toCents(r.amount) !== 0 || r.key === 'net_income');

    const investingLines = [...bucket.values()]
      .filter((r) => r.section === 'investing' && toCents(r.amount) !== 0)
      .sort((a, b) => a.label.localeCompare(b.label, 'ar'));
    const financingLines = [...bucket.values()]
      .filter((r) => r.section === 'financing' && toCents(r.amount) !== 0)
      .sort((a, b) => a.label.localeCompare(b.label, 'ar'));

    const activitiesTotal = roundMoney(operatingCash + investingCash + financingCash);

    return {
      title: 'قائمة التدفقات النقدية',
      from: from || null,
      to: to || null,
      method,
      methodLabel: method === 'direct' ? 'الطريقة المباشرة' : 'الطريقة غير المباشرة',
      sections: {
        operating: { label: 'أنشطة التشغيل', total: operatingCash, lines: operatingLines },
        investing: { label: 'أنشطة الاستثمار', total: investingCash, lines: investingLines },
        financing: { label: 'أنشطة التمويل', total: financingCash, lines: financingLines },
      },
      cash: {
        opening: openingCash,
        closing: closingCash,
        netChange: netCashChange,
        accounts: [...cashAccountMove.values()]
          .filter((a) => a.cents !== 0)
          .map((a) => ({
            accountId: a.accountId,
            code: a.code,
            name: a.name,
            amount: fromCents(a.cents),
          }))
          .sort((a, b) => a.code.localeCompare(b.code)),
      },
      totals: {
        operating: operatingCash,
        investing: investingCash,
        financing: financingCash,
        activities: activitiesTotal,
        netCashChange,
        reconciled: toCents(activitiesTotal) === toCents(netCashChange),
      },
      // توافق خلفي
      netIncome: income.netIncome,
      depreciationAddBack: fromCents(depreciationAddBack),
      workingCapital: {
        arIncrease: fromCents(arChange),
        apIncrease: fromCents(apChange),
        inventoryIncrease: fromCents(inventoryChange),
        accrualsIncrease: fromCents(accrualsChange),
      },
      operatingCash,
      investingCash,
      financingCash,
      netCashChange,
      impliedCheck: activitiesTotal,
      note:
        method === 'direct'
          ? 'الطريقة المباشرة: حركة الخزائن والبنوك مصنّفة حسب الطرف المقابل في القيد (تحويلات بين الخزائن مستبعدة).'
          : 'الطريقة غير المباشرة: من صافي الربح مع إضافة البنود غير النقدية وتعديل رأس المال العامل؛ الاستثمار والتمويل من الحركات النقدية.',
    };
  }

  async taxReport(from?: string, to?: string) {
    const gte = this.parseBound(from);
    const lte = this.parseBound(to, true);
    const invoiceDate =
      gte || lte
        ? { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) }
        : undefined;

    const [sales, purchases] = await Promise.all([
      this.prisma.salesInvoice.findMany({
        where: {
          status: { notIn: ['DRAFT', 'CANCELLED'] },
          ...(invoiceDate ? { invoiceDate } : {}),
        },
        select: { id: true, number: true, invoiceDate: true, tax: true, total: true },
      }),
      this.prisma.purchaseInvoice.findMany({
        where: {
          status: { notIn: ['DRAFT', 'CANCELLED'] },
          ...(invoiceDate ? { invoiceDate } : {}),
        },
        select: { id: true, number: true, invoiceDate: true, tax: true, total: true },
      }),
    ]);

    const salesTax = roundMoney(sales.reduce((s, r) => s + Number(r.tax || 0), 0));
    const purchaseTax = roundMoney(purchases.reduce((s, r) => s + Number(r.tax || 0), 0));

    const entryDate = this.dateFilter(from, to);
    const taxLines = await this.prisma.journalLine.findMany({
      where: {
        account: { code: { in: ['2200', '1400'] } },
        entry: {
          status: { in: POSTED_STATUSES },
          ...(entryDate ? { entryDate } : {}),
        },
      },
      include: { account: { select: { code: true, name: true } } },
    });

    let glSalesTaxCredit = 0;
    let glPurchaseTaxDebit = 0;
    for (const line of taxLines) {
      if (line.account.code === '2200') {
        glSalesTaxCredit = roundMoney(
          glSalesTaxCredit + Number(line.credit || 0) - Number(line.debit || 0),
        );
      }
      if (line.account.code === '1400') {
        glPurchaseTaxDebit = roundMoney(
          glPurchaseTaxDebit + Number(line.debit || 0) - Number(line.credit || 0),
        );
      }
    }

    const netVatPayable = roundMoney(salesTax - purchaseTax);
    return {
      from: from || null,
      to: to || null,
      invoices: {
        salesTax,
        purchaseTax,
        netVatPayable,
        salesCount: sales.length,
        purchaseCount: purchases.length,
      },
      gl: {
        salesTaxPayable2200: glSalesTaxCredit,
        purchaseTaxReceivable1400: glPurchaseTaxDebit,
        netVatPayable: roundMoney(glSalesTaxCredit - glPurchaseTaxDebit),
      },
    };
  }

  private ageBucket(ageDays: number) {
    if (ageDays <= 30) return '0-30';
    if (ageDays <= 60) return '31-60';
    if (ageDays <= 90) return '61-90';
    return '90+';
  }

  async arAging() {
    const [customers, openInvoices] = await Promise.all([
      this.prisma.customer.findMany({
        where: { balance: { gt: 0 } },
        select: { id: true, code: true, name: true, balance: true },
        orderBy: { balance: 'desc' },
      }),
      this.prisma.salesInvoice.findMany({
        where: { status: { in: ['CONFIRMED', 'PARTIAL'] } },
        select: {
          id: true,
          number: true,
          customerId: true,
          invoiceDate: true,
          total: true,
          paidAmount: true,
          status: true,
        },
        orderBy: { invoiceDate: 'asc' },
      }),
    ]);

    const customerIds = new Set(customers.map((c) => c.id));
    const missingIds = [
      ...new Set(
        openInvoices.map((i) => i.customerId).filter((id) => !customerIds.has(id)),
      ),
    ];
    const extra =
      missingIds.length > 0
        ? await this.prisma.customer.findMany({
            where: { id: { in: missingIds } },
            select: { id: true, code: true, name: true, balance: true },
          })
        : [];

    const now = Date.now();
    const byCustomer = new Map<
      string,
      {
        customerId: string;
        code: string;
        name: string;
        balance: number;
        unpaid: {
          invoiceId: string;
          number: string;
          invoiceDate: Date;
          due: number;
          ageDays: number;
          bucket: string;
        }[];
      }
    >();

    for (const c of [...customers, ...extra]) {
      byCustomer.set(c.id, {
        customerId: c.id,
        code: c.code,
        name: c.name,
        balance: c.balance,
        unpaid: [],
      });
    }

    for (const inv of openInvoices) {
      const due = roundMoney(Number(inv.total) - Number(inv.paidAmount || 0));
      if (toCents(due) <= 0) continue;
      const row = byCustomer.get(inv.customerId);
      if (!row) continue;
      const ageDays = Math.max(
        0,
        Math.floor((now - new Date(inv.invoiceDate).getTime()) / 86_400_000),
      );
      row.unpaid.push({
        invoiceId: inv.id,
        number: inv.number,
        invoiceDate: inv.invoiceDate,
        due,
        ageDays,
        bucket: this.ageBucket(ageDays),
      });
    }

    const rows = [...byCustomer.values()].filter(
      (r) => r.balance > 0 || r.unpaid.length > 0,
    );
    return {
      rows,
      totals: {
        balance: roundMoney(rows.reduce((s, r) => s + r.balance, 0)),
        unpaidDue: roundMoney(
          rows.reduce((s, r) => s + r.unpaid.reduce((a, u) => a + u.due, 0), 0),
        ),
      },
    };
  }

  async apAging() {
    const [suppliers, openInvoices] = await Promise.all([
      this.prisma.supplier.findMany({
        where: { balance: { gt: 0 } },
        select: { id: true, code: true, name: true, balance: true },
        orderBy: { balance: 'desc' },
      }),
      this.prisma.purchaseInvoice.findMany({
        where: { status: { in: ['CONFIRMED', 'PARTIAL'] } },
        select: {
          id: true,
          number: true,
          supplierId: true,
          invoiceDate: true,
          total: true,
          paidAmount: true,
          status: true,
        },
        orderBy: { invoiceDate: 'asc' },
      }),
    ]);

    const supplierIds = new Set(suppliers.map((s) => s.id));
    const missingIds = [
      ...new Set(
        openInvoices.map((i) => i.supplierId).filter((id) => !supplierIds.has(id)),
      ),
    ];
    const extra =
      missingIds.length > 0
        ? await this.prisma.supplier.findMany({
            where: { id: { in: missingIds } },
            select: { id: true, code: true, name: true, balance: true },
          })
        : [];

    const now = Date.now();
    const bySupplier = new Map<
      string,
      {
        supplierId: string;
        code: string;
        name: string;
        balance: number;
        unpaid: {
          invoiceId: string;
          number: string;
          invoiceDate: Date;
          due: number;
          ageDays: number;
          bucket: string;
        }[];
      }
    >();

    for (const s of [...suppliers, ...extra]) {
      bySupplier.set(s.id, {
        supplierId: s.id,
        code: s.code,
        name: s.name,
        balance: s.balance,
        unpaid: [],
      });
    }

    for (const inv of openInvoices) {
      const due = roundMoney(Number(inv.total) - Number(inv.paidAmount || 0));
      if (toCents(due) <= 0) continue;
      const row = bySupplier.get(inv.supplierId);
      if (!row) continue;
      const ageDays = Math.max(
        0,
        Math.floor((now - new Date(inv.invoiceDate).getTime()) / 86_400_000),
      );
      row.unpaid.push({
        invoiceId: inv.id,
        number: inv.number,
        invoiceDate: inv.invoiceDate,
        due,
        ageDays,
        bucket: this.ageBucket(ageDays),
      });
    }

    const rows = [...bySupplier.values()].filter(
      (r) => r.balance > 0 || r.unpaid.length > 0,
    );
    return {
      rows,
      totals: {
        balance: roundMoney(rows.reduce((s, r) => s + r.balance, 0)),
        unpaidDue: roundMoney(
          rows.reduce((s, r) => s + r.unpaid.reduce((a, u) => a + u.due, 0), 0),
        ),
      },
    };
  }

  /**
   * مؤشرات ونسب مالية تلخّص وضع الشركة للفترة / بتاريخ
   */
  async financialRatios(from?: string, to?: string) {
    const toDate = to || new Date().toISOString().slice(0, 10);
    const fromDate =
      from ||
      (() => {
        const d = new Date(toDate);
        return `${d.getFullYear()}-01-01`;
      })();

    const [income, bs, invLines, arLines, cogsLines] = await Promise.all([
      this.incomeStatement(fromDate, toDate),
      this.balanceSheet(toDate),
      this.prisma.journalLine.findMany({
        where: {
          account: { code: { startsWith: '13' }, isPostable: true },
          entry: { status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] }, entryDate: { lte: this.parseBound(toDate, true)! } },
        },
        select: { debit: true, credit: true, entry: { select: { entryDate: true } } },
      }),
      this.prisma.journalLine.findMany({
        where: {
          OR: [{ account: { code: { startsWith: '12' } } }, { account: { subledger: AccountSubledger.AR } }],
          entry: { status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] }, entryDate: { lte: this.parseBound(toDate, true)! } },
        },
        select: { debit: true, credit: true },
      }),
      this.prisma.journalLine.findMany({
        where: {
          account: { code: { in: ['5100'] }, isPostable: true },
          entry: {
            status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] },
            entryDate: {
              gte: this.parseBound(fromDate),
              lte: this.parseBound(toDate, true),
            },
          },
        },
        select: { debit: true, credit: true },
      }),
    ]);

    const ratioOrNull = (n: number, d: number) => (Math.abs(d) < 0.005 ? null : roundMoney(n / d));
    const pctOrNull = (n: number, d: number) => (Math.abs(d) < 0.005 ? null : roundMoney((n / d) * 100));

    const sales = Number(income.sections?.sales ?? income.netSales ?? income.revenue ?? 0);
    const cogs = Number(income.sections?.cogs ?? 0) || roundMoney(
      cogsLines.reduce((s, l) => s + Number(l.debit) - Number(l.credit), 0),
    );
    const grossProfit = Number(income.sections?.grossProfit ?? sales - cogs);
    const netIncome = Number(income.netIncome ?? 0);

    const currentAssets = Number(bs.subtotals?.currentAssets ?? 0);
    const currentLiabilities = Number(bs.subtotals?.currentLiabilities ?? 0);
    const totalAssets = Number(bs.totals?.assets ?? 0);
    const totalLiabilities = Number(bs.totals?.liabilities ?? 0);
    const inventory = roundMoney(
      (bs.groups?.currentAssets || []).filter((a: { code: string }) => a.code.startsWith('13')).reduce(
        (s: number, a: { amount: number }) => s + a.amount,
        0,
      ),
    );
    // متوسط مخزون تقريبي = رصيد ختامي (مبسط) إن لم يتوفر افتتاحي منفصل
    const inventoryClosing = inventory;
    const fromBound = this.parseBound(fromDate);
    let inventoryOpening = 0;
    if (fromBound) {
      for (const l of invLines) {
        if (l.entry.entryDate < fromBound) {
          inventoryOpening = roundMoney(inventoryOpening + Number(l.debit) - Number(l.credit));
        }
      }
    }
    const avgInventory = roundMoney((inventoryOpening + inventoryClosing) / 2) || inventoryClosing;

    const arBalance = roundMoney(
      arLines.reduce((s, l) => s + Number(l.debit) - Number(l.credit), 0),
    );

    const quickAssets = roundMoney(currentAssets - inventory);
    const currentRatio = ratioOrNull(currentAssets, currentLiabilities);
    const quickRatio = ratioOrNull(quickAssets, currentLiabilities);
    const inventoryTurnover = ratioOrNull(cogs, avgInventory);
    const arTurnover = ratioOrNull(sales, arBalance);
    const daysInventory = inventoryTurnover ? roundMoney(365 / inventoryTurnover) : null;
    const daysSalesOutstanding = arTurnover ? roundMoney(365 / arTurnover) : null;

    const indicators = [
      {
        key: 'gross_margin',
        label: 'هامش مجمل الربح',
        value: pctOrNull(grossProfit, sales),
        unit: '%',
        measures: 'نسبة الربح بعد تكلفة المبيعات',
        hint: sales
          ? `كل 100 مبيعات → مجمل ربح ≈ ${pctOrNull(grossProfit, sales) ?? '—'}`
          : 'لا مبيعات في الفترة',
      },
      {
        key: 'net_margin',
        label: 'هامش صافي الربح',
        value: pctOrNull(netIncome, sales),
        unit: '%',
        measures: 'نسبة صافي الربح إلى المبيعات',
        hint:
          sales && pctOrNull(netIncome, sales) != null
            ? `كل 100 مبيعات → صافي ≈ ${pctOrNull(netIncome, sales)}`
            : '—',
      },
      {
        key: 'current_ratio',
        label: 'نسبة التداول',
        value: currentRatio,
        unit: '×',
        measures: 'القدرة على سداد الالتزامات قصيرة الأجل',
        hint: 'أصول متداولة ÷ التزامات متداولة',
      },
      {
        key: 'quick_ratio',
        label: 'نسبة السيولة السريعة',
        value: quickRatio,
        unit: '×',
        measures: 'القدرة على السداد دون الاعتماد على المخزون',
        hint: '(أصول متداولة − مخزون) ÷ التزامات متداولة',
      },
      {
        key: 'inventory_turnover',
        label: 'معدل دوران المخزون',
        value: inventoryTurnover,
        unit: '×',
        measures: 'سرعة حركة المخزون',
        hint: daysInventory != null ? `≈ ${daysInventory} يومًا للمكوث` : 'تكلفة المبيعات ÷ متوسط المخزون',
      },
      {
        key: 'ar_turnover',
        label: 'معدل دوران العملاء',
        value: arTurnover,
        unit: '×',
        measures: 'سرعة تحصيل المديونيات',
        hint: daysSalesOutstanding != null ? `≈ ${daysSalesOutstanding} يوم تحصيل` : 'مبيعات ÷ ذمم مدينة',
      },
      {
        key: 'debt_to_assets',
        label: 'نسبة المديونية',
        value: ratioOrNull(totalLiabilities, totalAssets),
        unit: '×',
        measures: 'حجم الالتزامات مقارنة بالأصول',
        hint: 'التزامات ÷ أصول',
      },
      {
        key: 'equity_ratio',
        label: 'نسبة حقوق الملكية',
        value: bs.analysis?.equityRatio ?? ratioOrNull(Number(bs.totals?.equity || 0), totalAssets),
        unit: '×',
        measures: 'تمويل الملاك من إجمالي الأصول',
        hint: 'حقوق الملكية ÷ الأصول',
      },
    ];

    return {
      title: 'تحليل النسب والمؤشرات المالية',
      from: fromDate,
      to: toDate,
      indicators,
      inputs: {
        sales: roundMoney(sales),
        cogs: roundMoney(cogs),
        grossProfit: roundMoney(grossProfit),
        netIncome: roundMoney(netIncome),
        currentAssets,
        currentLiabilities,
        inventory: inventoryClosing,
        arBalance,
        totalAssets,
        totalLiabilities,
      },
      tip: 'بدل مليون رقم — المؤشرات بتلخّص الصحة المالية. قارن الشهر بالشهر السابق أو بالميزانية.',
    };
  }

  /**
   * تقرير مراكز التكلفة: مصروفات/إيرادات مباشرة + تجميع الأبناء + ميزانية vs فعلي
   */
  async costCenterReport(from?: string, to?: string) {
    const entryDate = this.dateFilter(from, to);
    const [centers, lines, untaggedExpense] = await Promise.all([
      this.prisma.costCenter.findMany({
        where: { isActive: true },
        select: {
          id: true,
          code: true,
          name: true,
          parentId: true,
          budgetAmount: true,
        },
        orderBy: { code: 'asc' },
      }),
      this.prisma.journalLine.findMany({
        where: {
          costCenterId: { not: null },
          account: { type: { in: [AccountType.REVENUE, AccountType.EXPENSE] }, isPostable: true },
          entry: {
            status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] },
            ...(entryDate ? { entryDate } : {}),
          },
        },
        include: {
          account: { select: { id: true, type: true, code: true, name: true } },
          costCenter: { select: { id: true, code: true, name: true, parentId: true, budgetAmount: true } },
        },
      }),
      this.prisma.journalLine.aggregate({
        where: {
          costCenterId: null,
          account: { type: AccountType.EXPENSE, isPostable: true },
          entry: {
            status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] },
            ...(entryDate ? { entryDate } : {}),
          },
        },
        _sum: { debit: true, credit: true },
      }),
    ]);

    type AccDetail = { accountId: string; code: string; name: string; amount: number };
    type Agg = {
      costCenterId: string;
      code: string;
      name: string;
      parentId: string | null;
      budgetAmount: number | null;
      revenue: number;
      expense: number;
      expenseByAccount: Map<string, AccDetail>;
    };

    const map = new Map<string, Agg>();
    for (const c of centers) {
      map.set(c.id, {
        costCenterId: c.id,
        code: c.code,
        name: c.name,
        parentId: c.parentId,
        budgetAmount: c.budgetAmount == null ? null : Number(c.budgetAmount),
        revenue: 0,
        expense: 0,
        expenseByAccount: new Map(),
      });
    }

    for (const line of lines) {
      if (!line.costCenterId) continue;
      let row = map.get(line.costCenterId);
      if (!row && line.costCenter) {
        row = {
          costCenterId: line.costCenter.id,
          code: line.costCenter.code,
          name: line.costCenter.name,
          parentId: line.costCenter.parentId,
          budgetAmount: line.costCenter.budgetAmount == null ? null : Number(line.costCenter.budgetAmount),
          revenue: 0,
          expense: 0,
          expenseByAccount: new Map(),
        };
        map.set(line.costCenterId, row);
      }
      if (!row) continue;

      if (line.account.type === AccountType.REVENUE) {
        row.revenue = roundMoney(row.revenue + Number(line.credit) - Number(line.debit));
      } else {
        const amt = roundMoney(Number(line.debit) - Number(line.credit));
        row.expense = roundMoney(row.expense + amt);
        if (toCents(amt) !== 0) {
          const prev = row.expenseByAccount.get(line.accountId) || {
            accountId: line.account.id,
            code: line.account.code,
            name: line.account.name,
            amount: 0,
          };
          prev.amount = roundMoney(prev.amount + amt);
          row.expenseByAccount.set(line.accountId, prev);
        }
      }
    }

    // أبناء كل مركز (مباشر)
    const childrenOf = new Map<string, string[]>();
    for (const row of map.values()) {
      if (!row.parentId) continue;
      const list = childrenOf.get(row.parentId) || [];
      list.push(row.costCenterId);
      childrenOf.set(row.parentId, list);
    }

    const descendants = (id: string): string[] => {
      const out: string[] = [];
      const stack = [...(childrenOf.get(id) || [])];
      while (stack.length) {
        const cid = stack.pop()!;
        out.push(cid);
        for (const ch of childrenOf.get(cid) || []) stack.push(ch);
      }
      return out;
    };

    const directRows = [...map.values()].map((r) => {
      const expenseAccounts = [...r.expenseByAccount.values()]
        .filter((a) => toCents(a.amount) !== 0)
        .sort((a, b) => b.amount - a.amount);
      const budget = r.budgetAmount;
      const variance = budget == null ? null : roundMoney(budget - r.expense);
      return {
        costCenterId: r.costCenterId,
        code: r.code,
        name: r.name,
        parentId: r.parentId,
        budgetAmount: budget,
        revenue: r.revenue,
        expense: r.expense,
        net: roundMoney(r.revenue - r.expense),
        variance,
        overBudget: budget != null ? r.expense > budget + 0.005 : false,
        expenseAccounts,
        rolledExpense: r.expense,
        rolledRevenue: r.revenue,
        rolledNet: roundMoney(r.revenue - r.expense),
        rolledBudget: budget,
        rolledVariance: variance,
      };
    });

    // تجميع الأبناء في المراكز الرئيسية
    const byId = new Map(directRows.map((r) => [r.costCenterId, r]));
    for (const row of directRows) {
      const desc = descendants(row.costCenterId);
      if (!desc.length) continue;
      let re = row.expense;
      let rr = row.revenue;
      let rb = row.budgetAmount ?? 0;
      let hasBudget = row.budgetAmount != null;
      for (const id of desc) {
        const child = byId.get(id);
        if (!child) continue;
        re = roundMoney(re + child.expense);
        rr = roundMoney(rr + child.revenue);
        if (child.budgetAmount != null) {
          rb = roundMoney(rb + child.budgetAmount);
          hasBudget = true;
        }
      }
      row.rolledExpense = re;
      row.rolledRevenue = rr;
      row.rolledNet = roundMoney(rr - re);
      row.rolledBudget = hasBudget ? rb : null;
      row.rolledVariance = hasBudget ? roundMoney(rb - re) : null;
    }

    const rows = directRows.sort((a, b) => a.code.localeCompare(b.code));
    const ranking = [...rows]
      .filter((r) => toCents(r.expense) !== 0)
      .sort((a, b) => b.expense - a.expense)
      .slice(0, 10)
      .map((r, i) => ({
        rank: i + 1,
        costCenterId: r.costCenterId,
        code: r.code,
        name: r.name,
        expense: r.expense,
        pctOfTotal: null as number | null,
      }));

    const totalExpense = roundMoney(rows.reduce((s, r) => s + r.expense, 0));
    const totalRevenue = roundMoney(rows.reduce((s, r) => s + r.revenue, 0));
    for (const r of ranking) {
      r.pctOfTotal = Math.abs(totalExpense) < 0.005 ? null : roundMoney((r.expense / totalExpense) * 100);
    }

    const unallocatedExpense = roundMoney(
      Number(untaggedExpense._sum.debit || 0) - Number(untaggedExpense._sum.credit || 0),
    );

    return {
      title: 'تقرير مراكز التكلفة',
      from: from || null,
      to: to || null,
      rows,
      ranking,
      totals: {
        revenue: totalRevenue,
        expense: totalExpense,
        net: roundMoney(totalRevenue - totalExpense),
        budget: roundMoney(
          rows.filter((r) => !r.parentId).reduce((s, r) => s + (r.rolledBudget ?? r.budgetAmount ?? 0), 0),
        ),
        unallocatedExpense,
      },
      tip:
        'الحساب = الفلوس اتصرفت على إيه · مركز التكلفة = الفلوس اتصرفت فين. اربط مركز التكلفة على سطر القيد عشان يظهر هنا.',
    };
  }
}
