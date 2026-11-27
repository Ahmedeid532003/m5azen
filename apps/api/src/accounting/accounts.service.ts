import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AccountSubledger, AccountType, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { normalBalanceForType } from './party';
import { AuditService } from './audit.service';

export type AccountInput = {
  code?: string;
  name: string;
  type: AccountType;
  parentId?: string | null;
  isPostable?: boolean;
  isActive?: boolean;
  cashAccountId?: string | null;
  subledger?: AccountSubledger;
  sortOrder?: number;
  costCenterId?: string | null;
  notes?: string | null;
};

export type AccountImportRow = {
  code?: string;
  name?: string;
  type?: string;
  parentCode?: string;
  isPostable?: string | boolean | number;
  costCenterCode?: string;
};

const ACCOUNT_TYPES = new Set(Object.values(AccountType));

async function loadExcel() {
  return import('exceljs');
}

function cellText(value: unknown): string {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'object') {
    const record = value as { text?: string; result?: unknown; richText?: { text: string }[] };
    if (Array.isArray(record.richText)) return record.richText.map((part) => part.text).join('').trim();
    if (record.result != null) return cellText(record.result);
    if (record.text) return String(record.text).trim();
  }
  return String(value).trim();
}

function normHeader(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\s_\-./]+/g, '');
}

const IMPORT_FIELDS = ['code', 'name', 'type', 'parentCode', 'isPostable', 'costCenterCode'] as const;
type ImportField = (typeof IMPORT_FIELDS)[number];

const IMPORT_ALIASES: Record<ImportField, string[]> = {
  code: ['code', 'كود', 'الكود', 'كودالحساب'],
  name: ['name', 'اسم', 'الاسم', 'اسمالحساب'],
  type: ['type', 'نوع', 'النوع', 'نوعالحساب'],
  parentCode: ['parentcode', 'parent', 'الاب', 'كودالاب', 'حساباب'],
  isPostable: ['ispostable', 'postable', 'قابلللترحيل', 'ترحيل'],
  costCenterCode: ['costcentercode', 'costcenter', 'مركزالتكلفه', 'كودمركزالتكلفه'],
};

function fieldForHeader(header: string): ImportField | null {
  const key = normHeader(header);
  if (!key) return null;
  return IMPORT_FIELDS.find((field) => IMPORT_ALIASES[field].some((alias) => normHeader(alias) === key)) || null;
}

function parseBool(value: unknown, fallback = true): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'yes', 'y', 'نعم', 'صح', 'قابل', 'فرعي'].includes(raw)) return true;
  if (['0', 'false', 'no', 'n', 'لا', 'رئيسي', 'تجميعي'].includes(raw)) return false;
  return fallback;
}

function parseAccountType(raw: string): AccountType | null {
  const key = raw.trim().toUpperCase();
  if (ACCOUNT_TYPES.has(key as AccountType)) return key as AccountType;
  const ar: Record<string, AccountType> = {
    اصول: AccountType.ASSET,
    الاصول: AccountType.ASSET,
    اصل: AccountType.ASSET,
    التزامات: AccountType.LIABILITY,
    الالتزامات: AccountType.LIABILITY,
    خصوم: AccountType.LIABILITY,
    حقوقملكيه: AccountType.EQUITY,
    ملكيه: AccountType.EQUITY,
    ايرادات: AccountType.REVENUE,
    الايرادات: AccountType.REVENUE,
    مصروفات: AccountType.EXPENSE,
    المصروفات: AccountType.EXPENSE,
  };
  return ar[normHeader(raw)] || null;
}

@Injectable()
export class AccountsService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  private async assertParent(type: AccountType, parentId?: string | null, selfId?: string) {
    if (!parentId) return null;
    const parent = await this.prisma.account.findUnique({ where: { id: parentId } });
    if (!parent) throw new BadRequestException('الحساب الأب غير موجود');
    if (parent.type !== type) {
      throw new BadRequestException('نوع الحساب لازم يطابق نوع الحساب الأب');
    }
    if (selfId) {
      let cursor: string | null = parentId;
      const seen = new Set<string>([selfId]);
      while (cursor) {
        if (seen.has(cursor)) throw new BadRequestException('هيكل الحسابات فيه دورة — اختار أب تاني');
        seen.add(cursor);
        const row: { parentId: string | null } | null = await this.prisma.account.findUnique({
          where: { id: cursor },
          select: { parentId: true },
        });
        cursor = row?.parentId || null;
      }
    }
    return parent;
  }

  /** اقتراح الكود التالي تحت الأب: أكبر كود فرعي رقمي + 10، أو كود الأب + 01 */
  async suggestCode(parentId?: string | null) {
    if (!parentId) {
      const roots = await this.prisma.account.findMany({
        where: { parentId: null },
        select: { code: true },
      });
      const nums = roots.map((r) => Number(r.code)).filter((n) => Number.isFinite(n));
      const next = (nums.length ? Math.max(...nums) : 0) + 1000;
      return { code: String(next), parentId: null as string | null };
    }

    const parent = await this.prisma.account.findUnique({ where: { id: parentId } });
    if (!parent) throw new BadRequestException('الحساب الأب غير موجود');

    const children = await this.prisma.account.findMany({
      where: { parentId },
      select: { code: true },
    });
    const childNums = children
      .map((c) => Number(c.code))
      .filter((n) => Number.isFinite(n));

    if (childNums.length) {
      return { code: String(Math.max(...childNums) + 10), parentId };
    }

    const parentNum = Number(parent.code);
    if (Number.isFinite(parentNum)) {
      return { code: String(parentNum * 10 + 1), parentId };
    }
    return { code: `${parent.code}01`, parentId };
  }

  private async ensureParentIsHeader(parentId: string) {
    const parent = await this.prisma.account.findUnique({
      where: { id: parentId },
      include: { _count: { select: { journalLines: true, openingBalances: true } } },
    });
    if (!parent) throw new BadRequestException('الحساب الأب غير موجود');
    if (!parent.isPostable) return parent;

    if (parent._count.journalLines > 0 || parent._count.openingBalances > 0) {
      throw new BadRequestException(
        'الحساب الأب عليه قيود أو أرصدة — مش ينفع يتحول لتجميعي. أنشئ حساباً فرعياً جديداً أو انقل القيود أولاً',
      );
    }

    return this.prisma.account.update({
      where: { id: parentId },
      data: { isPostable: false },
    });
  }

  async create(data: AccountInput, userId?: string) {
    const name = data.name?.trim();
    if (!name) throw new BadRequestException('أدخل اسم الحساب');
    if (!data.type) throw new BadRequestException('اختار نوع الحساب');

    let code = data.code?.trim() || '';
    if (!code) {
      const suggested = await this.suggestCode(data.parentId || null);
      code = suggested.code;
    }

    await this.assertParent(data.type, data.parentId);
    if (data.parentId) await this.ensureParentIsHeader(data.parentId);

    const existing = await this.prisma.account.findUnique({ where: { code } });
    if (existing) throw new BadRequestException('كود الحساب مستخدم قبل كده');

    const row = await this.prisma.account.create({
      data: {
        code,
        name,
        type: data.type,
        parentId: data.parentId || null,
        isPostable: data.isPostable ?? true,
        isActive: data.isActive ?? true,
        cashAccountId: data.cashAccountId || null,
        normalBalance: normalBalanceForType(data.type),
        subledger: data.subledger ?? AccountSubledger.NONE,
        sortOrder: data.sortOrder ?? 0,
        costCenterId: data.costCenterId || null,
        notes: data.notes?.trim() || null,
      },
    });
    await this.audit.log('ACCOUNT_CREATE', 'Account', row.id, userId, null, row);
    return row;
  }

  async update(id: string, data: Partial<AccountInput>, userId?: string) {
    const existing = await this.prisma.account.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('الحساب غير موجود');
    const type = data.type ?? existing.type;
    const parentId = data.parentId === undefined ? existing.parentId : data.parentId;
    if (parentId === id) throw new BadRequestException('الحساب مش ينفع يكون أب لنفسه');
    await this.assertParent(type, parentId, id);

    if (parentId && parentId !== existing.parentId) {
      await this.ensureParentIsHeader(parentId);
    }

    if (data.code && data.code.trim() !== existing.code) {
      const clash = await this.prisma.account.findUnique({ where: { code: data.code.trim() } });
      if (clash) throw new BadRequestException('كود الحساب مستخدم قبل كده');
    }

    // منع جعل حساب عليه أبناء قابلاً للترحيل
    if (data.isPostable === true) {
      const childCount = await this.prisma.account.count({ where: { parentId: id } });
      if (childCount > 0) {
        throw new BadRequestException('الحساب عليه فروع — لازم يفضل تجميعي');
      }
    }

    const row = await this.prisma.account.update({
      where: { id },
      data: {
        code: data.code?.trim(),
        name: data.name?.trim(),
        type: data.type,
        parentId,
        isPostable: data.isPostable,
        isActive: data.isActive,
        cashAccountId: data.cashAccountId === undefined ? undefined : data.cashAccountId || null,
        normalBalance: data.type ? normalBalanceForType(data.type) : undefined,
        subledger: data.subledger,
        sortOrder: data.sortOrder,
        costCenterId: data.costCenterId === undefined ? undefined : data.costCenterId || null,
        notes: data.notes === undefined ? undefined : data.notes?.trim() || null,
      },
    });
    await this.audit.log('ACCOUNT_UPDATE', 'Account', id, userId, existing, row);
    return row;
  }

  async remove(id: string, userId?: string) {
    const existing = await this.prisma.account.findUnique({
      where: { id },
      include: { _count: { select: { children: true, journalLines: true, mappingLines: true, openingBalances: true } } },
    });
    if (!existing) throw new NotFoundException('الحساب غير موجود');
    if (existing._count.children > 0) throw new BadRequestException('الحساب عليه حسابات فرعية');
    if (existing._count.journalLines > 0) throw new BadRequestException('الحساب مستخدم في قيود');
    if (existing._count.mappingLines > 0) throw new BadRequestException('الحساب مربوط بربط محاسبي');
    if (existing._count.openingBalances > 0) throw new BadRequestException('الحساب عليه أرصدة افتتاحية');
    await this.prisma.account.delete({ where: { id } });
    await this.audit.log('ACCOUNT_DELETE', 'Account', id, userId, existing, null);
    return { ok: true };
  }

  async findOne(id: string) {
    const row = await this.prisma.account.findUnique({
      where: { id },
      include: { parent: true, children: { orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }] } },
    });
    if (!row) throw new NotFoundException('الحساب غير موجود');
    return row;
  }

  async list(filters: { type?: AccountType; activeOnly?: boolean; q?: string; includeSystem?: boolean } = {}) {
    const where: Prisma.AccountWhereInput = {};
    if (filters.type) where.type = filters.type;
    if (filters.activeOnly) where.isActive = true;

    const and: Prisma.AccountWhereInput[] = [];
    // دليل الحسابات: خزائن + حسابات عليها حركة + حسابات المستخدم — بدون بذور النظام الفارغة
    if (!filters.includeSystem) {
      and.push({
        OR: [
          { cashAccountId: { not: null } },
          { journalLines: { some: {} } },
          { NOT: { notes: 'system-seed' } },
        ],
      });
    }
    if (filters.q?.trim()) {
      const q = filters.q.trim();
      and.push({ OR: [{ code: { contains: q } }, { name: { contains: q } }] });
    }
    if (and.length) where.AND = and;

    const rows = await this.prisma.account.findMany({
      where,
      orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
      include: { costCenter: { select: { id: true, code: true, name: true } } },
    });

    if (!rows.length) return [];

    const sums = await this.prisma.journalLine.groupBy({
      by: ['accountId'],
      where: {
        accountId: { in: rows.map((r) => r.id) },
        entry: { status: { in: ['POSTED', 'REVERSED'] } },
      },
      _sum: { debit: true, credit: true },
    });
    const bal = new Map(
      sums.map((s) => [
        s.accountId,
        Math.round(((s._sum.debit || 0) - (s._sum.credit || 0)) * 100) / 100,
      ]),
    );
    return rows.map((r) => ({ ...r, balance: bal.get(r.id) ?? 0 }));
  }

  async tree(activeOnly = false) {
    const rows = await this.list({ activeOnly });
    type Node = (typeof rows)[number] & { children: Node[] };
    const map = new Map<string, Node>();
    for (const row of rows) map.set(row.id, { ...row, children: [] });
    const roots: Node[] = [];
    for (const node of map.values()) {
      if (node.parentId && map.has(node.parentId)) {
        map.get(node.parentId)!.children.push(node);
      } else {
        roots.push(node);
      }
    }
    return roots;
  }

  async exportWorkbook() {
    const ExcelJS = await loadExcel();
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('accounts');
    sheet.columns = [
      { header: 'code', key: 'code', width: 12 },
      { header: 'name', key: 'name', width: 36 },
      { header: 'type', key: 'type', width: 14 },
      { header: 'parentCode', key: 'parentCode', width: 12 },
      { header: 'isPostable', key: 'isPostable', width: 12 },
      { header: 'costCenterCode', key: 'costCenterCode', width: 16 },
    ];

    const rows = await this.prisma.account.findMany({
      orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
      include: {
        parent: { select: { code: true } },
        costCenter: { select: { code: true } },
      },
    });

    for (const row of rows) {
      sheet.addRow({
        code: row.code,
        name: row.name,
        type: row.type,
        parentCode: row.parent?.code || '',
        isPostable: row.isPostable ? 1 : 0,
        costCenterCode: row.costCenter?.code || '',
      });
    }

    if (!rows.length) {
      sheet.addRow({
        code: '5215',
        name: 'مثال — مصروف إيجار',
        type: 'EXPENSE',
        parentCode: '5200',
        isPostable: 1,
        costCenterCode: '',
      });
    }

    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    return { buffer, filename: 'chart-of-accounts.xlsx' };
  }

  private parseImportGrid(grid: string[][]): AccountImportRow[] {
    const cleaned = grid
      .map((row) => row.map((cell) => cell.trim()))
      .filter((row) => row.some(Boolean));
    if (!cleaned.length) return [];

    const headerMap = cleaned[0].map(fieldForHeader);
    const hasHeader = headerMap.includes('code') && headerMap.includes('name');
    const body = hasHeader ? cleaned.slice(1) : cleaned;

    return body.map((cells) => {
      const pick = (field: ImportField, position: number) => {
        if (hasHeader) {
          const idx = headerMap.indexOf(field);
          return idx >= 0 ? cells[idx] || '' : '';
        }
        return cells[position] || '';
      };
      return {
        code: pick('code', 0),
        name: pick('name', 1),
        type: pick('type', 2),
        parentCode: pick('parentCode', 3),
        isPostable: pick('isPostable', 4),
        costCenterCode: pick('costCenterCode', 5),
      };
    });
  }

  async importFile(buffer: Buffer, filename: string, userId?: string) {
    const ExcelJS = await loadExcel();
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
    const sheet = workbook.worksheets[0];
    if (!sheet) throw new BadRequestException('الملف فاضي');

    const grid: string[][] = [];
    sheet.eachRow((row) => {
      const values = Array.isArray(row.values) ? row.values.slice(1) : [];
      grid.push(values.map(cellText));
    });

    const rows = this.parseImportGrid(grid);
    if (!rows.length) throw new BadRequestException('لا توجد صفوف للاستيراد');
    return this.importRows(rows, userId);
  }

  async importRows(rows: AccountImportRow[], userId?: string) {
    const created: string[] = [];
    const updated: string[] = [];
    const errors: { row: number; message: string }[] = [];

    // معالجة الآباء أولاً ثم الأبناء (حسب وجود parentCode)
    const ordered = [...rows.entries()].sort(([, a], [, b]) => {
      const ap = a.parentCode?.trim() ? 1 : 0;
      const bp = b.parentCode?.trim() ? 1 : 0;
      return ap - bp;
    });

    for (const [index, raw] of ordered) {
      const rowNum = index + 2;
      try {
        const code = String(raw.code || '').trim();
        const name = String(raw.name || '').trim();
        if (!code || !name) throw new BadRequestException('الكود والاسم مطلوبان');

        const type = parseAccountType(String(raw.type || ''));
        if (!type) throw new BadRequestException('نوع الحساب غير صالح (ASSET/LIABILITY/EQUITY/REVENUE/EXPENSE)');

        let parentId: string | null = null;
        const parentCode = String(raw.parentCode || '').trim();
        if (parentCode) {
          const parent = await this.prisma.account.findUnique({ where: { code: parentCode } });
          if (!parent) throw new BadRequestException(`الحساب الأب ${parentCode} غير موجود`);
          parentId = parent.id;
        }

        let costCenterId: string | null = null;
        const costCenterCode = String(raw.costCenterCode || '').trim();
        if (costCenterCode) {
          const cc = await this.prisma.costCenter.findUnique({ where: { code: costCenterCode } });
          if (!cc) throw new BadRequestException(`مركز التكلفة ${costCenterCode} غير موجود`);
          costCenterId = cc.id;
        }

        const isPostable = parseBool(raw.isPostable, true);
        const existing = await this.prisma.account.findUnique({ where: { code } });

        if (existing) {
          await this.update(
            existing.id,
            { name, type, parentId, isPostable, costCenterId },
            userId,
          );
          updated.push(code);
        } else {
          await this.create(
            { code, name, type, parentId, isPostable, costCenterId },
            userId,
          );
          created.push(code);
        }
      } catch (e) {
        errors.push({
          row: rowNum,
          message: e instanceof Error ? e.message : 'خطأ غير معروف',
        });
      }
    }

    return {
      ok: errors.length === 0,
      created: created.length,
      updated: updated.length,
      errors,
    };
  }
}
