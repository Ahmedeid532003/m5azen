import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  AccountingEvent,
  MfgCostSource,
  MfgWasteKind,
  Prisma,
  ProductionOrderStatus,
  StockMovementType,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SequenceService } from '../common/sequence.service';
import { previewFifo, recostProducts } from '../common/fifo';
import { PostingService } from '../accounting/posting.service';
import { QueueService } from '../accounting/queue.service';
import { roundMoney, toCents } from '../accounting/money';
import { assertPeriodsOpen } from '../settings/period-lock';

type Tx = Prisma.TransactionClient;

const COSTING_STATUSES: ProductionOrderStatus[] = [
  ProductionOrderStatus.RELEASED,
  ProductionOrderStatus.IN_PROGRESS,
];

@Injectable()
export class ManufacturingService {
  constructor(
    private prisma: PrismaService,
    private sequence: SequenceService,
    private posting: PostingService,
    private accountingQueue: QueueService,
  ) {}

  private orderInclude() {
    return {
      finishedProduct: { select: { id: true, sku: true, name: true, costPrice: true } },
      bom: { include: { lines: { include: { component: { select: { id: true, sku: true, name: true } } } } } },
      bomSnapshotLines: {
        include: { component: { select: { id: true, sku: true, name: true } } },
        orderBy: { sortOrder: 'asc' as const },
      },
      materialWarehouse: { select: { id: true, code: true, name: true } },
      outputWarehouse: { select: { id: true, code: true, name: true } },
      issues: {
        where: { voidedAt: null },
        include: { lines: true },
        orderBy: { createdAt: 'asc' as const },
      },
      laborEntries: { where: { voidedAt: null }, orderBy: { createdAt: 'asc' as const } },
      overheadEntries: { where: { voidedAt: null }, orderBy: { createdAt: 'asc' as const } },
      wastes: { where: { voidedAt: null }, orderBy: { createdAt: 'asc' as const } },
      receipts: { where: { voidedAt: null }, orderBy: { createdAt: 'asc' as const } },
    };
  }

  private async safePost(event: AccountingEvent, sourceId: string, run: () => Promise<unknown>) {
    try {
      await run();
    } catch (error) {
      console.error(`Accounting ${event} post failed`, error);
      try {
        await this.accountingQueue.enqueue(event, sourceId, { reason: (error as Error).message });
      } catch (queueError) {
        console.error(`Accounting ${event} enqueue failed`, queueError);
      }
    }
  }

  private async refreshOrderCosts(tx: Tx, orderId: string) {
    const [issues, labor, overhead, wastes, receipts] = await Promise.all([
      tx.productionMaterialIssue.findMany({ where: { productionOrderId: orderId, voidedAt: null } }),
      tx.productionLaborEntry.findMany({ where: { productionOrderId: orderId, voidedAt: null } }),
      tx.productionOverheadEntry.findMany({ where: { productionOrderId: orderId, voidedAt: null } }),
      tx.productionWaste.findMany({ where: { productionOrderId: orderId, voidedAt: null } }),
      tx.productionReceipt.findMany({ where: { productionOrderId: orderId, voidedAt: null } }),
    ]);
    const materialsCost = roundMoney(issues.reduce((s, i) => s + Number(i.totalCost || 0), 0));
    const laborCost = roundMoney(labor.reduce((s, i) => s + Number(i.amount || 0), 0));
    const overheadCost = roundMoney(overhead.reduce((s, i) => s + Number(i.amount || 0), 0));
    const abnormalWasteCost = roundMoney(
      wastes
        .filter((w) => w.kind === MfgWasteKind.ABNORMAL || w.kind === MfgWasteKind.DEFECTIVE)
        .reduce((s, w) => s + Number(w.amount || 0), 0),
    );
    const scrapRecoverCost = roundMoney(
      wastes
        .filter((w) => w.kind === MfgWasteKind.RECOVERABLE_SCRAP)
        .reduce((s, w) => s + Number(w.amount || 0), 0),
    );
    const rejectedCost = roundMoney(receipts.reduce((s, r) => s + Number(r.rejectedCost || 0), 0));
    const receiptCost = roundMoney(receipts.reduce((s, r) => s + Number(r.totalCost || 0), 0));
    const acceptedQty = roundMoney(receipts.reduce((s, r) => s + Number(r.acceptedQty || 0), 0));
    const rejectedQty = roundMoney(receipts.reduce((s, r) => s + Number(r.rejectedQty || 0), 0));
    const producedQty = roundMoney(acceptedQty + rejectedQty);
    const totalCost = roundMoney(materialsCost + laborCost + overheadCost);
    const wipBalance = roundMoney(
      totalCost - abnormalWasteCost - scrapRecoverCost - rejectedCost - receiptCost,
    );
    const unitCost = acceptedQty > 0.0001 ? roundMoney(receiptCost / acceptedQty) : 0;

    let status: ProductionOrderStatus | undefined;
    const current = await tx.productionOrder.findUniqueOrThrow({ where: { id: orderId } });
    if (
      current.status === ProductionOrderStatus.RELEASED
      && (issues.length || labor.length || overhead.length)
    ) {
      status = ProductionOrderStatus.IN_PROGRESS;
    }

    return tx.productionOrder.update({
      where: { id: orderId },
      data: {
        materialsCost,
        laborCost,
        overheadCost,
        abnormalWasteCost: roundMoney(abnormalWasteCost + rejectedCost),
        totalCost,
        wipBalance,
        producedQty,
        acceptedQty,
        rejectedQty,
        unitCost: unitCost || current.unitCost,
        ...(status ? { status } : {}),
      },
    });
  }

  private assertCostingOpen(status: ProductionOrderStatus) {
    if (!COSTING_STATUSES.includes(status)) {
      throw new BadRequestException('الأمر مغلق أو مكتمل — لا تُضاف تكاليف/صرف جديد');
    }
  }

  // ─── BOM ───────────────────────────────────────────────

  listBoms() {
    return this.prisma.bom.findMany({
      include: {
        finishedProduct: { select: { id: true, sku: true, name: true } },
        lines: {
          include: { component: { select: { id: true, sku: true, name: true } } },
          orderBy: { sortOrder: 'asc' },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  async getBom(id: string) {
    const bom = await this.prisma.bom.findUnique({
      where: { id },
      include: {
        finishedProduct: { select: { id: true, sku: true, name: true } },
        lines: {
          include: { component: { select: { id: true, sku: true, name: true } } },
          orderBy: { sortOrder: 'asc' },
        },
      },
    });
    if (!bom) throw new NotFoundException('قائمة المواد غير موجودة');
    return bom;
  }

  async upsertBom(data: {
    finishedProductId: string;
    name?: string;
    notes?: string;
    isActive?: boolean;
    lines: { componentProductId: string; quantityPerUnit: number; scrapPercent?: number }[];
  }) {
    if (!data.finishedProductId) throw new BadRequestException('حدد المنتج التام');
    if (!data.lines?.length) throw new BadRequestException('أضف مكوّناً واحداً على الأقل');
    for (const line of data.lines) {
      if (line.componentProductId === data.finishedProductId) {
        throw new BadRequestException('لا يمكن أن يكون المنتج التام مكوّناً في قائمته');
      }
      if (!(line.quantityPerUnit > 0)) throw new BadRequestException('كمية المكوّن يجب أن تكون موجبة');
    }
    const productIds = [data.finishedProductId, ...data.lines.map((l) => l.componentProductId)];
    const products = await this.prisma.product.findMany({ where: { id: { in: productIds } } });
    if (products.length !== new Set(productIds).size) {
      throw new BadRequestException('صنف غير موجود في قائمة المواد');
    }

    return this.prisma.$transaction(async (tx) => {
      const bom = await tx.bom.upsert({
        where: { finishedProductId: data.finishedProductId },
        create: {
          finishedProductId: data.finishedProductId,
          name: data.name?.trim() || null,
          notes: data.notes?.trim() || null,
          isActive: data.isActive ?? true,
        },
        update: {
          name: data.name?.trim() || null,
          notes: data.notes?.trim() || null,
          isActive: data.isActive ?? true,
        },
      });
      await tx.bomLine.deleteMany({ where: { bomId: bom.id } });
      for (const [i, line] of data.lines.entries()) {
        await tx.bomLine.create({
          data: {
            bomId: bom.id,
            componentProductId: line.componentProductId,
            quantityPerUnit: line.quantityPerUnit,
            scrapPercent: line.scrapPercent || 0,
            sortOrder: i,
          },
        });
      }
      return tx.bom.findUniqueOrThrow({
        where: { id: bom.id },
        include: {
          finishedProduct: { select: { id: true, sku: true, name: true } },
          lines: {
            include: { component: { select: { id: true, sku: true, name: true } } },
            orderBy: { sortOrder: 'asc' },
          },
        },
      });
    });
  }

  // ─── Orders ────────────────────────────────────────────

  listOrders(query: { status?: string; productId?: string } = {}) {
    return this.prisma.productionOrder.findMany({
      where: {
        ...(query.status ? { status: query.status as ProductionOrderStatus } : {}),
        ...(query.productId ? { finishedProductId: query.productId } : {}),
      },
      include: {
        finishedProduct: { select: { id: true, sku: true, name: true } },
        materialWarehouse: { select: { id: true, code: true, name: true } },
        outputWarehouse: { select: { id: true, code: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getOrder(id: string) {
    const order = await this.prisma.productionOrder.findUnique({
      where: { id },
      include: this.orderInclude(),
    });
    if (!order) throw new NotFoundException('أمر الإنتاج غير موجود');
    return order;
  }

  /** بطاقة تكلفة أمر للتقارير */
  async orderCostCard(id: string) {
    const order = await this.getOrder(id);
    const snapshotReq = order.bomSnapshotLines.map((line) => {
      const scrapFactor = 1 + Number(line.scrapPercent || 0) / 100;
      return {
        componentProductId: line.componentProductId,
        sku: line.component.sku,
        name: line.component.name,
        plannedQty: roundMoney(order.plannedQty * line.quantityPerUnit * scrapFactor),
      };
    });
    const issuedByProduct = new Map<string, number>();
    for (const issue of order.issues) {
      for (const line of issue.lines) {
        issuedByProduct.set(
          line.productId,
          roundMoney((issuedByProduct.get(line.productId) || 0) + line.quantity),
        );
      }
    }
    return {
      order: {
        id: order.id,
        number: order.number,
        status: order.status,
        plannedQty: order.plannedQty,
        acceptedQty: order.acceptedQty,
        rejectedQty: order.rejectedQty,
        materialsCost: order.materialsCost,
        laborCost: order.laborCost,
        overheadCost: order.overheadCost,
        abnormalWasteCost: order.abnormalWasteCost,
        totalCost: order.totalCost,
        unitCost: order.unitCost,
        wipBalance: order.wipBalance,
      },
      varianceBomVsActual: snapshotReq.map((row) => ({
        ...row,
        actualQty: issuedByProduct.get(row.componentProductId) || 0,
        qtyDelta: roundMoney((issuedByProduct.get(row.componentProductId) || 0) - row.plannedQty),
      })),
      labor: order.laborEntries,
      overhead: order.overheadEntries,
      wastes: order.wastes,
      receipts: order.receipts,
    };
  }

  async createOrder(data: {
    finishedProductId: string;
    plannedQty: number;
    materialWarehouseId: string;
    outputWarehouseId: string;
    bomId?: string;
    notes?: string;
    release?: boolean;
  }) {
    if (!(data.plannedQty > 0)) throw new BadRequestException('الكمية المخططة يجب أن تكون موجبة');
    const product = await this.prisma.product.findUnique({ where: { id: data.finishedProductId } });
    if (!product) throw new NotFoundException('المنتج التام غير موجود');
    const [mw, ow] = await Promise.all([
      this.prisma.warehouse.findUnique({ where: { id: data.materialWarehouseId } }),
      this.prisma.warehouse.findUnique({ where: { id: data.outputWarehouseId } }),
    ]);
    if (!mw || !ow) throw new NotFoundException('المخزن غير موجود');

    let bomId = data.bomId || null;
    if (!bomId) {
      const bom = await this.prisma.bom.findUnique({ where: { finishedProductId: data.finishedProductId } });
      bomId = bom?.id || null;
    } else {
      const bom = await this.prisma.bom.findUnique({ where: { id: bomId } });
      if (!bom || bom.finishedProductId !== data.finishedProductId) {
        throw new BadRequestException('قائمة المواد لا تطابق المنتج التام');
      }
    }

    const number = await this.sequence.next('production_orders', 'PO');
    const order = await this.prisma.productionOrder.create({
      data: {
        number,
        finishedProductId: data.finishedProductId,
        plannedQty: data.plannedQty,
        materialWarehouseId: data.materialWarehouseId,
        outputWarehouseId: data.outputWarehouseId,
        bomId,
        notes: data.notes?.trim() || null,
        status: ProductionOrderStatus.DRAFT,
      },
      include: this.orderInclude(),
    });
    if (data.release) return this.releaseOrder(order.id);
    return order;
  }

  async releaseOrder(id: string) {
    const order = await this.prisma.productionOrder.findUnique({
      where: { id },
      include: { bom: { include: { lines: true } } },
    });
    if (!order) throw new NotFoundException('أمر الإنتاج غير موجود');
    if (order.status !== ProductionOrderStatus.DRAFT) {
      throw new BadRequestException('إصدار أمر الإنتاج من المسودة فقط');
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.productionBomSnapshotLine.deleteMany({ where: { productionOrderId: id } });
      if (order.bom?.lines.length) {
        for (const [i, line] of order.bom.lines.entries()) {
          await tx.productionBomSnapshotLine.create({
            data: {
              productionOrderId: id,
              componentProductId: line.componentProductId,
              quantityPerUnit: line.quantityPerUnit,
              scrapPercent: line.scrapPercent,
              sortOrder: line.sortOrder ?? i,
            },
          });
        }
      }
      return tx.productionOrder.update({
        where: { id },
        data: { status: ProductionOrderStatus.RELEASED, releasedAt: new Date() },
        include: this.orderInclude(),
      });
    });
  }

  async cancelOrder(id: string) {
    const order = await this.getOrder(id);
    if (order.status === ProductionOrderStatus.CLOSED) {
      throw new BadRequestException('لا يمكن إلغاء أمر مغلق');
    }
    if (
      order.issues.length
      || order.laborEntries.length
      || order.overheadEntries.length
      || order.wastes.length
      || order.receipts.length
    ) {
      throw new BadRequestException('لا يمكن إلغاء أمر عليه حركات — استخدم العكس ثم الإلغاء');
    }
    return this.prisma.productionOrder.update({
      where: { id },
      data: { status: ProductionOrderStatus.CANCELLED },
      include: this.orderInclude(),
    });
  }

  async bomRequirements(orderId: string) {
    const order = await this.getOrder(orderId);
    const lines = order.bomSnapshotLines.length
      ? order.bomSnapshotLines
      : (order.bom?.lines || []).map((l) => ({
          componentProductId: l.componentProductId,
          quantityPerUnit: l.quantityPerUnit,
          scrapPercent: l.scrapPercent,
          component: l.component,
        }));
    return lines.map((line) => {
      const scrapFactor = 1 + Number(line.scrapPercent || 0) / 100;
      const qty = roundMoney(order.plannedQty * line.quantityPerUnit * scrapFactor);
      return {
        componentProductId: line.componentProductId,
        sku: line.component.sku,
        name: line.component.name,
        quantityPerUnit: line.quantityPerUnit,
        scrapPercent: line.scrapPercent,
        requiredQty: qty,
        fromSnapshot: order.bomSnapshotLines.length > 0,
      };
    });
  }

  // ─── Material issue ────────────────────────────────────

  async issueMaterials(
    orderId: string,
    data: {
      lines?: { productId: string; quantity: number }[];
      fromBom?: boolean;
      notes?: string;
    },
  ) {
    const order = await this.prisma.productionOrder.findUnique({
      where: { id: orderId },
      include: {
        bomSnapshotLines: true,
        issues: { where: { voidedAt: null, fromBom: true }, select: { id: true } },
      },
    });
    if (!order) throw new NotFoundException('أمر الإنتاج غير موجود');
    this.assertCostingOpen(order.status);
    await assertPeriodsOpen(this.prisma, new Date());

    if (data.fromBom) {
      if (order.issues.length) {
        throw new BadRequestException('تم صرف BOM لهذا الأمر مسبقاً — استخدم صرفاً يدوياً للفروقات');
      }
      if (!order.bomSnapshotLines.length) {
        throw new BadRequestException('لا توجد لقطة BOM — أصدر الأمر أولاً مع قائمة مواد');
      }
    }

    let lines = data.lines || [];
    if (data.fromBom) {
      lines = order.bomSnapshotLines.map((l) => {
        const scrapFactor = 1 + Number(l.scrapPercent || 0) / 100;
        return {
          productId: l.componentProductId,
          quantity: roundMoney(order.plannedQty * l.quantityPerUnit * scrapFactor),
        };
      });
    }
    if (!lines.length) throw new BadRequestException('أضف بنود صرف');
    for (const line of lines) {
      if (!(line.quantity > 0)) throw new BadRequestException('كمية الصرف يجب أن تكون موجبة');
    }

    const number = await this.sequence.next('production_issues', 'ISS');
    const issue = await this.prisma.$transaction(async (tx) => {
      const fifoRows = await previewFifo(tx, {
        warehouseId: order.materialWarehouseId,
        lines: lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
      });

      const header = await tx.productionMaterialIssue.create({
        data: {
          productionOrderId: orderId,
          number,
          notes: data.notes?.trim() || null,
          totalCost: 0,
          fromBom: !!data.fromBom,
        },
      });

      let totalCost = 0;
      for (const [idx, line] of lines.entries()) {
        const fifo = fifoRows[idx];
        const unitCost = fifo?.unitCost ?? 0;
        const lineCost = roundMoney(fifo?.totalCost ?? unitCost * line.quantity);
        totalCost = roundMoney(totalCost + lineCost);

        const bal = await tx.stockBalance.findUnique({
          where: {
            warehouseId_productId: {
              warehouseId: order.materialWarehouseId,
              productId: line.productId,
            },
          },
        });
        if (!bal || bal.quantity + 0.0001 < line.quantity) {
          throw new BadRequestException('كمية غير كافية في مخزن المواد');
        }
        await tx.stockBalance.update({
          where: { id: bal.id },
          data: { quantity: { decrement: line.quantity } },
        });
        const mov = await tx.stockMovement.create({
          data: {
            warehouseId: order.materialWarehouseId,
            productId: line.productId,
            type: StockMovementType.MFG_ISSUE,
            quantity: -line.quantity,
            unitCost,
            reference: number,
            note: `صرف إنتاج ${order.number}`,
          },
        });
        await tx.productionIssueLine.create({
          data: {
            issueId: header.id,
            productId: line.productId,
            quantity: line.quantity,
            unitCost,
            totalCost: lineCost,
            fifoJson: fifo ? JSON.stringify(fifo.allocations) : null,
            movementId: mov.id,
          },
        });
      }

      await tx.productionMaterialIssue.update({ where: { id: header.id }, data: { totalCost } });
      await this.refreshOrderCosts(tx, orderId);
      return tx.productionMaterialIssue.findUniqueOrThrow({
        where: { id: header.id },
        include: { lines: true },
      });
    });

    await recostProducts(this.prisma, lines.map((l) => l.productId));
    await this.safePost(AccountingEvent.MFG_MATERIAL_ISSUE, issue.id, () =>
      this.posting.postMfgMaterialIssue(issue.id),
    );
    return this.getOrder(orderId);
  }

  async voidIssue(issueId: string, reason?: string) {
    const issue = await this.prisma.productionMaterialIssue.findUnique({
      where: { id: issueId },
      include: { lines: true, productionOrder: true },
    });
    if (!issue || issue.voidedAt) throw new NotFoundException('صرف المواد غير موجود أو ملغى');
    this.assertCostingOpen(issue.productionOrder.status);
    await assertPeriodsOpen(this.prisma, issue.issuedAt);

    await this.posting.reverseMfgDocument(AccountingEvent.MFG_MATERIAL_ISSUE, issueId, reason);

    await this.prisma.$transaction(async (tx) => {
      for (const line of issue.lines) {
        const bal = await tx.stockBalance.findUnique({
          where: {
            warehouseId_productId: {
              warehouseId: issue.productionOrder.materialWarehouseId,
              productId: line.productId,
            },
          },
        });
        if (bal) {
          await tx.stockBalance.update({
            where: { id: bal.id },
            data: { quantity: { increment: line.quantity } },
          });
        } else {
          await tx.stockBalance.create({
            data: {
              warehouseId: issue.productionOrder.materialWarehouseId,
              productId: line.productId,
              quantity: line.quantity,
            },
          });
        }
        await tx.stockMovement.create({
          data: {
            warehouseId: issue.productionOrder.materialWarehouseId,
            productId: line.productId,
            type: StockMovementType.MFG_ISSUE,
            quantity: line.quantity,
            unitCost: line.unitCost,
            reference: `${issue.number}-VOID`,
            note: `عكس صرف ${issue.number}`,
          },
        });
      }
      await tx.productionMaterialIssue.update({
        where: { id: issueId },
        data: { voidedAt: new Date() },
      });
      await this.refreshOrderCosts(tx, issue.productionOrderId);
    });
    await recostProducts(this.prisma, issue.lines.map((l) => l.productId));
    return this.getOrder(issue.productionOrderId);
  }

  // ─── Labor / Overhead ──────────────────────────────────

  private async resolveCostCreditAccount(
    kind: 'labor' | 'overhead',
    sourceKind: MfgCostSource,
    sourceAccountId?: string | null,
  ) {
    if (sourceKind === MfgCostSource.LINKED_ACCOUNT) {
      if (!sourceAccountId) throw new BadRequestException('حدد حساب المصدر للربط');
      const acc = await this.prisma.account.findUnique({ where: { id: sourceAccountId } });
      if (!acc?.isPostable || !acc.isActive) throw new BadRequestException('حساب المصدر غير صالح');
      return acc.id;
    }
    if (sourceKind === MfgCostSource.RECLASS_EXPENSE) {
      const code = kind === 'labor' ? '5230' : '5240';
      if (sourceAccountId) {
        const acc = await this.prisma.account.findUnique({ where: { id: sourceAccountId } });
        if (!acc?.isPostable) throw new BadRequestException('حساب إعادة التصنيف غير صالح');
        return acc.id;
      }
      const acc = await this.prisma.account.findUnique({ where: { code } });
      if (!acc) throw new BadRequestException(`حساب المصروف ${code} غير موجود — نفّذ تهيئة الدليل`);
      // تحذير محاسبي: يُفضّل وجود مدين سابق على المصروف؛ لا نمنع إن الرصيد صفراً لكن نوثّق في الوصف
      return acc.id;
    }
    // ACCRUED
    const code = kind === 'labor' ? '2300' : '2310';
    const acc = await this.prisma.account.findUnique({ where: { code } });
    if (!acc) throw new BadRequestException(`حساب المستحقات ${code} غير موجود — نفّذ تهيئة الدليل`);
    return acc.id;
  }

  async addLabor(
    orderId: string,
    data: {
      description: string;
      hours?: number;
      rate?: number;
      amount?: number;
      entryDate?: string;
      sourceKind?: MfgCostSource;
      sourceAccountId?: string;
    },
  ) {
    const order = await this.prisma.productionOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('أمر الإنتاج غير موجود');
    this.assertCostingOpen(order.status);
    const entryDate = data.entryDate ? new Date(data.entryDate) : new Date();
    await assertPeriodsOpen(this.prisma, entryDate);

    const hours = Number(data.hours || 0);
    const rate = Number(data.rate || 0);
    const amount = roundMoney(data.amount != null ? Number(data.amount) : hours * rate);
    if (toCents(amount) <= 0) throw new BadRequestException('مبلغ العمالة يجب أن يكون موجباً');
    if (!data.description?.trim()) throw new BadRequestException('وصف العمالة مطلوب');
    const sourceKind = data.sourceKind || MfgCostSource.ACCRUED;
    const creditAccountId = await this.resolveCostCreditAccount('labor', sourceKind, data.sourceAccountId);

    const entry = await this.prisma.$transaction(async (tx) => {
      const row = await tx.productionLaborEntry.create({
        data: {
          productionOrderId: order.id,
          description: data.description.trim(),
          hours,
          rate,
          amount,
          sourceKind,
          sourceAccountId: creditAccountId,
          entryDate,
        },
      });
      await this.refreshOrderCosts(tx, order.id);
      return row;
    });

    await this.safePost(AccountingEvent.MFG_LABOR, entry.id, () =>
      this.posting.postMfgLabor(entry.id),
    );
    return this.getOrder(orderId);
  }

  async addOverhead(
    orderId: string,
    data: {
      description: string;
      amount: number;
      basis?: string;
      entryDate?: string;
      sourceKind?: MfgCostSource;
      sourceAccountId?: string;
    },
  ) {
    const order = await this.prisma.productionOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('أمر الإنتاج غير موجود');
    this.assertCostingOpen(order.status);
    const entryDate = data.entryDate ? new Date(data.entryDate) : new Date();
    await assertPeriodsOpen(this.prisma, entryDate);

    const amount = roundMoney(Number(data.amount || 0));
    if (toCents(amount) <= 0) throw new BadRequestException('مبلغ الأعباء يجب أن يكون موجباً');
    if (!data.description?.trim()) throw new BadRequestException('وصف الأعباء مطلوب');
    const sourceKind = data.sourceKind || MfgCostSource.ACCRUED;
    const creditAccountId = await this.resolveCostCreditAccount('overhead', sourceKind, data.sourceAccountId);

    const entry = await this.prisma.$transaction(async (tx) => {
      const row = await tx.productionOverheadEntry.create({
        data: {
          productionOrderId: order.id,
          description: data.description.trim(),
          basis: data.basis?.trim() || 'MANUAL',
          amount,
          sourceKind,
          sourceAccountId: creditAccountId,
          entryDate,
        },
      });
      await this.refreshOrderCosts(tx, order.id);
      return row;
    });

    await this.safePost(AccountingEvent.MFG_OVERHEAD, entry.id, () =>
      this.posting.postMfgOverhead(entry.id),
    );
    return this.getOrder(orderId);
  }

  async voidLabor(entryId: string, reason?: string) {
    const entry = await this.prisma.productionLaborEntry.findUnique({
      where: { id: entryId },
      include: { productionOrder: true },
    });
    if (!entry || entry.voidedAt) throw new NotFoundException('قيد العمالة غير موجود أو ملغى');
    this.assertCostingOpen(entry.productionOrder.status);
    await this.posting.reverseMfgDocument(AccountingEvent.MFG_LABOR, entryId, reason);
    await this.prisma.$transaction(async (tx) => {
      await tx.productionLaborEntry.update({ where: { id: entryId }, data: { voidedAt: new Date() } });
      await this.refreshOrderCosts(tx, entry.productionOrderId);
    });
    return this.getOrder(entry.productionOrderId);
  }

  async voidOverhead(entryId: string, reason?: string) {
    const entry = await this.prisma.productionOverheadEntry.findUnique({
      where: { id: entryId },
      include: { productionOrder: true },
    });
    if (!entry || entry.voidedAt) throw new NotFoundException('قيد الأعباء غير موجود أو ملغى');
    this.assertCostingOpen(entry.productionOrder.status);
    await this.posting.reverseMfgDocument(AccountingEvent.MFG_OVERHEAD, entryId, reason);
    await this.prisma.$transaction(async (tx) => {
      await tx.productionOverheadEntry.update({ where: { id: entryId }, data: { voidedAt: new Date() } });
      await this.refreshOrderCosts(tx, entry.productionOrderId);
    });
    return this.getOrder(entry.productionOrderId);
  }

  // ─── Waste ─────────────────────────────────────────────

  async addWaste(
    orderId: string,
    data: {
      kind: MfgWasteKind;
      quantity?: number;
      amount?: number;
      reason?: string;
      productId?: string;
      warehouseId?: string;
    },
  ) {
    const order = await this.prisma.productionOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('أمر الإنتاج غير موجود');
    this.assertCostingOpen(order.status);
    await assertPeriodsOpen(this.prisma, new Date());

    const kind = data.kind;
    if (!Object.values(MfgWasteKind).includes(kind)) {
      throw new BadRequestException('نوع الفاقد غير صالح');
    }
    const amount = roundMoney(Number(data.amount || 0));
    const quantity = Number(data.quantity || 0);

    if (kind === MfgWasteKind.RECOVERABLE_SCRAP) {
      if (!data.productId) throw new BadRequestException('حدد صنف الخردة القابلة للاسترداد');
      if (!(quantity > 0)) throw new BadRequestException('كمية الخردة يجب أن تكون موجبة');
      if (toCents(amount) <= 0) throw new BadRequestException('قيمة الخردة يجب أن تكون موجبة');
    }

    const warehouseId = data.warehouseId || order.outputWarehouseId;
    const waste = await this.prisma.$transaction(async (tx) => {
      let movementId: string | null = null;
      if (kind === MfgWasteKind.RECOVERABLE_SCRAP && data.productId) {
        const unitCost = roundMoney(amount / quantity);
        const bal = await tx.stockBalance.findUnique({
          where: { warehouseId_productId: { warehouseId, productId: data.productId } },
        });
        if (bal) {
          await tx.stockBalance.update({
            where: { id: bal.id },
            data: { quantity: { increment: quantity } },
          });
        } else {
          await tx.stockBalance.create({
            data: { warehouseId, productId: data.productId, quantity },
          });
        }
        const mov = await tx.stockMovement.create({
          data: {
            warehouseId,
            productId: data.productId,
            type: StockMovementType.MFG_RECEIPT,
            quantity,
            unitCost,
            reference: `SCRAP-${order.number}`,
            note: `خردة قابلة للاسترداد ${order.number}`,
          },
        });
        movementId = mov.id;
      }

      const row = await tx.productionWaste.create({
        data: {
          productionOrderId: order.id,
          kind,
          quantity,
          amount,
          productId: data.productId || null,
          warehouseId: kind === MfgWasteKind.RECOVERABLE_SCRAP ? warehouseId : null,
          movementId,
          reason: data.reason?.trim() || null,
        },
      });
      await this.refreshOrderCosts(tx, order.id);
      return row;
    });

    if (kind === MfgWasteKind.ABNORMAL || kind === MfgWasteKind.DEFECTIVE) {
      if (toCents(amount) > 0) {
        await this.safePost(AccountingEvent.MFG_WASTE_ABNORMAL, waste.id, () =>
          this.posting.postMfgWasteAbnormal(waste.id),
        );
      }
    }
    if (kind === MfgWasteKind.RECOVERABLE_SCRAP && toCents(amount) > 0) {
      await this.safePost(AccountingEvent.MFG_SCRAP_RECOVER, waste.id, () =>
        this.posting.postMfgScrapRecover(waste.id),
      );
      if (data.productId) await recostProducts(this.prisma, [data.productId]);
    }
    return this.getOrder(orderId);
  }

  // ─── Receipt / Close ───────────────────────────────────

  async receiveFinished(
    orderId: string,
    data: {
      acceptedQty: number;
      rejectedQty?: number;
      unitCost?: number;
      chargeRejectedAsAbnormal?: boolean;
      notes?: string;
    },
  ) {
    const order = await this.prisma.productionOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('أمر الإنتاج غير موجود');
    this.assertCostingOpen(order.status);
    await assertPeriodsOpen(this.prisma, new Date());

    const acceptedQty = Number(data.acceptedQty || 0);
    const rejectedQty = Number(data.rejectedQty || 0);
    if (!(acceptedQty > 0) && !(rejectedQty > 0)) {
      throw new BadRequestException('حدد كمية مقبولة أو مرفوضة');
    }

    await this.prisma.$transaction(async (tx) => {
      await this.refreshOrderCosts(tx, orderId);
    });
    const fresh = await this.prisma.productionOrder.findUniqueOrThrow({ where: { id: orderId } });

    const chargeRejected = data.chargeRejectedAsAbnormal !== false;
    let unitCost = data.unitCost != null ? Number(data.unitCost) : 0;
    const allocBaseQty = acceptedQty + (chargeRejected && rejectedQty > 0 ? rejectedQty : 0);
    if (!(unitCost > 0) && allocBaseQty > 0) {
      unitCost = roundMoney(Math.max(0, fresh.wipBalance) / allocBaseQty);
    }
    const totalCost = roundMoney(unitCost * acceptedQty);
    const rejectedCost = chargeRejected && rejectedQty > 0 ? roundMoney(unitCost * rejectedQty) : 0;
    if (acceptedQty > 0 && toCents(totalCost) <= 0) {
      throw new BadRequestException('تعذر تحديد تكلفة الاستلام — أضف تكاليف أو حدد unitCost');
    }

    const number = await this.sequence.next('production_receipts', 'RCV');
    let wasteIdForReject: string | null = null;
    const receipt = await this.prisma.$transaction(async (tx) => {
      let movementId: string | null = null;
      if (acceptedQty > 0) {
        const bal = await tx.stockBalance.findUnique({
          where: {
            warehouseId_productId: {
              warehouseId: order.outputWarehouseId,
              productId: order.finishedProductId,
            },
          },
        });
        if (bal) {
          await tx.stockBalance.update({
            where: { id: bal.id },
            data: { quantity: { increment: acceptedQty } },
          });
        } else {
          await tx.stockBalance.create({
            data: {
              warehouseId: order.outputWarehouseId,
              productId: order.finishedProductId,
              quantity: acceptedQty,
            },
          });
        }
        const mov = await tx.stockMovement.create({
          data: {
            warehouseId: order.outputWarehouseId,
            productId: order.finishedProductId,
            type: StockMovementType.MFG_RECEIPT,
            quantity: acceptedQty,
            unitCost,
            reference: number,
            note: `استلام إنتاج ${order.number}`,
          },
        });
        movementId = mov.id;
      }

      if (rejectedCost > 0) {
        const waste = await tx.productionWaste.create({
          data: {
            productionOrderId: orderId,
            kind: MfgWasteKind.DEFECTIVE,
            quantity: rejectedQty,
            amount: rejectedCost,
            reason: `كمية مرفوضة من استلام ${number}`,
          },
        });
        wasteIdForReject = waste.id;
      }

      const row = await tx.productionReceipt.create({
        data: {
          productionOrderId: orderId,
          number,
          productId: order.finishedProductId,
          acceptedQty,
          rejectedQty,
          rejectedCost,
          unitCost,
          totalCost,
          movementId,
        },
      });
      await this.refreshOrderCosts(tx, orderId);
      const updated = await tx.productionOrder.findUniqueOrThrow({ where: { id: orderId } });
      if (updated.acceptedQty + updated.rejectedQty + 0.0001 >= updated.plannedQty) {
        await tx.productionOrder.update({
          where: { id: orderId },
          data: { status: ProductionOrderStatus.COMPLETED, completedAt: new Date() },
        });
      }
      return row;
    });

    if (acceptedQty > 0) {
      await recostProducts(this.prisma, [order.finishedProductId]);
      await this.safePost(AccountingEvent.MFG_FINISHED_GOODS, receipt.id, () =>
        this.posting.postMfgFinishedGoods(receipt.id),
      );
    }
    if (wasteIdForReject) {
      await this.safePost(AccountingEvent.MFG_WASTE_ABNORMAL, wasteIdForReject, () =>
        this.posting.postMfgWasteAbnormal(wasteIdForReject!),
      );
    }
    return this.getOrder(orderId);
  }

  async closeOrder(orderId: string, data: { writeOffVariance?: boolean } = {}) {
    const order = await this.prisma.productionOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('أمر الإنتاج غير موجود');
    if (order.status === ProductionOrderStatus.CLOSED) {
      throw new BadRequestException('الأمر مغلق مسبقاً');
    }
    if (order.status === ProductionOrderStatus.CANCELLED) {
      throw new BadRequestException('لا يمكن إغلاق أمر ملغى');
    }
    if (
      order.status !== ProductionOrderStatus.COMPLETED
      && order.status !== ProductionOrderStatus.IN_PROGRESS
    ) {
      throw new BadRequestException('أغلق أمراً مكتملاً أو قيد التنفيذ بعد الاستلام');
    }
    await assertPeriodsOpen(this.prisma, new Date());

    await this.prisma.$transaction(async (tx) => {
      await this.refreshOrderCosts(tx, orderId);
    });
    const fresh = await this.prisma.productionOrder.findUniqueOrThrow({ where: { id: orderId } });
    const variance = roundMoney(fresh.wipBalance);
    const writeOff = data.writeOffVariance !== false;

    if (toCents(variance) !== 0) {
      if (!writeOff) {
        throw new BadRequestException(
          `لا يمكن الإغلاق ورصيد WIP = ${variance} دون ترحيل فروق — مرّر writeOffVariance: true`,
        );
      }
      try {
        await this.posting.postMfgVariance(orderId, { amount: variance });
      } catch (error) {
        await this.accountingQueue.enqueue(AccountingEvent.MFG_VARIANCE, orderId, {
          reason: (error as Error).message,
        });
        throw new BadRequestException('تعذر ترحيل فروق الإغلاق — أُضيف للطابور ولن يُغلق الأمر');
      }
    }

    return this.prisma.productionOrder.update({
      where: { id: orderId },
      data: {
        status: ProductionOrderStatus.CLOSED,
        closedAt: new Date(),
        wipBalance: 0,
      },
      include: this.orderInclude(),
    });
  }

  /** مطابقة WIP التشغيلي مقابل أستاذ 1320 */
  async wipReconciliation() {
    const open = await this.prisma.productionOrder.findMany({
      where: {
        status: {
          in: [
            ProductionOrderStatus.RELEASED,
            ProductionOrderStatus.IN_PROGRESS,
            ProductionOrderStatus.COMPLETED,
          ],
        },
      },
      select: {
        id: true,
        number: true,
        status: true,
        wipBalance: true,
        finishedProduct: { select: { sku: true, name: true } },
      },
    });
    const opsWip = roundMoney(open.reduce((s, o) => s + Number(o.wipBalance || 0), 0));
    const acc = await this.prisma.account.findUnique({ where: { code: '1320' } });
    let glWip = 0;
    if (acc) {
      const lines = await this.prisma.journalLine.findMany({
        where: { accountId: acc.id, entry: { status: { in: ['POSTED', 'REVERSED'] } } },
        select: { debit: true, credit: true },
      });
      glWip = roundMoney(
        lines.reduce((s, l) => s + Number(l.debit || 0) - Number(l.credit || 0), 0),
      );
    }
    return {
      opsWip,
      glWip,
      delta: roundMoney(opsWip - glWip),
      openOrders: open,
      matched: toCents(opsWip - glWip) === 0,
    };
  }
}
