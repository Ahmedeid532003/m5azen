import { BadRequestException, Injectable } from '@nestjs/common';
import { AccountType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SequenceService } from '../common/sequence.service';

@Injectable()
export class LedgerService {
  constructor(
    private prisma: PrismaService,
    private sequence: SequenceService,
  ) {}

  listAccounts() {
    return this.prisma.account.findMany({ orderBy: { code: 'asc' } });
  }

  createAccount(data: { code: string; name: string; type: AccountType }) {
    return this.prisma.account.create({ data });
  }

  async seedDefaults() {
    throw new BadRequestException(
      'تهيئة دليل الحسابات ملغاة نهائيًا — أضف الحسابات يدويًا من الدليل',
    );
  }

  listEntries() {
    return this.prisma.journalEntry.findMany({
      include: { lines: { include: { account: true } } },
      orderBy: { entryDate: 'desc' },
    });
  }

  async createEntry(data: {
    entryDate?: string;
    description: string;
    lines: { accountId: string; debit?: number; credit?: number; note?: string }[];
  }) {
    if (!data.lines || data.lines.length < 2) throw new BadRequestException('القيد لازم يكون فيه طرفين على الأقل');
    const lines = data.lines.map((l) => ({
      accountId: l.accountId,
      debit: l.debit || 0,
      credit: l.credit || 0,
      description: l.note,
    }));
    const debit = lines.reduce((s, l) => s + l.debit, 0);
    const credit = lines.reduce((s, l) => s + l.credit, 0);
    if (Math.abs(debit - credit) > 0.009) throw new BadRequestException('القيد مش متوازن. المدين لازم يساوي الدائن');
    if (debit <= 0) throw new BadRequestException('مبلغ القيد لازم يكون أكبر من صفر');
    const number = await this.sequence.next('journal', 'JV');
    const entryDate = data.entryDate ? new Date(data.entryDate) : new Date();
    return this.prisma.journalEntry.create({
      data: {
        number,
        description: data.description,
        entryDate,
        fiscalYear: entryDate.getFullYear(),
        fiscalMonth: entryDate.getMonth() + 1,
        lines: { create: lines },
      },
      include: { lines: { include: { account: true } } },
    });
  }
}
