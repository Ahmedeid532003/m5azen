/**
 * المرحلة 2A: ربط مبيعات/مشتريات/مرتجعات بالمحرك المحاسبي
 * قاعدة معزولة — لا تلمس dev.db
 */
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AccountingEvent,
  InvoiceStatus,
  JournalEntryStatus,
  PrismaClient,
} from '@prisma/client';
import { seedDefaultChartAndMappings } from '../src/accounting/mapping.service';
import { QueueService } from '../src/accounting/queue.service';
import { JournalService } from '../src/accounting/journal.service';
import { MappingService } from '../src/accounting/mapping.service';
import { PostingService } from '../src/accounting/posting.service';
import { AuditService } from '../src/accounting/audit.service';
import { CogsLockService } from '../src/accounting/cogs-lock.service';
import { CogsReconcileService } from '../src/accounting/cogs-reconcile.service';
import { SequenceService } from '../src/common/sequence.service';
import { SalesService } from '../src/sales/sales.service';
import { PurchasesService } from '../src/purchases/purchases.service';
import { assertBalanced, toCents } from '../src/accounting/money';
import { findActiveDocumentEntry, isSaleFinancialChange } from '../src/accounting/document-gl';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testDb = path.join(__dirname, '../prisma/accounting-sp-test.db');

process.env.TURSO_DATABASE_URL = '';
process.env.DATABASE_URL = `file:${testDb}`;

const prisma = new PrismaClient({ datasources: { db: { url: `file:${testDb}` } } });
const sequence = new SequenceService(prisma as never);
const audit = new AuditService(prisma as never);
const queue = new QueueService(prisma as never);
const journals = new JournalService(prisma as never, sequence, audit);
const mappings = new MappingService(prisma as never, audit);
const posting = new PostingService(prisma as never, journals, mappings, queue);
const cogsLock = new CogsLockService(prisma as never);
const cogsReconcile = new CogsReconcileService(prisma as never, cogsLock, posting, queue);
const sales = new SalesService(prisma as never, sequence, posting, cogsReconcile, queue);
const purchases = new PurchasesService(prisma as never, sequence, posting, queue);

async function wipe() {
  await prisma.journalLine.deleteMany();
  await prisma.accountingPostQueue.updateMany({ data: { postedEntryId: null } });
  await prisma.accountingPostQueue.deleteMany();
  await prisma.journalEntry.updateMany({ data: { reversesEntryId: null } });
  await prisma.journalEntry.deleteMany();
  await prisma.accountingCogsDirty.deleteMany().catch(() => null);
  await prisma.accountingCogsLock.deleteMany().catch(() => null);
  await prisma.receipt.deleteMany().catch(() => null);
  await prisma.payment.deleteMany().catch(() => null);
  await prisma.salesReturnLine.deleteMany().catch(() => null);
  await prisma.purchaseReturnLine.deleteMany().catch(() => null);
  await prisma.salesReturn.deleteMany().catch(() => null);
  await prisma.purchaseReturn.deleteMany().catch(() => null);
  await prisma.salesInvoiceLine.deleteMany().catch(() => null);
  await prisma.purchaseInvoiceLine.deleteMany().catch(() => null);
  await prisma.salesInvoice.deleteMany().catch(() => null);
  await prisma.purchaseInvoice.deleteMany().catch(() => null);
  await prisma.stockMovement.deleteMany().catch(() => null);
  await prisma.stockBalance.deleteMany().catch(() => null);
  await prisma.cashTransaction.deleteMany().catch(() => null);
  await prisma.customer.deleteMany().catch(() => null);
  await prisma.supplier.deleteMany().catch(() => null);
  await prisma.product.deleteMany().catch(() => null);
  await prisma.warehouse.deleteMany().catch(() => null);
  await prisma.payMethod.deleteMany().catch(() => null);
  await prisma.cashAccount.deleteMany().catch(() => null);
  await prisma.accountMappingLine.deleteMany();
  await prisma.accountMapping.deleteMany();
  await prisma.account.updateMany({ data: { parentId: null, cashAccountId: null, costCenterId: null } });
  await prisma.account.deleteMany();
  await prisma.sequence.deleteMany().catch(() => null);
  await seedDefaultChartAndMappings(prisma);
}

async function seedParty() {
  const warehouse = await prisma.warehouse.create({ data: { code: `W${Date.now()}`, name: 'مخزن' } });
  const product = await prisma.product.create({
    data: { sku: `P${Date.now()}`, name: 'صنف', costPrice: 10, salePrice: 50 },
  });
  await prisma.stockBalance.create({
    data: { warehouseId: warehouse.id, productId: product.id, quantity: 1000 },
  });
  const customer = await prisma.customer.create({ data: { code: `C${Date.now()}`, name: 'عميل' } });
  const supplier = await prisma.supplier.create({ data: { code: `S${Date.now()}`, name: 'مورد' } });
  const cash = await prisma.cashAccount.create({
    data: { code: `CA${Date.now()}`, name: 'خزنة', balance: 100000 },
  });
  const glCash = await prisma.account.findUniqueOrThrow({ where: { code: '1100' } });
  await prisma.account.update({ where: { id: glCash.id }, data: { cashAccountId: cash.id } });
  const method = await prisma.payMethod.create({
    data: {
      code: `PM${Date.now()}`,
      name: 'نقدي',
      kind: 'IMMEDIATE',
      cashAccountId: cash.id,
    },
  });
  return { warehouse, product, customer, supplier, cash, method };
}

function assertEntryBalanced(lines: { debit: number; credit: number }[]) {
  assertBalanced(lines);
}

describe('document-gl helpers', () => {
  it('detects financial vs non-financial sale changes', () => {
    const base = {
      customerId: 'c1',
      warehouseId: 'w1',
      subtotal: 100,
      discount: 0,
      tax: 0,
      total: 100,
      lines: [{ productId: 'p1', quantity: 1, unitPrice: 100, unitCost: 10, discount: 0 }],
    };
    assert.equal(isSaleFinancialChange(base, { ...base, notes: 'x' } as any), false);
    assert.equal(isSaleFinancialChange(base, { ...base, total: 110, subtotal: 110 }), true);
    assert.equal(
      isSaleFinancialChange(base, {
        ...base,
        lines: [{ productId: 'p1', quantity: 2, unitPrice: 50, unitCost: 10, discount: 0 }],
      }),
      true,
    );
  });
});

describe('sales & purchases accounting integration', () => {
  before(async () => {
    await prisma.$connect();
    await wipe();
  });

  it('draft sale creates no posted JE; confirm posts once', async () => {
    await wipe();
    const ctx = await seedParty();
    const draft = await sales.create({
      customerId: ctx.customer.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 2, unitPrice: 50 }],
      confirm: false,
    });
    assert.equal(draft.status, InvoiceStatus.DRAFT);
    assert.equal(
      await prisma.journalEntry.count({
        where: { sourceType: AccountingEvent.SALE_CONFIRM, status: JournalEntryStatus.POSTED },
      }),
      0,
    );

    await sales.confirm(draft.id);
    const active = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_CONFIRM, draft.id);
    assert.ok(active);
    assertEntryBalanced(active!.lines!);

    await sales.confirm(draft.id).catch(() => null);
    // confirm of non-draft throws — still one active
    const count = await prisma.journalEntry.count({
      where: {
        sourceType: AccountingEvent.SALE_CONFIRM,
        status: JournalEntryStatus.POSTED,
        reversesEntryId: null,
      },
    });
    assert.equal(count, 1);
  });

  it('create({confirm:true}) posts sale JE', async () => {
    await wipe();
    const ctx = await seedParty();
    const inv = await sales.create({
      customerId: ctx.customer.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 1, unitPrice: 80 }],
      confirm: true,
    });
    assert.notEqual(inv.status, InvoiceStatus.DRAFT);
    const active = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_CONFIRM, inv.id);
    assert.ok(active);
    assert.equal(active!.sourceId, inv.id);
    assertEntryBalanced(active!.lines!);
  });

  it('update draft with confirm posts once', async () => {
    await wipe();
    const ctx = await seedParty();
    const draft = await sales.create({
      customerId: ctx.customer.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 1, unitPrice: 40 }],
    });
    await sales.update(draft.id, {
      customerId: ctx.customer.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 1, unitPrice: 45 }],
      confirm: true,
    });
    const active = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_CONFIRM, draft.id);
    assert.ok(active);
    assertEntryBalanced(active!.lines!);
  });

  it('purchase create confirm and confirm() are idempotent', async () => {
    await wipe();
    const ctx = await seedParty();
    const inv = await purchases.create({
      supplierId: ctx.supplier.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 5, unitCost: 12 }],
      confirm: true,
    });
    const first = await findActiveDocumentEntry(prisma, AccountingEvent.PURCHASE_CONFIRM, inv.id);
    assert.ok(first);
    await posting.postPurchaseConfirm(inv.id);
    const second = await findActiveDocumentEntry(prisma, AccountingEvent.PURCHASE_CONFIRM, inv.id);
    assert.equal(first!.id, second!.id);
    assertEntryBalanced(first!.lines!);
  });

  it('financial revise reverses old JE and posts new versioned source', async () => {
    await wipe();
    const ctx = await seedParty();
    const inv = await sales.create({
      customerId: ctx.customer.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 1, unitPrice: 100 }],
      confirm: true,
    });
    const before = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_CONFIRM, inv.id);
    assert.ok(before);
    const beforeId = before!.id;

    await sales.update(inv.id, {
      customerId: ctx.customer.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 1, unitPrice: 150 }],
      payments: [],
    });

    const old = await prisma.journalEntry.findUnique({ where: { id: beforeId } });
    assert.equal(old!.status, JournalEntryStatus.REVERSED);
    const reversal = await prisma.journalEntry.findFirst({
      where: { reversesEntryId: beforeId, status: JournalEntryStatus.POSTED },
    });
    assert.ok(reversal);
    assert.match(reversal!.sourceId || '', /^REV-/);

    const active = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_CONFIRM, inv.id);
    assert.ok(active);
    assert.notEqual(active!.id, beforeId);
    assert.match(active!.sourceId || '', /#v/);
    assertEntryBalanced(active!.lines!);
  });

  it('non-financial revise keeps confirm JE when totals unchanged', async () => {
    await wipe();
    const ctx = await seedParty();
    const inv = await sales.create({
      customerId: ctx.customer.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 1, unitPrice: 70 }],
      confirm: true,
      notes: 'a',
    });
    const before = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_CONFIRM, inv.id);
    await sales.update(inv.id, {
      customerId: ctx.customer.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 1, unitPrice: 70 }],
      notes: 'b',
      payments: [],
    });
    const after = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_CONFIRM, inv.id);
    assert.equal(before!.id, after!.id);
    assert.equal(before!.status, JournalEntryStatus.POSTED);
  });

  it('remove posted sale reverses GL and does not delete historical JE', async () => {
    await wipe();
    const ctx = await seedParty();
    const inv = await sales.create({
      customerId: ctx.customer.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 1, unitPrice: 55 }],
      confirm: true,
    });
    const before = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_CONFIRM, inv.id);
    assert.ok(before);
    await sales.remove(inv.id);
    const old = await prisma.journalEntry.findUnique({ where: { id: before!.id } });
    assert.equal(old!.status, JournalEntryStatus.REVERSED);
    const active = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_CONFIRM, inv.id);
    assert.equal(active, null);
    assert.ok(await prisma.journalEntry.count({ where: { reversesEntryId: before!.id } }) >= 1);
  });

  it('failed post then queue retry succeeds without duplicate', async () => {
    await wipe();
    const ctx = await seedParty();
    const inv = await sales.create({
      customerId: ctx.customer.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 1, unitPrice: 60 }],
      confirm: true,
    });
    // امسح القيد لمحاكاة فشل ثم إعادة
    const active = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_CONFIRM, inv.id);
    assert.ok(active);
    await prisma.journalLine.deleteMany({ where: { entryId: active!.id } });
    await prisma.journalEntry.delete({ where: { id: active!.id } });

    await queue.enqueue(AccountingEvent.SALE_CONFIRM, inv.id);
    const claimed = await queue.claimNext('t1', 60_000);
    assert.ok(claimed);
    const entry = await posting.processQueueItem(claimed!);
    assert.ok(entry);
    const fresh = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_CONFIRM, inv.id);
    assert.ok(fresh);
    assertEntryBalanced(fresh!.lines!);
    assert.equal(
      await prisma.journalEntry.count({
        where: {
          sourceType: AccountingEvent.SALE_CONFIRM,
          status: JournalEntryStatus.POSTED,
          reversesEntryId: null,
        },
      }),
      1,
    );
  });

  it('concurrent postSaleConfirm yields a single active entry', async () => {
    await wipe();
    const ctx = await seedParty();
    const inv = await sales.create({
      customerId: ctx.customer.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 1, unitPrice: 33 }],
      confirm: true,
    });
    // reverse to allow fresh race on next allocate... actually active exists
    const [a, b] = await Promise.all([
      posting.postSaleConfirm(inv.id),
      posting.postSaleConfirm(inv.id),
    ]);
    assert.equal(a!.id, b!.id);
  });

  it('sales return posts once and reverse keeps history', async () => {
    await wipe();
    const ctx = await seedParty();
    const inv = await sales.create({
      customerId: ctx.customer.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 2, unitPrice: 50 }],
      confirm: true,
    });
    const ret = await prisma.salesReturn.create({
      data: {
        number: `SR-${Date.now()}`,
        salesInvoiceId: inv.id,
        customerId: ctx.customer.id,
        warehouseId: ctx.warehouse.id,
        total: 50,
        lines: {
          create: [{
            productId: ctx.product.id,
            quantity: 1,
            unitPrice: 50,
            unitCost: 10,
            total: 50,
          }],
        },
      },
    });
    const a = await posting.postSaleReturn(ret.id);
    assert.ok(a);
    assertEntryBalanced((a as { lines: { debit: number; credit: number }[] }).lines);
    const b = await posting.postSaleReturn(ret.id);
    assert.equal((a as { id: string }).id, (b as { id: string }).id);

    await posting.reverseActiveDocument(AccountingEvent.SALE_RETURN, ret.id, 'حذف مرتجع اختبار');
    assert.equal(await findActiveDocumentEntry(prisma, AccountingEvent.SALE_RETURN, ret.id), null);
    const original = await prisma.journalEntry.findUnique({ where: { id: (a as { id: string }).id } });
    assert.equal(original!.status, JournalEntryStatus.REVERSED);
  });

  it('purchase return posts once without duplicate', async () => {
    await wipe();
    const ctx = await seedParty();
    const inv = await purchases.create({
      supplierId: ctx.supplier.id,
      warehouseId: ctx.warehouse.id,
      lines: [{ productId: ctx.product.id, quantity: 4, unitCost: 15 }],
      confirm: true,
    });
    const ret = await prisma.purchaseReturn.create({
      data: {
        number: `PR-${Date.now()}`,
        purchaseInvoiceId: inv.id,
        supplierId: ctx.supplier.id,
        warehouseId: ctx.warehouse.id,
        total: 30,
        lines: {
          create: [{ productId: ctx.product.id, quantity: 2, unitCost: 15, total: 30 }],
        },
      },
    });
    const a = await posting.postPurchaseReturn(ret.id);
    assert.ok(a);
    assertEntryBalanced((a as { lines: { debit: number; credit: number }[] }).lines);
    const b = await posting.postPurchaseReturn(ret.id);
    assert.equal((a as { id: string }).id, (b as { id: string }).id);
  });

  it('all recent posted entries stay balanced', async () => {
    const entries = await prisma.journalEntry.findMany({
      where: { status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] } },
      include: { lines: true },
      take: 80,
      orderBy: { createdAt: 'desc' },
    });
    for (const entry of entries) {
      const d = entry.lines.reduce((s, l) => s + toCents(l.debit), 0);
      const c = entry.lines.reduce((s, l) => s + toCents(l.credit), 0);
      assert.equal(d, c, entry.number);
    }
  });
});
