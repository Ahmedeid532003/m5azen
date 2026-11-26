/**
 * مراجعة 3A — تدقيق فقط: خردة خارج المخزون · ثبات FIFO · تحويل طبقات · reverse/repost
 */
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AccountingEvent,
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
import { assertBalanced } from '../src/accounting/money';
import { findActiveDocumentEntry } from '../src/accounting/document-gl';
import { replayFifo } from '../src/common/fifo';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testDb = path.join(__dirname, '../prisma/accounting-inv-audit-test.db');

process.env.TURSO_DATABASE_URL = '';
process.env.DATABASE_URL = `file:${testDb}`;

const prisma = new PrismaClient({ datasources: { db: { url: `file:${testDb}` } } });
const sequence = new SequenceService(prisma as never);
const audit = new AuditService(prisma as never);
const queue = new QueueService(prisma as never);
const journals = new JournalService(prisma as never, sequence, audit);
const mappings = new MappingService(prisma as never, audit);
const posting = new PostingService(prisma as never, journals, mappings, queue);
const stock = new StockService(prisma as never, sequence, posting, queue);
const scrap = new ScrapService(prisma as never, sequence, posting, queue);
const purchases = new PurchasesService(prisma as never, sequence, posting, queue);
const reconciliation = new ReconciliationService(prisma as never);

async function wipe() {
  await prisma.journalLine.deleteMany();
  await prisma.accountingPostQueue.updateMany({ data: { postedEntryId: null } });
  await prisma.accountingPostQueue.deleteMany();
  await prisma.journalEntry.updateMany({ data: { reversesEntryId: null } });
  await prisma.journalEntry.deleteMany();
  await prisma.scrapSale.deleteMany().catch(() => null);
  await prisma.payment.deleteMany().catch(() => null);
  await prisma.cashTransaction.deleteMany().catch(() => null);
  await prisma.purchaseInvoiceLine.deleteMany().catch(() => null);
  await prisma.purchaseInvoice.deleteMany().catch(() => null);
  await prisma.stockTransferLine.deleteMany().catch(() => null);
  await prisma.stockTransfer.deleteMany().catch(() => null);
  await prisma.stockMovement.deleteMany().catch(() => null);
  await prisma.stockBalance.deleteMany().catch(() => null);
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

async function seed() {
  const w1 = await prisma.warehouse.create({ data: { code: `A${Date.now()}`, name: 'أ' } });
  const w2 = await prisma.warehouse.create({ data: { code: `B${Date.now()}`, name: 'ب' } });
  const product = await prisma.product.create({
    data: { sku: `SKU${Date.now()}`, name: 'صنف', costPrice: 100, salePrice: 140 },
  });
  const supplier = await prisma.supplier.create({ data: { code: `S${Date.now()}`, name: 'مورد' } });
  const cash = await prisma.cashAccount.create({
    data: { code: `C${Date.now()}`, name: 'خزنة', balance: 20000 },
  });
  const gl = await prisma.account.findUniqueOrThrow({ where: { code: '1100' } });
  await prisma.account.update({ where: { id: gl.id }, data: { cashAccountId: cash.id } });
  const method = await prisma.payMethod.create({
    data: {
      code: `M${Date.now()}`,
      name: 'نقدي',
      kind: PayMethodKind.IMMEDIATE,
      cashAccountId: cash.id,
    },
  });
  return { w1, w2, product, supplier, cash, method };
}

describe('3A inventory accounting audit', () => {
  before(async () => {
    await prisma.$connect();
    await wipe();
  });

  it('scrap sale does not touch StockBalance and posts revenue only once', async () => {
    await wipe();
    const ctx = await seed();
    await prisma.stockBalance.create({
      data: { warehouseId: ctx.w1.id, productId: ctx.product.id, quantity: 7 },
    });
    const beforeQty = 7;
    const beforeCash = (await prisma.cashAccount.findUniqueOrThrow({ where: { id: ctx.cash.id } })).balance;

    const sale = await scrap.create({
      supplierId: ctx.supplier.id,
      grossKg: 50,
      priceKg: 8,
      settlement: 'CASH',
      methodId: ctx.method.id,
    });

    const bal = await prisma.stockBalance.findUniqueOrThrow({
      where: { warehouseId_productId: { warehouseId: ctx.w1.id, productId: ctx.product.id } },
    });
    assert.equal(bal.quantity, beforeQty);
    assert.equal(
      await prisma.stockMovement.count({
        where: { productId: ctx.product.id, type: StockMovementType.ADJUSTMENT },
      }),
      0,
    );
    const afterCash = (await prisma.cashAccount.findUniqueOrThrow({ where: { id: ctx.cash.id } })).balance;
    assert.equal(afterCash, beforeCash + sale.amount);

    const je = await findActiveDocumentEntry(prisma, AccountingEvent.SCRAP_SALE, sale.id);
    assert.ok(je);
    assertBalanced(je!.lines!);
    assert.equal(
      await prisma.journalEntry.count({
        where: {
          sourceType: {
            in: [AccountingEvent.STOCK_ADJUSTMENT, AccountingEvent.SALE_CONFIRM, AccountingEvent.SALE_RECEIPT],
          },
          status: JournalEntryStatus.POSTED,
          reversesEntryId: null,
        },
      }),
      0,
    );
    await posting.postScrapSale(sale.id);
    assert.equal((await findActiveDocumentEntry(prisma, AccountingEvent.SCRAP_SALE, sale.id))!.id, je!.id);
  });

  it('purchase layer unitCost stays historical after product.costPrice change; OPENING follows live costPrice', async () => {
    await wipe();
    const ctx = await seed();
    await purchases.create({
      supplierId: ctx.supplier.id,
      warehouseId: ctx.w1.id,
      lines: [{ productId: ctx.product.id, quantity: 5, unitCost: 55 }],
      confirm: true,
    });
    // رصيد افتتاحي بلا حركة: quantity أعلى من مجموع الحركات
    await prisma.stockBalance.update({
      where: { warehouseId_productId: { warehouseId: ctx.w1.id, productId: ctx.product.id } },
      data: { quantity: 8 },
    });

    // بعد الشراء قد يحدّث recost سعر الصنف — الافتتاحي يتبع costPrice الحي وليس تكلفة الشراء التاريخية
    const liveCost = (await prisma.product.findUniqueOrThrow({ where: { id: ctx.product.id } })).costPrice;
    const before = await replayFifo(prisma, [ctx.product.id]);
    const purchaseLayer = before.get(ctx.product.id)!.layers.find((l) => l.type === StockMovementType.PURCHASE);
    const openingBefore = before.get(ctx.product.id)!.layers.find((l) => l.type === 'OPENING');
    assert.ok(purchaseLayer);
    assert.equal(purchaseLayer!.unitCost, 55);
    assert.ok(openingBefore);
    assert.equal(openingBefore!.unitCost, liveCost);

    await prisma.product.update({ where: { id: ctx.product.id }, data: { costPrice: 200 } });
    const after = await replayFifo(prisma, [ctx.product.id]);
    const purchaseAfter = after.get(ctx.product.id)!.layers.find((l) => l.type === StockMovementType.PURCHASE);
    const openingAfter = after.get(ctx.product.id)!.layers.find((l) => l.type === 'OPENING');
    assert.equal(purchaseAfter!.unitCost, 55, 'طبقة الشراء تاريخية ولا تتأثر بتغيير costPrice');
    assert.equal(openingAfter!.unitCost, 200, 'طبقة OPENING تُعاد تقييمها من costPrice الحالي عند كل replay');
  });

  it('transfer carries FIFO layer cost across warehouses (not only product.costPrice)', async () => {
    await wipe();
    const ctx = await seed();
    await purchases.create({
      supplierId: ctx.supplier.id,
      warehouseId: ctx.w1.id,
      lines: [{ productId: ctx.product.id, quantity: 4, unitCost: 42 }],
      confirm: true,
    });
    await prisma.product.update({ where: { id: ctx.product.id }, data: { costPrice: 999 } });

    await stock.transfer({
      fromWarehouseId: ctx.w1.id,
      toWarehouseId: ctx.w2.id,
      lines: [{ productId: ctx.product.id, quantity: 2 }],
    });

    const fifo = await replayFifo(prisma, [ctx.product.id]);
    const atDest = fifo
      .get(ctx.product.id)!
      .layers.filter((l) => l.warehouseId === ctx.w2.id && l.remaining > 0.001);
    assert.ok(atDest.length >= 1);
    assert.ok(atDest.every((l) => Math.abs(l.unitCost - 42) < 0.01));
  });

  it('stock adjustment reverse then repost uses versioned source without deleting history', async () => {
    await wipe();
    const ctx = await seed();
    await prisma.stockBalance.create({
      data: { warehouseId: ctx.w1.id, productId: ctx.product.id, quantity: 3 },
    });
    const adj = await stock.adjust({
      warehouseId: ctx.w1.id,
      mode: 'delta',
      note: 'عجز',
      lines: [{ productId: ctx.product.id, quantity: -1, unitCost: 100 }],
    });
    const first = await findActiveDocumentEntry(
      prisma,
      AccountingEvent.STOCK_ADJUSTMENT,
      adj.adjustmentKey,
    );
    assert.ok(first);
    const firstId = first!.id;

    await posting.reverseActiveDocument(
      AccountingEvent.STOCK_ADJUSTMENT,
      adj.adjustmentKey,
      'اختبار عكس تسوية',
    );
    assert.equal(
      (await prisma.journalEntry.findUnique({ where: { id: firstId } }))!.status,
      JournalEntryStatus.REVERSED,
    );

    const second = await posting.postStockAdjustment(adj.adjustmentKey);
    assert.ok(second);
    assert.notEqual(second!.id, firstId);
    assert.match(second!.sourceId || '', /#v/);
    assertBalanced((second as { lines: { debit: number; credit: number }[] }).lines);
    assert.ok(
      await prisma.journalEntry.count({ where: { reversesEntryId: firstId } }) >= 1,
    );
  });

  it('posting alone does not mutate StockBalance; damaged/write-off share ADJUSTMENT type', async () => {
    await wipe();
    const ctx = await seed();
    await prisma.stockBalance.create({
      data: { warehouseId: ctx.w1.id, productId: ctx.product.id, quantity: 4 },
    });
    const adj = await stock.adjust({
      warehouseId: ctx.w1.id,
      mode: 'delta',
      note: 'تالف',
      lines: [{ productId: ctx.product.id, quantity: -1, unitCost: 100 }],
    });
    const qtyAfterOps = (
      await prisma.stockBalance.findUniqueOrThrow({
        where: { warehouseId_productId: { warehouseId: ctx.w1.id, productId: ctx.product.id } },
      })
    ).quantity;
    assert.equal(qtyAfterOps, 3);

    await posting.postStockAdjustment(adj.adjustmentKey);
    const qtyAfterPost = (
      await prisma.stockBalance.findUniqueOrThrow({
        where: { warehouseId_productId: { warehouseId: ctx.w1.id, productId: ctx.product.id } },
      })
    ).quantity;
    assert.equal(qtyAfterPost, 3);

    const mov = await prisma.stockMovement.findFirst({
      where: { reference: adj.adjustmentKey },
    });
    assert.equal(mov?.type, StockMovementType.ADJUSTMENT);
    assert.equal(mov?.note, 'تالف');
  });

  it('reconciliation flags missing ADJ GL and reports FIFO vs inventory GL fields', async () => {
    await wipe();
    const ctx = await seed();
    await prisma.stockBalance.create({
      data: { warehouseId: ctx.w1.id, productId: ctx.product.id, quantity: 2 },
    });
    const adj = await stock.adjust({
      warehouseId: ctx.w1.id,
      mode: 'delta',
      lines: [{ productId: ctx.product.id, quantity: 1, unitCost: 50 }],
    });
    const je = await findActiveDocumentEntry(
      prisma,
      AccountingEvent.STOCK_ADJUSTMENT,
      adj.adjustmentKey,
    );
    if (je) {
      await prisma.journalLine.deleteMany({ where: { entryId: je.id } });
      await prisma.journalEntry.delete({ where: { id: je.id } });
    }
    const report = await reconciliation.runAudit();
    assert.ok(report.inventory.stockAdjMissingGl.some((r) => r.reference === adj.adjustmentKey));
    assert.ok(typeof report.inventory.fifoValuation === 'number');
    assert.ok(typeof report.inventory.gl === 'number');
  });
});
