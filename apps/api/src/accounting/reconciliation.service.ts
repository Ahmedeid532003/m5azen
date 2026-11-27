import { Injectable } from '@nestjs/common';
import {
  AccountingEvent,
  AccountSubledger,
  CashDirection,
  JournalEntryStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { replayFifo } from '../common/fifo';
import { isDocumentSourceId } from './document-gl';
import { fromCents, roundMoney, toCents } from './money';

const LEDGER_STATUSES: JournalEntryStatus[] = [
  JournalEntryStatus.POSTED,
  JournalEntryStatus.REVERSED,
];

const CASH_GL_EVENTS: AccountingEvent[] = [
  AccountingEvent.CASH_TXN_IN,
  AccountingEvent.CASH_TXN_OUT,
  AccountingEvent.CASH_TRANSFER,
  AccountingEvent.SALE_RECEIPT,
  AccountingEvent.PURCHASE_PAYMENT,
  AccountingEvent.EXPENSE_CREATE,
  AccountingEvent.CHECK_CLEAR_IN,
  AccountingEvent.CHECK_CLEAR_OUT,
  AccountingEvent.PAYROLL_PAYMENT,
];

/**
 * تقرير مطابقة للقراءة فقط — لا يعدّل أرصدة تشغيلية ولا محاسبية.
 */
@Injectable()
export class ReconciliationService {
  constructor(private prisma: PrismaService) {}

  private async accountNetCents(accountId: string) {
    const lines = await this.prisma.journalLine.findMany({
      where: { accountId, entry: { status: { in: LEDGER_STATUSES } } },
      select: { debit: true, credit: true },
    });
    return lines.reduce((s, l) => s + toCents(l.debit) - toCents(l.credit), 0);
  }

  async runAudit() {
    const issues: { code: string; severity: 'error' | 'warn' | 'info'; message: string; detail?: unknown }[] = [];

    // 1) كل قيد مرحّل/معكوس متوازن
    const entries = await this.prisma.journalEntry.findMany({
      where: { status: { in: LEDGER_STATUSES } },
      include: { lines: true },
    });
    let unbalanced = 0;
    for (const entry of entries) {
      const d = entry.lines.reduce((s, l) => s + toCents(l.debit), 0);
      const c = entry.lines.reduce((s, l) => s + toCents(l.credit), 0);
      if (d !== c) {
        unbalanced += 1;
        issues.push({
          code: 'UNBALANCED_ENTRY',
          severity: 'error',
          message: `قيد غير متوازن ${entry.number}`,
          detail: { id: entry.id, debitCents: d, creditCents: c },
        });
      }
    }

    // 2) ميزان المراجعة
    const allLines = await this.prisma.journalLine.findMany({
      where: { entry: { status: { in: LEDGER_STATUSES } } },
      select: { debit: true, credit: true },
    });
    const tbDebit = allLines.reduce((s, l) => s + toCents(l.debit), 0);
    const tbCredit = allLines.reduce((s, l) => s + toCents(l.credit), 0);
    if (tbDebit !== tbCredit) {
      issues.push({
        code: 'TB_IMBALANCE',
        severity: 'error',
        message: 'ميزان المراجعة غير متوازن',
        detail: { tbDebit, tbCredit },
      });
    }

    // 3) مسودات مستبعدة من التقارير أعلاه (تأكيد)
    const draftCents = await this.prisma.journalLine.aggregate({
      where: { entry: { status: JournalEntryStatus.DRAFT } },
      _sum: { debit: true, credit: true },
    });

    // 4) تكرار مصادر (غير مسموح أصلًا بالـ unique — نبلّغ عن REV-/duplicates المنطقية)
    const dupMap = new Map<string, number>();
    for (const entry of entries) {
      if (!entry.sourceId) continue;
      const key = `${entry.sourceType}:${entry.sourceId}`;
      dupMap.set(key, (dupMap.get(key) || 0) + 1);
    }
    for (const [key, count] of dupMap) {
      if (count > 1) {
        issues.push({
          code: 'DUPLICATE_SOURCE',
          severity: 'error',
          message: `مصدر مكرر ${key}`,
          detail: { count },
        });
      }
    }

    // 5) AR subledger vs control
    const arAccounts = await this.prisma.account.findMany({ where: { subledger: AccountSubledger.AR } });
    const arParty: { accountCode: string; glNet: number; partyNet: number; delta: number }[] = [];
    for (const account of arAccounts) {
      const lines = await this.prisma.journalLine.findMany({
        where: { accountId: account.id, entry: { status: { in: LEDGER_STATUSES } } },
        select: { debit: true, credit: true, customerId: true },
      });
      const glNet = fromCents(lines.reduce((s, l) => s + toCents(l.debit) - toCents(l.credit), 0));
      const partyNet = fromCents(
        lines
          .filter((l) => l.customerId)
          .reduce((s, l) => s + toCents(l.debit) - toCents(l.credit), 0),
      );
      const unassigned = roundMoney(glNet - partyNet);
      arParty.push({ accountCode: account.code, glNet, partyNet, delta: unassigned });
      if (toCents(unassigned) !== 0) {
        issues.push({
          code: 'AR_UNASSIGNED',
          severity: 'warn',
          message: `AR ${account.code}: فرق بين التحكم والمجموع حسب العميل`,
          detail: { glNet, partyNet, unassigned },
        });
      }
    }

    // 6) AP subledger vs control
    const apAccounts = await this.prisma.account.findMany({ where: { subledger: AccountSubledger.AP } });
    const apParty: { accountCode: string; glNet: number; partyNet: number; delta: number }[] = [];
    for (const account of apAccounts) {
      const lines = await this.prisma.journalLine.findMany({
        where: { accountId: account.id, entry: { status: { in: LEDGER_STATUSES } } },
        select: { debit: true, credit: true, supplierId: true },
      });
      // AP credit-nature: credit - debit as liability
      const glNet = fromCents(lines.reduce((s, l) => s + toCents(l.credit) - toCents(l.debit), 0));
      const partyNet = fromCents(
        lines
          .filter((l) => l.supplierId)
          .reduce((s, l) => s + toCents(l.credit) - toCents(l.debit), 0),
      );
      const unassigned = roundMoney(glNet - partyNet);
      apParty.push({ accountCode: account.code, glNet, partyNet, delta: unassigned });
      if (toCents(unassigned) !== 0) {
        issues.push({
          code: 'AP_UNASSIGNED',
          severity: 'warn',
          message: `AP ${account.code}: فرق بين التحكم والمجموع حسب المورد`,
          detail: { glNet, partyNet, unassigned },
        });
      }
    }

    // 7) CashAccount.balance vs GL bridge
    const cashLinks = await this.prisma.account.findMany({
      where: { cashAccountId: { not: null } },
      include: { cashAccount: true },
    });
    const cashCompare: {
      cashAccountId: string;
      cashCode: string;
      operational: number;
      glNet: number;
      delta: number;
    }[] = [];
    for (const account of cashLinks) {
      const op = roundMoney(account.cashAccount?.balance || 0);
      // cash asset: debit - credit
      const glNet = fromCents(await this.accountNetCents(account.id));
      const delta = roundMoney(op - glNet);
      cashCompare.push({
        cashAccountId: account.cashAccountId!,
        cashCode: account.cashAccount?.code || account.code,
        operational: op,
        glNet,
        delta,
      });
      if (toCents(delta) !== 0) {
        issues.push({
          code: 'CASH_OPS_VS_GL',
          severity: 'warn',
          message: `خزنة ${account.cashAccount?.code}: رصيد تشغيلي ${op} ≠ دليل الحسابات ${glNet}`,
          detail: {
            cashAccountId: account.cashAccountId,
            glAccountCode: account.code,
            operational: op,
            glNet,
            delta,
          },
        });
      }
    }

    // 8) Customer.balance vs AR party lines (may diverge by design)
    const customers = await this.prisma.customer.findMany({
      where: { balance: { not: 0 } },
      select: { id: true, code: true, name: true, balance: true },
      take: 500,
    });
    const customerCompare: { code: string; operational: number; glNet: number; delta: number }[] = [];
    for (const customer of customers) {
      const lines = await this.prisma.journalLine.findMany({
        where: {
          customerId: customer.id,
          entry: { status: { in: LEDGER_STATUSES } },
          account: { subledger: AccountSubledger.AR },
        },
        select: { debit: true, credit: true },
      });
      const glNet = fromCents(lines.reduce((s, l) => s + toCents(l.debit) - toCents(l.credit), 0));
      const op = roundMoney(customer.balance);
      const delta = roundMoney(op - glNet);
      customerCompare.push({ code: customer.code, operational: op, glNet, delta });
      if (toCents(delta) !== 0) {
        issues.push({
          code: 'CUSTOMER_OPS_VS_AR',
          severity: 'info',
          message: `عميل ${customer.code}: رصيد تشغيلي ≠ أستاذ AR (طبقتان منفصلتان حتى اكتمال الترحيل التاريخي)`,
          detail: { operational: op, glNet, delta },
        });
      }
    }

    const suppliers = await this.prisma.supplier.findMany({
      where: { balance: { not: 0 } },
      select: { id: true, code: true, name: true, balance: true },
      take: 500,
    });
    const supplierCompare: { code: string; operational: number; glNet: number; delta: number }[] = [];
    for (const supplier of suppliers) {
      const lines = await this.prisma.journalLine.findMany({
        where: {
          supplierId: supplier.id,
          entry: { status: { in: LEDGER_STATUSES } },
          account: { subledger: AccountSubledger.AP },
        },
        select: { debit: true, credit: true },
      });
      const glNet = fromCents(lines.reduce((s, l) => s + toCents(l.credit) - toCents(l.debit), 0));
      const op = roundMoney(supplier.balance);
      const delta = roundMoney(op - glNet);
      supplierCompare.push({ code: supplier.code, operational: op, glNet, delta });
      if (toCents(delta) !== 0) {
        issues.push({
          code: 'SUPPLIER_OPS_VS_AP',
          severity: 'info',
          message: `مورد ${supplier.code}: رصيد تشغيلي ≠ أستاذ AP`,
          detail: { operational: op, glNet, delta },
        });
      }
    }

    const inventoryAccount = await this.prisma.account.findUnique({ where: { code: '1300' } });
    let inventoryGl = 0;
    if (inventoryAccount) {
      inventoryGl = fromCents(await this.accountNetCents(inventoryAccount.id));
    }

    // 8b) تقييم مخزون FIFO مقابل GL + أرصدة سالبة + طبقات متبقية
    const balances = await this.prisma.stockBalance.findMany({
      select: { productId: true, warehouseId: true, quantity: true },
      take: 2000,
    });
    const negativeStock = balances
      .filter((b) => b.quantity < -0.0001)
      .map((b) => ({
        productId: b.productId,
        warehouseId: b.warehouseId,
        quantity: b.quantity,
      }));
    for (const row of negativeStock.slice(0, 30)) {
      issues.push({
        code: 'NEGATIVE_STOCK',
        severity: 'warn',
        message: `رصيد مخزون سالب ${row.productId.slice(0, 8)}…`,
        detail: row,
      });
    }

    const productIds = [...new Set(balances.map((b) => b.productId))];
    let fifoValuation = 0;
    let openFifoLayers = 0;
    let openFifoQty = 0;
    if (productIds.length) {
      const fifo = await replayFifo(this.prisma, productIds.slice(0, 400));
      for (const product of fifo.values()) {
        for (const layer of product.layers) {
          if (layer.remaining > 0.0001) {
            openFifoLayers += 1;
            openFifoQty = roundMoney(openFifoQty + layer.remaining);
            fifoValuation = roundMoney(fifoValuation + layer.remaining * layer.unitCost);
          }
        }
      }
    }
    const inventoryDelta = roundMoney(fifoValuation - inventoryGl);
    if (toCents(inventoryDelta) !== 0) {
      issues.push({
        code: 'INVENTORY_FIFO_VS_GL',
        severity: 'info',
        message: 'فرق تقييم FIFO للمخزون مقابل رصيد حساب المخزون في GL',
        detail: { fifoValuation, inventoryGl, delta: inventoryDelta },
      });
    }

    // 8c) WIP تشغيلي (أوامر مفتوحة) مقابل أستاذ 1320
    const openOrders = await this.prisma.productionOrder.findMany({
      where: { status: { in: ['RELEASED', 'IN_PROGRESS', 'COMPLETED'] } },
      select: { id: true, number: true, wipBalance: true, status: true },
    });
    const opsWip = roundMoney(openOrders.reduce((s, o) => s + Number(o.wipBalance || 0), 0));
    const wipAccount = await this.prisma.account.findUnique({ where: { code: '1320' } });
    let wipGl = 0;
    if (wipAccount) wipGl = fromCents(await this.accountNetCents(wipAccount.id));
    const wipDelta = roundMoney(opsWip - wipGl);
    if (toCents(wipDelta) !== 0) {
      issues.push({
        code: 'WIP_OPS_VS_GL',
        severity: toCents(Math.abs(wipDelta)) > 100 ? 'warn' : 'info',
        message: 'فرق WIP التشغيلي مقابل رصيد حساب 1320',
        detail: { opsWip, wipGl, delta: wipDelta, openOrderCount: openOrders.length },
      });
    }
    const closedWithWip = await this.prisma.productionOrder.count({
      where: { status: 'CLOSED', wipBalance: { not: 0 } },
    });
    if (closedWithWip) {
      issues.push({
        code: 'CLOSED_ORDER_WITH_WIP',
        severity: 'error',
        message: `${closedWithWip} أمر مغلق برصيد WIP غير صفري`,
      });
    }

    const stockAdjMissing: { reference: string; value: number }[] = [];
    const adjMoves = await this.prisma.stockMovement.findMany({
      where: { type: 'ADJUSTMENT', reference: { startsWith: 'ADJ-' } },
      select: { reference: true, quantity: true, unitCost: true },
      take: 400,
      orderBy: { createdAt: 'desc' },
    });
    const adjByRef = new Map<string, number>();
    for (const m of adjMoves) {
      if (!m.reference) continue;
      adjByRef.set(
        m.reference,
        roundMoney((adjByRef.get(m.reference) || 0) + Number(m.quantity) * Number(m.unitCost || 0)),
      );
    }
    for (const [reference, value] of adjByRef) {
      if (toCents(value) === 0) continue;
      const posted = entries.some(
        (e) =>
          e.sourceType === AccountingEvent.STOCK_ADJUSTMENT
          && e.status === JournalEntryStatus.POSTED
          && !e.reversesEntryId
          && isDocumentSourceId(reference, e.sourceId),
      );
      if (!posted) {
        stockAdjMissing.push({ reference, value });
        issues.push({
          code: 'STOCK_ADJ_MISSING_GL',
          severity: 'warn',
          message: `تسوية مخزون ${reference} بلا قيد`,
          detail: { reference, value },
        });
      }
    }

    const scrapMissing: { id: string; number: string; amount: number }[] = [];
    const scraps = await this.prisma.scrapSale.findMany({
      select: { id: true, number: true, amount: true },
      take: 200,
      orderBy: { createdAt: 'desc' },
    });
    for (const scrap of scraps) {
      if (toCents(scrap.amount) === 0) continue;
      const posted = entries.some(
        (e) =>
          e.sourceType === AccountingEvent.SCRAP_SALE
          && e.status === JournalEntryStatus.POSTED
          && !e.reversesEntryId
          && isDocumentSourceId(scrap.id, e.sourceId),
      );
      if (!posted) {
        scrapMissing.push(scrap);
        issues.push({
          code: 'SCRAP_SALE_MISSING_GL',
          severity: 'warn',
          message: `بيع خردة ${scrap.number} بلا قيد`,
          detail: scrap,
        });
      }
    }

    // 9) حركات نقدية يدوية بلا قيد / قيود نقدية بلا مصدر تشغيلي
    const recentTxns = await this.prisma.cashTransaction.findMany({
      orderBy: { createdAt: 'desc' },
      take: 300,
      select: {
        id: true,
        reference: true,
        direction: true,
        amount: true,
        accountId: true,
        description: true,
        createdAt: true,
      },
    });
    const cashOpsMissingGl: { id: string; direction: CashDirection; amount: number; reason: string }[] = [];
    for (const txn of recentTxns) {
      // تحويل: القيد على مفتاح CTF وليس على id الحركة
      if (txn.reference?.startsWith('CTF-')) {
        const xfer = entries.find(
          (e) =>
            e.sourceType === AccountingEvent.CASH_TRANSFER
            && e.status === JournalEntryStatus.POSTED
            && !e.reversesEntryId
            && isDocumentSourceId(txn.reference!, e.sourceId),
        );
        if (!xfer) {
          cashOpsMissingGl.push({
            id: txn.id,
            direction: txn.direction,
            amount: txn.amount,
            reason: `تحويل ${txn.reference} بلا قيد CASH_TRANSFER نشط`,
          });
        }
        continue;
      }
      // حركات ناتجة عن تحصيل/سداد/مصروف/شيك — لها أحداث أخرى
      if (txn.reference && !txn.reference.startsWith('CTF-')) {
        continue;
      }
      const event =
        txn.direction === CashDirection.IN ? AccountingEvent.CASH_TXN_IN : AccountingEvent.CASH_TXN_OUT;
      const posted = entries.find(
        (e) =>
          e.sourceType === event
          && e.status === JournalEntryStatus.POSTED
          && !e.reversesEntryId
          && isDocumentSourceId(txn.id, e.sourceId),
      );
      if (!posted) {
        cashOpsMissingGl.push({
          id: txn.id,
          direction: txn.direction,
          amount: txn.amount,
          reason: 'حركة نقدية يدوية بلا قيد مرحّل',
        });
      }
    }
    for (const row of cashOpsMissingGl.slice(0, 40)) {
      issues.push({
        code: 'CASH_TXN_MISSING_GL',
        severity: 'warn',
        message: row.reason,
        detail: row,
      });
    }

    const glOrphans: { entryId: string; number: string; sourceType: string; sourceId: string | null }[] = [];
    for (const entry of entries) {
      if (entry.status !== JournalEntryStatus.POSTED || entry.reversesEntryId) continue;
      if (!entry.sourceId || entry.sourceId.startsWith('REV-')) continue;
      if (!CASH_GL_EVENTS.includes(entry.sourceType)) continue;

      if (entry.sourceType === AccountingEvent.CASH_TXN_IN || entry.sourceType === AccountingEvent.CASH_TXN_OUT) {
        const docId = entry.sourceId.split('#v')[0];
        const exists = await this.prisma.cashTransaction.findUnique({ where: { id: docId }, select: { id: true } });
        if (!exists) {
          glOrphans.push({
            entryId: entry.id,
            number: entry.number,
            sourceType: entry.sourceType,
            sourceId: entry.sourceId,
          });
        }
      }
      if (entry.sourceType === AccountingEvent.CASH_TRANSFER) {
        const key = entry.sourceId.split('#v')[0];
        const count = await this.prisma.cashTransaction.count({ where: { reference: key } });
        if (count < 2) {
          glOrphans.push({
            entryId: entry.id,
            number: entry.number,
            sourceType: entry.sourceType,
            sourceId: entry.sourceId,
          });
        }
      }
      if (entry.sourceType === AccountingEvent.SALE_RECEIPT) {
        const docId = entry.sourceId.split('#v')[0];
        const exists = await this.prisma.receipt.findUnique({ where: { id: docId }, select: { id: true } });
        if (!exists) {
          glOrphans.push({
            entryId: entry.id,
            number: entry.number,
            sourceType: entry.sourceType,
            sourceId: entry.sourceId,
          });
        }
      }
      if (entry.sourceType === AccountingEvent.PURCHASE_PAYMENT) {
        const docId = entry.sourceId.split('#v')[0];
        const exists = await this.prisma.payment.findUnique({ where: { id: docId }, select: { id: true } });
        if (!exists) {
          glOrphans.push({
            entryId: entry.id,
            number: entry.number,
            sourceType: entry.sourceType,
            sourceId: entry.sourceId,
          });
        }
      }
    }
    for (const row of glOrphans.slice(0, 40)) {
      issues.push({
        code: 'GL_WITHOUT_OPS_SOURCE',
        severity: 'warn',
        message: `قيد ${row.number} بلا مصدر تشغيلي`,
        detail: row,
      });
    }

    // قيود يدوية مسودة تنتظر الاعتماد
    const draftManual = await this.prisma.journalEntry.findMany({
      where: { status: JournalEntryStatus.DRAFT },
      select: { id: true, number: true, entryDate: true, description: true, sourceType: true },
      take: 50,
      orderBy: { entryDate: 'desc' },
    });
    if (draftManual.length) {
      issues.push({
        code: 'DRAFT_JOURNALS_PENDING',
        severity: 'warn',
        message: `${draftManual.length} قيد مسودة ينتظر الاعتماد/الترحيل`,
        detail: draftManual.slice(0, 20),
      });
    }

    // قيود مرحّلة بتاريخ داخل فترة مقفلة (يجب ألا تحدث عادةً — تنبيه مراجعة)
    const closedPeriods = await this.prisma.fiscalPeriod.findMany({
      where: { closedAt: { not: null } },
      select: { year: true, month: true },
    });
    const closedSet = new Set(closedPeriods.map((p) => `${p.year}-${p.month}`));
    const inClosed = entries.filter((e) => closedSet.has(`${e.fiscalYear}-${e.fiscalMonth}`)).slice(0, 30);
    if (inClosed.length) {
      issues.push({
        code: 'POSTED_IN_CLOSED_PERIOD',
        severity: 'warn',
        message: `${inClosed.length} قيد مرحّل بتاريخ داخل فترة مقفلة — راجع السياسة أو إعادة الفتح`,
        detail: inClosed.map((e) => ({ id: e.id, number: e.number, fiscalYear: e.fiscalYear, fiscalMonth: e.fiscalMonth })),
      });
    }

    // فواتير بيع مؤكدة بلا قيد محاسبي
    const saleGlIds = new Set(
      (
        await this.prisma.journalEntry.findMany({
          where: { sourceType: AccountingEvent.SALE_CONFIRM, status: { in: LEDGER_STATUSES } },
          select: { sourceId: true },
        })
      )
        .map((e) => (e.sourceId || '').split('#')[0])
        .filter(Boolean),
    );
    const salesNoGl = (
      await this.prisma.salesInvoice.findMany({
        where: { status: { notIn: ['DRAFT', 'CANCELLED'] } },
        select: { id: true, number: true, invoiceDate: true, total: true },
        orderBy: { invoiceDate: 'desc' },
        take: 200,
      })
    ).filter((s) => !saleGlIds.has(s.id));
    if (salesNoGl.length) {
      issues.push({
        code: 'SALE_MISSING_GL',
        severity: 'error',
        message: `${salesNoGl.length} فاتورة بيع بلا قيد محاسبي`,
        detail: salesNoGl.slice(0, 20),
      });
    }

    const purchaseGlIds = new Set(
      (
        await this.prisma.journalEntry.findMany({
          where: { sourceType: AccountingEvent.PURCHASE_CONFIRM, status: { in: LEDGER_STATUSES } },
          select: { sourceId: true },
        })
      )
        .map((e) => (e.sourceId || '').split('#')[0])
        .filter(Boolean),
    );
    const purchasesNoGl = (
      await this.prisma.purchaseInvoice.findMany({
        where: { status: { notIn: ['DRAFT', 'CANCELLED'] } },
        select: { id: true, number: true, invoiceDate: true, total: true },
        orderBy: { invoiceDate: 'desc' },
        take: 200,
      })
    ).filter((p) => !purchaseGlIds.has(p.id));
    if (purchasesNoGl.length) {
      issues.push({
        code: 'PURCHASE_MISSING_GL',
        severity: 'error',
        message: `${purchasesNoGl.length} فاتورة شراء بلا ربط محاسبي/قيد`,
        detail: purchasesNoGl.slice(0, 20),
      });
    }

    // أحداث محاسبية بلا إعداد ربط
    const requiredEvents: AccountingEvent[] = [
      AccountingEvent.SALE_CONFIRM,
      AccountingEvent.PURCHASE_CONFIRM,
      AccountingEvent.SALE_RECEIPT,
      AccountingEvent.PURCHASE_PAYMENT,
      AccountingEvent.EXPENSE_CREATE,
      AccountingEvent.DEPRECIATION,
      AccountingEvent.CASH_TXN_IN,
      AccountingEvent.CASH_TXN_OUT,
      AccountingEvent.CASH_TRANSFER,
      AccountingEvent.CHECK_RECEIVE_IN,
      AccountingEvent.CHECK_ISSUE_OUT,
      AccountingEvent.CHECK_CLEAR_IN,
      AccountingEvent.CHECK_CLEAR_OUT,
      AccountingEvent.PAYROLL_PAYMENT,
    ];
    const mappings = await this.prisma.accountMapping.findMany({
      where: { event: { in: requiredEvents } },
      select: { event: true, lines: { select: { id: true } } },
    });
    const mapped = new Set(mappings.filter((m) => m.lines.length > 0).map((m) => m.event));
    const missingMaps = requiredEvents.filter((e) => !mapped.has(e));
    if (missingMaps.length) {
      issues.push({
        code: 'MISSING_ACCOUNT_MAPPING',
        severity: 'warn',
        message: `${missingMaps.length} حدث محاسبي بدون إعداد ربط حسابات`,
        detail: missingMaps,
      });
    }

    const matchedCash = cashCompare.filter((c) => toCents(c.delta) === 0);
    const mismatchedCash = cashCompare.filter((c) => toCents(c.delta) !== 0);

    const errors = issues.filter((i) => i.severity === 'error').length;
    const warns = issues.filter((i) => i.severity === 'warn').length;

    return {
      generatedAt: new Date().toISOString(),
      title: 'مركز الرقابة والمراجعة',
      summary: {
        postedOrReversedEntries: entries.length,
        unbalancedEntries: unbalanced,
        trialBalanceBalanced: tbDebit === tbCredit,
        draftJournalsPending: draftManual.length,
        salesMissingGl: salesNoGl.length,
        purchasesMissingGl: purchasesNoGl.length,
        missingMappings: missingMaps.length,
        tbDebitCents: tbDebit,
        tbCreditCents: tbCredit,
        draftDebit: draftCents._sum.debit || 0,
        draftCredit: draftCents._sum.credit || 0,
        cashAccountsMatched: matchedCash.length,
        cashAccountsMismatched: mismatchedCash.length,
        cashOpsMissingGl: cashOpsMissingGl.length,
        glWithoutOpsSource: glOrphans.length,
        fifoInventoryValuation: fifoValuation,
        inventoryGl,
        inventoryFifoVsGlDelta: inventoryDelta,
        openFifoLayers,
        openFifoQty,
        negativeStockCount: negativeStock.length,
        stockAdjMissingGl: stockAdjMissing.length,
        scrapMissingGl: scrapMissing.length,
        opsWip,
        wipGl,
        wipOpsVsGlDelta: wipDelta,
        openProductionOrders: openOrders.length,
        closedOrdersWithWip: closedWithWip,
        errorCount: errors,
        warnCount: warns,
        infoCount: issues.length - errors - warns,
      },
      arParty,
      apParty,
      cashCompare,
      matchedCash,
      mismatchedCash,
      cashOpsMissingGl,
      glOrphans,
      customerCompare,
      supplierCompare,
      inventory: {
        gl: inventoryGl,
        fifoValuation,
        delta: inventoryDelta,
        openFifoLayers,
        openFifoQty,
        negativeStock,
        stockAdjMissingGl: stockAdjMissing,
        scrapMissingGl: scrapMissing,
      },
      inventoryGl,
      wip: {
        opsWip,
        wipGl,
        delta: wipDelta,
        openOrders,
        closedOrdersWithWip: closedWithWip,
      },
      issues,
      assumptions: [
        'الأرصدة التشغيلية (Customer/Supplier/CashAccount) مصدر حقيقة للعمليات؛ GL طبقة محاسبية إضافية.',
        'الفروق info متوقعة قبل ترحيل تاريخي كامل أو قبل ربط كل الخزائن بـ Account.cashAccountId.',
        'حركات reference (تحصيل/سداد/شيك) تُرحَّل بأحداثها الخاصة وليس CASH_TXN.',
        'تقييم المخزون التشغيلي = طبقات FIFO المتبقية؛ GL من حساب 1300 بعد ترحيل المشتريات/المبيعات/التسويات.',
        'تحويل المخازن بحساب مخزون موحّد بلا قيد GL (لا تغيّر ملكية).',
        'WIP التشغيلي = مجموع wipBalance لأوامر RELEASED/IN_PROGRESS/COMPLETED؛ GL من حساب 1320.',
        'التقرير للقراءة فقط — لا يصحّح أرصدة تلقائياً.',
        'مرتجع المبيعات التشغيلي قد يمثل خردة/استهلاك وليس إشعار دائن تقليدي.',
        'قائمة التدفقات وإقفال السنة مبسّطان من قيود GL.',
        'التزامن متعدد العمال على Turso غير مُختبَر في هذه البيئة.',
      ],
    };
  }
}
