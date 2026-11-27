import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AccountSubledger, JournalEntryStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { fromCents, roundMoney, toCents } from './money';

@Injectable()
export class SubledgerService {
  constructor(private prisma: PrismaService) {}

  private parseBound(input?: string, endOfDay = false) {
    if (!input) return undefined;
    const date = new Date(input);
    if (Number.isNaN(date.getTime())) throw new BadRequestException('تاريخ غير صالح');
    if (endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(input)) date.setHours(23, 59, 59, 999);
    return date;
  }

  private entryDateFilter(from?: string, to?: string): Prisma.DateTimeFilter | undefined {
    const gte = this.parseBound(from);
    const lte = this.parseBound(to, true);
    if (!gte && !lte) return undefined;
    return { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) };
  }

  /** رصيد حساب رقابة من القيود المرحلة فقط */
  private async controlBalance(
    accountIds: string[],
    nature: 'debit' | 'credit',
    asOf?: string,
  ) {
    if (!accountIds.length) return 0;
    const lte = this.parseBound(asOf, true);
    const lines = await this.prisma.journalLine.findMany({
      where: {
        accountId: { in: accountIds },
        entry: {
          status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] },
          ...(lte ? { entryDate: { lte } } : {}),
        },
      },
      select: { debit: true, credit: true },
    });
    const net = lines.reduce((s, l) => {
      const d = toCents(l.debit) - toCents(l.credit);
      return s + (nature === 'credit' ? -d : d);
    }, 0);
    return fromCents(net);
  }

  /**
   * أستاذ مساعد العملاء (AR)
   * الرصيد الموجب = العميل مدين للشركة
   */
  async customers(asOf?: string, q?: string) {
    const accounts = await this.prisma.account.findMany({
      where: { subledger: AccountSubledger.AR, isActive: true },
      select: { id: true, code: true, name: true },
      orderBy: { code: 'asc' },
    });
    const accountIds = accounts.map((a) => a.id);
    const controlBalance = await this.controlBalance(accountIds, 'debit', asOf);
    const lte = this.parseBound(asOf, true);

    const lines = accountIds.length
      ? await this.prisma.journalLine.findMany({
          where: {
            accountId: { in: accountIds },
            entry: {
              status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] },
              ...(lte ? { entryDate: { lte } } : {}),
            },
          },
          select: { debit: true, credit: true, customerId: true },
        })
      : [];

    let unassignedCents = 0;
    const byParty = new Map<string, number>();
    for (const line of lines) {
      const delta = toCents(line.debit) - toCents(line.credit);
      if (!line.customerId) {
        unassignedCents += delta;
        continue;
      }
      byParty.set(line.customerId, (byParty.get(line.customerId) || 0) + delta);
    }

    const partyIds = [...byParty.keys()];
    const customers = partyIds.length
      ? await this.prisma.customer.findMany({
          where: { id: { in: partyIds } },
          select: { id: true, code: true, name: true, balance: true, isActive: true },
        })
      : [];
    const byId = new Map(customers.map((c) => [c.id, c]));

    let rows = partyIds.map((id) => {
      const c = byId.get(id);
      const balance = fromCents(byParty.get(id) || 0);
      return {
        partyId: id,
        code: c?.code || '—',
        name: c?.name || 'عميل محذوف',
        isActive: c?.isActive ?? false,
        balance,
        operationalBalance: roundMoney(c?.balance || 0),
      };
    });

    if (q?.trim()) {
      const needle = q.trim().toLowerCase();
      rows = rows.filter(
        (r) => r.code.toLowerCase().includes(needle) || r.name.toLowerCase().includes(needle),
      );
    }

    rows.sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance) || a.code.localeCompare(b.code));

    const partiesTotal = roundMoney(rows.reduce((s, r) => s + r.balance, 0));
    const unassigned = fromCents(unassignedCents);
    const subledgerTotal = roundMoney(partiesTotal + unassigned);
    const delta = roundMoney(controlBalance - subledgerTotal);

    return {
      kind: 'customers' as const,
      asOf: asOf || null,
      controlAccounts: accounts,
      controlBalance,
      partiesTotal,
      unassigned,
      subledgerTotal,
      delta,
      matched: Math.abs(toCents(delta)) < 1,
      rows,
    };
  }

  /**
   * أستاذ مساعد الموردين (AP)
   * الرصيد الموجب = علينا للمورد
   */
  async suppliers(asOf?: string, q?: string) {
    const accounts = await this.prisma.account.findMany({
      where: { subledger: AccountSubledger.AP, isActive: true },
      select: { id: true, code: true, name: true },
      orderBy: { code: 'asc' },
    });
    const accountIds = accounts.map((a) => a.id);
    const controlBalance = await this.controlBalance(accountIds, 'credit', asOf);
    const lte = this.parseBound(asOf, true);

    const lines = accountIds.length
      ? await this.prisma.journalLine.findMany({
          where: {
            accountId: { in: accountIds },
            entry: {
              status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] },
              ...(lte ? { entryDate: { lte } } : {}),
            },
          },
          select: { debit: true, credit: true, supplierId: true },
        })
      : [];

    let unassignedCents = 0;
    const byParty = new Map<string, number>();
    for (const line of lines) {
      const delta = toCents(line.credit) - toCents(line.debit);
      if (!line.supplierId) {
        unassignedCents += delta;
        continue;
      }
      byParty.set(line.supplierId, (byParty.get(line.supplierId) || 0) + delta);
    }

    const partyIds = [...byParty.keys()];
    const suppliers = partyIds.length
      ? await this.prisma.supplier.findMany({
          where: { id: { in: partyIds } },
          select: { id: true, code: true, name: true, balance: true, isActive: true },
        })
      : [];
    const byId = new Map(suppliers.map((s) => [s.id, s]));

    let rows = partyIds.map((id) => {
      const s = byId.get(id);
      const balance = fromCents(byParty.get(id) || 0);
      return {
        partyId: id,
        code: s?.code || '—',
        name: s?.name || 'مورد محذوف',
        isActive: s?.isActive ?? false,
        balance,
        operationalBalance: roundMoney(s?.balance || 0),
      };
    });

    if (q?.trim()) {
      const needle = q.trim().toLowerCase();
      rows = rows.filter(
        (r) => r.code.toLowerCase().includes(needle) || r.name.toLowerCase().includes(needle),
      );
    }

    rows.sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance) || a.code.localeCompare(b.code));

    const partiesTotal = roundMoney(rows.reduce((s, r) => s + r.balance, 0));
    const unassigned = fromCents(unassignedCents);
    const subledgerTotal = roundMoney(partiesTotal + unassigned);
    const delta = roundMoney(controlBalance - subledgerTotal);

    return {
      kind: 'suppliers' as const,
      asOf: asOf || null,
      controlAccounts: accounts,
      controlBalance,
      partiesTotal,
      unassigned,
      subledgerTotal,
      delta,
      matched: Math.abs(toCents(delta)) < 1,
      rows,
    };
  }

  /** حركات طرف (عميل أو مورد) على حسابات الرقابة */
  async partyMovements(
    kind: 'customers' | 'suppliers',
    partyId: string,
    from?: string,
    to?: string,
  ) {
    if (!partyId) throw new BadRequestException('اختار الطرف');
    const subledger = kind === 'customers' ? AccountSubledger.AR : AccountSubledger.AP;
    const entryDate = this.entryDateFilter(from, to);

    if (kind === 'customers') {
      const party = await this.prisma.customer.findUnique({
        where: { id: partyId },
        select: { id: true, code: true, name: true },
      });
      if (!party) throw new NotFoundException('العميل غير موجود');
    } else {
      const party = await this.prisma.supplier.findUnique({
        where: { id: partyId },
        select: { id: true, code: true, name: true },
      });
      if (!party) throw new NotFoundException('المورد غير موجود');
    }

    const lines = await this.prisma.journalLine.findMany({
      where: {
        ...(kind === 'customers' ? { customerId: partyId } : { supplierId: partyId }),
        account: { subledger },
        entry: {
          status: { in: [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] },
          ...(entryDate ? { entryDate } : {}),
        },
      },
      include: {
        account: { select: { code: true, name: true } },
        entry: {
          select: {
            id: true,
            number: true,
            entryDate: true,
            description: true,
            sourceType: true,
            sourceId: true,
          },
        },
      },
      orderBy: [{ entry: { entryDate: 'asc' } }, { entry: { number: 'asc' } }, { lineOrder: 'asc' }],
    });

    let running = 0;
    const rows = lines.map((line) => {
      const debit = line.debit;
      const credit = line.credit;
      if (kind === 'customers') running += toCents(debit) - toCents(credit);
      else running += toCents(credit) - toCents(debit);
      return {
        entryId: line.entry.id,
        number: line.entry.number,
        entryDate: line.entry.entryDate,
        description: line.description || line.entry.description,
        accountCode: line.account.code,
        accountName: line.account.name,
        sourceType: line.entry.sourceType,
        sourceId: line.entry.sourceId,
        debit,
        credit,
        balance: fromCents(running),
      };
    });

    const party =
      kind === 'customers'
        ? await this.prisma.customer.findUniqueOrThrow({
            where: { id: partyId },
            select: { id: true, code: true, name: true },
          })
        : await this.prisma.supplier.findUniqueOrThrow({
            where: { id: partyId },
            select: { id: true, code: true, name: true },
          });

    return {
      kind,
      party,
      from: from || null,
      to: to || null,
      closingBalance: fromCents(running),
      rows,
    };
  }

  /**
   * أستاذ مساعد الأصول الثابتة
   * يطابق مجموع صافي القيمة الدفترية مع (أصل GL − مجمع إهلاك) إن وُجدت حسابات مربوطة
   */
  async fixedAssets(q?: string) {
    const assets = await this.prisma.fixedAsset.findMany({
      where: { isActive: true },
      include: {
        glAccount: { select: { id: true, code: true, name: true } },
        accumDepAccount: { select: { id: true, code: true, name: true } },
      },
      orderBy: [{ acquiredAt: 'asc' }, { name: 'asc' }],
    });

    let rows = assets.map((a) => {
      const cost = roundMoney(a.value);
      const accum = roundMoney(a.accumulatedDepreciation || 0);
      const netBook = roundMoney(cost - accum);
      return {
        assetId: a.id,
        name: a.name,
        category: a.category || '—',
        acquiredAt: a.acquiredAt,
        cost,
        accumulatedDepreciation: accum,
        netBookValue: netBook,
        glAccount: a.glAccount,
        accumDepAccount: a.accumDepAccount,
      };
    });

    if (q?.trim()) {
      const needle = q.trim().toLowerCase();
      rows = rows.filter(
        (r) =>
          r.name.toLowerCase().includes(needle)
          || r.category.toLowerCase().includes(needle),
      );
    }

    const subledgerCost = roundMoney(rows.reduce((s, r) => s + r.cost, 0));
    const subledgerAccum = roundMoney(rows.reduce((s, r) => s + r.accumulatedDepreciation, 0));
    const subledgerNet = roundMoney(rows.reduce((s, r) => s + r.netBookValue, 0));

    const glIds = [...new Set(rows.map((r) => r.glAccount?.id).filter(Boolean))] as string[];
    const accumIds = [...new Set(rows.map((r) => r.accumDepAccount?.id).filter(Boolean))] as string[];

    // fallback على أكواد الـ seed لو مفيش ربط على الأصل
    const fallbackGl = await this.prisma.account.findUnique({ where: { code: '1500' } });
    const fallbackAccum = await this.prisma.account.findUnique({ where: { code: '1510' } });
    if (!glIds.length && fallbackGl) glIds.push(fallbackGl.id);
    if (!accumIds.length && fallbackAccum) accumIds.push(fallbackAccum.id);

    const controlGross = await this.controlBalance(glIds, 'debit');
    // مجمع الإهلاك رصيده دائن عادة على حساب أصل بـ normalBalance CREDIT أو ASSET credit nature (1510)
    const controlAccum = await this.controlBalance(accumIds, 'credit');
    const controlNet = roundMoney(controlGross - controlAccum);
    const delta = roundMoney(controlNet - subledgerNet);

    return {
      kind: 'fixed-assets' as const,
      controlGross,
      controlAccum,
      controlNet,
      subledgerCost,
      subledgerAccum,
      subledgerNet,
      delta,
      matched: Math.abs(toCents(delta)) < 1,
      controlAccounts: {
        gross: glIds.length
          ? await this.prisma.account.findMany({
              where: { id: { in: glIds } },
              select: { id: true, code: true, name: true },
            })
          : [],
        accum: accumIds.length
          ? await this.prisma.account.findMany({
              where: { id: { in: accumIds } },
              select: { id: true, code: true, name: true },
            })
          : [],
      },
      rows,
    };
  }
}
