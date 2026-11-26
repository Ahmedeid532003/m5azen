import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from './audit.service';
import { roundMoney } from './money';

export type CostCenterInput = {
  code: string;
  name: string;
  parentId?: string | null;
  budgetAmount?: number | null;
  isActive?: boolean;
};

type CostCenterRow = {
  id: string;
  code: string;
  name: string;
  parentId: string | null;
  budgetAmount: number | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
};

@Injectable()
export class CostCentersService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  async list(activeOnly = false) {
    return this.prisma.costCenter.findMany({
      where: activeOnly ? { isActive: true } : undefined,
      include: {
        parent: { select: { id: true, code: true, name: true } },
        _count: { select: { children: true, journalLines: true } },
      },
      orderBy: [{ code: 'asc' }],
    });
  }

  async tree(activeOnly = false) {
    const rows = await this.list(activeOnly);
    type Node = (typeof rows)[number] & { children: Node[] };
    const byId = new Map<string, Node>();
    for (const row of rows) {
      byId.set(row.id, { ...row, children: [] });
    }
    const roots: Node[] = [];
    for (const node of byId.values()) {
      if (node.parentId && byId.has(node.parentId)) {
        byId.get(node.parentId)!.children.push(node);
      } else {
        roots.push(node);
      }
    }
    const sortRec = (list: Node[]) => {
      list.sort((a, b) => a.code.localeCompare(b.code));
      for (const n of list) sortRec(n.children);
    };
    sortRec(roots);
    return {
      title: 'شجرة مراكز التكلفة',
      roots,
      flat: rows,
      count: rows.length,
    };
  }

  async findOne(id: string) {
    const row = await this.prisma.costCenter.findUnique({
      where: { id },
      include: {
        parent: { select: { id: true, code: true, name: true } },
        children: { select: { id: true, code: true, name: true, isActive: true }, orderBy: { code: 'asc' } },
      },
    });
    if (!row) throw new NotFoundException('مركز التكلفة غير موجود');
    return row;
  }

  private async assertParentOk(parentId: string | null | undefined, selfId?: string) {
    if (!parentId) return null;
    if (selfId && parentId === selfId) {
      throw new BadRequestException('مركز التكلفة مش ينفع يكون أب لنفسه');
    }
    const parent = await this.prisma.costCenter.findUnique({ where: { id: parentId } });
    if (!parent) throw new BadRequestException('المركز الرئيسي غير موجود');

    if (selfId) {
      // منع الدورات: الأب الجديد مش من نسل self
      let cursor: string | null = parentId;
      const seen = new Set<string>();
      while (cursor) {
        if (cursor === selfId) {
          throw new BadRequestException('اختيار الأب يعمل حلقة في الشجرة');
        }
        if (seen.has(cursor)) break;
        seen.add(cursor);
        const row: { parentId: string | null } | null = await this.prisma.costCenter.findUnique({
          where: { id: cursor },
          select: { parentId: true },
        });
        cursor = row?.parentId || null;
      }
    }
    return parent;
  }

  async create(data: CostCenterInput, userId?: string) {
    const code = data.code?.trim();
    const name = data.name?.trim();
    if (!code) throw new BadRequestException('أدخل كود مركز التكلفة');
    if (!name) throw new BadRequestException('أدخل اسم مركز التكلفة');
    const existing = await this.prisma.costCenter.findUnique({ where: { code } });
    if (existing) throw new BadRequestException('كود مركز التكلفة مستخدم قبل كده');

    const parentId = data.parentId?.trim() || null;
    await this.assertParentOk(parentId);

    let budgetAmount: number | null = null;
    if (data.budgetAmount != null && data.budgetAmount !== ('' as unknown as number)) {
      budgetAmount = roundMoney(Number(data.budgetAmount));
      if (budgetAmount < 0) throw new BadRequestException('الميزانية مش تنفع تكون سالبة');
    }

    const row = await this.prisma.costCenter.create({
      data: {
        code,
        name,
        parentId,
        budgetAmount,
        isActive: data.isActive ?? true,
      },
      include: { parent: { select: { id: true, code: true, name: true } } },
    });
    await this.audit.log('COST_CENTER_CREATE', 'CostCenter', row.id, userId, null, row);
    return row;
  }

  async update(id: string, data: Partial<CostCenterInput>, userId?: string) {
    const existing = await this.findOne(id);
    if (data.code && data.code.trim() !== existing.code) {
      const clash = await this.prisma.costCenter.findUnique({ where: { code: data.code.trim() } });
      if (clash) throw new BadRequestException('كود مركز التكلفة مستخدم قبل كده');
    }

    let parentId: string | null | undefined = undefined;
    if (data.parentId !== undefined) {
      parentId = data.parentId?.trim() || null;
      await this.assertParentOk(parentId, id);
    }

    let budgetAmount: number | null | undefined = undefined;
    if (data.budgetAmount !== undefined) {
      if (data.budgetAmount == null || (data.budgetAmount as unknown) === '') {
        budgetAmount = null;
      } else {
        budgetAmount = roundMoney(Number(data.budgetAmount));
        if (budgetAmount < 0) throw new BadRequestException('الميزانية مش تنفع تكون سالبة');
      }
    }

    const row = await this.prisma.costCenter.update({
      where: { id },
      data: {
        code: data.code?.trim(),
        name: data.name?.trim(),
        parentId,
        budgetAmount,
        isActive: data.isActive,
      },
      include: { parent: { select: { id: true, code: true, name: true } } },
    });
    await this.audit.log('COST_CENTER_UPDATE', 'CostCenter', id, userId, existing as CostCenterRow, row);
    return row;
  }

  /** مراكز افتراضية لمصنع متعدد الأقسام */
  async seedDefaults(userId?: string) {
    const seeds: { code: string; name: string; parentCode?: string; budgetAmount?: number }[] = [
      { code: 'MFG', name: 'التصنيع', budgetAmount: 200000 },
      { code: 'MFG-PROD', name: 'مصنع الإنتاج', parentCode: 'MFG', budgetAmount: 100000 },
      { code: 'MFG-PACK', name: 'مصنع التعبئة', parentCode: 'MFG', budgetAmount: 40000 },
      { code: 'MFG-MAINT', name: 'الصيانة', parentCode: 'MFG', budgetAmount: 25000 },
      { code: 'WH', name: 'المخازن', budgetAmount: 30000 },
      { code: 'ADM', name: 'الإدارة', budgetAmount: 35000 },
    ];

    const created: string[] = [];
    const byCode = new Map<string, string>();
    const existing = await this.prisma.costCenter.findMany();
    for (const e of existing) byCode.set(e.code, e.id);

    for (const seed of seeds) {
      if (byCode.has(seed.code)) continue;
      const parentId = seed.parentCode ? byCode.get(seed.parentCode) || null : null;
      const row = await this.prisma.costCenter.create({
        data: {
          code: seed.code,
          name: seed.name,
          parentId,
          budgetAmount: seed.budgetAmount ?? null,
          isActive: true,
        },
      });
      byCode.set(row.code, row.id);
      created.push(row.code);
      await this.audit.log('COST_CENTER_CREATE', 'CostCenter', row.id, userId, null, row);
    }

    return { created, message: created.length ? `أُضيف ${created.length} مركز` : 'المراكز الافتراضية موجودة' };
  }
}
