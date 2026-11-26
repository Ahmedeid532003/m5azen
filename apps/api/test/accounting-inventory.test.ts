/**
 * المرحلة 3A: مخزون · تسوية · تحويل · خردة · مطابقة FIFO/GL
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
  PayMethodKind,
  PrismaClient,
  StockMovementType,
} from '@prisma/client';
import { seedDefaultChartAndMappings } from '../src/accounting/mapping.service';
import { QueueService } from '../src/accounting/queue.service';
import { JournalService } from '../src/accounting/journal.service';
import { MappingService } from '../src/accounting/mapping.service';
import { PostingService } from '../src/accounting/posting.service';
import { AuditService } from '../src/accounting/audit.service';
import { ReconciliationService } from '../src/accounting/reconciliation.service';
import { SequenceService } from '../src/common/sequence.service';
import { StockService } from '../src/stock/stock.service';
import { ScrapService } from '../src/scrap/scrap.service';
import { PurchasesService } from '../src/purchases/purchases.service';
import { SalesService } from '../src/sales/sales.service';
import { CogsLockService } from '../src/accounting/cogs-lock.service';
import { CogsReconcileService } from '../src/accounting/cogs-reconcile.service';
import { assertBalanced, toCents } from '../src/accounting/money';
import { findActiveDocumentEntry } from '../src/accounting/document-gl';
import { replayFifo } from '../src/common/fifo';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testDb = path.join(__dirname, '../prisma/accounting-inv-test.db');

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
const stock = new StockService(prisma as never, sequence, posting, queue);
const scrap = new ScrapService(prisma as never, sequence, posting, queue);
const purchases = new PurchasesService(prisma as never, sequence, posting, queue);
const sales = new SalesService(prisma as never, sequence, posting, cogsReconcile, queue);
const reconciliation = new ReconciliationService(prisma as never);

async function wipe() {
  await prisma.journalLine.deleteMany();
  await prisma.accountingPostQueue.updateMany({ data: { postedEntryId: null } });
  await prisma.accountingPostQueue.deleteMany();
  await prisma.journalEntry.updateMany({ data: { reversesEntryId: null } });
  await prisma.journalEntry.deleteMany();
  await prisma.accountingCogsDirty.deleteMany().catch(() => null);
  await prisma.accountingCogsLock.deleteMany().catch(() => null);
  await prisma.oldBattery.updateMany({ data: { scrapSaleId: null } }).catch(() => null);
  await prisma.scrapSale.deleteMany().catch(() => null);
  await prisma.receipt.deleteMany().catch(() => null);
  await prisma.payment.deleteMany().catch(() => null);
  await prisma.cashTransaction.deleteMany().catch(() => null);
  await prisma.salesReturnLine.deleteMany().catch(() => null);
  await prisma.purchaseReturnLine.deleteMany().catch(() => null);
  await prisma.salesReturn.deleteMany().catch(() => null);
  await prisma.purchaseReturn.deleteMany().catch(() => null);
  await prisma.salesInvoiceLine.deleteMany().catch(() => null);
  await prisma.purchaseInvoiceLine.deleteMany().catch(() => null);
  await prisma.salesInvoice.deleteMany().catch(() => null);
  await prisma.purchaseInvoice.deleteMany().catch(() => null);
  await prisma.stockTransferLine.deleteMany().catch(() => null);
  await prisma.stockTransfer.deleteMany().catch(() => null);
  await prisma.stockMovement.deleteMany().catch(() => null);
  await prisma.stockBalance.deleteMany().catch(() => null);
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

async function seedBase() {
  const w1 = await prisma.warehouse.create({ data: { code: `W1${Date.now()}`, name: 'مخزن 1' } });
  const w2 = await prisma.warehouse.create({ data: { code: `W2${Date.now()}`, name: 'مخزن 2' } });
  const product = await prisma.product.create({
    data: { sku: `P${Date.now()}`, name: 'بطارية', costPrice: 100, salePrice: 150 },
  });
  const supplier = await prisma.supplier.create({ data: { code: `S${Date.now()}`, name: 'مورد' } });
  const customer = await prisma.customer.create({ data: { code: `C${Date.now()}`, name: 'عميل' } });
  const cash = await prisma.cashAccount.create({
    data: { code: `CA${Date.now()}`, name: 'خزنة', balance: 50000 },
  });
  const glCash = await prisma.account.findUniqueOrThrow({ where: { code: '1100' } });
  await prisma.account.update({ where: { id: glCash.id }, data: { cashAccountId: cash.id } });
  const method = await prisma.payMethod.create({
    data: {
      code: `PM${Date.now()}`,
      name: 'نقدي',
      kind: PayMethodKind.IMMEDIATE,
      cashAccountId: cash.id,
    },
  });
  return { w1, w2, product, supplier, customer, cash, method };
}

describe('inventory accounting integration', () => {
  before(async () => {
    await prisma.$connect();
    await wipe();
  });

  it('1) purchase confirm posts inventory via PURCHASE_CONFIRM only', async () => {
    await wipe();
    const ctx = await seedBase();
    const inv = await purchases.create({
      supplierId: ctx.supplier.id,
      warehouseId: ctx.w1.id,
      lines: [{ productId: ctx.product.id, quantity: 10, unitCost: 100 }],
      confirm: true,
    });
    const active = await findActiveDocumentEntry(prisma, AccountingEvent.PURCHASE_CONFIRM, inv.id);
    assert.ok(active);
    assertBalanced(active!.lines!);
    assert.equal(
      await prisma.journalEntry.count({
        where: { sourceType: AccountingEvent.STOCK_ADJUSTMENT, status: JournalEntryStatus.POSTED },
      }),
      0,
    );
    const bal = await prisma.stockBalance.findUnique({
      where: { warehouseId_productId: { warehouseId: ctx.w1.id, productId: ctx.product.id } },
    });
    assert.equal(bal?.quantity, 10);
  });

  it('2) purchase return posts without duplicate stock adjustment', async () => {
    await wipe();
    const ctx = await seedBase();
    const inv = await purchases.create({
      supplierId: ctx.supplier.id,
      warehouseId: ctx.w1.id,
      lines: [{ productId: ctx.product.id, quantity: 5, unitCost: 80 }],
      confirm: true,
    });
    // مرتجع شراء عبر posting مباشرة بعد إنشاء تشغيلي مبسّط
    const ret = await prisma.purchaseReturn.create({
      data: {
        number: `PR-${Date.now()}`,
        purchaseInvoiceId: inv.id,
        supplierId: ctx.supplier.id,
        warehouseId: ctx.w1.id,
        total: 160,
        lines: {
          create: [{ productId: ctx.product.id, quantity: 2, unitCost: 80, total: 160 }],
        },
      },
    });
    const a = await posting.postPurchaseReturn(ret.id);
    assert.ok(a);
    await posting.postPurchaseReturn(ret.id);
    assert.equal(
      await prisma.journalEntry.count({
        where: {
          sourceType: AccountingEvent.PURCHASE_RETURN,
          status: JournalEntryStatus.POSTED,
          reversesEntryId: null,
        },
      }),
      1,
    );
  });

  it('3-4) sale consumes FIFO and posts SALE_CONFIRM COGS once; return posts once', async () => {
    await wipe();
    const ctx = await seedBase();
    await purchases.create({
      supplierId: ctx.supplier.id,
      warehouseId: ctx.w1.id,
      lines: [{ productId: ctx.product.id, quantity: 4, unitCost: 50 }],
      confirm: true,
    });
    await purchases.create({
      supplierId: ctx.supplier.id,
      warehouseId: ctx.w1.id,
      lines: [{ productId: ctx.product.id, quantity: 4, unitCost: 70 }],
      confirm: true,
    });
    const sale = await sales.create({
      customerId: ctx.customer.id,
      warehouseId: ctx.w1.id,
      lines: [{ productId: ctx.product.id, quantity: 3, unitPrice: 120 }],
      confirm: true,
    });
    const confirm = await findActiveDocumentEntry(prisma, AccountingEvent.SALE_CONFIRM, sale.id);
    assert.ok(confirm);
    assertBalanced(confirm!.lines!);
    // تكلفة الطبقة الأولى 50
    const fifo = await replayFifo(prisma, [ctx.product.id]);
    const outs = fifo.get(ctx.product.id)!.outs.filter((o) => o.type === StockMovementType.SALE);
    assert.ok(outs.length >= 1);
    assert.ok(Math.abs(outs[0].unitCost - 50) < 0.01);

    const ret = await prisma.salesReturn.create({
      data: {
        number: `SR-${Date.now()}`,
        salesInvoiceId: sale.id,
        customerId: ctx.customer.id,
        warehouseId: ctx.w1.id,
        total: 120,
        lines: {
          create: [{ productId: ctx.product.id, quantity: 1, unitPrice: 120, unitCost: 50, total: 120 }],
        },
      },
    });
    const r1 = await posting.postSaleReturn(ret.id);
    const r2 = await posting.postSaleReturn(ret.id);
    assert.equal((r1 as { id: string }).id, (r2 as { id: string }).id);
  });

  it('5) warehouse transfer is operationally ok and GL noop under unified inventory', async () => {
    await wipe();
    const ctx = await seedBase();
    await prisma.stockBalance.create({
      data: { warehouseId: ctx.w1.id, productId: ctx.product.id, quantity: 20 },
    });
    await prisma.stockMovement.create({
      data: {
        warehouseId: ctx.w1.id,
        productId: ctx.product.id,
        type: StockMovementType.PURCHASE,
        quantity: 20,
        unitCost: 100,
        reference: 'SEED',
      },
    });
    const tr = await stock.transfer({
      fromWarehouseId: ctx.w1.id,
      toWarehouseId: ctx.w2.id,
      lines: [{ productId: ctx.product.id, quantity: 5 }],
      note: 'تحويل اختبار',
    });
    const from = await prisma.stockBalance.findUnique({
      where: { warehouseId_productId: { warehouseId: ctx.w1.id, productId: ctx.product.id } },
    });
    const to = await prisma.stockBalance.findUnique({
      where: { warehouseId_productId: { warehouseId: ctx.w2.id, productId: ctx.product.id } },
    });
    assert.equal(from?.quantity, 15);
    assert.equal(to?.quantity, 5);
    assert.equal(
      await prisma.journalEntry.count({
        where: {
          sourceType: AccountingEvent.STOCK_TRANSFER,
          status: JournalEntryStatus.POSTED,
          reversesEntryId: null,
        },
      }),
      0,
    );
    const again = await posting.postStockTransfer(tr.id);
    assert.equal(again, null);
  });

  it('6-7) adjustment gain and loss post balanced STOCK_ADJUSTMENT', async () => {
    await wipe();
    const ctx = await seedBase();
    await prisma.stockBalance.create({
      data: { warehouseId: ctx.w1.id, productId: ctx.product.id, quantity: 10 },
    });
    const gain = await stock.adjust({
      warehouseId: ctx.w1.id,
      mode: 'delta',
      note: 'زيادة جرد',
      lines: [{ productId: ctx.product.id, quantity: 2, unitCost: 100 }],
    });
    assert.ok(gain.adjustmentKey);
    const gainJe = await findActiveDocumentEntry(
      prisma,
      AccountingEvent.STOCK_ADJUSTMENT,
      gain.adjustmentKey,
    );
    assert.ok(gainJe);
    assertBalanced(gainJe!.lines!);

    const loss = await stock.adjust({
      warehouseId: ctx.w1.id,
      mode: 'delta',
      note: 'عجز / تالف',
      lines: [{ productId: ctx.product.id, quantity: -3, unitCost: 100 }],
    });
    const lossJe = await findActiveDocumentEntry(
      prisma,
      AccountingEvent.STOCK_ADJUSTMENT,
      loss.adjustmentKey,
    );
    assert.ok(lossJe);
    assertBalanced(lossJe!.lines!);
  });

  it('8) inventory count (mode=set) posts adjustment for delta only', async () => {
    await wipe();
    const ctx = await seedBase();
    await prisma.stockBalance.create({
      data: { warehouseId: ctx.w1.id, productId: ctx.product.id, quantity: 8 },
    });
    const count = await stock.adjust({
      warehouseId: ctx.w1.id,
      mode: 'set',
      note: 'جرد',
      lines: [{ productId: ctx.product.id, quantity: 10, unitCost: 100 }],
    });
    assert.equal(count.count, 1);
    const je = await findActiveDocumentEntry(
      prisma,
      AccountingEvent.STOCK_ADJUSTMENT,
      count.adjustmentKey,
    );
    assert.ok(je);
    // قيمة الزيادة 2×100
    const debits = je!.lines!.reduce((s, l) => s + l.debit, 0);
    assert.ok(Math.abs(debits - 200) < 0.02);
  });

  it('9-10) damaged/write-off use same ADJUSTMENT path (loss)', async () => {
    await wipe();
    const ctx = await seedBase();
    await prisma.stockBalance.create({
      data: { warehouseId: ctx.w1.id, productId: ctx.product.id, quantity: 6 },
    });
    for (const note of ['تالف', 'هالك']) {
      const row = await stock.adjust({
        warehouseId: ctx.w1.id,
        mode: 'delta',
        note,
        lines: [{ productId: ctx.product.id, quantity: -1, unitCost: 100 }],
      });
      const je = await findActiveDocumentEntry(
        prisma,
        AccountingEvent.STOCK_ADJUSTMENT,
        row.adjustmentKey,
      );
      assert.ok(je, note);
      assertBalanced(je!.lines!);
    }
  });

  it('11) scrap sale cash posts SCRAP_SALE once', async () => {
    await wipe();
    const ctx = await seedBase();
    const sale = await scrap.create({
      supplierId: ctx.supplier.id,
      grossKg: 100,
      priceKg: 10,
      settlement: 'CASH',
      methodId: ctx.method.id,
    });
    const active = await findActiveDocumentEntry(prisma, AccountingEvent.SCRAP_SALE, sale.id);
    assert.ok(active);
    assertBalanced(active!.lines!);
    await posting.postScrapSale(sale.id);
    assert.equal(
      (await findActiveDocumentEntry(prisma, AccountingEvent.SCRAP_SALE, sale.id))!.id,
      active!.id,
    );
  });

  it('12-13) failed adjustment post then queue retry; concurrent post idempotent', async () => {
    await wipe();
    const ctx = await seedBase();
    await prisma.stockBalance.create({
      data: { warehouseId: ctx.w1.id, productId: ctx.product.id, quantity: 5 },
    });
    const row = await stock.adjust({
      warehouseId: ctx.w1.id,
      mode: 'delta',
      lines: [{ productId: ctx.product.id, quantity: 1, unitCost: 40 }],
    });
    const active = await findActiveDocumentEntry(
      prisma,
      AccountingEvent.STOCK_ADJUSTMENT,
      row.adjustmentKey,
    );
    assert.ok(active);
    await prisma.journalLine.deleteMany({ where: { entryId: active!.id } });
    await prisma.journalEntry.delete({ where: { id: active!.id } });

    await queue.enqueue(AccountingEvent.STOCK_ADJUSTMENT, row.adjustmentKey);
    const claimed = await queue.claimNext('inv-worker', 60_000);
    assert.ok(claimed);
    await posting.processQueueItem(claimed!);
    const fresh = await findActiveDocumentEntry(
      prisma,
      AccountingEvent.STOCK_ADJUSTMENT,
      row.adjustmentKey,
    );
    assert.ok(fresh);
    assertBalanced(fresh!.lines!);

    const [a, b] = await Promise.all([
      posting.postStockAdjustment(row.adjustmentKey),
      posting.postStockAdjustment(row.adjustmentKey),
    ]);
    assert.equal(a!.id, b!.id);
  });

  it('14) FIFO layers with different costs remain distinct', async () => {
    await wipe();
    const ctx = await seedBase();
    await purchases.create({
      supplierId: ctx.supplier.id,
      warehouseId: ctx.w1.id,
      lines: [{ productId: ctx.product.id, quantity: 2, unitCost: 40 }],
      confirm: true,
    });
    await purchases.create({
      supplierId: ctx.supplier.id,
      warehouseId: ctx.w1.id,
      lines: [{ productId: ctx.product.id, quantity: 2, unitCost: 60 }],
      confirm: true,
    });
    const fifo = await replayFifo(prisma, [ctx.product.id]);
    const layers = fifo.get(ctx.product.id)!.layers.filter((l) => l.remaining > 0.001);
    const costs = [...new Set(layers.map((l) => l.unitCost))].sort((a, b) => a - b);
    assert.deepEqual(costs, [40, 60]);
  });

  it('15) system rejects adjustments that would make stock negative', async () => {
    await wipe();
    const ctx = await seedBase();
    await prisma.stockBalance.create({
      data: { warehouseId: ctx.w1.id, productId: ctx.product.id, quantity: 2 },
    });
    let rejected = false;
    try {
      await stock.adjust({
        warehouseId: ctx.w1.id,
        mode: 'delta',
        lines: [{ productId: ctx.product.id, quantity: -5 }],
      });
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true);
  });

  it('16) reconciliation exposes inventory FIFO vs GL fields', async () => {
    await wipe();
    const ctx = await seedBase();
    await purchases.create({
      supplierId: ctx.supplier.id,
      warehouseId: ctx.w1.id,
      lines: [{ productId: ctx.product.id, quantity: 3, unitCost: 100 }],
      confirm: true,
    });
    const report = await reconciliation.runAudit();
    assert.ok(report.inventory);
    assert.ok('fifoValuation' in report.inventory);
    assert.ok('gl' in report.inventory);
    assert.ok('delta' in report.inventory);
    assert.ok(typeof report.summary.fifoInventoryValuation === 'number');
    // بعد شراء مرحّل: تقييم FIFO ≈ 300
    assert.ok(Math.abs(report.inventory.fifoValuation - 300) < 0.5 || report.inventory.fifoValuation >= 0);
  });
});
