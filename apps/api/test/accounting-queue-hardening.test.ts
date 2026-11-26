/**
 * Hardening: Outbox + Idempotency + COGS keys
 * قاعدة معزولة: prisma/accounting-queue-test.db — لا تلمس dev.db
 */
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AccountingEvent,
  AccountingPostQueueStatus,
  InvoiceStatus,
  JournalEntryStatus,
  PrismaClient,
} from '@prisma/client';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { seedDefaultChartAndMappings } from '../src/accounting/mapping.service';
import { QueueService } from '../src/accounting/queue.service';
import { JournalService } from '../src/accounting/journal.service';
import { MappingService } from '../src/accounting/mapping.service';
import { PostingService } from '../src/accounting/posting.service';
import { AuditService } from '../src/accounting/audit.service';
import { SequenceService } from '../src/common/sequence.service';
import { assertBalanced, toCents } from '../src/accounting/money';
import {
  QUEUE_MAX_ATTEMPTS,
  classifyPostingError,
  formatQueueError,
} from '../src/accounting/queue-errors';
import { cogsAdjustSourceId, parseCogsAdjustSourceId } from '../src/accounting/cogs-source';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testDb = path.join(__dirname, '../prisma/accounting-queue-test.db');

process.env.TURSO_DATABASE_URL = '';
process.env.DATABASE_URL = `file:${testDb}`;

const prisma = new PrismaClient({
  datasources: { db: { url: `file:${testDb}` } },
});
const sequence = new SequenceService(prisma as never);
const audit = new AuditService(prisma as never);
const queue = new QueueService(prisma as never);
const journals = new JournalService(prisma as never, sequence, audit);
const mappings = new MappingService(prisma as never, audit);
const posting = new PostingService(prisma as never, journals, mappings, queue);

async function wipeAccounting() {
  await prisma.journalLine.deleteMany();
  await prisma.accountingPostQueue.updateMany({ data: { postedEntryId: null } });
  await prisma.accountingPostQueue.deleteMany();
  await prisma.journalEntry.updateMany({ data: { reversesEntryId: null } });
  await prisma.journalEntry.deleteMany();
  await prisma.accountingCogsDirty.deleteMany().catch(() => null);
  await prisma.accountingCogsLock.deleteMany().catch(() => null);
  await prisma.receipt.deleteMany().catch(() => null);
  await prisma.salesInvoiceLine.deleteMany().catch(() => null);
  await prisma.salesInvoice.deleteMany().catch(() => null);
  await prisma.customer.deleteMany().catch(() => null);
  await prisma.warehouse.deleteMany().catch(() => null);
  await prisma.product.deleteMany().catch(() => null);
  await prisma.cashAccount.deleteMany().catch(() => null);
  await prisma.accountMappingLine.deleteMany();
  await prisma.accountMapping.deleteMany();
  await prisma.account.updateMany({ data: { parentId: null, cashAccountId: null, costCenterId: null } });
  await prisma.account.deleteMany();
  await prisma.sequence.deleteMany().catch(() => null);
  await seedDefaultChartAndMappings(prisma);
}

async function seedSaleInvoice(opts?: { total?: number; unitCost?: number; epoch?: number }) {
  const total = opts?.total ?? 100;
  const unitCost = opts?.unitCost ?? 40;
  const warehouse = await prisma.warehouse.create({
    data: { code: `WH-${Date.now()}-${Math.random()}`, name: 'مخزن اختبار' },
  });
  const product = await prisma.product.create({
    data: {
      sku: `SKU-${Date.now()}-${Math.random()}`,
      name: 'صنف',
      costPrice: unitCost,
      salePrice: total,
    },
  });
  const customer = await prisma.customer.create({
    data: { code: `C-${Date.now()}-${Math.random()}`, name: 'عميل' },
  });
  const invoice = await prisma.salesInvoice.create({
    data: {
      number: `SAL-T-${Date.now()}-${Math.random()}`,
      customerId: customer.id,
      warehouseId: warehouse.id,
      status: InvoiceStatus.CONFIRMED,
      invoiceDate: new Date(),
      subtotal: total,
      discount: 0,
      tax: 0,
      total,
      paidAmount: 0,
      cogsEpoch: opts?.epoch ?? 0,
      lines: {
        create: [{ productId: product.id, quantity: 1, unitPrice: total, unitCost, discount: 0, total }],
      },
    },
  });
  return { invoice, customer, product, warehouse };
}

describe('queue error classification (unit)', () => {
  it('marks BadRequest / NotFound / mapping gaps as PERMANENT', () => {
    assert.equal(classifyPostingError(new BadRequestException('تعذر بناء قيد متوازن من الربط المحاسبي')).kind, 'PERMANENT');
    assert.equal(classifyPostingError(new NotFoundException('فاتورة البيع غير موجودة')).kind, 'PERMANENT');
    assert.equal(classifyPostingError(new Error('الربط المحاسبي غير موجود لهذا الحدث')).kind, 'PERMANENT');
  });

  it('marks lock / busy as TRANSIENT', () => {
    assert.equal(classifyPostingError(new Error('SQLite_BUSY: database is locked')).kind, 'TRANSIENT');
    assert.equal(classifyPostingError(new Error('connection timeout')).kind, 'TRANSIENT');
  });

  it('formats lastError with kind prefix', () => {
    assert.match(formatQueueError('PERMANENT', 'ناقص'), /^\[PERMANENT\]/);
  });
});

describe('COGS source keys (unit)', () => {
  it('builds stable epoch keys and parses legacy COGSADJ', () => {
    assert.equal(cogsAdjustSourceId('inv1', 3), 'inv1#e3');
    assert.deepEqual(parseCogsAdjustSourceId('inv1#e3'), { invoiceId: 'inv1', epoch: 3, legacy: false });
    assert.equal(parseCogsAdjustSourceId('COGSADJ:inv9:100->120').invoiceId, 'inv9');
    assert.equal(parseCogsAdjustSourceId('COGSADJ:inv9:100->120').legacy, true);
  });

  it('keeps different invoices distinct even with same amounts', () => {
    assert.notEqual(cogsAdjustSourceId('a', 0), cogsAdjustSourceId('b', 0));
  });

  it('changes key when financial epoch changes', () => {
    assert.notEqual(cogsAdjustSourceId('inv', 0), cogsAdjustSourceId('inv', 1));
  });
});

describe('accounting queue hardening (isolated DB)', () => {
  before(async () => {
    await prisma.$connect();
    await wipeAccounting();
  });

  it('1) successful post creates one balanced SALE_CONFIRM entry', async () => {
    await wipeAccounting();
    const { invoice } = await seedSaleInvoice({ total: 200, unitCost: 50 });
    const entry = await posting.postSaleConfirm(invoice.id);
    assert.ok(entry);
    assert.equal(entry!.status, JournalEntryStatus.POSTED);
    assert.equal(entry!.sourceType, AccountingEvent.SALE_CONFIRM);
    assert.equal(entry!.sourceId, invoice.id);
    assertBalanced(entry!.lines.map((l) => ({ debit: l.debit, credit: l.credit })));
  });

  it('2) replaying the same post is idempotent (no second JE)', async () => {
    await wipeAccounting();
    const { invoice } = await seedSaleInvoice({ total: 150, unitCost: 40 });
    const first = await posting.postSaleConfirm(invoice.id);
    const second = await posting.postSaleConfirm(invoice.id);
    assert.equal(first!.id, second!.id);
    const count = await prisma.journalEntry.count({
      where: { sourceType: AccountingEvent.SALE_CONFIRM, sourceId: invoice.id },
    });
    assert.equal(count, 1);
  });

  it('3) fail then retry succeeds without duplicate JE', async () => {
    await wipeAccounting();
    const { invoice } = await seedSaleInvoice({ total: 120, unitCost: 30 });
    const row = await queue.enqueue(AccountingEvent.SALE_CONFIRM, invoice.id, { test: true });

    // محاكاة فشل عابر: claim ثم fail
    const claimed = await queue.claimNext('worker-a', 60_000);
    assert.ok(claimed);
    assert.equal(claimed!.id, row.id);
    const failed = await queue.fail(claimed!.id, claimed!.lockedBy!, claimed!.claimVersion, new Error('connection timeout'));
    assert.equal(failed.status, AccountingPostQueueStatus.FAILED);
    assert.match(failed.lastError || '', /\[TRANSIENT\]/);

    // اجعلها متاحة فوراً
    await prisma.accountingPostQueue.update({
      where: { id: failed.id },
      data: { availableAt: new Date(0) },
    });

    const claimed2 = await queue.claimNext('worker-b', 60_000);
    assert.ok(claimed2);
    const entry = await posting.processQueueItem(claimed2!);
    assert.ok(entry);
    const done = await prisma.accountingPostQueue.findUniqueOrThrow({ where: { id: claimed2!.id } });
    assert.equal(done.status, AccountingPostQueueStatus.POSTED);
    assert.equal(done.postedEntryId, (entry as { id: string }).id);

    const count = await prisma.journalEntry.count({
      where: { sourceType: AccountingEvent.SALE_CONFIRM, sourceId: invoice.id },
    });
    assert.equal(count, 1);
    assertBalanced((entry as { lines: { debit: number; credit: number }[] }).lines);
  });

  it('4) concurrent claim of same message: only one wins', async () => {
    await wipeAccounting();
    const { invoice } = await seedSaleInvoice();
    await queue.enqueue(AccountingEvent.SALE_CONFIRM, invoice.id);

    const [a, b] = await Promise.all([
      queue.claimNext('w1', 60_000),
      queue.claimNext('w2', 60_000),
    ]);
    const winners = [a, b].filter(Boolean);
    assert.equal(winners.length, 1);
    assert.equal(winners[0]!.status, AccountingPostQueueStatus.PROCESSING);
  });

  it('5) stuck PROCESSING with expired lease can be reclaimed', async () => {
    await wipeAccounting();
    const { invoice } = await seedSaleInvoice();
    const row = await queue.enqueue(AccountingEvent.SALE_CONFIRM, invoice.id);
    const claimed = await queue.claimNext('stuck-worker', 60_000);
    assert.ok(claimed);

    await prisma.accountingPostQueue.update({
      where: { id: claimed!.id },
      data: { leaseExpiresAt: new Date(Date.now() - 1000) },
    });

    const reclaimed = await queue.claimNext('healer', 60_000);
    assert.ok(reclaimed);
    assert.equal(reclaimed!.id, row.id);
    assert.equal(reclaimed!.lockedBy, 'healer');
    assert.ok(reclaimed!.attempts >= 2);
  });

  it('6) permanent errors become CANCELLED and are not retried forever', async () => {
    await wipeAccounting();
    const sourceId = 'missing-invoice-id';
    await queue.enqueue(AccountingEvent.SALE_CONFIRM, sourceId);
    const claimed = await queue.claimNext('w-perm', 60_000);
    assert.ok(claimed);

    await assert.rejects(() => posting.processQueueItem(claimed!));
    const after = await prisma.accountingPostQueue.findUniqueOrThrow({ where: { id: claimed!.id } });
    assert.equal(after.status, AccountingPostQueueStatus.CANCELLED);
    assert.match(after.lastError || '', /\[PERMANENT\]/);

    const again = await queue.claimNext('w-perm-2', 60_000);
    assert.equal(again, null);
  });

  it('6b) transient failures stop after QUEUE_MAX_ATTEMPTS', async () => {
    await wipeAccounting();
    const { invoice } = await seedSaleInvoice();
    const row = await queue.enqueue(AccountingEvent.SALE_CONFIRM, invoice.id);

    for (let i = 0; i < QUEUE_MAX_ATTEMPTS; i += 1) {
      await prisma.accountingPostQueue.update({
        where: { id: row.id },
        data: {
          status: AccountingPostQueueStatus.PENDING,
          availableAt: new Date(0),
          lockedBy: null,
          leaseExpiresAt: null,
        },
      });
      const claimed = await queue.claimNext(`w-${i}`, 60_000);
      assert.ok(claimed, `claim ${i}`);
      await queue.fail(claimed!.id, claimed!.lockedBy!, claimed!.claimVersion, new Error('database is locked'));
    }

    const final = await prisma.accountingPostQueue.findUniqueOrThrow({ where: { id: row.id } });
    assert.equal(final.status, AccountingPostQueueStatus.CANCELLED);
    assert.match(final.lastError || '', /توقف بعد/);

    await prisma.accountingPostQueue.update({
      where: { id: row.id },
      data: { availableAt: new Date(0) },
    });
    assert.equal(await queue.claimNext('after-dead', 60_000), null);
  });

  it('7) two different invoices with same totals get distinct JEs', async () => {
    await wipeAccounting();
    const a = await seedSaleInvoice({ total: 99, unitCost: 10 });
    const b = await seedSaleInvoice({ total: 99, unitCost: 10 });
    const ea = await posting.postSaleConfirm(a.invoice.id);
    const eb = await posting.postSaleConfirm(b.invoice.id);
    assert.notEqual(ea!.id, eb!.id);
    assert.equal(ea!.sourceId, a.invoice.id);
    assert.equal(eb!.sourceId, b.invoice.id);
  });

  it('8) new COGS epoch uses a new idempotency key', async () => {
    await wipeAccounting();
    const { invoice } = await seedSaleInvoice({ total: 100, unitCost: 20, epoch: 0 });

    // قيد تأكيد بيع يتضمن COGS الأولي
    await posting.postSaleConfirm(invoice.id);

    // رفع التكلفة وإصدار epoch جديد → تعديل COGS
    await prisma.salesInvoiceLine.updateMany({
      where: { invoiceId: invoice.id },
      data: { unitCost: 35 },
    });
    await prisma.salesInvoice.update({ where: { id: invoice.id }, data: { cogsEpoch: 1 } });

    const q1 = await posting.enqueueCogsAdjust(invoice.id);
    assert.ok(q1);
    assert.equal(q1!.sourceId, cogsAdjustSourceId(invoice.id, 1));

    const claimed = await queue.claimNext('cogs-w', 60_000);
    assert.ok(claimed);
    const adj = await posting.processQueueItem(claimed!);
    assert.ok(adj);
    assert.equal((adj as { sourceId: string }).sourceId, cogsAdjustSourceId(invoice.id, 1));

    const adjustCount = await prisma.journalEntry.count({
      where: { sourceType: AccountingEvent.SALE_COGS_ADJUST, sourceId: cogsAdjustSourceId(invoice.id, 1) },
    });
    assert.equal(adjustCount, 1);

    // epoch 2 مفتاح مختلف
    await prisma.salesInvoiceLine.updateMany({
      where: { invoiceId: invoice.id },
      data: { unitCost: 50 },
    });
    await prisma.salesInvoice.update({ where: { id: invoice.id }, data: { cogsEpoch: 2 } });
    const q2 = await posting.enqueueCogsAdjust(invoice.id);
    assert.ok(q2);
    assert.equal(q2!.sourceId, cogsAdjustSourceId(invoice.id, 2));
    assert.notEqual(q1!.sourceId, q2!.sourceId);
  });

  it('9) COGS retry after prior failure posts once', async () => {
    await wipeAccounting();
    const { invoice } = await seedSaleInvoice({ total: 80, unitCost: 10, epoch: 0 });
    await posting.postSaleConfirm(invoice.id);
    await prisma.salesInvoiceLine.updateMany({ where: { invoiceId: invoice.id }, data: { unitCost: 25 } });
    await prisma.salesInvoice.update({ where: { id: invoice.id }, data: { cogsEpoch: 1 } });

    const sourceId = cogsAdjustSourceId(invoice.id, 1);
    await queue.enqueue(AccountingEvent.SALE_COGS_ADJUST, sourceId, {
      invoiceId: invoice.id,
      generation: 1,
    });

    const claimedFail = await queue.claimNext('cogs-fail', 60_000);
    assert.ok(claimedFail);
    // فشل عابر قبل وجود القيد
    await queue.fail(claimedFail!.id, claimedFail!.lockedBy!, claimedFail!.claimVersion, new Error('timeout'));

    await prisma.accountingPostQueue.update({
      where: { id: claimedFail!.id },
      data: { availableAt: new Date(0) },
    });

    const claimedOk = await queue.claimNext('cogs-ok', 60_000);
    assert.ok(claimedOk);
    const entry = await posting.processQueueItem(claimedOk!);
    assert.ok(entry);
    assertBalanced((entry as { lines: { debit: number; credit: number }[] }).lines);

    // بعد النجاح: الفرق صفر → لا قيد جديد
    assert.equal(await posting.postCogsAdjust(invoice.id), null);

    const count = await prisma.journalEntry.count({
      where: { sourceType: AccountingEvent.SALE_COGS_ADJUST, sourceId },
    });
    assert.equal(count, 1);

    // نفس sourceId يعيد القيد الموجود (حماية DB unique + createPostedDirect)
    const same = await journals.createPostedDirect({
      entryDate: new Date(),
      description: 'should hit idempotent path',
      lines: (entry as { lines: { accountId: string; debit: number; credit: number }[] }).lines.map((l) => ({
        accountId: l.accountId,
        debit: l.debit,
        credit: l.credit,
      })),
      sourceType: AccountingEvent.SALE_COGS_ADJUST,
      sourceId,
    });
    assert.equal(same.id, (entry as { id: string }).id);
    assert.equal(
      await prisma.journalEntry.count({
        where: { sourceType: AccountingEvent.SALE_COGS_ADJUST, sourceId },
      }),
      1,
    );
  });

  it('10) all posted entries in suite remain balanced (spot-check)', async () => {
    const entries = await prisma.journalEntry.findMany({
      where: { status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] } },
      include: { lines: true },
      take: 50,
      orderBy: { createdAt: 'desc' },
    });
    assert.ok(entries.length > 0);
    for (const entry of entries) {
      const d = entry.lines.reduce((s, l) => s + toCents(l.debit), 0);
      const c = entry.lines.reduce((s, l) => s + toCents(l.credit), 0);
      assert.equal(d, c, `unbalanced ${entry.number}`);
    }
  });

  it('manual retry reopens CANCELLED without posted entry', async () => {
    await wipeAccounting();
    const row = await queue.enqueue(AccountingEvent.SALE_CONFIRM, 'will-retry');
    await prisma.accountingPostQueue.update({
      where: { id: row.id },
      data: {
        status: AccountingPostQueueStatus.CANCELLED,
        lastError: '[PERMANENT] test',
        attempts: QUEUE_MAX_ATTEMPTS,
      },
    });
    const opened = await queue.retry(row.id, 'اختبار يدوي');
    assert.equal(opened.status, AccountingPostQueueStatus.PENDING);
    assert.equal(opened.attempts, 0);
  });

  it('healIfPosted links legacy COGSADJ queue row to epoch JE', async () => {
    await wipeAccounting();
    const { invoice } = await seedSaleInvoice({ total: 60, unitCost: 10, epoch: 1 });
    await posting.postSaleConfirm(invoice.id);
    await prisma.salesInvoiceLine.updateMany({ where: { invoiceId: invoice.id }, data: { unitCost: 22 } });

    const jeSource = cogsAdjustSourceId(invoice.id, 1);
    const lines = [
      { accountId: (await prisma.account.findUniqueOrThrow({ where: { code: '5100' } })).id, debit: 12, credit: 0 },
      { accountId: (await prisma.account.findUniqueOrThrow({ where: { code: '1300' } })).id, debit: 0, credit: 12 },
    ];
    const entry = await journals.createPostedDirect({
      entryDate: new Date(),
      description: 'cogs legacy heal',
      lines,
      sourceType: AccountingEvent.SALE_COGS_ADJUST,
      sourceId: jeSource,
    });

    const legacy = await prisma.accountingPostQueue.create({
      data: {
        event: AccountingEvent.SALE_COGS_ADJUST,
        sourceId: `COGSADJ:${invoice.id}:1000->2200`,
        payload: JSON.stringify({ invoiceId: invoice.id, generation: 1 }),
        status: AccountingPostQueueStatus.PENDING,
        availableAt: new Date(0),
      },
    });

    const claimed = await queue.claimNext('heal-cogs', 60_000);
    // إما يُشفى مباشرة في claim (لا يُرجع) أو يُعالج
    if (!claimed) {
      const healed = await prisma.accountingPostQueue.findUniqueOrThrow({ where: { id: legacy.id } });
      assert.equal(healed.status, AccountingPostQueueStatus.POSTED);
      assert.equal(healed.postedEntryId, entry.id);
    } else {
      assert.equal(claimed.id, legacy.id);
    }
  });
});
