import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AccountType, JournalEntryStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from './audit.service';
import { roundMoney } from './money';

export type BudgetLineInput = {
  fiscalYear: number;
  fiscalMonth?: number | null;
  accountId?: string | null;
  costCenterId?: string | null;
  amount: number;
  alertThresholdPct?: number | null;
  requireApprovalOverBudget?: boolean;
  notes?: string | null;
};

@Injectable()
export class BudgetService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  private assertYearMonth(year: number, month?: number | null) {
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw new BadRequestException('السنة غير صالحة');
    }
    if (month != null && (!Number.isInteger(month) || month < 1 || month > 12)) {
      throw new BadRequestException('الشهر غير صالح');
    }
  }

  async list(year: number, month?: number) {
    this.assertYearMonth(year, month);
    const where =
      month != null
        ? {
            fiscalYear: year,
            OR: [{ fiscalMonth: month }, { fiscalMonth: null }],
          }
        : { fiscalYear: year };

    return this.prisma.budgetLine.findMany({
      where,
      include: {
        account: { select: { id: true, code: true, name: true, type: true } },
        costCenter: { select: { id: true, code: true, name: true } },
      },
      orderBy: [{ fiscalMonth: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async create(data: BudgetLineInput, userId?: string) {
    this.assertYearMonth(data.fiscalYear, data.fiscalMonth);
    const amount = roundMoney(Number(data.amount || 0));
    if (!(amount > 0)) throw new BadRequestException('مبلغ الميزانية لازم أكبر من صفر');
    if (!data.accountId && !data.costCenterId) {
      throw new BadRequestException('اختار حساب أو مركز تكلفة على الأقل');
    }
    if (data.accountId) {
      const acc = await this.prisma.account.findUnique({ where: { id: data.accountId } });
      if (!acc?.isPostable) throw new BadRequestException('الحساب غير صالح');
    }
    if (data.costCenterId) {
      const cc = await this.prisma.costCenter.findUnique({ where: { id: data.costCenterId } });
      if (!cc) throw new BadRequestException('مركز التكلفة غير موجود');
    }

    const dup = await this.findDuplicate(data);
    if (dup) throw new BadRequestException('فيه بند ميزانية بنفس النطاق — عدّله بدل الإضافة');

    const row = await this.prisma.budgetLine.create({
      data: {
        fiscalYear: data.fiscalYear,
        fiscalMonth: data.fiscalMonth ?? null,
        accountId: data.accountId || null,
        costCenterId: data.costCenterId || null,
        amount,
        alertThresholdPct:
          data.alertThresholdPct == null ? 90 : roundMoney(Number(data.alertThresholdPct)),
        requireApprovalOverBudget: Boolean(data.requireApprovalOverBudget),
        notes: data.notes?.trim() || null,
      },
      include: {
        account: { select: { id: true, code: true, name: true } },
        costCenter: { select: { id: true, code: true, name: true } },
      },
    });
    await this.audit.log('BUDGET_LINE_CREATE', 'BudgetLine', row.id, userId, null, row);
    return row;
  }

  async update(id: string, data: Partial<BudgetLineInput>, userId?: string) {
    const existing = await this.prisma.budgetLine.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('بند الميزانية غير موجود');

    const next: BudgetLineInput = {
      fiscalYear: data.fiscalYear ?? existing.fiscalYear,
      fiscalMonth: data.fiscalMonth !== undefined ? data.fiscalMonth : existing.fiscalMonth,
      accountId: data.accountId !== undefined ? data.accountId : existing.accountId,
      costCenterId: data.costCenterId !== undefined ? data.costCenterId : existing.costCenterId,
      amount: data.amount ?? existing.amount,
      alertThresholdPct:
        data.alertThresholdPct !== undefined ? data.alertThresholdPct : existing.alertThresholdPct,
      requireApprovalOverBudget:
        data.requireApprovalOverBudget !== undefined
          ? data.requireApprovalOverBudget
          : existing.requireApprovalOverBudget,
      notes: data.notes !== undefined ? data.notes : existing.notes,
    };
    this.assertYearMonth(next.fiscalYear, next.fiscalMonth);
    const amount = roundMoney(Number(next.amount || 0));
    if (!(amount > 0)) throw new BadRequestException('مبلغ الميزانية لازم أكبر من صفر');

    const dup = await this.findDuplicate(next, id);
    if (dup) throw new BadRequestException('تعارض مع بند ميزانية آخر بنفس النطاق');

    const row = await this.prisma.budgetLine.update({
      where: { id },
      data: {
        fiscalYear: next.fiscalYear,
        fiscalMonth: next.fiscalMonth ?? null,
        accountId: next.accountId || null,
        costCenterId: next.costCenterId || null,
        amount,
        alertThresholdPct:
          next.alertThresholdPct == null ? 90 : roundMoney(Number(next.alertThresholdPct)),
        requireApprovalOverBudget: Boolean(next.requireApprovalOverBudget),
        notes: next.notes?.trim() || null,
      },
      include: {
        account: { select: { id: true, code: true, name: true } },
        costCenter: { select: { id: true, code: true, name: true } },
      },
    });
    await this.audit.log('BUDGET_LINE_UPDATE', 'BudgetLine', id, userId, existing, row);
    return row;
  }

  async remove(id: string, userId?: string) {
    const existing = await this.prisma.budgetLine.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('بند الميزانية غير موجود');
    await this.prisma.budgetLine.delete({ where: { id } });
    await this.audit.log('BUDGET_LINE_DELETE', 'BudgetLine', id, userId, existing, null);
    return { ok: true };
  }

  private async findDuplicate(data: BudgetLineInput, excludeId?: string) {
    const rows = await this.prisma.budgetLine.findMany({
      where: {
        fiscalYear: data.fiscalYear,
        fiscalMonth: data.fiscalMonth ?? null,
        accountId: data.accountId || null,
        costCenterId: data.costCenterId || null,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      take: 1,
    });
    return rows[0] || null;
  }

  /**
   * مقارنة الميزانية بالفعلي (مصروفات من القيود المرحلة)
   */
  async varianceReport(year: number, month?: number) {
    this.assertYearMonth(year, month);
    const lines = await this.list(year, month);

    const from =
      month != null
        ? new Date(year, month - 1, 1)
        : new Date(year, 0, 1);
    const to =
      month != null
        ? new Date(year, month, 0, 23, 59, 59, 999)
        : new Date(year, 11, 31, 23, 59, 59, 999);

    const journalLines = await this.prisma.journalLine.findMany({
      where: {
        account: { type: AccountType.EXPENSE, isPostable: true },
        entry: {
          status: JournalEntryStatus.POSTED,
          entryDate: { gte: from, lte: to },
        },
      },
      select: {
        debit: true,
        credit: true,
        accountId: true,
        costCenterId: true,
        account: { select: { code: true, name: true } },
      },
    });

    const rows = lines.map((b) => {
      let actual = 0;
      for (const jl of journalLines) {
        if (b.accountId && jl.accountId !== b.accountId) continue;
        if (b.costCenterId && jl.costCenterId !== b.costCenterId) continue;
        // بند بحساب فقط: كل مراكز التكلفة على الحساب
        // بند بمركز فقط: كل المصروفات على المركز
        if (!b.accountId && !b.costCenterId) continue;
        actual = roundMoney(actual + Number(jl.debit) - Number(jl.credit));
      }
      const budget = roundMoney(Number(b.amount));
      const variance = roundMoney(actual - budget);
      const pctUsed = Math.abs(budget) < 0.005 ? null : roundMoney((actual / budget) * 100);
      const threshold = b.alertThresholdPct == null ? 90 : Number(b.alertThresholdPct);
      const overBudget = actual > budget + 0.005;
      const nearLimit = !overBudget && pctUsed != null && pctUsed >= threshold;
      return {
        id: b.id,
        fiscalYear: b.fiscalYear,
        fiscalMonth: b.fiscalMonth,
        label: [b.account?.name, b.costCenter?.name].filter(Boolean).join(' · ') || 'بند',
        account: b.account,
        costCenter: b.costCenter,
        budget,
        actual,
        variance,
        pctUsed,
        alertThresholdPct: threshold,
        requireApprovalOverBudget: b.requireApprovalOverBudget,
        overBudget,
        nearLimit,
        needsAttention: overBudget || nearLimit,
        notes: b.notes,
      };
    });

    const over = rows.filter((r) => r.overBudget);
    const near = rows.filter((r) => r.nearLimit);
    const approvalRequired = over.filter((r) => r.requireApprovalOverBudget);

    return {
      title: 'الميزانية التقديرية vs الفعلي',
      year,
      month: month ?? null,
      from: from.toISOString().slice(0, 10),
      to: to.toISOString().slice(0, 10),
      rows: rows.sort((a, b) => Math.abs(b.variance) - Math.abs(a.variance)),
      totals: {
        budget: roundMoney(rows.reduce((s, r) => s + r.budget, 0)),
        actual: roundMoney(rows.reduce((s, r) => s + r.actual, 0)),
        variance: roundMoney(rows.reduce((s, r) => s + r.variance, 0)),
        overCount: over.length,
        nearCount: near.length,
        approvalRequiredCount: approvalRequired.length,
      },
      tip: 'الميزانية تخطيط للمستهدف — مش تقرير عما حدث فقط. سجّل الحد، وراجع الانحراف آخر الشهر.',
    };
  }
}
