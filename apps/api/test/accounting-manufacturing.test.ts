/**
 * المرحلة 3B+C: تصنيع متكامل — مصدر تكلفة · لقطة BOM · إغلاق صارم · مطابقة WIP
 */
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import {
  AccountingEvent,
  JournalEntryStatus,
  MfgCostSource,
  MfgWasteKind,
  PrismaClient,
  ProductionOrderStatus,
  StockMovementType,
} from '@prisma/client';
import { seedDefaultChartAndMappings } from '../src/accounting/mapping.service';
import { QueueService } from '../src/accounting/queue.service';
import { JournalService } from '../src/accounting/journal.service';
import { MappingService } from '../src/accounting/mapping.service';
import { PostingService } from '../src/accounting/posting.service';
import { AuditService } from '../src/accounting/audit.service';
import { SequenceService } from '../src/common/sequence.service';
import { ManufacturingService } from '../src/manufacturing/manufacturing.service';
import { assertBalanced, toCents } from '../src/accounting/money';
import { findActiveDocumentEntry } from '../src/accounting/document-gl';
import { replayFifo } from '../src/common/fifo';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testDb = path.join(__dirname, '../prisma/accounting-mfg-test.db');

process.env.TURSO_DATABASE_URL = '';
process.env.DATABASE_URL = `file:${testDb}`;

const prisma = new PrismaClient({ datasources: { db: { url: `file:${testDb}` } } });
const sequence = new SequenceService(prisma as never);
const audit = new AuditService(prisma as never);
const queue = new QueueService(prisma as never);
const journals = new JournalService(prisma as never, sequence, audit);
const mappings = new MappingService(prisma as never, audit);
const posting = new PostingService(prisma as never, journals, mappings, queue);
const mfg = new ManufacturingService(prisma as never, sequence, posting, queue);

async function wipe() {
  await prisma.journalLine.deleteMany();
  await prisma.accountingPostQueue.updateMany({ data: { postedEntryId: null } });
  await prisma.accountingPostQueue.deleteMany();
  await prisma.journalEntry.updateMany({ data: { reversesEntryId: null } });
  await prisma.journalEntry.deleteMany();
  await prisma.productionIssueLine.deleteMany().catch(() => null);
  await prisma.productionMaterialIssue.deleteMany().catch(() => null);
  await prisma.productionLaborEntry.deleteMany().catch(() => null);
  await prisma.productionOverheadEntry.deleteMany().catch(() => null);
  await prisma.productionWaste.deleteMany().catch(() => null);
  await prisma.productionReceipt.deleteMany().catch(() => null);
  await prisma.productionBomSnapshotLine.deleteMany().catch(() => null);
  await prisma.productionOrder.deleteMany().catch(() => null);
  await prisma.bomLine.deleteMany().catch(() => null);
  await prisma.bom.deleteMany().catch(() => null);
  await prisma.stockMovement.deleteMany().catch(() => null);
  await prisma.stockBalance.deleteMany().catch(() => null);
  await prisma.product.deleteMany().catch(() => null);
  await prisma.warehouse.deleteMany().catch(() => null);
  await prisma.accountMappingLine.deleteMany();
  await prisma.accountMapping.deleteMany();
  await prisma.account.updateMany({ data: { parentId: null, cashAccountId: null, costCenterId: null } });
  await prisma.account.deleteMany();
  await prisma.sequence.deleteMany().catch(() => null);
  await seedDefaultChartAndMappings(prisma);
}

async function seedBase() {
  const wh = await prisma.warehouse.create({ data: { code: `MW${Date.now()}`, name: 'مخزن مواد' } });
  const out = await prisma.warehouse.create({ data: { code: `OW${Date.now()}`, name: 'مخزن تام' } });
  const raw = await prisma.product.create({
    data: { sku: `RAW${Date.now()}`, name: 'مادة خام', costPrice: 10, salePrice: 0 },
  });
  const finished = await prisma.product.create({
    data: { sku: `FG${Date.now()}`, name: 'منتج تام', costPrice: 0, salePrice: 100 },
  });
  const scrap = await prisma.product.create({
    data: { sku: `SCR${Date.now()}`, name: 'خردة', costPrice: 0, salePrice: 5 },
  });
  await prisma.stockBalance.create({
    data: { warehouseId: wh.id, productId: raw.id, quantity: 100 },
  });
  await prisma.stockMovement.create({
    data: {
      warehouseId: wh.id,
      productId: raw.id,
      type: StockMovementType.PURCHASE,
      quantity: 100,
      unitCost: 10,
      reference: 'PO-SEED',
    },
  });
  return { wh, out, raw, finished, scrap };
}

async function accountBalance(code: string) {
  const acc = await prisma.account.findUniqueOrThrow({ where: { code } });
  const lines = await prisma.journalLine.findMany({
    where: { accountId: acc.id, entry: { status: JournalEntryStatus.POSTED } },
  });
  return lines.reduce((s, l) => s + toCents(l.debit) - toCents(l.credit), 0);
}

describe('manufacturing accounting integrated', () => {
  before(async () => {
    for (const f of [testDb, `${testDb}-journal`, `${testDb}-wal`, `${testDb}-shm`]) {
      try { fs.unlinkSync(f); } catch { /* missing */ }
    }
    execSync('npx prisma db push --skip-generate', {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: `file:${testDb}`, TURSO_DATABASE_URL: '' },
      stdio: 'pipe',
    });
    await prisma.$connect();
    await wipe();
  });

  it('C1: ACCRUED labor credits 2300 not expense; RECLASS credits 5230', async () => {
    await wipe();
    const ctx = await seedBase();
    const order = await mfg.createOrder({
      finishedProductId: ctx.finished.id,
      plannedQty: 1,
      materialWarehouseId: ctx.wh.id,
      outputWarehouseId: ctx.out.id,
      release: true,
    });
    await mfg.issueMaterials(order.id, { lines: [{ productId: ctx.raw.id, quantity: 2 }] });
    await mfg.addLabor(order.id, {
      description: 'مستحق',
      amount: 40,
      sourceKind: MfgCostSource.ACCRUED,
    });
    assert.equal(await accountBalance('2300'), -4000);
    assert.equal(await accountBalance('5230'), 0);

    await mfg.addLabor(order.id, {
      description: 'إعادة تصنيف',
      amount: 15,
      sourceKind: MfgCostSource.RECLASS_EXPENSE,
    });
    assert.equal(await accountBalance('5230'), -1500);
    assert.ok(await accountBalance('1320') > 0);
  });

  it('C2: BOM snapshot frozen at release', async () => {
    await wipe();
    const ctx = await seedBase();
    await mfg.upsertBom({
      finishedProductId: ctx.finished.id,
      lines: [{ componentProductId: ctx.raw.id, quantityPerUnit: 2 }],
    });
    const order = await mfg.createOrder({
      finishedProductId: ctx.finished.id,
      plannedQty: 5,
      materialWarehouseId: ctx.wh.id,
      outputWarehouseId: ctx.out.id,
    });
    await mfg.releaseOrder(order.id);
    await mfg.upsertBom({
      finishedProductId: ctx.finished.id,
      lines: [{ componentProductId: ctx.raw.id, quantityPerUnit: 9 }],
    });
    const reqs = await mfg.bomRequirements(order.id);
    assert.equal(reqs[0].requiredQty, 10); // 5*2 snapshot
    assert.equal(reqs[0].fromSnapshot, true);
  });

  it('C3: duplicate fromBom blocked; close without variance rejected', async () => {
    await wipe();
    const ctx = await seedBase();
    await mfg.upsertBom({
      finishedProductId: ctx.finished.id,
      lines: [{ componentProductId: ctx.raw.id, quantityPerUnit: 2 }],
    });
    const order = await mfg.createOrder({
      finishedProductId: ctx.finished.id,
      plannedQty: 2,
      materialWarehouseId: ctx.wh.id,
      outputWarehouseId: ctx.out.id,
      release: true,
    });
    await mfg.issueMaterials(order.id, { fromBom: true });
    await assert.rejects(() => mfg.issueMaterials(order.id, { fromBom: true }));

    await mfg.addLabor(order.id, { description: 'ع', amount: 10 });
    await mfg.receiveFinished(order.id, { acceptedQty: 2, unitCost: 5 }); // leaves WIP
    const fresh = await mfg.getOrder(order.id);
    assert.ok(toCents(fresh.wipBalance) > 0);
    await assert.rejects(() => mfg.closeOrder(order.id, { writeOffVariance: false }));
    const closed = await mfg.closeOrder(order.id, { writeOffVariance: true });
    assert.equal(closed.status, ProductionOrderStatus.CLOSED);
    assert.equal(toCents(closed.wipBalance), 0);
  });

  it('C4: recoverable scrap stocks + GL; rejected charges abnormal', async () => {
    await wipe();
    const ctx = await seedBase();
    const order = await mfg.createOrder({
      finishedProductId: ctx.finished.id,
      plannedQty: 4,
      materialWarehouseId: ctx.wh.id,
      outputWarehouseId: ctx.out.id,
      release: true,
    });
    await mfg.issueMaterials(order.id, { lines: [{ productId: ctx.raw.id, quantity: 8 }] }); // 80
    await mfg.addWaste(order.id, {
      kind: MfgWasteKind.RECOVERABLE_SCRAP,
      productId: ctx.scrap.id,
      quantity: 1,
      amount: 5,
      warehouseId: ctx.out.id,
    });
    const scrapBal = await prisma.stockBalance.findUniqueOrThrow({
      where: { warehouseId_productId: { warehouseId: ctx.out.id, productId: ctx.scrap.id } },
    });
    assert.equal(scrapBal.quantity, 1);
    assert.equal(await accountBalance('1340'), 500);

    await mfg.receiveFinished(order.id, { acceptedQty: 3, rejectedQty: 1 });
    const fresh = await mfg.getOrder(order.id);
    assert.ok(fresh.rejectedQty >= 1);
    assert.ok(toCents(fresh.abnormalWasteCost) > 0);
    const wasteJe = await prisma.journalEntry.count({
      where: { sourceType: AccountingEvent.MFG_WASTE_ABNORMAL, status: JournalEntryStatus.POSTED },
    });
    assert.ok(wasteJe >= 1);
  });

  it('C5: void issue reverses stock+GL; WIP recon matches', async () => {
    await wipe();
    const ctx = await seedBase();
    const order = await mfg.createOrder({
      finishedProductId: ctx.finished.id,
      plannedQty: 1,
      materialWarehouseId: ctx.wh.id,
      outputWarehouseId: ctx.out.id,
      release: true,
    });
    await mfg.issueMaterials(order.id, { lines: [{ productId: ctx.raw.id, quantity: 3 }] });
    const issueId = (await mfg.getOrder(order.id)).issues[0].id;
    assert.equal(await accountBalance('1320'), 3000);
    await mfg.voidIssue(issueId, 'اختبار عكس');
    const bal = await prisma.stockBalance.findUniqueOrThrow({
      where: { warehouseId_productId: { warehouseId: ctx.wh.id, productId: ctx.raw.id } },
    });
    assert.equal(bal.quantity, 100);
    const active = await findActiveDocumentEntry(prisma, AccountingEvent.MFG_MATERIAL_ISSUE, issueId);
    assert.equal(active, null);

    // cycle to match WIP
    await mfg.issueMaterials(order.id, { lines: [{ productId: ctx.raw.id, quantity: 2 }] });
    await mfg.addLabor(order.id, { description: 'ع', amount: 20 });
    await mfg.receiveFinished(order.id, { acceptedQty: 1 });
    await mfg.closeOrder(order.id);
    const recon = await mfg.wipReconciliation();
    assert.equal(recon.matched, true);
    assert.equal(toCents(recon.opsWip), 0);
  });

  it('D2: FG FIFO layer cost feeds sale COGS path without mfg duplicate', async () => {
    await wipe();
    const ctx = await seedBase();
    await mfg.upsertBom({
      finishedProductId: ctx.finished.id,
      lines: [{ componentProductId: ctx.raw.id, quantityPerUnit: 2 }],
    });
    const order = await mfg.createOrder({
      finishedProductId: ctx.finished.id,
      plannedQty: 5,
      materialWarehouseId: ctx.wh.id,
      outputWarehouseId: ctx.out.id,
      release: true,
    });
    await mfg.issueMaterials(order.id, { fromBom: true });
    await mfg.addLabor(order.id, { description: 'ع', amount: 50 });
    await mfg.addOverhead(order.id, { description: 'أ', amount: 30 });
    await mfg.receiveFinished(order.id, { acceptedQty: 5 });
    await mfg.closeOrder(order.id);

    const fifo = await replayFifo(prisma, [ctx.finished.id]);
    const layer = fifo.get(ctx.finished.id)?.layers.find((l) => l.type === StockMovementType.MFG_RECEIPT);
    assert.ok(layer);
    assert.equal(layer!.unitCost, 36); // (100+50+30)/5

    const mfgSaleEvents = await prisma.journalEntry.count({
      where: {
        sourceType: {
          in: [
            AccountingEvent.MFG_MATERIAL_ISSUE,
            AccountingEvent.MFG_FINISHED_GOODS,
          ],
        },
        status: JournalEntryStatus.POSTED,
      },
    });
    assert.ok(mfgSaleEvents >= 2);
    // لا قيد بيع هنا — إثبات أن طبقات الإنتاج جاهزة لـ COGS لاحقًا
    assert.equal(
      await prisma.journalEntry.count({
        where: { sourceType: AccountingEvent.SALE_CONFIRM },
      }),
      0,
    );
  });

  it('full happy path + cost card', async () => {
    await wipe();
    const ctx = await seedBase();
    await mfg.upsertBom({
      finishedProductId: ctx.finished.id,
      lines: [{ componentProductId: ctx.raw.id, quantityPerUnit: 2 }],
    });
    const order = await mfg.createOrder({
      finishedProductId: ctx.finished.id,
      plannedQty: 5,
      materialWarehouseId: ctx.wh.id,
      outputWarehouseId: ctx.out.id,
      release: true,
    });
    await mfg.issueMaterials(order.id, { fromBom: true });
    await mfg.addLabor(order.id, { description: 'تجميع', hours: 2, rate: 25 });
    await mfg.addOverhead(order.id, { description: 'كهرباء', amount: 30 });
    await mfg.addWaste(order.id, { kind: MfgWasteKind.ABNORMAL, amount: 20, reason: 'تلف' });
    await mfg.receiveFinished(order.id, { acceptedQty: 5 });
    const closed = await mfg.closeOrder(order.id);
    assert.equal(closed.status, ProductionOrderStatus.CLOSED);
    assert.equal(await accountBalance('1320'), 0);
    assert.equal(await accountBalance('2300'), -5000);

    const card = await mfg.orderCostCard(order.id);
    assert.equal(card.order.materialsCost, 100);
    assert.ok(card.varianceBomVsActual.length >= 1);

    const labor = await findActiveDocumentEntry(
      prisma,
      AccountingEvent.MFG_LABOR,
      closed.laborEntries[0].id,
    );
    assert.ok(labor);
    assertBalanced(labor!.lines!);
  });
});
