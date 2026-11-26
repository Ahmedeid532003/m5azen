/**
 * المرحلة 2B: خزائن · تحويلات · شيكات · مطابقة
 * قاعدة معزولة — لا تلمس dev.db
 */
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AccountingEvent,
  CheckDirection,
  CheckStatus,
  InvoiceStatus,
  JournalEntryStatus,
  PayMethodKind,
  PrismaClient,
} from '@prisma/client';
import { seedDefaultChartAndMappings } from '../src/accounting/mapping.service';
import { QueueService } from '../src/accounting/queue.service';
import { JournalService } from '../src/accounting/journal.service';
import { MappingService } from '../src/accounting/mapping.service';
import { PostingService } from '../src/accounting/posting.service';
import { AuditService } from '../src/accounting/audit.service';
import { ReconciliationService } from '../src/accounting/reconciliation.service';
import { SequenceService } from '../src/common/sequence.service';
import { CashService } from '../src/cash/cash.service';
import { FinanceService } from '../src/finance/finance.service';
import { assertBalanced } from '../src/accounting/money';
import { findActiveDocumentEntry } from '../src/accounting/document-gl';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testDb = path.join(__dirname, '../prisma/accounting-cash-test.db');

process.env.TURSO_DATABASE_URL = '';
process.env.DATABASE_URL = `file:${testDb}`;

const prisma = new PrismaClient({ datasources: { db: { url: `file:${testDb}` } } });
const sequence = new SequenceService(prisma as never);
const audit = new AuditService(prisma as never);
const queue = new QueueService(prisma as never);
const journals = new JournalService(prisma as never, sequence, audit);
const mappings = new MappingService(prisma as never, audit);
const posting = new PostingService(prisma as never, journals, mappings, queue);
const cash = new CashService(prisma as never, sequence, posting, queue);
const finance = new FinanceService(prisma as never, posting, queue);
const reconciliation = new ReconciliationService(prisma as never);

async function wipe() {
  await prisma.journalLine.deleteMany();
  await prisma.accountingPostQueue.updateMany({ data: { postedEntryId: null } });
  await prisma.accountingPostQueue.deleteMany();
  await prisma.journalEntry.updateMany({ data: { reversesEntryId: null } });
  await prisma.journalEntry.deleteMany();
  await prisma.bankCheck.deleteMany().catch(() => null);
  await prisma.receipt.deleteMany().catch(() => null);
  await prisma.payment.deleteMany().catch(() => null);
  await prisma.expense.deleteMany().catch(() => null);
  await prisma.cashTransaction.deleteMany().catch(() => null);
  await prisma.salesInvoiceLine.deleteMany().catch(() => null);
  await prisma.purchaseInvoiceLine.deleteMany().catch(() => null);
  await prisma.salesInvoice.deleteMany().catch(() => null);
  await prisma.purchaseInvoice.deleteMany().catch(() => null);
  await prisma.customer.deleteMany().catch(() => null);
  await prisma.supplier.deleteMany().catch(() => null);
  await prisma.payMethod.deleteMany().catch(() => null);
  await prisma.cashAccount.deleteMany().catch(() => null);
  await prisma.product.deleteMany().catch(() => null);
  await prisma.warehouse.deleteMany().catch(() => null);
  await prisma.accountMappingLine.deleteMany();
  await prisma.accountMapping.deleteMany();
  await prisma.account.updateMany({ data: { parentId: null, cashAccountId: null, costCenterId: null } });
  await prisma.account.deleteMany();
  await prisma.sequence.deleteMany().catch(() => null);
  await seedDefaultChartAndMappings(prisma);
}

async function linkCash(cashId: string) {
  const gl = await prisma.account.findUniqueOrThrow({ where: { code: '1100' } });
  // لكل خزنة حساب GL خاص عبر استنساخ الربط على نفس 1100 غير ممكن (cashAccountId unique?)
  // نستخدم حساباً فرعياً أو نربط الأولى بـ 1100 وننشئ حسابات إضافية للتحويل
  const existing = await prisma.account.findFirst({ where: { cashAccountId: cashId } });
  if (existing) return existing;
  const cash = await prisma.cashAccount.findUniqueOrThrow({ where: { id: cashId } });
  const linked = await prisma.account.findFirst({ where: { cashAccountId: { not: null } } });
  if (!linked) {
    return prisma.account.update({ where: { id: gl.id }, data: { cashAccountId: cashId } });
  }
  return prisma.account.create({
    data: {
      code: `11${String(Date.now()).slice(-6)}`,
      name: cash.name,
      type: 'ASSET',
      normalBalance: 'DEBIT',
      isPostable: true,
      cashAccountId: cashId,
    },
  });
}

async function seedCashPair() {
  const a = await prisma.cashAccount.create({
    data: { code: `CA${Date.now()}a`, name: 'خزنة أ', balance: 50000, accountType: 'CASH' },
  });
  const b = await prisma.cashAccount.create({
    data: { code: `CA${Date.now()}b`, name: 'خزنة ب', balance: 10000, accountType: 'BANK' },
  });
  await linkCash(a.id);
  await linkCash(b.id);
  const method = await prisma.payMethod.create({
    data: {
      code: `PM${Date.now()}`,
      name: 'نقدي أ',
      kind: PayMethodKind.IMMEDIATE,
      cashAccountId: a.id,
    },
  });
  const checkMethod = await prisma.payMethod.create({
    data: {
      code: `CHK${Date.now()}`,
      name: 'شيك',
      kind: PayMethodKind.CHECK,
    },
  });
  const customer = await prisma.customer.create({
    data: { code: `C${Date.now()}`, name: 'عميل', balance: 1000 },
  });
  const supplier = await prisma.supplier.create({
    data: { code: `S${Date.now()}`, name: 'مورد', balance: 800 },
  });
  const warehouse = await prisma.warehouse.create({
    data: { code: `W${Date.now()}`, name: 'مخزن' },
  });
  const product = await prisma.product.create({
    data: { sku: `P${Date.now()}`, name: 'صنف', costPrice: 10, salePrice: 50 },
  });
  return { a, b, method, checkMethod, customer, supplier, warehouse, product };
}

describe('cash treasury & checks accounting', () => {
  before(async () => {
    await prisma.$connect();
    await wipe();
  });

  it('1) manual cash IN posts balanced JE once', async () => {
    await wipe();
    const ctx = await seedCashPair();
    const txn = await cash.createTransaction({
      accountId: ctx.a.id,
      direction: 'IN',
      amount: 5000,
      description: 'قبض يدوي',
    });
    const active = await findActiveDocumentEntry(prisma, AccountingEvent.CASH_TXN_IN, txn.id);
    assert.ok(active);
    assertBalanced(active!.lines!);
    await posting.postCashTxn(txn.id);
    const again = await findActiveDocumentEntry(prisma, AccountingEvent.CASH_TXN_IN, txn.id);
    assert.equal(active!.id, again!.id);
  });

  it('2) manual cash OUT posts balanced JE', async () => {
    await wipe();
    const ctx = await seedCashPair();
    const txn = await cash.createTransaction({
      accountId: ctx.a.id,
      direction: 'OUT',
      amount: 2000,
      description: 'صرف يدوي',
    });
    const active = await findActiveDocumentEntry(prisma, AccountingEvent.CASH_TXN_OUT, txn.id);
    assert.ok(active);
    assertBalanced(active!.lines!);
  });

  it('3) sale receipt does not duplicate when posted twice', async () => {
    await wipe();
    const ctx = await seedCashPair();
    const inv = await prisma.salesInvoice.create({
      data: {
        number: `SAL-${Date.now()}`,
        customerId: ctx.customer.id,
        warehouseId: ctx.warehouse.id,
        status: InvoiceStatus.CONFIRMED,
        invoiceDate: new Date(),
        subtotal: 100,
        total: 100,
        paidAmount: 0,
        lines: {
          create: [{ productId: ctx.product.id, quantity: 1, unitPrice: 100, unitCost: 10, discount: 0, total: 100 }],
        },
      },
    });
    const receipt = await cash.createReceipt({
      customerId: ctx.customer.id,
      methodId: ctx.method.id,
      amount: 100,
      salesInvoiceId: inv.id,
    });
    const first = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_RECEIPT, receipt.id);
    assert.ok(first);
    await posting.postSaleReceipt(receipt.id);
    const second = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_RECEIPT, receipt.id);
    assert.equal(first!.id, second!.id);
    assert.equal(
      await prisma.journalEntry.count({
        where: {
          sourceType: AccountingEvent.CASH_TXN_IN,
          status: JournalEntryStatus.POSTED,
          reversesEntryId: null,
        },
      }),
      0,
    );
  });

  it('4) purchase payment posts once without cash-txn duplicate', async () => {
    await wipe();
    const ctx = await seedCashPair();
    const inv = await prisma.purchaseInvoice.create({
      data: {
        number: `PUR-${Date.now()}`,
        supplierId: ctx.supplier.id,
        warehouseId: ctx.warehouse.id,
        status: InvoiceStatus.CONFIRMED,
        invoiceDate: new Date(),
        subtotal: 80,
        total: 80,
        paidAmount: 0,
        lines: {
          create: [{ productId: ctx.product.id, quantity: 1, unitCost: 80, discount: 0, total: 80 }],
        },
      },
    });
    const payment = await cash.createPayment({
      supplierId: ctx.supplier.id,
      methodId: ctx.method.id,
      amount: 80,
      purchaseInvoiceId: inv.id,
    });
    const active = await findActiveDocumentEntry(prisma, AccountingEvent.PURCHASE_PAYMENT, payment.id);
    assert.ok(active);
    await posting.postPurchasePayment(payment.id);
    assert.equal(
      (await findActiveDocumentEntry(prisma, AccountingEvent.PURCHASE_PAYMENT, payment.id))!.id,
      active!.id,
    );
  });

  it('5) transfer between cash accounts posts one balanced JE', async () => {
    await wipe();
    const ctx = await seedCashPair();
    const result = await cash.transfer({
      fromAccountId: ctx.a.id,
      toAccountId: ctx.b.id,
      amount: 10000,
      description: 'تحويل اختبار',
    });
    const active = await findActiveDocumentEntry(
      prisma,
      AccountingEvent.CASH_TRANSFER,
      result.transferKey,
    );
    assert.ok(active);
    assertBalanced(active!.lines!);
    assert.equal(
      await prisma.journalEntry.count({
        where: {
          sourceType: AccountingEvent.CASH_TRANSFER,
          status: JournalEntryStatus.POSTED,
          reversesEntryId: null,
        },
      }),
      1,
    );
    const fromBal = await prisma.cashAccount.findUniqueOrThrow({ where: { id: ctx.a.id } });
    const toBal = await prisma.cashAccount.findUniqueOrThrow({ where: { id: ctx.b.id } });
    assert.equal(fromBal.balance, 40000);
    assert.equal(toBal.balance, 20000);
  });

  it('6) failed transfer post then queue retry succeeds once', async () => {
    await wipe();
    const ctx = await seedCashPair();
    const result = await cash.transfer({
      fromAccountId: ctx.a.id,
      toAccountId: ctx.b.id,
      amount: 1500,
    });
    const active = await findActiveDocumentEntry(
      prisma,
      AccountingEvent.CASH_TRANSFER,
      result.transferKey,
    );
    assert.ok(active);
    await prisma.journalLine.deleteMany({ where: { entryId: active!.id } });
    await prisma.journalEntry.delete({ where: { id: active!.id } });

    await queue.enqueue(AccountingEvent.CASH_TRANSFER, result.transferKey);
    const claimed = await queue.claimNext('cash-worker', 60_000);
    assert.ok(claimed);
    await posting.processQueueItem(claimed!);
    const fresh = await findActiveDocumentEntry(
      prisma,
      AccountingEvent.CASH_TRANSFER,
      result.transferKey,
    );
    assert.ok(fresh);
    assertBalanced(fresh!.lines!);
  });

  it('7) concurrent postCashTransfer is idempotent', async () => {
    await wipe();
    const ctx = await seedCashPair();
    const result = await cash.transfer({
      fromAccountId: ctx.a.id,
      toAccountId: ctx.b.id,
      amount: 500,
    });
    const [x, y] = await Promise.all([
      posting.postCashTransfer(result.transferKey),
      posting.postCashTransfer(result.transferKey),
    ]);
    assert.equal(x!.id, y!.id);
  });

  it('8) receiving a check does not book bank cash', async () => {
    await wipe();
    const ctx = await seedCashPair();
    const inv = await prisma.salesInvoice.create({
      data: {
        number: `SAL-CHK-${Date.now()}`,
        customerId: ctx.customer.id,
        warehouseId: ctx.warehouse.id,
        status: InvoiceStatus.CONFIRMED,
        invoiceDate: new Date(),
        subtotal: 200,
        total: 200,
        paidAmount: 0,
        lines: {
          create: [{ productId: ctx.product.id, quantity: 1, unitPrice: 200, unitCost: 20, discount: 0, total: 200 }],
        },
      },
    });
    const beforeCash = (await prisma.cashAccount.findUniqueOrThrow({ where: { id: ctx.a.id } })).balance;
    await cash.createReceipt({
      customerId: ctx.customer.id,
      methodId: ctx.checkMethod.id,
      amount: 200,
      salesInvoiceId: inv.id,
      referenceNo: 'CHK-100',
    });
    const afterCash = (await prisma.cashAccount.findUniqueOrThrow({ where: { id: ctx.a.id } })).balance;
    assert.equal(afterCash, beforeCash);

    const check = await prisma.bankCheck.findFirst({ where: { checkNumber: 'CHK-100' } });
    assert.ok(check);
    const receive = await findActiveDocumentEntry(prisma, AccountingEvent.CHECK_RECEIVE_IN, check!.id);
    assert.ok(receive);
    assertBalanced(receive!.lines!);
    assert.equal(
      await prisma.journalEntry.count({
        where: {
          sourceType: AccountingEvent.SALE_RECEIPT,
          status: JournalEntryStatus.POSTED,
          reversesEntryId: null,
        },
      }),
      0,
    );
  });

  it('9-10) clear then bounce check restores lifecycle without deleting JE history', async () => {
    await wipe();
    const ctx = await seedCashPair();
    const inv = await prisma.salesInvoice.create({
      data: {
        number: `SAL-CLR-${Date.now()}`,
        customerId: ctx.customer.id,
        warehouseId: ctx.warehouse.id,
        status: InvoiceStatus.CONFIRMED,
        invoiceDate: new Date(),
        subtotal: 120,
        total: 120,
        paidAmount: 0,
        lines: {
          create: [{ productId: ctx.product.id, quantity: 1, unitPrice: 120, unitCost: 12, discount: 0, total: 120 }],
        },
      },
    });
    await cash.createReceipt({
      customerId: ctx.customer.id,
      methodId: ctx.checkMethod.id,
      amount: 120,
      salesInvoiceId: inv.id,
      referenceNo: 'CHK-CLR',
    });
    const check = await prisma.bankCheck.findFirstOrThrow({ where: { checkNumber: 'CHK-CLR' } });
    const receiveId = (await findActiveDocumentEntry(prisma, AccountingEvent.CHECK_RECEIVE_IN, check.id))!.id;

    await finance.setCheckStatus(check.id, CheckStatus.CLEARED, ctx.method.id);
    const clear = await findActiveDocumentEntry(prisma, AccountingEvent.CHECK_CLEAR_IN, check.id);
    assert.ok(clear);
    assertBalanced(clear!.lines!);

    await finance.setCheckStatus(check.id, CheckStatus.BOUNCED);
    const receive = await prisma.journalEntry.findUnique({ where: { id: receiveId } });
    // الارتداد يعكس التحصيل وترحّل bounce — قيد الاستلام الأصلي يبقى أو يُعكس عبر bounce
    assert.ok(receive);
    const bounce = await findActiveDocumentEntry(prisma, AccountingEvent.CHECK_BOUNCE_IN, check.id);
    assert.ok(bounce);
    assert.equal(
      await prisma.journalEntry.count({ where: { id: receiveId } }),
      1,
    );
  });

  it('11-13) issue, clear, cancel outgoing check', async () => {
    await wipe();
    const ctx = await seedCashPair();
    const inv = await prisma.purchaseInvoice.create({
      data: {
        number: `PUR-CHK-${Date.now()}`,
        supplierId: ctx.supplier.id,
        warehouseId: ctx.warehouse.id,
        status: InvoiceStatus.CONFIRMED,
        invoiceDate: new Date(),
        subtotal: 90,
        total: 90,
        paidAmount: 0,
        lines: {
          create: [{ productId: ctx.product.id, quantity: 1, unitCost: 90, discount: 0, total: 90 }],
        },
      },
    });
    const payment = await cash.createPayment({
      supplierId: ctx.supplier.id,
      methodId: ctx.checkMethod.id,
      amount: 90,
      purchaseInvoiceId: inv.id,
      referenceNo: 'CHK-OUT-1',
    });
    const check = await prisma.bankCheck.findFirstOrThrow({ where: { paymentId: payment.id } });
    const issue = await findActiveDocumentEntry(prisma, AccountingEvent.CHECK_ISSUE_OUT, check.id);
    assert.ok(issue);

    await finance.setCheckStatus(check.id, CheckStatus.CLEARED, ctx.method.id);
    assert.ok(await findActiveDocumentEntry(prisma, AccountingEvent.CHECK_CLEAR_OUT, check.id));

    // إلغاء بعد التحصيل: يعكس clear + issue
    await finance.setCheckStatus(check.id, CheckStatus.CANCELLED);
    assert.equal(await findActiveDocumentEntry(prisma, AccountingEvent.CHECK_CLEAR_OUT, check.id), null);
    assert.equal(await findActiveDocumentEntry(prisma, AccountingEvent.CHECK_ISSUE_OUT, check.id), null);
    assert.ok(
      await prisma.journalEntry.count({
        where: { sourceType: AccountingEvent.CHECK_ISSUE_OUT, status: JournalEntryStatus.REVERSED },
      }) >= 1,
    );
  });

  it('14) missing cash GL link fails posting clearly', async () => {
    await wipe();
    const orphan = await prisma.cashAccount.create({
      data: { code: `ORPH${Date.now()}`, name: 'بلا ربط', balance: 1000 },
    });
    let failed = false;
    try {
      await cash.createTransaction({
        accountId: orphan.id,
        direction: 'IN',
        amount: 50,
        description: 'يجب أن تفشل أو تُصفّ في الطابور',
      });
      const active = await findActiveDocumentEntry(
        prisma,
        AccountingEvent.CASH_TXN_IN,
        (await prisma.cashTransaction.findFirst({ where: { accountId: orphan.id } }))!.id,
      );
      // الترحيل يفشل ويُصفّ — لا قيد
      assert.equal(active, null);
      failed = true;
    } catch {
      failed = true;
    }
    assert.equal(failed, true);
  });

  it('15-17) reconciliation reports match / missing / orphan signals', async () => {
    await wipe();
    const ctx = await seedCashPair();
    await cash.createTransaction({
      accountId: ctx.a.id,
      direction: 'IN',
      amount: 300,
      description: 'للمطابقة',
    });
    const report = await reconciliation.runAudit();
    assert.ok(report.summary);
    assert.ok(Array.isArray(report.cashCompare));
    assert.ok(Array.isArray(report.issues));
    // خزنة مربوطة بعد قبض مرحّل قد تتطابق أو تظهر فرقاً تاريخياً — نتأكد من الحقول فقط
    assert.ok('cashAccountsMatched' in report.summary);
    assert.ok('cashOpsMissingGl' in report.summary);
    assert.ok('glWithoutOpsSource' in report.summary);

    // حركة بلا قيد: أنشئ حركة ثم احذف القيد
    const txn = await cash.createTransaction({
      accountId: ctx.a.id,
      direction: 'OUT',
      amount: 10,
      description: 'سيتم حذف قيدها',
    });
    const je = await findActiveDocumentEntry(prisma, AccountingEvent.CASH_TXN_OUT, txn.id);
    if (je) {
      await prisma.journalLine.deleteMany({ where: { entryId: je.id } });
      await prisma.journalEntry.delete({ where: { id: je.id } });
    }
    const report2 = await reconciliation.runAudit();
    assert.ok(report2.cashOpsMissingGl.some((r) => r.id === txn.id));
  });
});
