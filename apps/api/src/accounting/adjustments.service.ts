import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { JournalService } from './journal.service';
import { roundMoney } from './money';

export type AdjustmentTemplateKey =
  | 'accrued_expense'
  | 'prepaid_payment'
  | 'prepaid_recognize'
  | 'doubtful_debt'
  | 'provision'
  | 'fx_loss'
  | 'inventory_note'
  | 'custom';

type TemplateDef = {
  key: AdjustmentTemplateKey;
  title: string;
  purpose: string;
  example: string;
  entryHint: string;
  debitCode?: string;
  creditCode?: string;
  needsCash?: boolean;
  needsMonths?: boolean;
  external?: 'stock';
};

const TEMPLATES: TemplateDef[] = [
  {
    key: 'accrued_expense',
    title: 'مصروف مستحق',
    purpose: 'مصروف يخص الفترة الحالية لكن هيتدفع بعدين (كهرباء، إيجار متأخر…).',
    example: 'كهرباء نوفمبر 15,000 تدفع في ديسمبر → مصروف في نوفمبر + مصروفات مستحقة.',
    entryHint: 'مدين: مصروف · دائن: مصروفات مستحقة',
    debitCode: '5250',
    creditCode: '2320',
  },
  {
    key: 'prepaid_payment',
    title: 'مصروف مقدم (دفع الآن)',
    purpose: 'دفعت مقدمًا عن فترة قادمة — المبلغ أصل (مصروفات مقدمة) مش مصروف كامل النهاردة.',
    example: 'إيجار سنة 120,000 نقدًا → مدين مصروفات مقدمة · دائن خزنة.',
    entryHint: 'مدين: مصروفات مقدمة · دائن: نقدية',
    debitCode: '1410',
    creditCode: '1100',
    needsCash: true,
  },
  {
    key: 'prepaid_recognize',
    title: 'اعتراف بجزء من المقدم',
    purpose: 'كل شهر نحوّل جزء من المصروف المقدم لمصروف الفترة.',
    example: 'من 120,000 إيجار مقدم → 10,000 مصروف إيجار هذا الشهر.',
    entryHint: 'مدين: مصروف الإيجار · دائن: مصروفات مقدمة',
    debitCode: '5260',
    creditCode: '1410',
    needsMonths: true,
  },
  {
    key: 'doubtful_debt',
    title: 'ديون مشكوك في تحصيلها',
    purpose: 'تقدير عملاء مش متوقع تحصيلهم بالكامل — مصروف + مخصص يقلل صافي الذمم.',
    example: 'مخصص 5,000 على عملاء متأخرين.',
    entryHint: 'مدين: مصروف ديون مشكوك · دائن: مخصص ديون',
    debitCode: '5280',
    creditCode: '1250',
  },
  {
    key: 'provision',
    title: 'مخصص / التزام تقديري',
    purpose: 'التزام محتمل أو تقدير (ضمان، قضايا، صيانة…) يخص الفترة الحالية.',
    example: 'مخصص ضمان 8,000.',
    entryHint: 'مدين: مصروف · دائن: مخصصات',
    debitCode: '5250',
    creditCode: '2400',
  },
  {
    key: 'fx_loss',
    title: 'فروق عملات أجنبية',
    purpose: 'خسائر/فروقات تقييم عملة على أرصدة أو تسويات بنكية.',
    example: 'خسارة فروق عملة 2,500.',
    entryHint: 'مدين: فروق عملات · دائن: نقدية أو ذمم',
    debitCode: '5400',
    creditCode: '1100',
    needsCash: true,
  },
  {
    key: 'inventory_note',
    title: 'تسوية / جرد مخزون',
    purpose: 'فروق الجرد والتالف تتعمل من شاشة المخزون عشان الرصيد والكميات تتظبط مع القيد.',
    example: 'عجز جرد → تسوية كمية في المخزون ثم قيد تلقائي.',
    entryHint: 'من المخزون ← تسوية / جرد',
    external: 'stock',
  },
  {
    key: 'custom',
    title: 'تسوية حرّة',
    purpose: 'أي تسوية أخرى بأساس الاستحقاق — اختار الحسابات بنفسك.',
    example: 'مدين حساب · دائن حساب بالمبلغ.',
    entryHint: 'مدين / دائن حسب اختيارك',
  },
];

const ADJUSTMENT_MARKER = '[قيد تسوية]';

@Injectable()
export class AdjustmentsService {
  constructor(
    private prisma: PrismaService,
    private journals: JournalService,
  ) {}

  templates() {
    return {
      title: 'التسويات المحاسبية',
      purpose:
        'تخلي كل إيراد ومصروف يظهر في الفترة اللي تخصه (أساس الاستحقاق) — مش بس حركة الفلوس.',
      marker: ADJUSTMENT_MARKER,
      items: TEMPLATES,
    };
  }

  async ensureAdjustmentAccounts() {
    // ملغي — مفيش إنشاء حسابات تلقائي للتسويات
    return { created: [] as string[] };
  }

  private async resolveAccountId(code: string) {
    const acc = await this.prisma.account.findUnique({ where: { code } });
    if (!acc || !acc.isPostable) {
      throw new BadRequestException(
        `الحساب ${code} غير موجود أو غير قابل للترحيل — أضفه يدويًا من دليل الحسابات`,
      );
    }
    return acc;
  }

  async list(from?: string, to?: string) {
    const gte = from ? new Date(from) : undefined;
    const lte = to
      ? (() => {
          const d = new Date(to);
          if (/^\d{4}-\d{2}-\d{2}$/.test(to)) d.setHours(23, 59, 59, 999);
          return d;
        })()
      : undefined;

    const items = await this.prisma.journalEntry.findMany({
      where: {
        description: { contains: ADJUSTMENT_MARKER },
        ...(gte || lte
          ? { entryDate: { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) } }
          : {}),
      },
      include: {
        lines: {
          include: { account: { select: { code: true, name: true } } },
          orderBy: { lineOrder: 'asc' },
        },
      },
      orderBy: [{ entryDate: 'desc' }, { number: 'desc' }],
      take: 100,
    });

    return {
      marker: ADJUSTMENT_MARKER,
      items: items.map((e) => ({
        id: e.id,
        number: e.number,
        entryDate: e.entryDate,
        description: e.description,
        status: e.status,
        lines: e.lines.map((l) => ({
          accountId: l.accountId,
          code: l.account.code,
          name: l.account.name,
          debit: Number(l.debit),
          credit: Number(l.credit),
        })),
      })),
    };
  }

  async create(input: {
    templateKey: AdjustmentTemplateKey;
    entryDate: string;
    amount: number;
    note?: string;
    debitAccountId?: string;
    creditAccountId?: string;
    cashAccountId?: string;
    months?: number;
    post?: boolean;
    userId?: string;
  }) {
    const tpl = TEMPLATES.find((t) => t.key === input.templateKey);
    if (!tpl) throw new BadRequestException('نوع التسوية غير معروف');
    if (tpl.external === 'stock') {
      throw new BadRequestException('تسوية المخزون من شاشة المخزون (جرد / تسوية كمية)');
    }

    const amount = roundMoney(Number(input.amount || 0));
    if (!(amount > 0)) throw new BadRequestException('المبلغ لازم يكون أكبر من صفر');

    let monthlyHint = '';
    if (tpl.needsMonths && input.months && input.months > 1) {
      const perMonth = roundMoney(amount / input.months);
      monthlyHint = ` · نصيب الشهر ≈ ${perMonth} من أصل ${amount} على ${input.months} شهر`;
    }

    await this.ensureAdjustmentAccounts();

    let debitId = input.debitAccountId;
    let creditId = input.creditAccountId;

    if (tpl.key === 'custom') {
      if (!debitId || !creditId) {
        throw new BadRequestException('التسوية الحرّة تحتاج حساب مدين وحساب دائن');
      }
    } else {
      if (!debitId && tpl.debitCode) debitId = (await this.resolveAccountId(tpl.debitCode)).id;
      if (tpl.needsCash && input.cashAccountId) {
        creditId = input.cashAccountId;
      } else if (!creditId && tpl.creditCode) {
        creditId = (await this.resolveAccountId(tpl.creditCode)).id;
      }
    }

    if (!debitId || !creditId) throw new BadRequestException('تعذر تحديد حسابات القيد');
    if (debitId === creditId) throw new BadRequestException('حساب المدين والدائن لازم يكونوا مختلفين');

    const debitAcc = await this.prisma.account.findUnique({ where: { id: debitId } });
    const creditAcc = await this.prisma.account.findUnique({ where: { id: creditId } });
    if (!debitAcc || !creditAcc) throw new BadRequestException('أحد الحسابات غير موجود');

    const note = (input.note || '').trim();
    const description = [
      ADJUSTMENT_MARKER,
      tpl.title,
      note || tpl.example.split('→')[0].trim(),
      monthlyHint,
    ]
      .filter(Boolean)
      .join(' — ')
      .replace(/\s+/g, ' ')
      .trim();

    const lines = [
      {
        accountId: debitId,
        debit: amount,
        credit: 0,
        description: debitAcc.name,
        lineOrder: 0,
      },
      {
        accountId: creditId,
        debit: 0,
        credit: amount,
        description: creditAcc.name,
        lineOrder: 1,
      },
    ];

    const draft = await this.journals.createDraft({
      entryDate: input.entryDate,
      description,
      lines,
      createdById: input.userId || null,
    });

    if (input.post) {
      const posted = await this.journals.post(draft.id, input.userId);
      return {
        template: tpl.key,
        entry: posted,
        posted: true,
        hint: tpl.purpose,
      };
    }

    return {
      template: tpl.key,
      entry: draft,
      posted: false,
      hint: tpl.purpose,
    };
  }
}
