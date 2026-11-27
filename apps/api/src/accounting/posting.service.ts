import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  AccountingEvent,
  AccountingPartyType,
  AccountingRole,
  AccountResolutionMode,
  InvoiceStatus,
  JournalEntryStatus,
  MappingAmountSource,
  MappingSide,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { fromCents, roundMoney, toCents } from './money';
import { JournalLineInput, JournalService } from './journal.service';
import { MappingService } from './mapping.service';
import { QueueService } from './queue.service';
import { cogsAdjustSourceId, parseCogsAdjustSourceId } from './cogs-source';
import { allocateDocumentSourceId, findActiveDocumentEntry } from './document-gl';

type AmountContext = {
  total?: number;
  subtotal?: number;
  discount?: number;
  tax?: number;
  scrap?: number;
  net?: number;
  tenderAmount?: number;
  cogsSum?: number;
  cogsDelta?: number;
  /** قيمة تسوية/تحويل مخزون — قد تكون سالبة (عجز) */
  stockValue?: number;
  salaryAmount?: number;
  commissionAmount?: number;
  contextAmount?: number;
};

type ResolveCtx = {
  cashAccountId?: string | null;
  /** للتحويلات: الخزنة/الحساب الدائن (المرسل) بينما cashAccountId = المستلم */
  counterCashAccountId?: string | null;
  methodId?: string | null;
  customerId?: string | null;
  supplierId?: string | null;
  /** حساب مقابل اختياري لحركة نقدية يدوية (يستبدل FIXED لدور OTHER) */
  counterpartAccountId?: string | null;
  amounts: AmountContext;
};

@Injectable()
export class PostingService {
  constructor(
    private prisma: PrismaService,
    private journal: JournalService,
    private mapping: MappingService,
    private queue: QueueService,
  ) {}

  private documentNet(subtotal: number, discount: number) {
    return roundMoney(Math.max(0, Number(subtotal || 0) - Number(discount || 0)));
  }

  /**
   * يطوي السداد/التحصيل النقدي داخل قيد التأكيد عشان الفاتورة المدفوعة
   * متظهرش كحركتين بنفس المبلغ (تأكيد + سداد).
   * يرجع أرقام السندات المضمّنة للكشف لاحقاً.
   */
  private async foldCashTendersIntoConfirm(opts: {
    lines: JournalLineInput[];
    mode: 'PURCHASE' | 'SALE';
    clearAccountCode: string;
    tenders: { id: string; number: string; amount: number; cashAccountId: string | null }[];
    supplierId?: string | null;
    customerId?: string | null;
  }): Promise<string[]> {
    const cashTenders = opts.tenders.filter(
      (t) => t.cashAccountId && toCents(roundMoney(t.amount)) > 0,
    );
    if (!cashTenders.length) return [];

    const clearAccount = await this.prisma.account.findUnique({
      where: { code: opts.clearAccountCode },
    });
    if (!clearAccount) return [];

    let capacity = 0;
    for (const line of opts.lines) {
      if (line.accountId !== clearAccount.id) continue;
      capacity += opts.mode === 'PURCHASE' ? toCents(line.credit || 0) : toCents(line.debit || 0);
    }
    if (capacity <= 0) return [];

    const foldedIds: string[] = [];
    let order = opts.lines.reduce((m, l) => Math.max(m, l.lineOrder || 0), 0) + 1;
    const { ensureCashAccountGlLink } = await import('./cash-gl-link');

    for (const tender of cashTenders) {
      if (capacity <= 0) break;
      const want = toCents(roundMoney(tender.amount));
      const takeCents = Math.min(want, capacity);
      if (takeCents <= 0) continue;
      const take = fromCents(takeCents);

      // خفّض الذمم بمقدار النقد المطوي
      let left = takeCents;
      for (const line of opts.lines) {
        if (line.accountId !== clearAccount.id || left <= 0) continue;
        if (opts.mode === 'PURCHASE') {
          const have = toCents(line.credit || 0);
          if (have <= 0) continue;
          const cut = Math.min(have, left);
          line.credit = fromCents(have - cut);
          left -= cut;
        } else {
          const have = toCents(line.debit || 0);
          if (have <= 0) continue;
          const cut = Math.min(have, left);
          line.debit = fromCents(have - cut);
          left -= cut;
        }
      }
      capacity -= takeCents;

      const cash = await this.prisma.cashAccount.findUnique({ where: { id: tender.cashAccountId! } });
      if (!cash) continue;
      const gl = await ensureCashAccountGlLink(this.prisma, cash, { openingBalance: 0 });
      const label = opts.mode === 'PURCHASE' ? `سداد ${tender.number}` : `تحصيل ${tender.number}`;
      opts.lines.push({
        accountId: gl.id,
        debit: opts.mode === 'SALE' ? take : 0,
        credit: opts.mode === 'PURCHASE' ? take : 0,
        partyType:
          opts.mode === 'PURCHASE' ? AccountingPartyType.SUPPLIER : AccountingPartyType.CUSTOMER,
        customerId: opts.mode === 'SALE' ? opts.customerId || null : null,
        supplierId: opts.mode === 'PURCHASE' ? opts.supplierId || null : null,
        description: label,
        lineOrder: order++,
      });
      // طي كامل للسند فقط — الجزئي نادر وبيتسجل لاحقاً كسداد منفصل
      if (takeCents >= want) foldedIds.push(tender.id);
    }

    // شيل سطور الذمم اللي صفّرت
    const kept = opts.lines.filter(
      (l) => toCents(l.debit || 0) > 0 || toCents(l.credit || 0) > 0,
    );
    opts.lines.length = 0;
    opts.lines.push(...kept);
    return foldedIds;
  }

  private isTenderFoldedIntoEntry(
    entry: { lines?: { description?: string | null }[] } | null | undefined,
    kind: 'سداد' | 'تحصيل',
    number: string,
  ) {
    if (!entry?.lines?.length) return false;
    const needle = `${kind} ${number}`;
    return entry.lines.some((l) => (l.description || '').includes(needle));
  }

  private amountFromSource(source: MappingAmountSource, amounts: AmountContext, param?: number | null) {
    switch (source) {
      case MappingAmountSource.DOCUMENT_TOTAL:
        return roundMoney(amounts.total || 0);
      case MappingAmountSource.DOCUMENT_SUBTOTAL:
        return roundMoney(amounts.subtotal || 0);
      case MappingAmountSource.DOCUMENT_DISCOUNT:
        return roundMoney(amounts.discount || 0);
      case MappingAmountSource.DOCUMENT_NET:
        return roundMoney(
          amounts.net != null
            ? amounts.net
            : this.documentNet(amounts.subtotal || 0, amounts.discount || 0),
        );
      case MappingAmountSource.DOCUMENT_TAX:
        return roundMoney(amounts.tax || 0);
      case MappingAmountSource.DOCUMENT_SCRAP:
      case MappingAmountSource.SCRAP_AMOUNT:
        return roundMoney(amounts.scrap || 0);
      case MappingAmountSource.LINE_COGS_SUM:
        return roundMoney(amounts.cogsSum || 0);
      case MappingAmountSource.COGS_DELTA:
        return roundMoney(amounts.cogsDelta || 0);
      case MappingAmountSource.TENDER_AMOUNT:
        return roundMoney(amounts.tenderAmount || 0);
      case MappingAmountSource.SALARY_AMOUNT:
        return roundMoney(amounts.salaryAmount || 0);
      case MappingAmountSource.COMMISSION_AMOUNT:
        return roundMoney(amounts.commissionAmount || 0);
      case MappingAmountSource.CONTEXT:
        return roundMoney(param ?? amounts.contextAmount ?? 0);
      case MappingAmountSource.STOCK_VALUE:
        return roundMoney(param ?? amounts.stockValue ?? amounts.contextAmount ?? 0);
      case MappingAmountSource.OPENING_ROW:
      case MappingAmountSource.FIXED_ASSET_VALUE:
        return roundMoney(param ?? amounts.contextAmount ?? 0);
      default:
        return 0;
    }
  }

  private async resolveAccountId(
    line: {
      resolutionMode: AccountResolutionMode;
      accountId: string | null;
      isRequired: boolean;
      role: AccountingRole;
      side: MappingSide;
    },
    ctx: ResolveCtx,
  ) {
    // حركة يدوية: المستخدم يختار حساب المقابل بدل الافتراضي من الربط
    if (
      ctx.counterpartAccountId
      && line.role === AccountingRole.OTHER
      && line.resolutionMode === AccountResolutionMode.FIXED
    ) {
      return ctx.counterpartAccountId;
    }

    if (line.resolutionMode === AccountResolutionMode.FIXED) {
      if (line.accountId) {
        const existing = await this.prisma.account.findUnique({
          where: { id: line.accountId },
          select: { id: true },
        });
        if (existing) return existing.id;
      }
      // الحساب اتمسح من الدليل أو الربط ناقص — أنشئ حساب seed المطلوب للدور فقط
      const { defaultAccountCodeForRole, ensureSeedAccount } = await import('./mapping.service');
      const code = defaultAccountCodeForRole(line.role);
      if (code) {
        const ensured = await ensureSeedAccount(this.prisma, code);
        return ensured.id;
      }
      if (line.isRequired) throw new BadRequestException(`الربط المحاسبي لـ ${line.role} ناقص حساب`);
      return null;
    }

    let cashAccountId = ctx.cashAccountId || null;
    // تحويل خزائن: المدين → المستلم · الدائن → المرسل
    if (ctx.counterCashAccountId && line.resolutionMode === AccountResolutionMode.CASH_ACCOUNT) {
      cashAccountId = line.side === MappingSide.DEBIT
        ? (ctx.cashAccountId || null)
        : (ctx.counterCashAccountId || null);
    }
    if (line.resolutionMode === AccountResolutionMode.PAY_METHOD) {
      if (!ctx.methodId) {
        if (line.isRequired) throw new BadRequestException('طريقة الدفع ناقصة لحل الحساب');
        return null;
      }
      const method = await this.prisma.payMethod.findUnique({
        where: { id: ctx.methodId },
        select: { cashAccountId: true },
      });
      cashAccountId = method?.cashAccountId || null;
    }

    if (!cashAccountId) {
      if (line.accountId) return line.accountId;
      if (line.isRequired) throw new BadRequestException('تعذر ربط حساب الخزنة بالدليل المحاسبي');
      return null;
    }

    let gl = await this.prisma.account.findFirst({
      where: { cashAccountId, isActive: true, isPostable: true },
    });
    if (!gl) {
      // اربط الخزنة بالدليل تلقائيًا قبل الترحيل عشان كل حركة تسمع في القيود
      const cash = await this.prisma.cashAccount.findUnique({ where: { id: cashAccountId } });
      if (cash) {
        try {
          const { ensureCashAccountGlLink } = await import('./cash-gl-link');
          const linked = await ensureCashAccountGlLink(this.prisma, cash, { openingBalance: 0 });
          gl = linked;
        } catch {
          /* fall through */
        }
      }
    }
    if (gl) return gl.id;
    if (line.isRequired) {
      throw new BadRequestException('حساب الخزنة مش مربوط بدليل الحسابات — اعمل تهيئة الدليل أو اربط الخزنة من الحسابات');
    }
    return null;
  }

  private partyForRole(role: AccountingRole, ctx: ResolveCtx) {
    if (
      role === AccountingRole.ACCOUNTS_RECEIVABLE
      || role === AccountingRole.SALES_RETURN_CLEARING
    ) {
      return {
        partyType: ctx.customerId ? AccountingPartyType.CUSTOMER : AccountingPartyType.NONE,
        customerId: ctx.customerId || null,
        supplierId: null as string | null,
      };
    }
    if (
      role === AccountingRole.ACCOUNTS_PAYABLE
      || role === AccountingRole.PURCHASE_RETURN_CLEARING
    ) {
      return {
        partyType: ctx.supplierId ? AccountingPartyType.SUPPLIER : AccountingPartyType.NONE,
        customerId: null as string | null,
        supplierId: ctx.supplierId || null,
      };
    }
    return {
      partyType: AccountingPartyType.NONE,
      customerId: null as string | null,
      supplierId: null as string | null,
    };
  }

  private async buildLinesFromMapping(event: AccountingEvent, ctx: ResolveCtx): Promise<JournalLineInput[]> {
    const mapping = await this.mapping.getMapping(event);
    if (!mapping.isActive) throw new BadRequestException('الربط المحاسبي غير مفعّل');

    const lines: JournalLineInput[] = [];
    let order = 0;
    for (const mapLine of mapping.lines) {
      let amount = this.amountFromSource(mapLine.amountSource, ctx.amounts, mapLine.amountParam);
      // COGS_DELTA / STOCK_VALUE: signed — negative flips debit/credit
      let side = mapLine.side;
      if (
        (mapLine.amountSource === MappingAmountSource.COGS_DELTA
          || mapLine.amountSource === MappingAmountSource.STOCK_VALUE)
        && amount < 0
      ) {
        amount = Math.abs(amount);
        side = side === MappingSide.DEBIT ? MappingSide.CREDIT : MappingSide.DEBIT;
      }
      amount = roundMoney(Math.abs(amount));
      if (toCents(amount) === 0) {
        if (mapLine.isRequired) continue;
        continue;
      }

      const accountId = await this.resolveAccountId(
        {
          resolutionMode: mapLine.resolutionMode,
          accountId: mapLine.accountId,
          isRequired: mapLine.isRequired,
          role: mapLine.role,
          side: mapLine.side,
        },
        ctx,
      );
      if (!accountId) continue;

      const party = this.partyForRole(mapLine.role, ctx);
      lines.push({
        accountId,
        debit: side === MappingSide.DEBIT ? amount : 0,
        credit: side === MappingSide.CREDIT ? amount : 0,
        partyType: party.partyType,
        customerId: party.customerId,
        supplierId: party.supplierId,
        description: mapLine.notes || mapLine.role,
        lineOrder: order++,
      });
    }

    // Net-method scrap fold: sales scrap increases cash/AR vs net+tax; purchase scrap reduces AP vs net+tax.
    if (lines.length >= 2) {
      const debit = lines.reduce((s, l) => s + toCents(l.debit || 0), 0);
      const credit = lines.reduce((s, l) => s + toCents(l.credit || 0), 0);
      const scrapCents = toCents(ctx.amounts.scrap || 0);
      if (scrapCents > 0 && debit !== credit) {
        const scrap = fromCents(scrapCents);
        if (event === AccountingEvent.SALE_CONFIRM && debit - credit === scrapCents) {
          const revenue = lines.find((l) => toCents(l.credit || 0) > 0);
          if (revenue) revenue.credit = roundMoney((revenue.credit || 0) + scrap);
        }
        // Purchase total = net+tax−scrap → mapping AP (total) is short vs Inv+Tax by scrapCents
        // (debit − credit === scrap). Fold scrap out of inventory debit so the JE balances.
        if (event === AccountingEvent.PURCHASE_CONFIRM && debit - credit === scrapCents) {
          const inventory = lines.find((l) => toCents(l.debit || 0) > 0);
          if (inventory) inventory.debit = roundMoney(Math.max(0, (inventory.debit || 0) - scrap));
        }
      }
    }

    return lines;
  }

  private async postIdempotent(input: {
    event: AccountingEvent;
    sourceId: string;
    entryDate: Date | string;
    description: string;
    lines: JournalLineInput[];
    createdById?: string | null;
    queueId?: string;
    workerId?: string;
    claimVersion?: number;
  }) {
    const existing = await this.prisma.journalEntry.findUnique({
      where: {
        sourceType_sourceId: { sourceType: input.event, sourceId: input.sourceId },
      },
      include: { lines: true },
    });
    if (existing?.status === JournalEntryStatus.POSTED) {
      if (input.queueId && input.workerId != null && input.claimVersion != null) {
        try {
          await this.queue.completePosted(input.queueId, input.workerId, input.claimVersion, existing.id);
        } catch {
          /* already completed */
        }
      }
      return existing;
    }
    if (existing) {
      throw new BadRequestException(
        `مصدر القيد ${input.sourceId} بحالة ${existing.status} — يلزم إصدار مصدر جديد بعد العكس`,
      );
    }

    if (input.lines.length < 2) {
      throw new BadRequestException('تعذر بناء قيد متوازن من الربط المحاسبي');
    }

    const entry = await this.journal.createPostedDirect({
      entryDate: input.entryDate,
      description: input.description,
      lines: input.lines,
      createdById: input.createdById,
      sourceType: input.event,
      sourceId: input.sourceId,
    });

    if (input.queueId && input.workerId != null && input.claimVersion != null) {
      await this.queue.completePosted(input.queueId, input.workerId, input.claimVersion, entry.id);
    }
    return entry;
  }

  async postSaleConfirm(invoiceId: string, opts?: { queueId?: string; workerId?: string; claimVersion?: number }) {
    const invoice = await this.prisma.salesInvoice.findUnique({
      where: { id: invoiceId },
      include: { lines: true },
    });
    if (!invoice) throw new NotFoundException('فاتورة البيع غير موجودة');
    if (
      invoice.status === InvoiceStatus.DRAFT
      || invoice.status === InvoiceStatus.CANCELLED
    ) {
      throw new BadRequestException('ترحيل فواتير البيع المؤكدة فقط');
    }
    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.SALE_CONFIRM,
      invoiceId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }
    const cogsSum = roundMoney(
      invoice.lines.reduce((sum, line) => sum + Number(line.unitCost || 0) * Number(line.quantity || 0), 0),
    );
    const lines = await this.buildLinesFromMapping(AccountingEvent.SALE_CONFIRM, {
      customerId: invoice.customerId,
      amounts: {
        total: invoice.total,
        subtotal: invoice.subtotal,
        discount: invoice.discount,
        tax: invoice.tax,
        scrap: invoice.scrapAmount,
        net: this.documentNet(invoice.subtotal, invoice.discount),
        cogsSum,
      },
    });
    // طي التحصيل النقدي وقت التأكيد — فاتورة نقدية = قيد واحد مش اتنين
    const receipts = await this.prisma.receipt.findMany({
      where: { salesInvoiceId: invoiceId },
      select: { id: true, number: true, amount: true, cashAccountId: true },
    });
    const folded = await this.foldCashTendersIntoConfirm({
      lines,
      mode: 'SALE',
      clearAccountCode: '1200',
      tenders: receipts,
      customerId: invoice.customerId,
    });
    const fullyCash = folded.length > 0 && folded.length === receipts.filter((r) => r.cashAccountId).length
      && roundMoney(invoice.paidAmount || 0) >= roundMoney(invoice.total || 0) - 0.009;
    return this.postIdempotent({
      event: AccountingEvent.SALE_CONFIRM,
      sourceId,
      entryDate: invoice.invoiceDate,
      description: fullyCash ? `بيع نقدي ${invoice.number}` : `تأكيد بيع ${invoice.number}`,
      lines,
      createdById: invoice.createdById,
      ...opts,
    });
  }

  async postSaleReceipt(receiptId: string, opts?: { queueId?: string; workerId?: string; claimVersion?: number }) {
    const receipt = await this.prisma.receipt.findUnique({ where: { id: receiptId } });
    if (!receipt) throw new NotFoundException('سند القبض غير موجود');
    // لو التحصيل اتطوي داخل قيد تأكيد البيع — متكررش المبلغ
    if (receipt.salesInvoiceId && receipt.cashAccountId) {
      const confirm = await findActiveDocumentEntry(
        this.prisma,
        AccountingEvent.SALE_CONFIRM,
        receipt.salesInvoiceId,
      );
      if (this.isTenderFoldedIntoEntry(confirm, 'تحصيل', receipt.number)) {
        if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
          try {
            await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, confirm!.id);
          } catch {
            /* already completed */
          }
        }
        return confirm!;
      }
    }
    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.SALE_RECEIPT,
      receiptId,
    );
    if (active) {
      // إن تغيّر المبلغ بعد ترحيل سابق لنفس الإيصال: يلزم عكس ثم إصدار جديد من المستدعي
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }
    const lines = await this.buildLinesFromMapping(AccountingEvent.SALE_RECEIPT, {
      customerId: receipt.customerId,
      cashAccountId: receipt.cashAccountId,
      amounts: {
        total: receipt.amount,
        tenderAmount: receipt.amount,
      },
    });
    return this.postIdempotent({
      event: AccountingEvent.SALE_RECEIPT,
      sourceId,
      entryDate: receipt.receivedAt,
      description: `تحصيل ${receipt.number}`,
      lines,
      ...opts,
    });
  }

  async postPurchaseConfirm(invoiceId: string, opts?: { queueId?: string; workerId?: string; claimVersion?: number }) {
    const invoice = await this.prisma.purchaseInvoice.findUnique({ where: { id: invoiceId } });
    if (!invoice) throw new NotFoundException('فاتورة الشراء غير موجودة');
    if (
      invoice.status === InvoiceStatus.DRAFT
      || invoice.status === InvoiceStatus.CANCELLED
    ) {
      throw new BadRequestException('ترحيل فواتير الشراء المؤكدة فقط');
    }
    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.PURCHASE_CONFIRM,
      invoiceId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }
    const lines = await this.buildLinesFromMapping(AccountingEvent.PURCHASE_CONFIRM, {
      supplierId: invoice.supplierId,
      amounts: {
        total: invoice.total,
        subtotal: invoice.subtotal,
        discount: invoice.discount,
        tax: invoice.tax,
        scrap: invoice.scrapAmount,
        net: this.documentNet(invoice.subtotal, invoice.discount),
      },
    });
    // طي السداد النقدي وقت التأكيد — فاتورة مدفوعة = قيد واحد (مخزون من الخزنة)
    const payments = await this.prisma.payment.findMany({
      where: { purchaseInvoiceId: invoiceId },
      select: { id: true, number: true, amount: true, cashAccountId: true },
    });
    const folded = await this.foldCashTendersIntoConfirm({
      lines,
      mode: 'PURCHASE',
      clearAccountCode: '2100',
      tenders: payments,
      supplierId: invoice.supplierId,
    });
    const fullyCash = folded.length > 0 && folded.length === payments.filter((p) => p.cashAccountId).length
      && roundMoney(invoice.paidAmount || 0) >= roundMoney(invoice.total || 0) - 0.009;
    return this.postIdempotent({
      event: AccountingEvent.PURCHASE_CONFIRM,
      sourceId,
      entryDate: invoice.invoiceDate,
      description: fullyCash ? `شراء نقدي ${invoice.number}` : `تأكيد شراء ${invoice.number}`,
      lines,
      createdById: invoice.createdById,
      ...opts,
    });
  }

  async postPurchasePayment(paymentId: string, opts?: { queueId?: string; workerId?: string; claimVersion?: number }) {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment) throw new NotFoundException('سند السداد غير موجود');
    // لو السداد اتطوي داخل قيد تأكيد الشراء — متكررش المبلغ
    if (payment.purchaseInvoiceId && payment.cashAccountId) {
      const confirm = await findActiveDocumentEntry(
        this.prisma,
        AccountingEvent.PURCHASE_CONFIRM,
        payment.purchaseInvoiceId,
      );
      if (this.isTenderFoldedIntoEntry(confirm, 'سداد', payment.number)) {
        if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
          try {
            await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, confirm!.id);
          } catch {
            /* already completed */
          }
        }
        return confirm!;
      }
    }
    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.PURCHASE_PAYMENT,
      paymentId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }
    const lines = await this.buildLinesFromMapping(AccountingEvent.PURCHASE_PAYMENT, {
      supplierId: payment.supplierId,
      cashAccountId: payment.cashAccountId,
      amounts: {
        total: payment.amount,
        tenderAmount: payment.amount,
      },
    });
    return this.postIdempotent({
      event: AccountingEvent.PURCHASE_PAYMENT,
      sourceId,
      entryDate: payment.paidAt,
      description: `سداد ${payment.number}`,
      lines,
      ...opts,
    });
  }

  /** عكس القيد النشط لمستند (لا يحذف التاريخ). */
  async reverseActiveDocument(
    event: AccountingEvent,
    documentId: string,
    reason?: string,
  ) {
    const active = await findActiveDocumentEntry(this.prisma, event, documentId);
    if (!active) return null;
    return this.journal.reverse(active.id, { reason: reason || `عكس ${event}` });
  }

  async reverseSaleInvoiceGl(
    invoiceId: string,
    opts?: { receiptIds?: string[]; reason?: string },
  ) {
    const reason = opts?.reason || 'تعديل/إلغاء فاتورة بيع';
    await this.reverseActiveDocument(AccountingEvent.SALE_CONFIRM, invoiceId, reason);
    const cogs = await this.prisma.journalEntry.findMany({
      where: {
        sourceType: AccountingEvent.SALE_COGS_ADJUST,
        status: JournalEntryStatus.POSTED,
        reversesEntryId: null,
        sourceId: { startsWith: `${invoiceId}#` },
      },
      select: { id: true },
    });
    for (const row of cogs) {
      await this.journal.reverse(row.id, { reason });
    }
    const receiptIds = opts?.receiptIds;
    if (receiptIds) {
      for (const id of receiptIds) {
        await this.reverseActiveDocument(AccountingEvent.SALE_RECEIPT, id, reason);
      }
    }
  }

  async reversePurchaseInvoiceGl(
    invoiceId: string,
    opts?: { paymentIds?: string[]; reason?: string },
  ) {
    const reason = opts?.reason || 'تعديل/إلغاء فاتورة شراء';
    await this.reverseActiveDocument(AccountingEvent.PURCHASE_CONFIRM, invoiceId, reason);
    const paymentIds = opts?.paymentIds;
    if (paymentIds) {
      for (const id of paymentIds) {
        await this.reverseActiveDocument(AccountingEvent.PURCHASE_PAYMENT, id, reason);
      }
    }
  }

  /** بعد تغيّر مبلغ إيصال موجود: عكس القيد النشط ليفتح إصداراً جديداً عند الترحيل. */
  async invalidateReceiptGl(receiptId: string, reason?: string) {
    return this.reverseActiveDocument(
      AccountingEvent.SALE_RECEIPT,
      receiptId,
      reason || 'تحديث تحصيل',
    );
  }

  async invalidatePaymentGl(paymentId: string, reason?: string) {
    return this.reverseActiveDocument(
      AccountingEvent.PURCHASE_PAYMENT,
      paymentId,
      reason || 'تحديث سداد',
    );
  }

  async postCashTxn(
    txnId: string,
    opts?: {
      queueId?: string;
      workerId?: string;
      claimVersion?: number;
      counterpartAccountId?: string | null;
    },
  ) {
    const txn = await this.prisma.cashTransaction.findUnique({ where: { id: txnId } });
    if (!txn) throw new NotFoundException('الحركة النقدية غير موجودة');
    const event =
      txn.direction === 'IN' ? AccountingEvent.CASH_TXN_IN : AccountingEvent.CASH_TXN_OUT;
    const { sourceId, active } = await allocateDocumentSourceId(this.prisma, event, txnId);
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }
    const lines = await this.buildLinesFromMapping(event, {
      cashAccountId: txn.accountId,
      counterpartAccountId: opts?.counterpartAccountId,
      amounts: { tenderAmount: txn.amount, total: txn.amount },
    });
    return this.postIdempotent({
      event,
      sourceId,
      entryDate: txn.createdAt,
      description: txn.description || `حركة نقدية ${txn.direction}`,
      lines,
      createdById: txn.createdById,
      ...opts,
    });
  }

  /** تحويل بين خزنتين — sourceId = مفتاح التحويل المشترك (مرجع الحركتين). */
  async postCashTransfer(
    transferKey: string,
    opts?: {
      queueId?: string;
      workerId?: string;
      claimVersion?: number;
      fromAccountId?: string;
      toAccountId?: string;
      amount?: number;
      entryDate?: Date;
      description?: string;
    },
  ) {
    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.CASH_TRANSFER,
      transferKey,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }

    let fromAccountId = opts?.fromAccountId;
    let toAccountId = opts?.toAccountId;
    let amount = opts?.amount;
    let entryDate = opts?.entryDate;
    let description = opts?.description;

    if (!fromAccountId || !toAccountId || amount == null) {
      const rows = await this.prisma.cashTransaction.findMany({
        where: { reference: transferKey },
        orderBy: { createdAt: 'asc' },
      });
      const out = rows.find((r) => r.direction === 'OUT');
      const inn = rows.find((r) => r.direction === 'IN');
      if (!out || !inn) throw new NotFoundException('تحويل الخزائن غير موجود أو ناقص');
      fromAccountId = out.accountId;
      toAccountId = inn.accountId;
      amount = out.amount;
      entryDate = out.createdAt;
      description = out.description;
    }

    if (fromAccountId === toAccountId) {
      throw new BadRequestException('لا يمكن التحويل لنفس الخزنة');
    }
    if (!(amount! > 0)) throw new BadRequestException('مبلغ التحويل غير صالح');

    const lines = await this.buildLinesFromMapping(AccountingEvent.CASH_TRANSFER, {
      cashAccountId: toAccountId,
      counterCashAccountId: fromAccountId,
      amounts: { tenderAmount: amount!, total: amount! },
    });
    if (lines.length < 2) {
      throw new BadRequestException('تعذر بناء قيد التحويل — اربط الخزنتين بدليل الحسابات');
    }
    return this.postIdempotent({
      event: AccountingEvent.CASH_TRANSFER,
      sourceId,
      entryDate: entryDate || new Date(),
      description: description || `تحويل خزائن ${transferKey}`,
      lines,
      ...opts,
    });
  }

  async postCheckReceiveIn(checkId: string, opts?: { queueId?: string; workerId?: string; claimVersion?: number }) {
    const check = await this.prisma.bankCheck.findUnique({ where: { id: checkId } });
    if (!check) throw new NotFoundException('الشيك غير موجود');
    if (check.direction !== 'IN') throw new BadRequestException('استلام الشيكات الواردة فقط');
    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.CHECK_RECEIVE_IN,
      checkId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }
    const lines = await this.buildLinesFromMapping(AccountingEvent.CHECK_RECEIVE_IN, {
      customerId: check.customerId,
      amounts: { total: check.amount, tenderAmount: check.amount },
    });
    return this.postIdempotent({
      event: AccountingEvent.CHECK_RECEIVE_IN,
      sourceId,
      entryDate: check.issueDate,
      description: `استلام شيك ${check.checkNumber}`,
      lines,
      ...opts,
    });
  }

  async postCheckIssueOut(checkId: string, opts?: { queueId?: string; workerId?: string; claimVersion?: number }) {
    const check = await this.prisma.bankCheck.findUnique({ where: { id: checkId } });
    if (!check) throw new NotFoundException('الشيك غير موجود');
    if (check.direction !== 'OUT') throw new BadRequestException('إصدار الشيكات الصادرة فقط');
    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.CHECK_ISSUE_OUT,
      checkId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }
    const lines = await this.buildLinesFromMapping(AccountingEvent.CHECK_ISSUE_OUT, {
      supplierId: check.supplierId,
      amounts: { total: check.amount, tenderAmount: check.amount },
    });
    return this.postIdempotent({
      event: AccountingEvent.CHECK_ISSUE_OUT,
      sourceId,
      entryDate: check.issueDate,
      description: `إصدار شيك ${check.checkNumber}`,
      lines,
      ...opts,
    });
  }

  async postCheckClear(checkId: string, opts?: { queueId?: string; workerId?: string; claimVersion?: number }) {
    const check = await this.prisma.bankCheck.findUnique({ where: { id: checkId } });
    if (!check) throw new NotFoundException('الشيك غير موجود');
    if (check.status !== 'CLEARED') {
      throw new BadRequestException('تحصيل/صرف الشيك للحالة CLEARED فقط');
    }
    if (!check.accountId) throw new BadRequestException('حساب التحصيل/الصرف ناقص على الشيك');

    const event =
      check.direction === 'IN' ? AccountingEvent.CHECK_CLEAR_IN : AccountingEvent.CHECK_CLEAR_OUT;
    const { sourceId, active } = await allocateDocumentSourceId(this.prisma, event, checkId);
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }

    // شيك مرتبط بتحصيل/سداد: تأكد من قيد الاستلام/الإصدار قبل التحصيل
    if (check.direction === 'IN' && check.receiptId) {
      await this.postCheckReceiveIn(checkId);
    }
    if (check.direction === 'OUT' && check.paymentId) {
      await this.postCheckIssueOut(checkId);
    }

    // شيك يدوي بلا طرف تشغيلي: سجّل كحركة نقدية مقابل OTHER وليس شيكات تحت التحصيل
    if (!check.receiptId && !check.paymentId) {
      const txnEvent =
        check.direction === 'IN' ? AccountingEvent.CASH_TXN_IN : AccountingEvent.CASH_TXN_OUT;
      const lines = await this.buildLinesFromMapping(txnEvent, {
        cashAccountId: check.accountId,
        amounts: { tenderAmount: check.amount, total: check.amount },
      });
      return this.postIdempotent({
        event,
        sourceId,
        entryDate: new Date(),
        description: `تحصيل/صرف شيك يدوي ${check.checkNumber}`,
        lines,
        ...opts,
      });
    }

    const lines = await this.buildLinesFromMapping(event, {
      cashAccountId: check.accountId,
      customerId: check.customerId,
      supplierId: check.supplierId,
      amounts: { tenderAmount: check.amount, total: check.amount },
    });
    return this.postIdempotent({
      event,
      sourceId,
      entryDate: new Date(),
      description: `تحصيل/صرف شيك ${check.checkNumber}`,
      lines,
      ...opts,
    });
  }

  async postCheckBounce(checkId: string, opts?: { queueId?: string; workerId?: string; claimVersion?: number }) {
    const check = await this.prisma.bankCheck.findUnique({ where: { id: checkId } });
    if (!check) throw new NotFoundException('الشيك غير موجود');

    const event =
      check.direction === 'IN' ? AccountingEvent.CHECK_BOUNCE_IN : AccountingEvent.CHECK_BOUNCE_OUT;
    const { sourceId, active } = await allocateDocumentSourceId(this.prisma, event, checkId);
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }

    // إن كان محصّلاً: اعكس قيد التحصيل أولاً ثم قيّد الارتداد من تحت التحصيل
    const clearEvent =
      check.direction === 'IN' ? AccountingEvent.CHECK_CLEAR_IN : AccountingEvent.CHECK_CLEAR_OUT;
    await this.reverseActiveDocument(clearEvent, checkId, `ارتداد شيك ${check.checkNumber}`);

    // شيك يدوي بلا استلام/إصدار محاسبي: لا قيد ارتداد إضافي بعد عكس التحصيل
    if (!check.receiptId && !check.paymentId) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'ارتداد شيك يدوي — عُكس التحصيل فقط');
      }
      return null;
    }

    const lines = await this.buildLinesFromMapping(event, {
      customerId: check.customerId,
      supplierId: check.supplierId,
      amounts: { total: check.amount, tenderAmount: check.amount },
    });
    return this.postIdempotent({
      event,
      sourceId,
      entryDate: new Date(),
      description: `ارتداد شيك ${check.checkNumber}`,
      lines,
      ...opts,
    });
  }

  /** إلغاء شيك معلّق: عكس قيد الاستلام/الإصدار دون حذف التاريخ. */
  async reverseCheckLifecycle(checkId: string, reason?: string) {
    const check = await this.prisma.bankCheck.findUnique({ where: { id: checkId } });
    if (!check) throw new NotFoundException('الشيك غير موجود');
    const why = reason || `إلغاء شيك ${check.checkNumber}`;
    const clearEvent =
      check.direction === 'IN' ? AccountingEvent.CHECK_CLEAR_IN : AccountingEvent.CHECK_CLEAR_OUT;
    const openEvent =
      check.direction === 'IN' ? AccountingEvent.CHECK_RECEIVE_IN : AccountingEvent.CHECK_ISSUE_OUT;
    await this.reverseActiveDocument(clearEvent, checkId, why);
    await this.reverseActiveDocument(openEvent, checkId, why);
    if (check.receiptId) {
      await this.reverseActiveDocument(AccountingEvent.SALE_RECEIPT, check.receiptId, why);
    }
    if (check.paymentId) {
      await this.reverseActiveDocument(AccountingEvent.PURCHASE_PAYMENT, check.paymentId, why);
    }
  }

  async postExpense(expenseId: string, opts?: { queueId?: string; workerId?: string; claimVersion?: number }) {
    const expense = await this.prisma.expense.findUnique({
      where: { id: expenseId },
      include: { category: true },
    });
    if (!expense) throw new NotFoundException('المصروف غير موجود');
    const lines = await this.buildLinesFromMapping(AccountingEvent.EXPENSE_CREATE, {
      cashAccountId: expense.accountId,
      amounts: {
        total: expense.amount,
        tenderAmount: expense.amount,
      },
    });
    return this.postIdempotent({
      event: AccountingEvent.EXPENSE_CREATE,
      sourceId: expenseId,
      entryDate: expense.expenseDate,
      description: `مصروف ${expense.category.name}`,
      lines,
      ...opts,
    });
  }

  async enqueueCogsAdjust(invoiceId: string) {
    const invoice = await this.prisma.salesInvoice.findUnique({
      where: { id: invoiceId },
      include: { lines: true },
    });
    if (!invoice) throw new NotFoundException('فاتورة البيع غير موجودة');
    const targetCents = toCents(
      invoice.lines.reduce((sum, line) => sum + Number(line.unitCost || 0) * Number(line.quantity || 0), 0),
    );

    // baseline = صافي COGS المرحّل فعليًا (POSTED+REVERSED)
    const posted = await this.prisma.journalEntry.findMany({
      where: {
        OR: [
          { sourceType: AccountingEvent.SALE_CONFIRM, sourceId: invoiceId },
          { sourceType: AccountingEvent.SALE_CONFIRM, sourceId: { startsWith: `${invoiceId}#v` } },
          { sourceType: AccountingEvent.SALE_COGS_ADJUST, sourceId: { startsWith: `${invoiceId}#` } },
        ],
        status: { in: ['POSTED', 'REVERSED'] },
      },
      include: { lines: { include: { account: true } } },
    });
    let baselineCents = 0;
    try {
      const map = await this.mapping.getMapping(AccountingEvent.SALE_COGS_ADJUST);
      const cogsIds = new Set(
        map.lines.filter((l) => l.role === AccountingRole.COGS && l.accountId).map((l) => l.accountId!),
      );
      for (const entry of posted) {
        for (const line of entry.lines) {
          if (cogsIds.size ? cogsIds.has(line.accountId) : line.account.code === '5100') {
            baselineCents += toCents(line.debit) - toCents(line.credit);
          }
        }
      }
    } catch {
      for (const entry of posted) {
        for (const line of entry.lines) {
          if (line.account.code === '5100') {
            baselineCents += toCents(line.debit) - toCents(line.credit);
          }
        }
      }
    }

    if (baselineCents === targetCents) {
      await this.prisma.accountingCogsDirty.deleteMany({
        where: { invoiceId, generation: invoice.cogsEpoch },
      });
      return null;
    }

    // نفس مفتاح القيد: invoiceId#e{epoch} — يمنع تضارب heal/retry ويحفظ إصدارات مالية منفصلة
    const sourceId = cogsAdjustSourceId(invoiceId, invoice.cogsEpoch);
    // ألغِ نوايا معلّقة قديمة لنفس الفاتورة (مفاتيح حديثة أو صيغة COGSADJ القديمة)
    const stale = await this.prisma.accountingPostQueue.findMany({
      where: {
        event: AccountingEvent.SALE_COGS_ADJUST,
        status: { in: ['PENDING', 'FAILED'] },
        OR: [
          { sourceId: { startsWith: `${invoiceId}#` } },
          { sourceId: { startsWith: `COGSADJ:${invoiceId}:` } },
        ],
      },
    });
    for (const row of stale) {
      if (row.sourceId !== sourceId) {
        await this.queue.cancel(row.id, 'superseded by newer COGS epoch/target');
      }
    }

    return this.queue.enqueue(AccountingEvent.SALE_COGS_ADJUST, sourceId, {
      invoiceId,
      generation: invoice.cogsEpoch,
      baselineCents,
      targetCents,
    });
  }

  async postCogsAdjust(invoiceId: string, opts?: { queueId?: string; workerId?: string; claimVersion?: number }) {
    const invoice = await this.prisma.salesInvoice.findUnique({
      where: { id: invoiceId },
      include: { lines: true },
    });
    if (!invoice) throw new NotFoundException('فاتورة البيع غير موجودة');

    const target = roundMoney(
      invoice.lines.reduce((sum, line) => sum + Number(line.unitCost || 0) * Number(line.quantity || 0), 0),
    );
    const posted = await this.prisma.journalEntry.findMany({
      where: {
        OR: [
          { sourceType: AccountingEvent.SALE_CONFIRM, sourceId: invoiceId },
          { sourceType: AccountingEvent.SALE_CONFIRM, sourceId: { startsWith: `${invoiceId}#v` } },
          { sourceType: AccountingEvent.SALE_COGS_ADJUST, sourceId: { startsWith: `${invoiceId}#` } },
        ],
        status: { in: ['POSTED', 'REVERSED'] },
      },
      include: {
        lines: { include: { account: true } },
      },
    });

    let cogsPostedCents = 0;
    for (const entry of posted) {
      for (const line of entry.lines) {
        if (line.account.code === '5100' || line.account.type === 'EXPENSE') {
          // Prefer role via account code when seeded; accumulate net COGS movement
          cogsPostedCents += toCents(line.debit) - toCents(line.credit);
        }
      }
    }
    // Narrow to COGS account from mapping when possible
    try {
      const map = await this.mapping.getMapping(AccountingEvent.SALE_COGS_ADJUST);
      const cogsAccountIds = new Set(
        map.lines.filter((l) => l.role === AccountingRole.COGS && l.accountId).map((l) => l.accountId!),
      );
      if (cogsAccountIds.size) {
        cogsPostedCents = 0;
        for (const entry of posted) {
          for (const line of entry.lines) {
            if (cogsAccountIds.has(line.accountId)) {
              cogsPostedCents += toCents(line.debit) - toCents(line.credit);
            }
          }
        }
      }
    } catch {
      /* mapping missing — keep heuristic */
    }

    const delta = fromCents(toCents(target) - cogsPostedCents);
    if (toCents(delta) === 0) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        const existing = await this.prisma.journalEntry.findFirst({
          where: { sourceType: AccountingEvent.SALE_COGS_ADJUST, sourceId: { startsWith: `${invoiceId}#` } },
          orderBy: { createdAt: 'desc' },
        });
        if (existing) {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, existing.id);
          return existing;
        }
      }
      return null;
    }

    const sourceId = cogsAdjustSourceId(invoiceId, invoice.cogsEpoch);
    const lines = await this.buildLinesFromMapping(AccountingEvent.SALE_COGS_ADJUST, {
      customerId: invoice.customerId,
      amounts: { cogsDelta: delta },
    });
    return this.postIdempotent({
      event: AccountingEvent.SALE_COGS_ADJUST,
      sourceId,
      entryDate: new Date(),
      description: `تعديل تكلفة بيع ${invoice.number} (epoch ${invoice.cogsEpoch})`,
      lines,
      ...opts,
    });
  }

  async postSaleReturn(returnId: string, opts?: { queueId?: string; workerId?: string; claimVersion?: number }) {
    const row = await this.prisma.salesReturn.findUnique({
      where: { id: returnId },
      include: { lines: true, salesInvoice: true },
    });
    if (!row) throw new NotFoundException('مرتجع البيع غير موجود');

    const cogsSum = roundMoney(
      row.lines.reduce((sum, line) => sum + Number(line.unitCost || 0) * Number(line.quantity || 0), 0),
    );
    // قيمة المرتجع المالية: إن وُجدت فاتورة أصلية نستخدم نسبة من بنودها؛ وإلا الاستهلاك المسجّل
    let total = roundMoney(Number(row.total || 0));
    let net = total;
    let tax = 0;
    if (row.salesInvoiceId && row.salesInvoice && row.lines.length) {
      const inv = row.salesInvoice;
      const invCogs = 0; // قيمة البيع من الفاتورة بنسبة الكمية إن أمكن — نستخدم total الفاتورة كسقف
      const ratio = inv.total > 0.009 ? Math.min(1, total > 0 ? total / inv.total : cogsSum / Math.max(inv.total, 1)) : 0;
      if (total <= 0.009 && cogsSum > 0.009) {
        // مرتجع مخزني بدون قيمة بيع صريحة: قيّد المخزون/COGS فقط
        total = 0;
        net = 0;
        tax = 0;
      } else if (total > 0.009) {
        net = this.documentNet(roundMoney(inv.subtotal * (total / Math.max(inv.total, 0.01))), roundMoney(inv.discount * (total / Math.max(inv.total, 0.01))));
        tax = roundMoney(inv.tax * (total / Math.max(inv.total, 0.01)));
        void invCogs;
        void ratio;
      }
    }

    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.SALE_RETURN,
      returnId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }
    const lines = await this.buildLinesFromMapping(AccountingEvent.SALE_RETURN, {
      customerId: row.customerId,
      amounts: {
        total,
        net,
        tax,
        cogsSum,
      },
    });
    if (lines.length < 2) {
      // لا شيء للترحيل (مرتجع بلا قيمة ولا تكلفة)
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'لا أثر محاسبي لمرتجع البيع');
      }
      return null;
    }
    return this.postIdempotent({
      event: AccountingEvent.SALE_RETURN,
      sourceId,
      entryDate: row.returnDate,
      description: `مرتجع بيع ${row.number}`,
      lines,
      ...opts,
    });
  }

  async postPurchaseReturn(returnId: string, opts?: { queueId?: string; workerId?: string; claimVersion?: number }) {
    const row = await this.prisma.purchaseReturn.findUnique({
      where: { id: returnId },
      include: { lines: true, purchaseInvoice: true },
    });
    if (!row) throw new NotFoundException('مرتجع الشراء غير موجود');
    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.PURCHASE_RETURN,
      returnId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }
    const net = roundMoney(Number(row.total || 0));
    let tax = 0;
    if (row.purchaseInvoice && row.purchaseInvoice.tax > 0.009 && row.purchaseInvoice.total > 0.009) {
      tax = roundMoney(row.purchaseInvoice.tax * (net / row.purchaseInvoice.total));
    }
    const total = roundMoney(net + tax);
    const lines = await this.buildLinesFromMapping(AccountingEvent.PURCHASE_RETURN, {
      supplierId: row.supplierId,
      amounts: {
        total,
        net,
        tax,
        subtotal: net,
        discount: 0,
      },
    });
    if (lines.length < 2) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'لا أثر محاسبي لمرتجع الشراء');
      }
      return null;
    }
    return this.postIdempotent({
      event: AccountingEvent.PURCHASE_RETURN,
      sourceId,
      entryDate: row.returnDate,
      description: `مرتجع شراء ${row.number}`,
      lines,
      ...opts,
    });
  }

  async postPayrollAccrual(payrollRunId: string, opts?: { queueId?: string; workerId?: string; claimVersion?: number }) {
    const run = await this.prisma.payrollRun.findUnique({
      where: { id: payrollRunId },
      include: { lines: true },
    });
    if (!run) throw new NotFoundException('كشف المرتبات غير موجود');
    if (run.status === 'DRAFT') {
      throw new BadRequestException('ترحيل استحقاق المرتبات للكشوف المعتمدة فقط');
    }
    const salaryAmount = roundMoney(run.lines.reduce((s, l) => s + Number(l.salaryNet || 0), 0));
    const commissionAmount = roundMoney(run.lines.reduce((s, l) => s + Number(l.commissionDue || 0), 0));
    const total = roundMoney(salaryAmount + commissionAmount);
    if (toCents(total) <= 0) throw new BadRequestException('صافي كشف المرتبات صفر');

    const lines = await this.buildLinesFromMapping(AccountingEvent.PAYROLL_POST, {
      amounts: {
        salaryAmount,
        commissionAmount,
        total,
      },
    });
    return this.postIdempotent({
      event: AccountingEvent.PAYROLL_POST,
      sourceId: payrollRunId,
      entryDate: run.toDate,
      description: `استحقاق مرتبات ${run.id.slice(0, 8)}`,
      lines,
      ...opts,
    });
  }

  async postPayrollPayment(
    payrollRunId: string,
    opts?: {
      queueId?: string;
      workerId?: string;
      claimVersion?: number;
      amount?: number;
      cashAccountId?: string | null;
      methodId?: string | null;
      entryDate?: Date | string;
    },
  ) {
    const existing = await this.prisma.journalEntry.findUnique({
      where: {
        sourceType_sourceId: {
          sourceType: AccountingEvent.PAYROLL_PAYMENT,
          sourceId: payrollRunId,
        },
      },
      include: { lines: true },
    });
    if (existing) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, existing.id);
        } catch {
          /* already completed */
        }
      }
      return existing;
    }

    const run = await this.prisma.payrollRun.findUnique({
      where: { id: payrollRunId },
      include: { lines: true },
    });
    if (!run) throw new NotFoundException('كشف المرتبات غير موجود');
    if (run.status === 'DRAFT') {
      throw new BadRequestException('صرف المرتبات للكشوف المعتمدة فقط');
    }

    const gross = roundMoney(run.lines.reduce((s, l) => s + Number(l.net || 0), 0));
    // Full payment only: JE amount is always the run net (paidAmount may already be set by ops)
    const payAmount = roundMoney(opts?.amount != null ? opts.amount : (run.paidAmount > 0 ? run.paidAmount : gross));
    if (toCents(payAmount) <= 0) throw new BadRequestException('مبلغ الصرف صفر');
    if (toCents(payAmount) !== toCents(gross)) {
      throw new BadRequestException('الدفع الجزئي غير مدعوم — اصرف كامل مستحق الكشف');
    }

    const cashAccountId = opts?.cashAccountId || run.accountId;
    const lines = await this.buildLinesFromMapping(AccountingEvent.PAYROLL_PAYMENT, {
      cashAccountId,
      methodId: opts?.methodId || run.methodId,
      amounts: { tenderAmount: payAmount, total: payAmount },
    });
    return this.postIdempotent({
      event: AccountingEvent.PAYROLL_PAYMENT,
      sourceId: payrollRunId,
      entryDate: opts?.entryDate || run.paidAt || new Date(),
      description: `صرف مرتبات ${payrollRunId.slice(0, 8)}`,
      lines,
      ...opts,
    });
  }

  /**
   * تسوية/جرد/تالف: sourceId = مرجع الدفعة (ADJ-…) على StockMovement.
   * القيمة الصافية الموقعة: موجبة زيادة · سالبة عجز.
   */
  async postStockAdjustment(
    adjustmentKey: string,
    opts?: { queueId?: string; workerId?: string; claimVersion?: number },
  ) {
    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.STOCK_ADJUSTMENT,
      adjustmentKey,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }

    const moves = await this.prisma.stockMovement.findMany({
      where: { reference: adjustmentKey, type: 'ADJUSTMENT' },
    });
    if (!moves.length) throw new NotFoundException('تسوية المخزون غير موجودة');

    const stockValue = roundMoney(
      moves.reduce((sum, m) => sum + Number(m.quantity || 0) * Number(m.unitCost || 0), 0),
    );
    if (toCents(stockValue) === 0) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'تسوية بلا قيمة مالية');
      }
      return null;
    }

    const lines = await this.buildLinesFromMapping(AccountingEvent.STOCK_ADJUSTMENT, {
      amounts: { stockValue, contextAmount: stockValue },
    });
    if (lines.length < 2) {
      throw new BadRequestException('تعذر بناء قيد تسوية المخزون من الربط المحاسبي');
    }
    const note = moves.map((m) => m.note).find(Boolean) || 'تسوية مخزون';
    return this.postIdempotent({
      event: AccountingEvent.STOCK_ADJUSTMENT,
      sourceId,
      entryDate: moves[0].createdAt,
      description: `${note} (${adjustmentKey})`,
      lines,
      ...opts,
    });
  }

  /**
   * تحويل بين مخازن نفس الكيان بحساب مخزون موحّد: لا أثر محاسبي (noop).
   * يُبقى الحدث للمعالجة عبر الطابور ومنع التكرار عند تعدد حسابات المخزون لاحقاً.
   */
  async postStockTransfer(
    transferId: string,
    opts?: { queueId?: string; workerId?: string; claimVersion?: number },
  ) {
    const transfer = await this.prisma.stockTransfer.findUnique({
      where: { id: transferId },
      include: { lines: true },
    });
    if (!transfer) throw new NotFoundException('تحويل المخزون غير موجود');

    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.STOCK_TRANSFER,
      transferId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }

    // حساب مخزون تشغيلي موحّد للتحويل — استثناء WIP 1320 وخردة 1340
    const inventoryAccounts = await this.prisma.account.count({
      where: {
        code: { startsWith: '13' },
        NOT: { code: { in: ['1320', '1340'] } },
        isPostable: true,
        isActive: true,
      },
    });
    if (inventoryAccounts <= 1) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(
          opts.queueId,
          opts.workerId,
          opts.claimVersion,
          'حساب المخزون موحد — تحويل بلا أثر GL',
        );
      }
      return null;
    }

    const moves = await this.prisma.stockMovement.findMany({
      where: { reference: transfer.number, type: 'TRANSFER_OUT' },
    });
    const stockValue = roundMoney(
      moves.reduce((sum, m) => sum + Math.abs(Number(m.quantity || 0)) * Number(m.unitCost || 0), 0),
    );
    if (toCents(stockValue) === 0) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'تحويل بلا قيمة');
      }
      return null;
    }

    const lines = await this.buildLinesFromMapping(AccountingEvent.STOCK_TRANSFER, {
      amounts: { stockValue, contextAmount: stockValue },
    });
    if (lines.length < 2) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(
          opts.queueId,
          opts.workerId,
          opts.claimVersion,
          'ربط تحويل المخزون غير مفعّل أو الحسابات متطابقة',
        );
      }
      return null;
    }
    // لو المدين والدائن نفس الحساب → لا أثر
    if (lines[0].accountId === lines[1].accountId) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(
          opts.queueId,
          opts.workerId,
          opts.claimVersion,
          'حسابا التحويل متطابقان',
        );
      }
      return null;
    }

    return this.postIdempotent({
      event: AccountingEvent.STOCK_TRANSFER,
      sourceId,
      entryDate: transfer.createdAt,
      description: `تحويل مخزون ${transfer.number}`,
      lines,
      ...opts,
    });
  }

  async postScrapSale(
    scrapId: string,
    opts?: { queueId?: string; workerId?: string; claimVersion?: number },
  ) {
    const scrap = await this.prisma.scrapSale.findUnique({ where: { id: scrapId } });
    if (!scrap) throw new NotFoundException('بيع الخردة غير موجود');

    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.SCRAP_SALE,
      scrapId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }

    const amount = roundMoney(Number(scrap.amount || 0));
    if (toCents(amount) === 0) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'بيع خردة بلا مبلغ');
      }
      return null;
    }

    const isCash = scrap.settlement === 'CASH';
    const lines = await this.buildLinesFromMapping(AccountingEvent.SCRAP_SALE, {
      cashAccountId: scrap.cashAccountId,
      supplierId: scrap.supplierId,
      amounts: {
        total: isCash ? 0 : amount,
        tenderAmount: isCash ? amount : 0,
      },
    });
    if (lines.length < 2) {
      throw new BadRequestException('تعذر بناء قيد بيع الخردة من الربط المحاسبي');
    }
    return this.postIdempotent({
      event: AccountingEvent.SCRAP_SALE,
      sourceId,
      entryDate: scrap.saleDate,
      description: `بيع خردة ${scrap.number}`,
      lines,
      ...opts,
    });
  }

  async reverseScrapSaleGl(scrapId: string, reason?: string) {
    return this.reverseActiveDocument(
      AccountingEvent.SCRAP_SALE,
      scrapId,
      reason || 'تعديل/حذف بيع خردة',
    );
  }

  /** صرف مواد خام لأمر إنتاج — sourceId = ProductionMaterialIssue.id */
  async postMfgMaterialIssue(
    issueId: string,
    opts?: { queueId?: string; workerId?: string; claimVersion?: number },
  ) {
    const issue = await this.prisma.productionMaterialIssue.findUnique({
      where: { id: issueId },
      include: { productionOrder: true, lines: true },
    });
    if (!issue) throw new NotFoundException('صرف مواد الإنتاج غير موجود');
    if (issue.voidedAt) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'صرف ملغى');
      }
      return null;
    }

    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.MFG_MATERIAL_ISSUE,
      issueId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }

    const stockValue = roundMoney(
      issue.lines.reduce((s, l) => s + Number(l.totalCost || 0), 0)
      || Number(issue.totalCost || 0),
    );
    if (toCents(stockValue) === 0) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'صرف بلا قيمة');
      }
      return null;
    }

    const lines = await this.buildLinesFromMapping(AccountingEvent.MFG_MATERIAL_ISSUE, {
      amounts: { stockValue, total: stockValue },
    });
    return this.postIdempotent({
      event: AccountingEvent.MFG_MATERIAL_ISSUE,
      sourceId,
      entryDate: issue.issuedAt,
      description: `صرف مواد إنتاج ${issue.number}`,
      lines,
      ...opts,
    });
  }

  /** عمالة مباشرة — الطرف الدائن من sourceAccountId (مستحق/إعادة تصنيف/ربط) */
  async postMfgLabor(
    entryId: string,
    opts?: { queueId?: string; workerId?: string; claimVersion?: number },
  ) {
    const entry = await this.prisma.productionLaborEntry.findUnique({
      where: { id: entryId },
      include: { productionOrder: true },
    });
    if (!entry) throw new NotFoundException('قيد عمالة الإنتاج غير موجود');
    if (entry.voidedAt) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'عمالة ملغاة');
      }
      return null;
    }

    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.MFG_LABOR,
      entryId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }

    const total = roundMoney(Number(entry.amount || 0));
    if (toCents(total) === 0) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'عمالة بلا مبلغ');
      }
      return null;
    }

    const creditId =
      entry.sourceAccountId
      || (await this.prisma.account.findUnique({ where: { code: '2300' } }))?.id
      || null;
    if (!creditId) throw new BadRequestException('حساب دائن العمالة غير محدد');

    const lines = await this.buildLinesFromMapping(AccountingEvent.MFG_LABOR, {
      counterpartAccountId: creditId,
      amounts: { total },
    });
    return this.postIdempotent({
      event: AccountingEvent.MFG_LABOR,
      sourceId,
      entryDate: entry.entryDate,
      description: `عمالة إنتاج ${entry.productionOrder.number} [${entry.sourceKind}]: ${entry.description}`,
      lines,
      ...opts,
    });
  }

  /** أعباء تصنيع — الطرف الدائن من sourceAccountId */
  async postMfgOverhead(
    entryId: string,
    opts?: { queueId?: string; workerId?: string; claimVersion?: number },
  ) {
    const entry = await this.prisma.productionOverheadEntry.findUnique({
      where: { id: entryId },
      include: { productionOrder: true },
    });
    if (!entry) throw new NotFoundException('قيد أعباء الإنتاج غير موجود');
    if (entry.voidedAt) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'أعباء ملغاة');
      }
      return null;
    }

    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.MFG_OVERHEAD,
      entryId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }

    const total = roundMoney(Number(entry.amount || 0));
    if (toCents(total) === 0) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'أعباء بلا مبلغ');
      }
      return null;
    }

    const creditId =
      entry.sourceAccountId
      || (await this.prisma.account.findUnique({ where: { code: '2310' } }))?.id
      || null;
    if (!creditId) throw new BadRequestException('حساب دائن الأعباء غير محدد');

    const lines = await this.buildLinesFromMapping(AccountingEvent.MFG_OVERHEAD, {
      counterpartAccountId: creditId,
      amounts: { total },
    });
    return this.postIdempotent({
      event: AccountingEvent.MFG_OVERHEAD,
      sourceId,
      entryDate: entry.entryDate,
      description: `أعباء إنتاج ${entry.productionOrder.number} [${entry.sourceKind}]: ${entry.description}`,
      lines,
      ...opts,
    });
  }

  async postMfgScrapRecover(
    wasteId: string,
    opts?: { queueId?: string; workerId?: string; claimVersion?: number },
  ) {
    const waste = await this.prisma.productionWaste.findUnique({
      where: { id: wasteId },
      include: { productionOrder: true },
    });
    if (!waste) throw new NotFoundException('خردة الإنتاج غير موجودة');
    if (waste.voidedAt || waste.kind !== 'RECOVERABLE_SCRAP') {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'ليست خردة قابلة للاسترداد');
      }
      return null;
    }

    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.MFG_SCRAP_RECOVER,
      wasteId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }

    const stockValue = roundMoney(Number(waste.amount || 0));
    if (toCents(stockValue) === 0) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'خردة بلا قيمة');
      }
      return null;
    }

    const lines = await this.buildLinesFromMapping(AccountingEvent.MFG_SCRAP_RECOVER, {
      amounts: { stockValue, total: stockValue },
    });
    return this.postIdempotent({
      event: AccountingEvent.MFG_SCRAP_RECOVER,
      sourceId,
      entryDate: waste.createdAt,
      description: `خردة قابلة للاسترداد ${waste.productionOrder.number}`,
      lines,
      ...opts,
    });
  }

  async reverseMfgDocument(event: AccountingEvent, documentId: string, reason?: string) {
    return this.reverseActiveDocument(event, documentId, reason || `عكس تصنيع ${event}`);
  }

  /** فاقد غير طبيعي — sourceId = ProductionWaste.id */
  async postMfgWasteAbnormal(
    wasteId: string,
    opts?: { queueId?: string; workerId?: string; claimVersion?: number },
  ) {
    const waste = await this.prisma.productionWaste.findUnique({
      where: { id: wasteId },
      include: { productionOrder: true },
    });
    if (!waste) throw new NotFoundException('فاقد الإنتاج غير موجود');
    if (waste.kind !== 'ABNORMAL' && waste.kind !== 'DEFECTIVE') {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(
          opts.queueId,
          opts.workerId,
          opts.claimVersion,
          'فاقد طبيعي يبقى في WIP',
        );
      }
      return null;
    }

    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.MFG_WASTE_ABNORMAL,
      wasteId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }

    const total = roundMoney(Number(waste.amount || 0));
    if (toCents(total) === 0) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'فاقد بلا قيمة');
      }
      return null;
    }

    const lines = await this.buildLinesFromMapping(AccountingEvent.MFG_WASTE_ABNORMAL, {
      amounts: { total },
    });
    return this.postIdempotent({
      event: AccountingEvent.MFG_WASTE_ABNORMAL,
      sourceId,
      entryDate: waste.createdAt,
      description: `فاقد غير طبيعي ${waste.productionOrder.number}`,
      lines,
      ...opts,
    });
  }

  /** استلام منتج تام — sourceId = ProductionReceipt.id */
  async postMfgFinishedGoods(
    receiptId: string,
    opts?: { queueId?: string; workerId?: string; claimVersion?: number },
  ) {
    const receipt = await this.prisma.productionReceipt.findUnique({
      where: { id: receiptId },
      include: { productionOrder: true },
    });
    if (!receipt) throw new NotFoundException('استلام الإنتاج غير موجود');

    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.MFG_FINISHED_GOODS,
      receiptId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }

    const stockValue = roundMoney(Number(receipt.totalCost || 0));
    if (toCents(stockValue) === 0) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'استلام بلا تكلفة');
      }
      return null;
    }

    const lines = await this.buildLinesFromMapping(AccountingEvent.MFG_FINISHED_GOODS, {
      amounts: { stockValue, total: stockValue },
    });
    return this.postIdempotent({
      event: AccountingEvent.MFG_FINISHED_GOODS,
      sourceId,
      entryDate: receipt.receivedAt,
      description: `استلام تام ${receipt.number}`,
      lines,
      ...opts,
    });
  }

  /**
   * فروق إغلاق أمر الإنتاج — sourceId = ProductionOrder.id
   * stockValue موقّع: موجب = مصروف فروق / دائن WIP · سالب يُعكس الطرفان
   */
  async postMfgVariance(
    orderId: string,
    opts?: { queueId?: string; workerId?: string; claimVersion?: number; amount?: number },
  ) {
    const order = await this.prisma.productionOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('أمر الإنتاج غير موجود');

    const { sourceId, active } = await allocateDocumentSourceId(
      this.prisma,
      AccountingEvent.MFG_VARIANCE,
      orderId,
    );
    if (active) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        try {
          await this.queue.completePosted(opts.queueId, opts.workerId, opts.claimVersion, active.id);
        } catch {
          /* already completed */
        }
      }
      return active;
    }

    const stockValue = roundMoney(
      opts?.amount != null ? opts.amount : Number(order.wipBalance || 0),
    );
    if (toCents(stockValue) === 0) {
      if (opts?.queueId && opts.workerId != null && opts.claimVersion != null) {
        await this.queue.completeNoop(opts.queueId, opts.workerId, opts.claimVersion, 'لا فروق للإغلاق');
      }
      return null;
    }

    const lines = await this.buildLinesFromMapping(AccountingEvent.MFG_VARIANCE, {
      amounts: { stockValue, total: stockValue },
    });
    return this.postIdempotent({
      event: AccountingEvent.MFG_VARIANCE,
      sourceId,
      entryDate: order.closedAt || new Date(),
      description: `فروق إغلاق إنتاج ${order.number}`,
      lines,
      ...opts,
    });
  }

  async processQueueItem(
    item: {
      id: string;
      event: AccountingEvent;
      sourceId: string;
      claimVersion: number;
      lockedBy: string | null;
      payload?: string | null;
    },
  ) {
    const workerId = item.lockedBy || 'worker';
    const opts = { queueId: item.id, workerId, claimVersion: item.claimVersion };
    let payload: Record<string, unknown> = {};
    if (item.payload) {
      try {
        payload = JSON.parse(item.payload) as Record<string, unknown>;
      } catch {
        payload = {};
      }
    }
    try {
      let result: unknown;
      switch (item.event) {
        case AccountingEvent.SALE_CONFIRM:
          result = await this.postSaleConfirm(item.sourceId, opts);
          break;
        case AccountingEvent.SALE_RECEIPT:
          result = await this.postSaleReceipt(item.sourceId, opts);
          break;
        case AccountingEvent.PURCHASE_CONFIRM:
          result = await this.postPurchaseConfirm(item.sourceId, opts);
          break;
        case AccountingEvent.PURCHASE_PAYMENT:
          result = await this.postPurchasePayment(item.sourceId, opts);
          break;
        case AccountingEvent.EXPENSE_CREATE:
          result = await this.postExpense(item.sourceId, opts);
          break;
        case AccountingEvent.CASH_TXN_IN:
        case AccountingEvent.CASH_TXN_OUT:
          result = await this.postCashTxn(item.sourceId, {
            ...opts,
            counterpartAccountId:
              typeof payload.counterpartAccountId === 'string'
                ? payload.counterpartAccountId
                : payload.counterpartAccountId === null
                  ? null
                  : undefined,
          });
          break;
        case AccountingEvent.CASH_TRANSFER:
          result = await this.postCashTransfer(item.sourceId, opts);
          break;
        case AccountingEvent.CHECK_RECEIVE_IN:
          result = await this.postCheckReceiveIn(item.sourceId, opts);
          break;
        case AccountingEvent.CHECK_ISSUE_OUT:
          result = await this.postCheckIssueOut(item.sourceId, opts);
          break;
        case AccountingEvent.CHECK_CLEAR_IN:
        case AccountingEvent.CHECK_CLEAR_OUT:
          result = await this.postCheckClear(item.sourceId, opts);
          break;
        case AccountingEvent.CHECK_BOUNCE_IN:
        case AccountingEvent.CHECK_BOUNCE_OUT:
          result = await this.postCheckBounce(item.sourceId, opts);
          break;
        case AccountingEvent.SALE_RETURN:
          result = await this.postSaleReturn(item.sourceId, opts);
          break;
        case AccountingEvent.PURCHASE_RETURN:
          result = await this.postPurchaseReturn(item.sourceId, opts);
          break;
        case AccountingEvent.STOCK_ADJUSTMENT:
          result = await this.postStockAdjustment(item.sourceId, opts);
          break;
        case AccountingEvent.STOCK_TRANSFER:
          result = await this.postStockTransfer(item.sourceId, opts);
          break;
        case AccountingEvent.SCRAP_SALE:
          result = await this.postScrapSale(item.sourceId, opts);
          break;
        case AccountingEvent.MFG_MATERIAL_ISSUE:
          result = await this.postMfgMaterialIssue(item.sourceId, opts);
          break;
        case AccountingEvent.MFG_LABOR:
          result = await this.postMfgLabor(item.sourceId, opts);
          break;
        case AccountingEvent.MFG_OVERHEAD:
          result = await this.postMfgOverhead(item.sourceId, opts);
          break;
        case AccountingEvent.MFG_FINISHED_GOODS:
          result = await this.postMfgFinishedGoods(item.sourceId, opts);
          break;
        case AccountingEvent.MFG_WASTE_ABNORMAL:
          result = await this.postMfgWasteAbnormal(item.sourceId, opts);
          break;
        case AccountingEvent.MFG_SCRAP_RECOVER:
          result = await this.postMfgScrapRecover(item.sourceId, opts);
          break;
        case AccountingEvent.MFG_VARIANCE:
          result = await this.postMfgVariance(item.sourceId, opts);
          break;
        case AccountingEvent.MFG_WIP:
          throw new BadRequestException('MFG_WIP مهجور — استخدم MFG_LABOR أو MFG_OVERHEAD');
        case AccountingEvent.PAYROLL_POST:
          result = await this.postPayrollAccrual(item.sourceId, opts);
          break;
        case AccountingEvent.PAYROLL_PAYMENT:
          result = await this.postPayrollPayment(item.sourceId, opts);
          break;
        case AccountingEvent.SALE_COGS_ADJUST: {
          const parsed = parseCogsAdjustSourceId(item.sourceId);
          result = await this.postCogsAdjust(parsed.invoiceId || item.sourceId, opts);
          break;
        }
        default:
          throw new BadRequestException(`حدث الترحيل ${item.event} غير مدعوم في المعالج`);
      }
      // لا أثر محاسبي (مثل COGS بفرق صفر أو مرتجع بلا مبالغ) — أغلق الطابور دون قيد مكرر
      if (result == null) {
        await this.queue.completeNoop(item.id, workerId, item.claimVersion, 'لا يوجد أثر محاسبي للترحيل');
      }
      return result;
    } catch (err) {
      await this.queue.fail(item.id, workerId, item.claimVersion, err);
      throw err;
    }
  }
}
