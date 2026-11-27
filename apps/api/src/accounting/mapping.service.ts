import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  AccountNormalBalance,
  AccountResolutionMode,
  AccountSubledger,
  AccountType,
  AccountingEvent,
  AccountingRole,
  MappingAmountSource,
  MappingSide,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { normalBalanceForType } from './party';
import { AuditService } from './audit.service';

export type MappingLineInput = {
  role: AccountingRole;
  side: MappingSide;
  resolutionMode?: AccountResolutionMode;
  amountSource: MappingAmountSource;
  amountParam?: number | null;
  accountId?: string | null;
  isRequired?: boolean;
  lineOrder?: number;
  notes?: string | null;
};

type SeedAccount = {
  code: string;
  name: string;
  type: AccountType;
  subledger?: AccountSubledger;
  isPostable?: boolean;
  parentCode?: string;
};

/** رؤوس تجميعية + أوراق الربط الحالية (أكواد الأوراق ثابتة حتى لا تنكسر الـ mappings) */
export const SEED_ACCOUNTS: SeedAccount[] = [
  { code: '1000', name: 'الأصول', type: AccountType.ASSET, isPostable: false },
  { code: '2000', name: 'الالتزامات', type: AccountType.LIABILITY, isPostable: false },
  { code: '3000', name: 'حقوق الملكية', type: AccountType.EQUITY, isPostable: false },
  { code: '4000', name: 'الإيرادات', type: AccountType.REVENUE, isPostable: false },
  { code: '5000', name: 'المصروفات والتكاليف', type: AccountType.EXPENSE, isPostable: false },

  { code: '1100', name: 'النقدية بالصندوق والبنك', type: AccountType.ASSET, parentCode: '1000' },
  { code: '1110', name: 'شيكات تحت التحصيل', type: AccountType.ASSET, parentCode: '1000' },
  { code: '1200', name: 'الذمم المدينة', type: AccountType.ASSET, subledger: AccountSubledger.AR, parentCode: '1000' },
  { code: '1300', name: 'المخزون', type: AccountType.ASSET, parentCode: '1000' },
  { code: '1320', name: 'إنتاج تحت التشغيل', type: AccountType.ASSET, parentCode: '1000' },
  { code: '1340', name: 'مخزون خردة قابلة للاسترداد', type: AccountType.ASSET, parentCode: '1000' },
  { code: '1400', name: 'ضريبة مشتريات مدينة', type: AccountType.ASSET, parentCode: '1000' },
  { code: '1410', name: 'مصروفات مقدمة', type: AccountType.ASSET, parentCode: '1000' },
  { code: '1250', name: 'مخصص ديون مشكوك في تحصيلها', type: AccountType.ASSET, parentCode: '1000' },
  { code: '1500', name: 'الأصول الثابتة', type: AccountType.ASSET, parentCode: '1000' },
  { code: '1510', name: 'مجمع إهلاك الأصول الثابتة', type: AccountType.ASSET, parentCode: '1000' },

  { code: '2100', name: 'الذمم الدائنة', type: AccountType.LIABILITY, subledger: AccountSubledger.AP, parentCode: '2000' },
  { code: '2110', name: 'شيكات صادرة', type: AccountType.LIABILITY, parentCode: '2000' },
  { code: '2200', name: 'ضريبة مبيعات دائنة', type: AccountType.LIABILITY, parentCode: '2000' },
  { code: '2300', name: 'رواتب مستحقة', type: AccountType.LIABILITY, parentCode: '2000' },
  { code: '2310', name: 'أعباء تصنيع مستحقة', type: AccountType.LIABILITY, parentCode: '2000' },
  { code: '2320', name: 'مصروفات مستحقة', type: AccountType.LIABILITY, parentCode: '2000' },
  { code: '2330', name: 'ضريبة دخل مستحقة', type: AccountType.LIABILITY, parentCode: '2000' },
  { code: '2400', name: 'مخصصات أخرى', type: AccountType.LIABILITY, parentCode: '2000' },

  { code: '3100', name: 'رأس المال / حقوق الملكية', type: AccountType.EQUITY, parentCode: '3000' },
  { code: '3200', name: 'أرباح مرحّلة', type: AccountType.EQUITY, parentCode: '3000' },

  { code: '4100', name: 'المبيعات', type: AccountType.REVENUE, parentCode: '4000' },
  { code: '4200', name: 'إيرادات أخرى / تسويات نقدية', type: AccountType.REVENUE, parentCode: '4000' },
  { code: '4300', name: 'إيراد بيع الخردة', type: AccountType.REVENUE, parentCode: '4000' },

  { code: '5100', name: 'تكلفة البضاعة المباعة', type: AccountType.EXPENSE, parentCode: '5000' },
  { code: '5200', name: 'المصروفات التشغيلية', type: AccountType.EXPENSE, parentCode: '5000', isPostable: false },
  { code: '5210', name: 'مصروف الرواتب', type: AccountType.EXPENSE, parentCode: '5200' },
  { code: '5220', name: 'مصروف العمولات', type: AccountType.EXPENSE, parentCode: '5200' },
  { code: '5230', name: 'أجور تصنيع مباشرة', type: AccountType.EXPENSE, parentCode: '5200' },
  { code: '5240', name: 'أعباء تصنيع غير مباشرة', type: AccountType.EXPENSE, parentCode: '5200' },
  { code: '5250', name: 'مصروفات تشغيلية أخرى', type: AccountType.EXPENSE, parentCode: '5200' },
  { code: '5260', name: 'مصروف الإيجار', type: AccountType.EXPENSE, parentCode: '5200' },
  { code: '5280', name: 'مصروف ديون مشكوك فيها', type: AccountType.EXPENSE, parentCode: '5200' },
  { code: '5300', name: 'مصروف الإهلاك', type: AccountType.EXPENSE, parentCode: '5000' },
  { code: '5310', name: 'فروق / عجز وتالف المخزون', type: AccountType.EXPENSE, parentCode: '5000' },
  { code: '5320', name: 'فاقد تصنيع غير طبيعي', type: AccountType.EXPENSE, parentCode: '5000' },
  { code: '5330', name: 'فروق تكلفة تصنيع', type: AccountType.EXPENSE, parentCode: '5000' },
  { code: '5400', name: 'فروق عملات أجنبية', type: AccountType.EXPENSE, parentCode: '5000' },
  { code: '5500', name: 'مصروف ضريبة الدخل', type: AccountType.EXPENSE, parentCode: '5000' },
];

type SeedMappingLine = {
  role: AccountingRole;
  side: MappingSide;
  amountSource: MappingAmountSource;
  accountCode?: string;
  resolutionMode?: AccountResolutionMode;
  isRequired?: boolean;
};

const SEED_MAPPINGS: { event: AccountingEvent; lines: SeedMappingLine[] }[] = [
  {
    event: AccountingEvent.SALE_CONFIRM,
    lines: [
      { role: AccountingRole.ACCOUNTS_RECEIVABLE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '1200' },
      { role: AccountingRole.SALES_REVENUE, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_NET, accountCode: '4100' },
      { role: AccountingRole.SALES_TAX_PAYABLE, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TAX, accountCode: '2200', isRequired: false },
      { role: AccountingRole.COGS, side: MappingSide.DEBIT, amountSource: MappingAmountSource.LINE_COGS_SUM, accountCode: '5100', isRequired: false },
      { role: AccountingRole.INVENTORY, side: MappingSide.CREDIT, amountSource: MappingAmountSource.LINE_COGS_SUM, accountCode: '1300', isRequired: false },
    ],
  },
  {
    event: AccountingEvent.SALE_RECEIPT,
    lines: [
      { role: AccountingRole.CASH, side: MappingSide.DEBIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '1100', resolutionMode: AccountResolutionMode.CASH_ACCOUNT },
      { role: AccountingRole.ACCOUNTS_RECEIVABLE, side: MappingSide.CREDIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '1200' },
    ],
  },
  {
    event: AccountingEvent.PURCHASE_CONFIRM,
    lines: [
      { role: AccountingRole.INVENTORY, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_NET, accountCode: '1300' },
      { role: AccountingRole.PURCHASE_TAX_RECEIVABLE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_TAX, accountCode: '1400', isRequired: false },
      { role: AccountingRole.ACCOUNTS_PAYABLE, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '2100' },
    ],
  },
  {
    event: AccountingEvent.PURCHASE_PAYMENT,
    lines: [
      { role: AccountingRole.ACCOUNTS_PAYABLE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '2100' },
      { role: AccountingRole.CASH, side: MappingSide.CREDIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '1100', resolutionMode: AccountResolutionMode.CASH_ACCOUNT },
    ],
  },
  {
    event: AccountingEvent.EXPENSE_CREATE,
    lines: [
      { role: AccountingRole.EXPENSE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '5250' },
      { role: AccountingRole.CASH, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '1100', resolutionMode: AccountResolutionMode.CASH_ACCOUNT },
    ],
  },
  {
    event: AccountingEvent.SALE_COGS_ADJUST,
    lines: [
      { role: AccountingRole.COGS, side: MappingSide.DEBIT, amountSource: MappingAmountSource.COGS_DELTA, accountCode: '5100' },
      { role: AccountingRole.INVENTORY, side: MappingSide.CREDIT, amountSource: MappingAmountSource.COGS_DELTA, accountCode: '1300' },
    ],
  },
  {
    event: AccountingEvent.SALE_RETURN,
    lines: [
      // عكس إيراد/ذمم عند وجود قيمة مرتجع
      { role: AccountingRole.SALES_REVENUE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_NET, accountCode: '4100', isRequired: false },
      { role: AccountingRole.SALES_TAX_PAYABLE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_TAX, accountCode: '2200', isRequired: false },
      { role: AccountingRole.ACCOUNTS_RECEIVABLE, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '1200', isRequired: false },
      // إعادة مخزون وعكس COGS
      { role: AccountingRole.INVENTORY, side: MappingSide.DEBIT, amountSource: MappingAmountSource.LINE_COGS_SUM, accountCode: '1300', isRequired: false },
      { role: AccountingRole.COGS, side: MappingSide.CREDIT, amountSource: MappingAmountSource.LINE_COGS_SUM, accountCode: '5100', isRequired: false },
    ],
  },
  {
    event: AccountingEvent.PURCHASE_RETURN,
    lines: [
      { role: AccountingRole.ACCOUNTS_PAYABLE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '2100' },
      { role: AccountingRole.INVENTORY, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_NET, accountCode: '1300' },
      { role: AccountingRole.PURCHASE_TAX_RECEIVABLE, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TAX, accountCode: '1400', isRequired: false },
    ],
  },
  {
    event: AccountingEvent.OPENING_BALANCE,
    lines: [
      { role: AccountingRole.OPENING_EQUITY, side: MappingSide.CREDIT, amountSource: MappingAmountSource.OPENING_ROW, accountCode: '3100', isRequired: false },
    ],
  },
  {
    event: AccountingEvent.MANUAL,
    lines: [
      { role: AccountingRole.OTHER, side: MappingSide.DEBIT, amountSource: MappingAmountSource.CONTEXT, isRequired: false },
    ],
  },
  {
    event: AccountingEvent.DEPRECIATION,
    lines: [
      { role: AccountingRole.DEPRECIATION_EXPENSE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.CONTEXT, accountCode: '5300' },
      { role: AccountingRole.ACCUMULATED_DEPRECIATION, side: MappingSide.CREDIT, amountSource: MappingAmountSource.CONTEXT, accountCode: '1510' },
    ],
  },
  {
    event: AccountingEvent.PAYROLL_POST,
    lines: [
      { role: AccountingRole.PAYROLL_EXPENSE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.SALARY_AMOUNT, accountCode: '5210', isRequired: false },
      { role: AccountingRole.COMMISSION_EXPENSE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.COMMISSION_AMOUNT, accountCode: '5220', isRequired: false },
      { role: AccountingRole.SALARIES_PAYABLE, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '2300' },
    ],
  },
  {
    event: AccountingEvent.PAYROLL_PAYMENT,
    lines: [
      { role: AccountingRole.SALARIES_PAYABLE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '2300' },
      { role: AccountingRole.CASH, side: MappingSide.CREDIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '1100', resolutionMode: AccountResolutionMode.CASH_ACCOUNT },
    ],
  },
  {
    event: AccountingEvent.CASH_TXN_IN,
    lines: [
      { role: AccountingRole.CASH, side: MappingSide.DEBIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '1100', resolutionMode: AccountResolutionMode.CASH_ACCOUNT },
      { role: AccountingRole.OTHER, side: MappingSide.CREDIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '4200' },
    ],
  },
  {
    event: AccountingEvent.CASH_TXN_OUT,
    lines: [
      { role: AccountingRole.OTHER, side: MappingSide.DEBIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '5250' },
      { role: AccountingRole.CASH, side: MappingSide.CREDIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '1100', resolutionMode: AccountResolutionMode.CASH_ACCOUNT },
    ],
  },
  {
    // التحويل: المدين = الخزنة المستلمة (cashAccountId) · الدائن = الخزنة المرسلة (counterCashAccountId)
    event: AccountingEvent.CASH_TRANSFER,
    lines: [
      { role: AccountingRole.CASH, side: MappingSide.DEBIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '1100', resolutionMode: AccountResolutionMode.CASH_ACCOUNT },
      { role: AccountingRole.BANK, side: MappingSide.CREDIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '1100', resolutionMode: AccountResolutionMode.CASH_ACCOUNT },
    ],
  },
  {
    event: AccountingEvent.CHECK_RECEIVE_IN,
    lines: [
      { role: AccountingRole.UNDEPOSITED_CHECKS, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '1110' },
      { role: AccountingRole.ACCOUNTS_RECEIVABLE, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '1200' },
    ],
  },
  {
    event: AccountingEvent.CHECK_ISSUE_OUT,
    lines: [
      { role: AccountingRole.ACCOUNTS_PAYABLE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '2100' },
      { role: AccountingRole.CHECKS_PAYABLE, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '2110' },
    ],
  },
  {
    event: AccountingEvent.CHECK_CLEAR_IN,
    lines: [
      { role: AccountingRole.CASH, side: MappingSide.DEBIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '1100', resolutionMode: AccountResolutionMode.CASH_ACCOUNT },
      { role: AccountingRole.UNDEPOSITED_CHECKS, side: MappingSide.CREDIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '1110' },
    ],
  },
  {
    event: AccountingEvent.CHECK_CLEAR_OUT,
    lines: [
      { role: AccountingRole.CHECKS_PAYABLE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '2110' },
      { role: AccountingRole.CASH, side: MappingSide.CREDIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '1100', resolutionMode: AccountResolutionMode.CASH_ACCOUNT },
    ],
  },
  {
    event: AccountingEvent.CHECK_BOUNCE_IN,
    lines: [
      { role: AccountingRole.ACCOUNTS_RECEIVABLE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '1200' },
      { role: AccountingRole.UNDEPOSITED_CHECKS, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '1110' },
    ],
  },
  {
    event: AccountingEvent.CHECK_BOUNCE_OUT,
    lines: [
      { role: AccountingRole.CHECKS_PAYABLE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '2110' },
      { role: AccountingRole.ACCOUNTS_PAYABLE, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '2100' },
    ],
  },
  {
    // قيمة موجبة = زيادة مخزون · سالبة = عجز/تالف (يُعكس الطرفان مثل COGS_DELTA)
    event: AccountingEvent.STOCK_ADJUSTMENT,
    lines: [
      { role: AccountingRole.INVENTORY, side: MappingSide.DEBIT, amountSource: MappingAmountSource.STOCK_VALUE, accountCode: '1300' },
      { role: AccountingRole.INVENTORY_ADJUSTMENT, side: MappingSide.CREDIT, amountSource: MappingAmountSource.STOCK_VALUE, accountCode: '5310' },
    ],
  },
  {
    // التحويل داخل نفس الكيان بحساب مخزون موحّد = بدون أثر؛ يُستخدم عند تعدد حسابات المخزون لاحقاً
    event: AccountingEvent.STOCK_TRANSFER,
    lines: [
      { role: AccountingRole.INVENTORY, side: MappingSide.DEBIT, amountSource: MappingAmountSource.STOCK_VALUE, accountCode: '1300', isRequired: false },
      { role: AccountingRole.STOCK_TRANSFER_CLEARING, side: MappingSide.CREDIT, amountSource: MappingAmountSource.STOCK_VALUE, accountCode: '1300', isRequired: false },
    ],
  },
  {
    // نقداً: tender · على المورد/فاتورة: DOCUMENT_TOTAL (أحد الطرفين فقط يُرحَّل)
    event: AccountingEvent.SCRAP_SALE,
    lines: [
      { role: AccountingRole.CASH, side: MappingSide.DEBIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '1100', resolutionMode: AccountResolutionMode.CASH_ACCOUNT, isRequired: false },
      { role: AccountingRole.ACCOUNTS_PAYABLE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '2100', isRequired: false },
      { role: AccountingRole.SCRAP_REVENUE, side: MappingSide.CREDIT, amountSource: MappingAmountSource.TENDER_AMOUNT, accountCode: '4300', isRequired: false },
      { role: AccountingRole.SCRAP_REVENUE, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '4300', isRequired: false },
    ],
  },
  {
    // صرف مواد خام للإنتاج: مدين WIP / دائن مخزون موحّد
    event: AccountingEvent.MFG_MATERIAL_ISSUE,
    lines: [
      { role: AccountingRole.WIP, side: MappingSide.DEBIT, amountSource: MappingAmountSource.STOCK_VALUE, accountCode: '1320' },
      { role: AccountingRole.INVENTORY, side: MappingSide.CREDIT, amountSource: MappingAmountSource.STOCK_VALUE, accountCode: '1300' },
    ],
  },
  {
    // الطرف الدائن يُحل عبر counterpartAccountId (ACCRUED→2300 · RECLASS→5230 · LINKED→حساب المستخدم)
    event: AccountingEvent.MFG_LABOR,
    lines: [
      { role: AccountingRole.WIP, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '1320' },
      { role: AccountingRole.OTHER, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '2300' },
    ],
  },
  {
    // الطرف الدائن: ACCRUED→2310 · RECLASS→5240 · LINKED→حساب المستخدم
    event: AccountingEvent.MFG_OVERHEAD,
    lines: [
      { role: AccountingRole.WIP, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '1320' },
      { role: AccountingRole.OTHER, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '2310' },
    ],
  },
  {
    // استلام منتج تام: مدين مخزون / دائن WIP
    event: AccountingEvent.MFG_FINISHED_GOODS,
    lines: [
      { role: AccountingRole.INVENTORY, side: MappingSide.DEBIT, amountSource: MappingAmountSource.STOCK_VALUE, accountCode: '1300' },
      { role: AccountingRole.WIP, side: MappingSide.CREDIT, amountSource: MappingAmountSource.STOCK_VALUE, accountCode: '1320' },
    ],
  },
  {
    // فاقد غير طبيعي: مصروف / دائن WIP
    event: AccountingEvent.MFG_WASTE_ABNORMAL,
    lines: [
      { role: AccountingRole.ABNORMAL_WASTE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '5320' },
      { role: AccountingRole.WIP, side: MappingSide.CREDIT, amountSource: MappingAmountSource.DOCUMENT_TOTAL, accountCode: '1320' },
    ],
  },
  {
    // خردة قابلة للاسترداد: مدين مخزون خردة / دائن WIP
    event: AccountingEvent.MFG_SCRAP_RECOVER,
    lines: [
      { role: AccountingRole.SCRAP_INVENTORY, side: MappingSide.DEBIT, amountSource: MappingAmountSource.STOCK_VALUE, accountCode: '1340' },
      { role: AccountingRole.WIP, side: MappingSide.CREDIT, amountSource: MappingAmountSource.STOCK_VALUE, accountCode: '1320' },
    ],
  },
  {
    // فروق إغلاق أمر الإنتاج (موجبة = مصروف فروق / سالبة تُعكس الأطراف)
    event: AccountingEvent.MFG_VARIANCE,
    lines: [
      { role: AccountingRole.MFG_VARIANCE, side: MappingSide.DEBIT, amountSource: MappingAmountSource.STOCK_VALUE, accountCode: '5330' },
      { role: AccountingRole.WIP, side: MappingSide.CREDIT, amountSource: MappingAmountSource.STOCK_VALUE, accountCode: '1320' },
    ],
  },
];

/** كود الحساب الافتراضي لأول ظهور للدور في الربط */
export function defaultAccountCodeForRole(role: AccountingRole): string | null {
  for (const mapping of SEED_MAPPINGS) {
    const hit = mapping.lines.find((l) => l.role === role && l.accountCode);
    if (hit?.accountCode) return hit.accountCode;
  }
  return null;
}

/** ينشئ حساب seed واحد عند الحاجة للترحيل بدون زراعة الدليل بالكامل */
export async function ensureSeedAccount(
  prisma: PrismaClient | Prisma.TransactionClient | PrismaService,
  code: string,
): Promise<{ id: string; code: string; isPostable: boolean }> {
  const existing = await prisma.account.findUnique({
    where: { code },
    select: { id: true, code: true, isPostable: true },
  });
  if (existing) return existing;
  const seed = SEED_ACCOUNTS.find((s) => s.code === code);
  if (!seed) {
    throw new BadRequestException(`لا يوجد تعريف لحساب ${code} في الدليل الافتراضي`);
  }
  let parentId: string | null = null;
  if (seed.parentCode) {
    const parent = await ensureSeedAccount(prisma, seed.parentCode);
    parentId = parent.id;
    if (parent.isPostable) {
      await prisma.account.update({ where: { id: parent.id }, data: { isPostable: false } });
    }
  }
  const index = SEED_ACCOUNTS.findIndex((s) => s.code === code);
  return prisma.account.create({
    data: {
      code: seed.code,
      name: seed.name,
      type: seed.type,
      parentId,
      normalBalance: seed.code === '1510' ? AccountNormalBalance.CREDIT : normalBalanceForType(seed.type),
      subledger: seed.subledger ?? AccountSubledger.NONE,
      isPostable: seed.isPostable ?? true,
      sortOrder: Math.max(0, index) * 10,
      notes: 'system-seed',
    },
    select: { id: true, code: true, isPostable: true },
  });
}

export async function seedDefaultChartAndMappings(
  prisma: PrismaClient | Prisma.TransactionClient | PrismaService,
) {
  const codeToId = new Map<string, string>();
  for (const [index, seed] of SEED_ACCOUNTS.entries()) {
    const row = await prisma.account.upsert({
      where: { code: seed.code },
      create: {
        code: seed.code,
        name: seed.name,
        type: seed.type,
        normalBalance: seed.code === '1510' ? AccountNormalBalance.CREDIT : normalBalanceForType(seed.type),
        subledger: seed.subledger ?? AccountSubledger.NONE,
        isPostable: seed.isPostable ?? true,
        sortOrder: index * 10,
        // يُخفى من دليل الحسابات في الواجهة — للترحيل الداخلي فقط
        notes: 'system-seed',
      },
      update: {
        name: seed.name,
        type: seed.type,
        subledger: seed.subledger ?? AccountSubledger.NONE,
        isPostable: seed.isPostable ?? true,
        isActive: true,
        sortOrder: index * 10,
        notes: 'system-seed',
      },
    });
    codeToId.set(seed.code, row.id);
  }

  // ربط الأبناء بالآباء بعد إنشاء كل الأكواد
  for (const seed of SEED_ACCOUNTS) {
    if (!seed.parentCode) continue;
    const id = codeToId.get(seed.code);
    const parentId = codeToId.get(seed.parentCode);
    if (!id || !parentId) continue;
    await prisma.account.update({ where: { id }, data: { parentId } });
  }

  for (const mapping of SEED_MAPPINGS) {
    const header = await prisma.accountMapping.upsert({
      where: { event: mapping.event },
      create: { event: mapping.event, isActive: true, notes: 'seed' },
      update: { isActive: true },
    });
    await prisma.accountMappingLine.deleteMany({ where: { mappingId: header.id } });
    for (const [order, line] of mapping.lines.entries()) {
      await prisma.accountMappingLine.create({
        data: {
          mappingId: header.id,
          role: line.role,
          side: line.side,
          amountSource: line.amountSource,
          resolutionMode: line.resolutionMode ?? AccountResolutionMode.FIXED,
          accountId: line.accountCode ? codeToId.get(line.accountCode) || null : null,
          isRequired: line.isRequired ?? true,
          lineOrder: order,
        },
      });
    }
  }

  return {
    accounts: await prisma.account.findMany({ orderBy: { code: 'asc' } }),
    mappings: await prisma.accountMapping.findMany({
      include: { lines: { orderBy: { lineOrder: 'asc' } } },
      orderBy: { event: 'asc' },
    }),
  };
}

@Injectable()
export class MappingService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  async getMapping(event: AccountingEvent) {
    const mapping = await this.prisma.accountMapping.findUnique({
      where: { event },
      include: {
        lines: {
          include: { account: true },
          orderBy: { lineOrder: 'asc' },
        },
      },
    });
    if (!mapping) throw new NotFoundException('الربط المحاسبي غير موجود لهذا الحدث');
    return mapping;
  }

  async list() {
    return this.prisma.accountMapping.findMany({
      include: { lines: { include: { account: true }, orderBy: { lineOrder: 'asc' } } },
      orderBy: { event: 'asc' },
    });
  }

  async upsertLines(event: AccountingEvent, lines: MappingLineInput[], userId?: string) {
    if (!Array.isArray(lines)) throw new BadRequestException('سطور الربط غير صالحة');
    const before = await this.prisma.accountMapping.findUnique({
      where: { event },
      include: { lines: true },
    });
    const mapping = await this.prisma.$transaction(async (tx) => {
      const header = await tx.accountMapping.upsert({
        where: { event },
        create: { event, isActive: true },
        update: {},
      });
      await tx.accountMappingLine.deleteMany({ where: { mappingId: header.id } });
      for (const [index, line] of lines.entries()) {
        if (!line.role || !line.side || !line.amountSource) {
          throw new BadRequestException('سطر الربط ناقص بيانات');
        }
        const mode = line.resolutionMode ?? AccountResolutionMode.FIXED;
        if (mode === AccountResolutionMode.FIXED && !line.accountId && (line.isRequired ?? true)) {
          throw new BadRequestException('الربط الثابت لازم يحدد حساب');
        }
        await tx.accountMappingLine.create({
          data: {
            mappingId: header.id,
            role: line.role,
            side: line.side,
            resolutionMode: mode,
            amountSource: line.amountSource,
            amountParam: line.amountParam ?? null,
            accountId: line.accountId || null,
            isRequired: line.isRequired ?? true,
            lineOrder: line.lineOrder ?? index,
            notes: line.notes?.trim() || null,
          },
        });
      }
      return tx.accountMapping.findUniqueOrThrow({
        where: { id: header.id },
        include: { lines: { include: { account: true }, orderBy: { lineOrder: 'asc' } } },
      });
    });
    await this.audit.log('MAPPING_UPSERT', 'AccountMapping', mapping.id, userId, before, mapping);
    return mapping;
  }

  async seed(_userId?: string) {
    // ملغي: زرع الدليل الكامل بيرجع حسابات فاضية مش مطلوبة.
    // الحسابات الداخلية بتتعمل واحد واحد عند الترحيل عبر ensureSeedAccount.
    throw new BadRequestException(
      'تهيئة الدليل ملغاة — الحسابات تظهر تلقائي مع الحركة أو من ربط الخزنة',
    );
  }
}
