import { useEffect, useRef, useState } from 'react';
import {
  BookMarked, BookOpen, Calculator, CheckCircle2, ChevronDown, ChevronLeft, Coins, Download, Landmark,
  LineChart, Pencil, Plus, Power, Scale, ScrollText, Target, Trash2, Upload, Users, Wallet, X,
} from 'lucide-react';
import { api, formatDate, formatMoney, getApiBase } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../lib/feedback';
import {
  Badge, Button, Card, CardHeader, Empty, ErrorState, Input, Label, NumberInput,
  PageHeader, PageSkeleton, Select, StatCard, StatGrid, Table, Td, Th, todayIso, type Tone,
} from '../components/ui';
import { JournalDaybook } from './accounting/JournalDaybook';
import { GeneralLedgerPanel } from './accounting/GeneralLedgerPanel';
import { TrialBalancePanel } from './accounting/TrialBalancePanel';
import { SubledgerPanel } from './accounting/SubledgerPanel';
import { IncomeStatementPanel } from './accounting/IncomeStatementPanel';
import { BalanceSheetPanel } from './accounting/BalanceSheetPanel';
import { CashFlowPanel } from './accounting/CashFlowPanel';
import { AdjustmentsPanel } from './accounting/AdjustmentsPanel';
import { CostCentersPanel } from './accounting/CostCentersPanel';
import { ClosingPanel } from './accounting/ClosingPanel';
import { BudgetPanel } from './accounting/BudgetPanel';
import { RatiosPanel } from './accounting/RatiosPanel';
import { ControlCenterPanel } from './accounting/ControlCenterPanel';

type Tab = 'dashboard' | 'accounts' | 'journals' | 'adjustments' | 'daybook' | 'trial' | 'gl' | 'subledger' | 'statements' | 'centers' | 'closing' | 'budget' | 'ratios' | 'control';
type StatementView = 'balance' | 'income' | 'cash';

type CashVaultRow = {
  accountId: string;
  code: string;
  name: string;
  cashCode?: string | null;
  cashName?: string;
  operationalBalance: number;
  glBalance: number;
};

type DashboardTotals = {
  assets?: number;
  liabilities?: number;
  equity?: number;
  revenue?: number;
  expense?: number;
  draftEntries?: number;
  postedEntries?: number;
  dirtyCogs?: number;
  cashVaults?: CashVaultRow[];
  cashVaultsTotal?: number;
};

type Account = {
  id: string;
  code: string;
  name: string;
  type: string;
  isPostable: boolean;
  isActive: boolean;
  balance?: number;
  normalBalance?: string;
  subledger?: string;
  parentId?: string | null;
  costCenterId?: string | null;
  costCenter?: { id: string; code: string; name: string } | null;
  children?: Account[];
};

type JournalLine = {
  id?: string;
  accountId: string;
  debit: number;
  credit: number;
  description?: string | null;
  costCenterId?: string | null;
  account?: { code: string; name: string };
};

type JournalEntry = {
  id: string;
  number: string;
  entryDate: string;
  description: string;
  status: string;
  sourceType?: string;
  lines?: JournalLine[];
};

type JournalFormLine = {
  accountId: string;
  debit: number | '';
  credit: number | '';
  costCenterId: string;
};

type CostCenter = { id: string; code: string; name: string; isActive: boolean };

const ACCOUNT_TYPES = [
  { id: 'ASSET', label: 'أصول' },
  { id: 'LIABILITY', label: 'خصوم' },
  { id: 'EQUITY', label: 'حقوق ملكية' },
  { id: 'REVENUE', label: 'إيرادات' },
  { id: 'EXPENSE', label: 'مصروفات' },
] as const;

const STATUS: Record<string, { label: string; tone: Tone }> = {
  DRAFT: { label: 'مسودة', tone: 'amber' },
  POSTED: { label: 'مرحّل', tone: 'emerald' },
  REVERSED: { label: 'معكوس', tone: 'rose' },
};

const JOURNAL_KINDS = [
  { id: 'MANUAL', label: 'قيد يدوي' },
  { id: 'ADJUSTMENT', label: 'قيد تسوية' },
] as const;

const SOURCE_LABEL: Record<string, string> = {
  MANUAL: 'يدوي',
  SALE_CONFIRM: 'بيع',
  SALE_RECEIPT: 'تحصيل',
  PURCHASE_CONFIRM: 'شراء',
  PURCHASE_PAYMENT: 'سداد',
  EXPENSE_CREATE: 'مصروف',
  SALE_RETURN: 'مرتجع بيع',
  PURCHASE_RETURN: 'مرتجع شراء',
  STOCK_ADJUSTMENT: 'تسوية مخزون',
  CASH_TXN_IN: 'قبض نقدي',
  CASH_TXN_OUT: 'صرف نقدي',
  CASH_TRANSFER: 'تحويل نقدي',
  CHECK_RECEIVE_IN: 'استلام شيك',
  CHECK_ISSUE_OUT: 'إصدار شيك',
  CHECK_CLEAR_IN: 'تحصيل شيك',
  CHECK_CLEAR_OUT: 'صرف شيك',
  CHECK_BOUNCE_IN: 'ارتجاع شيك وارد',
  CHECK_BOUNCE_OUT: 'ارتجاع شيك صادر',
  OPENING_BALANCE: 'رصيد افتتاحي',
  PAYROLL_PAYMENT: 'صرف راتب',
  SCRAP_SALE: 'بيع خردة',
  MFG_MATERIAL_ISSUE: 'صرف تصنيع',
  MFG_LABOR: 'أجور تصنيع',
  MFG_OVERHEAD: 'أعباء تصنيع',
  MFG_FINISHED_GOODS: 'إنتاج تام',
  MFG_WASTE_ABNORMAL: 'فاقد تصنيع',
  MFG_SCRAP_RECOVER: 'خردة',
  MFG_VARIANCE: 'فروق تصنيع',
};

const TYPE_LABEL: Record<string, string> = Object.fromEntries(ACCOUNT_TYPES.map((t) => [t.id, t.label]));

function AccountTreeNode({
  node,
  depth,
  expandedIds,
  onToggle,
  onAddChild,
  onEdit,
  onToggleActive,
  onDelete,
  busy,
}: {
  node: Account;
  depth: number;
  expandedIds: Set<string>;
  onToggle: (id: string) => void;
  onAddChild: (parent: Account) => void;
  onEdit: (row: Account) => void;
  onToggleActive: (row: Account) => void;
  onDelete: (row: Account) => void;
  busy: boolean;
}) {
  const hasChildren = Boolean(node.children?.length);
  const open = expandedIds.has(node.id);
  return (
    <div>
      <div
        className={`flex flex-wrap items-center gap-2 px-3 py-2.5 ${!node.isActive ? 'opacity-55' : ''} ${node.isPostable ? 'bg-emerald-50/40' : 'bg-white'}`}
        style={{ paddingInlineStart: 12 + depth * 18 }}
      >
        <button
          type="button"
          className="grid h-6 w-6 place-items-center rounded-md text-slate-500 hover:bg-slate-100 disabled:opacity-30"
          disabled={!hasChildren}
          onClick={() => onToggle(node.id)}
          aria-label={open ? 'طي' : 'توسيع'}
        >
          {hasChildren ? (open ? <ChevronDown size={14} /> : <ChevronLeft size={14} />) : <span className="h-1.5 w-1.5 rounded-full bg-slate-300" />}
        </button>
        <span className="font-mono text-xs font-bold text-slate-500 ltr" dir="ltr">{node.code}</span>
        <span className="min-w-0 flex-1 text-sm font-bold text-slate-800">{node.name}</span>
        {typeof node.balance === 'number' && (
          <span className="tabular-nums text-sm font-extrabold text-slate-900">{formatMoney(node.balance)}</span>
        )}
        {!node.isPostable ? (
          <Badge tone="amber">مجلد تنظيم</Badge>
        ) : (
          <Badge tone="emerald">يُستخدم في القيود</Badge>
        )}
        {!node.isActive && <Badge tone="rose">موقوف</Badge>}
        <div className="flex flex-wrap gap-1">
          <Button type="button" variant="secondary" className="!h-8 !px-2 text-xs" disabled={busy} onClick={() => onAddChild(node)} title="أضف حساباً تحت هذا">
            <Plus size={13} /> أضف تحتُه
          </Button>
          <Button type="button" variant="secondary" className="!h-8 !px-2 text-xs" disabled={busy} onClick={() => onEdit(node)} title="تعديل">
            <Pencil size={13} />
          </Button>
          <Button type="button" variant="secondary" className="!h-8 !px-2 text-xs" disabled={busy} onClick={() => onToggleActive(node)} title={node.isActive ? 'إيقاف' : 'تفعيل'}>
            <Power size={13} />
          </Button>
          <Button type="button" variant="secondary" className="!h-8 !px-2 text-xs text-rose-700" disabled={busy} onClick={() => onDelete(node)} title="حذف">
            <Trash2 size={13} />
          </Button>
        </div>
      </div>
      {hasChildren && open && node.children!.map((child) => (
        <AccountTreeNode
          key={child.id}
          node={child}
          depth={depth + 1}
          expandedIds={expandedIds}
          onToggle={onToggle}
          onAddChild={onAddChild}
          onEdit={onEdit}
          onToggleActive={onToggleActive}
          onDelete={onDelete}
          busy={busy}
        />
      ))}
    </div>
  );
}

/** قائمة مسطّحة بدون تعديل الأسماء — للاختيار في النماذج */
function flatAccountOptions(rows: Account[]): Account[] {
  const out: Account[] = [];
  const walk = (list: Account[]) => {
    for (const row of list) {
      out.push(row);
      if (row.children?.length) walk(row.children);
    }
  };
  walk(rows);
  return out;
}

function asList<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object') {
    const obj = payload as { items?: T[]; rows?: T[]; accounts?: T[]; entries?: T[]; batches?: T[] };
    return obj.items || obj.rows || obj.accounts || obj.entries || obj.batches || [];
  }
  return [];
}

const emptyLine = (): JournalFormLine => ({
  accountId: '', debit: '', credit: '', costCenterId: '',
});

function journalTotals(lines: JournalFormLine[]) {
  const debit = lines.reduce((s, l) => s + (Number(l.debit) || 0), 0);
  const credit = lines.reduce((s, l) => s + (Number(l.credit) || 0), 0);
  const diff = Math.round((debit - credit) * 100) / 100;
  return { debit, credit, diff, balanced: Math.abs(diff) < 0.005 && debit > 0 };
}

/** أثر السطر بالعربي البسيط حسب نوع الحساب */
function lineImpact(account: Account | undefined, debit: number, credit: number): string | null {
  if (!account) return null;
  const amount = debit || credit;
  if (!(amount > 0)) return null;
  const onDebit = debit > 0;
  const growsOnDebit = account.type === 'ASSET' || account.type === 'EXPENSE';
  const grows = growsOnDebit ? onDebit : !onDebit;
  return grows
    ? `${account.name} هيزيد بمبلغ ${formatMoney(amount)}`
    : `${account.name} هيقل بمبلغ ${formatMoney(amount)}`;
}

export function AccountingPage() {
  const toast = useToast();
  const { user } = useAuth();
  const isAdmin = user?.role === 'ADMIN';
  const [tab, setTab] = useState<Tab>('dashboard');
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);

  const [dashboard, setDashboard] = useState<DashboardTotals>({});
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [journals, setJournals] = useState<JournalEntry[]>([]);

  const [rangeFrom, setRangeFrom] = useState(() => {
    const d = new Date();
    return `${d.getFullYear()}-01-01`;
  });
  const [rangeTo, setRangeTo] = useState(todayIso());

  const [accountForm, setAccountForm] = useState({
    code: '', name: '', type: 'ASSET', parentId: '', notes: '', costCenterId: '', isPostable: true,
  });
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [accountAdvanced, setAccountAdvanced] = useState(false);
  const importRef = useRef<HTMLInputElement>(null);
  const [journalForm, setJournalForm] = useState({
    entryDate: todayIso(),
    kind: 'MANUAL' as string,
    description: '',
    notes: '',
    reference: '',
    lines: [emptyLine(), emptyLine()],
  });
  const [selectedJournalId, setSelectedJournalId] = useState<string | null>(null);
  const [selectedJournal, setSelectedJournal] = useState<JournalEntry | null>(null);

  const [statementView, setStatementView] = useState<StatementView>('balance');
  const [costCenters, setCostCenters] = useState<CostCenter[]>([]);

  const accountOptions = flatAccountOptions(accounts);
  const postableAccounts = accountOptions.filter((a) => a.isPostable && a.isActive);
  const jeTotals = journalTotals(journalForm.lines);
  const jeImpacts = journalForm.lines
    .map((line) => {
      const acc = postableAccounts.find((a) => a.id === line.accountId);
      return lineImpact(acc, Number(line.debit) || 0, Number(line.credit) || 0);
    })
    .filter(Boolean) as string[];

  function fillElectricityExample() {
    const cash = postableAccounts.find((a) => a.code === '1100')
      || postableAccounts.find((a) => a.type === 'ASSET' && /نقد|خزن|صندوق|بنك/.test(a.name));
    const expense = postableAccounts.find((a) => a.code === '5210')
      || postableAccounts.find((a) => a.type === 'EXPENSE' && a.isPostable);
    if (!cash || !expense) {
      toast.error('محتاج حساب نقدية ومصروف في الدليل — اضغط تهيئة الدليل أولاً');
      return;
    }
    setJournalForm({
      entryDate: todayIso(),
      kind: 'MANUAL',
      description: 'دفع كهرباء المصنع',
      notes: 'مثال توضيحي',
      reference: '',
      lines: [
        { accountId: expense.id, debit: 8000, credit: '', costCenterId: '' },
        { accountId: cash.id, debit: '', credit: 8000, costCenterId: '' },
      ],
    });
    toast.success('اتعبّى مثال الكهرباء — شوف «أثر القيد» تحت ثم احفظ وترحيل');
  }

  function resetJournalForm() {
    setJournalForm({
      entryDate: todayIso(),
      kind: 'MANUAL',
      description: '',
      notes: '',
      reference: '',
      lines: [emptyLine(), emptyLine()],
    });
  }

  function updateJournalLine(idx: number, patch: Partial<JournalFormLine>) {
    const lines = [...journalForm.lines];
    lines[idx] = { ...lines[idx], ...patch };
    if (patch.debit !== undefined && patch.debit !== '' && Number(patch.debit) > 0) {
      lines[idx].credit = '';
    }
    if (patch.credit !== undefined && patch.credit !== '' && Number(patch.credit) > 0) {
      lines[idx].debit = '';
    }
    setJournalForm({ ...journalForm, lines });
  }

  async function openJournal(id: string) {
    setSelectedJournalId(id);
    try {
      const detail = await api<JournalEntry>(`/accounting/journals/${id}`);
      setSelectedJournal(detail);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر فتح القيد');
      setSelectedJournal(null);
    }
  }

  async function saveJournal(andPost: boolean) {
    const lines = journalForm.lines
      .filter((l) => l.accountId && (Number(l.debit) > 0 || Number(l.credit) > 0))
      .map((l) => ({
        accountId: l.accountId,
        debit: Number(l.debit) || 0,
        credit: Number(l.credit) || 0,
        costCenterId: l.costCenterId || undefined,
      }));
    if (lines.length < 2) {
      toast.error('القيد محتاج سطرين على الأقل (مدين ودائن)');
      return;
    }
    if (!jeTotals.balanced) {
      toast.error(`القيد مش متوازن — الفرق ${formatMoney(Math.abs(jeTotals.diff))}`);
      return;
    }
    if (!journalForm.description.trim()) {
      toast.error('اكتب بيان القيد (مثال: دفع كهرباء المصنع)');
      return;
    }
    const kindLabel = JOURNAL_KINDS.find((k) => k.id === journalForm.kind)?.label || '';
    const parts = [
      journalForm.kind === 'ADJUSTMENT' ? `[${kindLabel}]` : '',
      journalForm.description.trim(),
      journalForm.reference.trim() ? `(مرجع: ${journalForm.reference.trim()})` : '',
      journalForm.notes.trim() ? `— ${journalForm.notes.trim()}` : '',
    ].filter(Boolean);

    setBusy(true);
    try {
      const created = await api<JournalEntry>('/accounting/journals', {
        method: 'POST',
        body: JSON.stringify({
          entryDate: journalForm.entryDate,
          description: parts.join(' '),
          lines,
        }),
      });
      if (andPost && created.id) {
        await api(`/accounting/journals/${created.id}/post`, { method: 'POST', body: '{}' });
        toast.success(`تم حفظ وترحيل القيد ${created.number}`);
      } else {
        toast.success(`تم حفظ المسودة ${created.number}`);
      }
      resetJournalForm();
      await load();
      if (created.id) await openJournal(created.id);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر حفظ القيد');
    } finally {
      setBusy(false);
    }
  }

  async function load() {
    setLoadError('');
    try {
      if (tab === 'dashboard') {
        const data = await api<DashboardTotals>('/accounting/reports/dashboard');
        setDashboard(data || {});
      } else if (tab === 'accounts') {
        const [tree, centers] = await Promise.all([
          api<unknown>('/accounting/accounts/tree'),
          api<unknown>('/accounting/cost-centers'),
        ]);
        const roots = asList<Account>(tree);
        setAccounts(roots);
        setCostCenters(asList<CostCenter>(centers));
        setExpandedIds((prev) => {
          if (prev.size) return prev;
          return new Set(roots.map((r) => r.id));
        });
      } else if (tab === 'journals') {
        const [acc, je, centers] = await Promise.all([
          api<unknown>('/accounting/accounts'),
          api<unknown>('/accounting/journals?pageSize=100'),
          api<unknown>('/accounting/cost-centers'),
        ]);
        setAccounts(asList<Account>(acc));
        setJournals(asList<JournalEntry>(je));
        setCostCenters(asList<CostCenter>(centers));
      } else if (tab === 'adjustments') {
        // التحميل داخل مكوّن التسويات
      } else if (tab === 'daybook') {
        // التحميل داخل مكوّن دفتر اليومية
      } else if (tab === 'trial') {
        // التحميل داخل مكوّن ميزان المراجعة
      } else if (tab === 'gl') {
        // التحميل داخل مكوّن دفتر الأستاذ
      } else if (tab === 'subledger') {
        // التحميل داخل مكوّن الأستاذ المساعد
      } else if (tab === 'statements') {
        // التحميل داخل مكوّنات القوائم (مركز مالي / دخل / تدفقات)
      } else if (tab === 'centers') {
        // التحميل داخل مكوّن مراكز التكلفة
      } else if (tab === 'closing') {
        // التحميل داخل مكوّن الإقفال المالي
      } else if (tab === 'budget' || tab === 'ratios' || tab === 'control') {
        // التحميل داخل المكوّنات المتخصصة
      }
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'تعذر تحميل بيانات الحسابات');
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    setLoaded(false);
    load();
  }, [tab, rangeFrom, rangeTo, statementView]);

  async function run(action: () => Promise<unknown>, success: string) {
    setBusy(true);
    try {
      await action();
      toast.success(success);
      await load();
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر تنفيذ العملية');
      return false;
    } finally {
      setBusy(false);
    }
  }

  function resetAccountForm(partial?: Partial<typeof accountForm>) {
    setEditingAccountId(null);
    setAccountForm({
      code: '', name: '', type: 'ASSET', parentId: '', notes: '', costCenterId: '', isPostable: true,
      ...partial,
    });
  }

  async function suggestCodeForParent(parentId: string) {
    try {
      const q = parentId ? `?parentId=${encodeURIComponent(parentId)}` : '';
      const data = await api<{ code: string }>(`/accounting/accounts/suggest-code${q}`);
      return data.code;
    } catch {
      return '';
    }
  }

  async function startAddChild(parent?: Account) {
    const parentId = parent?.id || '';
    const code = await suggestCodeForParent(parentId);
    resetAccountForm({
      code,
      type: parent?.type || 'ASSET',
      parentId,
      isPostable: true,
    });
  }

  function startEditAccount(row: Account) {
    setEditingAccountId(row.id);
    setAccountForm({
      code: row.code,
      name: row.name,
      type: row.type,
      parentId: row.parentId || '',
      notes: '',
      costCenterId: row.costCenterId || '',
      isPostable: row.isPostable,
    });
  }

  function toggleExpand(id: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function exportAccounts() {
    try {
      const blob = await api<Blob>('/accounting/accounts/export');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'chart-of-accounts.xlsx';
      a.click();
      URL.revokeObjectURL(url);
      toast.success('تم تنزيل الملف');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر التصدير');
    }
  }

  async function importAccounts(file: File) {
    setBusy(true);
    try {
      const body = new FormData();
      body.append('file', file);
      const token = localStorage.getItem('m5azen_token');
      const response = await fetch(`${getApiBase()}/api/accounting/accounts/import`, {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body,
      });
      const payload = await response.json().catch(() => ({} as {
        message?: string | string[];
        created?: number;
        updated?: number;
        errors?: { row: number; message: string }[];
      }));
      if (!response.ok) {
        const message = Array.isArray(payload.message) ? payload.message.join(', ') : payload.message;
        throw new Error(message || 'تعذر استيراد الملف');
      }
      const created = payload.created || 0;
      const updated = payload.updated || 0;
      const errCount = payload.errors?.length || 0;
      if (!created && !updated) {
        throw new Error(payload.errors?.[0]?.message || 'لم يُحفظ أي حساب');
      }
      toast.success(
        errCount
          ? `أُضيف ${created} وتحديث ${updated} — أخطاء ${errCount}`
          : `أُضيف ${created} وتحديث ${updated}`,
      );
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر الاستيراد');
    } finally {
      setBusy(false);
      if (importRef.current) importRef.current.value = '';
    }
  }

  const tabs: { id: Tab; label: string; icon: typeof Calculator }[] = [
    { id: 'dashboard', label: 'لوحة', icon: Landmark },
    { id: 'accounts', label: 'دليل الحسابات', icon: BookOpen },
    { id: 'journals', label: 'القيود', icon: ScrollText },
    { id: 'adjustments', label: 'التسويات', icon: BookMarked },
    { id: 'daybook', label: 'دفتر اليومية', icon: BookMarked },
    { id: 'trial', label: 'ميزان المراجعة', icon: Scale },
    { id: 'gl', label: 'دفتر الأستاذ', icon: LineChart },
    { id: 'subledger', label: 'الأستاذ المساعد', icon: Users },
    { id: 'statements', label: 'القوائم المالية', icon: Wallet },
    { id: 'centers', label: 'مراكز التكلفة', icon: Target },
    { id: 'closing', label: 'الإقفال المالي', icon: Scale },
    { id: 'budget', label: 'الميزانية التقديرية', icon: Target },
    { id: 'ratios', label: 'النسب والمؤشرات', icon: LineChart },
    { id: 'control', label: 'مركز الرقابة', icon: Scale },
  ];

  if (!loaded) {
    return (
      <div>
        <PageHeader title="الحسابات" subtitle="دليل الحسابات والقيود وميزان المراجعة" />
        <PageSkeleton />
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="الحسابات"
        subtitle="دليل الحسابات والقيود وميزان المراجعة"
        actions={isAdmin ? (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => run(() => api('/accounting/seed', { method: 'POST', body: '{}' }), 'تم تهيئة الدليل الافتراضي')}
          >
            تهيئة الدليل
          </Button>
        ) : undefined}
      />
      {loadError && <Card className="mb-4"><ErrorState text={loadError} onRetry={load} /></Card>}

      <div className="mb-4 flex w-fit max-w-full flex-wrap rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`inline-flex h-9 items-center gap-2 rounded-lg px-4 text-[13px] font-bold transition ${tab === t.id ? 'bg-brand-700 text-white shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}
          >
            <t.icon size={15} />
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'dashboard' && (
        <div className="space-y-4">
          <Card className="border-brand-100 bg-gradient-to-l from-brand-50/80 to-white">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-base font-extrabold text-slate-900">ملخص المركز المالي</p>
                <p className="mt-1 max-w-2xl text-sm font-semibold text-slate-600">
                  نظرة سريعة على الأرصدة والقيود المعلّقة — ابدأ من ميزان المراجعة لو في اختلاف، أو من التسويات قبل الإقفال.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="soft" onClick={() => setTab('trial')}>ميزان المراجعة</Button>
                <Button size="sm" variant="secondary" onClick={() => setTab('control')}>مركز الرقابة</Button>
                <Button size="sm" variant="secondary" onClick={() => setTab('statements')}>القوائم</Button>
              </div>
            </div>
          </Card>
          <StatGrid>
            <StatCard
              label="الخزنة في الحسابات"
              value={formatMoney(dashboard.cashVaultsTotal || 0)}
              hint={(dashboard.cashVaults || []).map((v) => `${v.code}`).join(' · ') || 'من دفتر الأستاذ'}
              icon={Wallet}
              tone="brand"
              onClick={() => setTab('gl')}
            />
            <StatCard label="الأصول" value={formatMoney(dashboard.assets || 0)} icon={Landmark} tone="brand" onClick={() => setTab('statements')} />
            <StatCard label="الخصوم" value={formatMoney(dashboard.liabilities || 0)} icon={Scale} tone="rose" onClick={() => setTab('statements')} />
            <StatCard label="حقوق الملكية" value={formatMoney(dashboard.equity || 0)} icon={BookOpen} tone="emerald" onClick={() => setTab('statements')} />
            <StatCard label="الإيرادات" value={formatMoney(dashboard.revenue || 0)} icon={Calculator} tone="emerald" onClick={() => { setTab('statements'); setStatementView('income'); }} />
            <StatCard label="المصروفات" value={formatMoney(dashboard.expense || 0)} icon={ScrollText} tone="amber" onClick={() => { setTab('statements'); setStatementView('income'); }} />
            <StatCard
              label="قيود مسودة"
              value={String(dashboard.draftEntries ?? 0)}
              hint={`مرحّل ${dashboard.postedEntries ?? 0}${(dashboard.dirtyCogs || 0) > 0 ? ` · COGS معلّق ${dashboard.dirtyCogs}` : ''}`}
              icon={ScrollText}
              tone={(dashboard.draftEntries || 0) > 0 || (dashboard.dirtyCogs || 0) > 0 ? 'amber' : 'emerald'}
              onClick={() => setTab('journals')}
            />
          </StatGrid>
          {(dashboard.cashVaults || []).length > 0 && (
            <Card>
              <CardHeader
                title="فلوس الخزنة في الحسابات"
                subtitle="نفس رصيد صفحة الخزنة — حساب الدليل المربوط بكل خزنة"
                icon={Wallet}
              />
              <Table>
                <thead>
                  <tr>
                    <Th>كود الدليل</Th>
                    <Th>الاسم</Th>
                    <Th>رصيد الخزنة</Th>
                    <Th>رصيد القيود</Th>
                    <Th></Th>
                  </tr>
                </thead>
                <tbody>
                  {(dashboard.cashVaults || []).map((v) => (
                    <tr key={v.accountId}>
                      <Td><span className="font-mono" dir="ltr">{v.code}</span></Td>
                      <Td>{v.cashName || v.name}</Td>
                      <Td className="tabular-nums font-bold">{formatMoney(v.operationalBalance)}</Td>
                      <Td className="tabular-nums font-bold">{formatMoney(v.glBalance)}</Td>
                      <Td>
                        <Button type="button" size="sm" variant="ghost" onClick={() => setTab('gl')}>
                          دفتر الأستاذ
                        </Button>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </Card>
          )}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[
              { id: 'daybook' as const, title: 'دفتر اليومية', hint: 'كل القيود حسب التاريخ' },
              { id: 'gl' as const, title: 'دفتر الأستاذ', hint: 'حركة حساب واحد' },
              { id: 'subledger' as const, title: 'الأستاذ المساعد', hint: 'عملاء وموردين بالتفصيل' },
              { id: 'adjustments' as const, title: 'التسويات', hint: 'مستحقات ومقدمات الفترة' },
              { id: 'budget' as const, title: 'الميزانية التقديرية', hint: 'مخطط مقابل فعلي' },
              { id: 'ratios' as const, title: 'النسب والمؤشرات', hint: 'سيولة وربحية ومديونية' },
              { id: 'closing' as const, title: 'الإقفال المالي', hint: 'قفل شهر / سنة' },
              { id: 'centers' as const, title: 'مراكز التكلفة', hint: 'توزيع المصروف على الأقسام' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className="rounded-2xl border border-slate-200 bg-white p-4 text-right shadow-sm transition hover:border-brand-300 hover:shadow-md"
              >
                <div className="text-sm font-extrabold text-slate-900">{item.title}</div>
                <div className="mt-1 text-xs font-semibold text-slate-500">{item.hint}</div>
              </button>
            ))}
          </div>
        </div>
      )}

      {tab === 'accounts' && (
        <div className="space-y-4">
          <Card className="border-sky-100 bg-sky-50/70">
            <div className="space-y-3 text-sm leading-relaxed text-slate-800">
              <p className="text-base font-extrabold text-slate-900">إيه فايدة دليل الحسابات؟</p>
              <p>
                هو قائمة بأسماء أماكن الفلوس: خزنة، عملاء، مخزون، مبيعات، إيجار…
                النظام بيسجّل كل عملية على اسم من القائمة دي عشان تعرف بعدين: دخلت كام؟ صرفت كام؟ معايا كام؟
              </p>
              <p className="font-extrabold text-slate-900">جرّبه في دقيقتين</p>
              <ol className="list-decimal space-y-1 pr-5 font-semibold text-slate-700">
                <li>لو الشجرة فاضية: اضغط «تهيئة الدليل» فوق.</li>
                <li>افتح <span className="text-amber-800">المصروفات والتكاليف (5000)</span> → «أضف تحتُه» → اسم مثل «إيجار» → حفظ.</li>
                <li>روح تبويب «القيود» واعمل قيد بسيط: من الخزنة إلى الإيجار — هتلاقي حساب الإيجار ظاهر لأن لونه أخضر «يُستخدم في القيود».</li>
              </ol>
              <p className="text-xs font-semibold text-slate-500">
                الأصفر = مجلد ترتيب فقط · الأخضر = الحساب اللي بتسجّل عليه الفلوس فعلاً
              </p>
            </div>
          </Card>

          <div className="grid gap-4 lg:grid-cols-[340px_1fr]">
            <Card>
              <CardHeader
                title={editingAccountId ? 'تعديل اسم' : 'حساب جديد'}
                subtitle="اختار المكان ← اكتب الاسم ← حفظ"
                icon={Plus}
              />
              <form
                className="space-y-3"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!accountForm.name.trim()) return toast.error('اكتب اسم الحساب');
                  const payload = {
                    code: accountForm.code.trim() || undefined,
                    name: accountForm.name.trim(),
                    type: accountForm.type,
                    parentId: accountForm.parentId || null,
                    isPostable: accountForm.isPostable,
                    costCenterId: accountForm.costCenterId || null,
                    notes: accountForm.notes || undefined,
                  };
                  const ok = editingAccountId
                    ? await run(
                      () => api(`/accounting/accounts/${editingAccountId}`, {
                        method: 'PATCH',
                        body: JSON.stringify(payload),
                      }),
                      'تم التحديث',
                    )
                    : await run(
                      () => api('/accounting/accounts', {
                        method: 'POST',
                        body: JSON.stringify(payload),
                      }),
                      'تمت الإضافة',
                    );
                  if (ok) {
                    setAccountAdvanced(false);
                    resetAccountForm({ type: accountForm.type });
                  }
                }}
              >
                <div>
                  <Label>تحت أي قسم؟</Label>
                  <Select
                    value={accountForm.parentId}
                    onChange={async (e) => {
                      const parentId = e.target.value;
                      const parent = accountOptions.find((a) => a.id === parentId);
                      const code = editingAccountId ? accountForm.code : await suggestCodeForParent(parentId);
                      setAccountForm({
                        ...accountForm,
                        parentId,
                        type: parent?.type || accountForm.type,
                        code: code || accountForm.code,
                        isPostable: true,
                      });
                    }}
                  >
                    <option value="">اختر قسماً (مثل المصروفات 5000)</option>
                    {accountOptions.map((a) => (
                      <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                    ))}
                  </Select>
                </div>
                <div>
                  <Label>اسم الحساب</Label>
                  <Input
                    value={accountForm.name}
                    onChange={(e) => setAccountForm({ ...accountForm, name: e.target.value })}
                    placeholder="مثال: إيجار المحل"
                  />
                </div>
                <button
                  type="button"
                  className="text-xs font-bold text-brand-700 hover:underline"
                  onClick={() => setAccountAdvanced((v) => !v)}
                >
                  {accountAdvanced ? 'إخفاء الخيارات المتقدمة' : 'خيارات متقدمة (كود / نوع / مركز تكلفة)'}
                </button>
                {accountAdvanced && (
                  <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <Label>الكود</Label>
                        <Input
                          value={accountForm.code}
                          onChange={(e) => setAccountForm({ ...accountForm, code: e.target.value })}
                          dir="ltr"
                          placeholder="تلقائي"
                        />
                      </div>
                      <div>
                        <Label>النوع</Label>
                        <Select
                          value={accountForm.type}
                          onChange={(e) => setAccountForm({ ...accountForm, type: e.target.value })}
                          disabled={Boolean(accountForm.parentId)}
                        >
                          {ACCOUNT_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                        </Select>
                      </div>
                    </div>
                    <div>
                      <Label>مركز التكلفة</Label>
                      <Select
                        value={accountForm.costCenterId}
                        onChange={(e) => setAccountForm({ ...accountForm, costCenterId: e.target.value })}
                      >
                        <option value="">بدون</option>
                        {costCenters.filter((c) => c.isActive !== false).map((c) => (
                          <option key={c.id} value={c.id}>{c.code} — {c.name}</option>
                        ))}
                      </Select>
                    </div>
                    <label className="flex items-center gap-2 text-sm font-semibold text-slate-700">
                      <input
                        type="checkbox"
                        checked={accountForm.isPostable}
                        onChange={(e) => setAccountForm({ ...accountForm, isPostable: e.target.checked })}
                      />
                      يُستخدم في القيود (مش مجرد مجلد)
                    </label>
                  </div>
                )}
                <div className="flex gap-2">
                  <Button type="submit" className="flex-1" disabled={busy}>
                    {editingAccountId ? 'حفظ' : 'حفظ الحساب'}
                  </Button>
                  {editingAccountId && (
                    <Button type="button" variant="secondary" onClick={() => { setAccountAdvanced(false); resetAccountForm(); }}>إلغاء</Button>
                  )}
                </div>
              </form>
            </Card>

            <Card>
              <CardHeader
                title="قائمة الحسابات"
                subtitle={`${accountOptions.length} بند — الأصفر مجلد · الأخضر للقيود`}
                icon={BookOpen}
                actions={(
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={busy}
                      onClick={() => {
                        const expenses = accountOptions.find((a) => a.code === '5000');
                        startAddChild(expenses);
                      }}
                    >
                      <Plus size={14} /> حساب مصروف جديد
                    </Button>
                    <Button type="button" variant="ghost" disabled={busy} onClick={exportAccounts} title="تصدير Excel">
                      <Download size={14} />
                    </Button>
                    <Button type="button" variant="ghost" disabled={busy} onClick={() => importRef.current?.click()} title="استيراد Excel">
                      <Upload size={14} />
                    </Button>
                    <input
                      ref={importRef}
                      type="file"
                      accept=".xlsx,.xls"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) importAccounts(file);
                      }}
                    />
                  </div>
                )}
              />
              {accounts.length === 0 ? (
                <Empty text="لسه مفيش حسابات ظاهرة" hint="الحسابات بتظهر هنا لما يكون عليها حركة أو تبقى مربوطة بخزنة" />
              ) : (
                <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
                  {accounts.map((root) => (
                    <AccountTreeNode
                      key={root.id}
                      node={root}
                      depth={0}
                      expandedIds={expandedIds}
                      onToggle={toggleExpand}
                      onAddChild={startAddChild}
                      onEdit={startEditAccount}
                      busy={busy}
                      onToggleActive={(row) => run(
                        () => api(`/accounting/accounts/${row.id}`, {
                          method: 'PATCH',
                          body: JSON.stringify({ isActive: !row.isActive }),
                        }),
                        row.isActive ? 'تم إيقاف الحساب' : 'تم تفعيل الحساب',
                      )}
                      onDelete={(row) => run(
                        () => api(`/accounting/accounts/${row.id}`, { method: 'DELETE' }),
                        'تم حذف الحساب',
                      )}
                    />
                  ))}
                </div>
              )}
            </Card>
          </div>
        </div>
      )}

      {tab === 'journals' && (
        <div className="space-y-4">
          <Card className="border-sky-100 bg-sky-50/70">
            <div className="space-y-2 text-sm leading-relaxed text-slate-800">
              <p className="text-base font-extrabold text-slate-900">مهم: «متوازن» مش معناه إن القيد صح</p>
              <p>
                أي حسابين + نفس المبلغ = متوازن رياضيًا. ده شرط قبول فقط.
                <strong className="font-extrabold"> الفايدة</strong> إنك تختار الحسابات اللي حصلت فعلًا
                عشان التقارير تقول الحقيقة: الخزنة قلت؟ المصروف زاد؟ المبيعات زادت؟
              </p>
              <p>
                لو حطيت «مبيعات» مدين و«إيجار» دائن بنفس المبلغ، القيد متوازن… بس المعنى غلط، والتقارير هتكذب.
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button type="button" variant="secondary" size="sm" onClick={fillElectricityExample}>
                  عبّي مثال: دفعت كهرباء 8000
                </Button>
                <span className="text-xs font-semibold text-slate-500">بعدها شوف صندوق «أثر القيد» تحت الجدول</span>
              </div>
            </div>
          </Card>

          <div className="grid gap-4 xl:grid-cols-[1.1fr_0.9fr]">
            <Card>
              <CardHeader title="إنشاء قيد" subtitle="التاريخ · البيان · الحسابات · مدين/دائن" icon={Plus} />
              <div className="space-y-3">
                <div className="grid gap-2 sm:grid-cols-3">
                  <div>
                    <Label>التاريخ</Label>
                    <Input
                      type="date"
                      value={journalForm.entryDate}
                      onChange={(e) => setJournalForm({ ...journalForm, entryDate: e.target.value })}
                    />
                  </div>
                  <div>
                    <Label>نوع القيد</Label>
                    <Select
                      value={journalForm.kind}
                      onChange={(e) => setJournalForm({ ...journalForm, kind: e.target.value })}
                    >
                      {JOURNAL_KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
                    </Select>
                  </div>
                  <div>
                    <Label>مرجع / رقم فاتورة</Label>
                    <Input
                      value={journalForm.reference}
                      onChange={(e) => setJournalForm({ ...journalForm, reference: e.target.value })}
                      placeholder="اختياري"
                    />
                  </div>
                </div>
                <div>
                  <Label>البيان</Label>
                  <Input
                    value={journalForm.description}
                    onChange={(e) => setJournalForm({ ...journalForm, description: e.target.value })}
                    placeholder="مثال: دفع كهرباء المصنع"
                  />
                </div>
                <div>
                  <Label>ملاحظات</Label>
                  <Input
                    value={journalForm.notes}
                    onChange={(e) => setJournalForm({ ...journalForm, notes: e.target.value })}
                    placeholder="اختياري"
                  />
                </div>

                <div className="overflow-x-auto rounded-xl border border-slate-200">
                  <table className="min-w-full text-sm">
                    <thead className="bg-slate-50 text-xs font-bold text-slate-500">
                      <tr>
                        <th className="px-3 py-2 text-right">الحساب</th>
                        <th className="px-3 py-2 text-right w-28">مدين</th>
                        <th className="px-3 py-2 text-right w-28">دائن</th>
                        <th className="px-3 py-2 text-right w-36">مركز تكلفة</th>
                        <th className="w-10" />
                      </tr>
                    </thead>
                    <tbody>
                      {journalForm.lines.map((line, idx) => (
                        <tr key={idx} className="border-t border-slate-100">
                          <td className="p-2">
                            <Select
                              value={line.accountId}
                              onChange={(e) => updateJournalLine(idx, { accountId: e.target.value })}
                            >
                              <option value="">اختر حسابًا أخضر من الدليل</option>
                              {postableAccounts.map((a) => (
                                <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                              ))}
                            </Select>
                          </td>
                          <td className="p-2">
                            <NumberInput
                              value={line.debit}
                              onValueChange={(v) => updateJournalLine(idx, { debit: v })}
                            />
                          </td>
                          <td className="p-2">
                            <NumberInput
                              value={line.credit}
                              onValueChange={(v) => updateJournalLine(idx, { credit: v })}
                            />
                          </td>
                          <td className="p-2">
                            <Select
                              value={line.costCenterId}
                              onChange={(e) => updateJournalLine(idx, { costCenterId: e.target.value })}
                            >
                              <option value="">—</option>
                              {costCenters.filter((c) => c.isActive !== false).map((c) => (
                                <option key={c.id} value={c.id}>{c.code}</option>
                              ))}
                            </Select>
                          </td>
                          <td className="p-2">
                            <button
                              type="button"
                              className="grid h-8 w-8 place-items-center rounded-lg text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-30"
                              disabled={journalForm.lines.length <= 2}
                              onClick={() => setJournalForm({
                                ...journalForm,
                                lines: journalForm.lines.filter((_, i) => i !== idx),
                              })}
                              aria-label="حذف السطر"
                            >
                              <X size={14} />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => setJournalForm({ ...journalForm, lines: [...journalForm.lines, emptyLine()] })}
                >
                  <Plus size={14} /> سطر إضافي
                </Button>

                {jeImpacts.length > 0 && (
                  <div className="rounded-xl border border-indigo-100 bg-indigo-50/70 px-4 py-3">
                    <div className="mb-1 text-sm font-extrabold text-indigo-950">أثر القيد على الشركة (دي الفايدة)</div>
                    <ul className="list-disc space-y-1 pr-5 text-sm font-semibold text-indigo-900">
                      {jeImpacts.map((text) => (
                        <li key={text}>{text}</li>
                      ))}
                    </ul>
                    <p className="mt-2 text-xs font-semibold text-indigo-700/80">
                      بعد الترحيل: روح «لوحة» أو «ميزان المراجعة» وشوف الأرقام اتغيّرت ولا لأ.
                    </p>
                  </div>
                )}

                <div className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 ${jeTotals.balanced ? 'border-emerald-200 bg-emerald-50' : 'border-amber-200 bg-amber-50'}`}>
                  <div className="space-y-0.5 text-sm font-bold">
                    <div>مدين: <span className="font-mono ltr" dir="ltr">{formatMoney(jeTotals.debit)}</span></div>
                    <div>دائن: <span className="font-mono ltr" dir="ltr">{formatMoney(jeTotals.credit)}</span></div>
                    {!jeTotals.balanced && (
                      <div className="text-amber-800">الفرق: {formatMoney(Math.abs(jeTotals.diff))}</div>
                    )}
                  </div>
                  <div className={`inline-flex items-center gap-1.5 text-sm font-extrabold ${jeTotals.balanced ? 'text-emerald-700' : 'text-amber-800'}`}>
                    {jeTotals.balanced ? <CheckCircle2 size={18} /> : null}
                    {jeTotals.balanced ? 'الحسابات متساوية (شرط قبول)' : 'القيد غير متوازن'}
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button type="button" disabled={busy || !jeTotals.balanced} onClick={() => saveJournal(false)}>
                    حفظ مسودة
                  </Button>
                  <Button type="button" variant="soft" disabled={busy || !jeTotals.balanced} onClick={() => saveJournal(true)}>
                    حفظ وترحيل
                  </Button>
                  <Button type="button" variant="ghost" disabled={busy} onClick={resetJournalForm}>
                    تفريغ
                  </Button>
                </div>
              </div>
            </Card>

            <div className="space-y-4">
              <Card>
                <CardHeader title="سجل القيود" subtitle={`${journals.length} قيد — يدوي وتلقائي`} icon={ScrollText} />
                {journals.length === 0 ? <Empty text="لا توجد قيود بعد" hint="احفظ قيدًا يدويًا أو اعتمد بيع/شراء ليظهر تلقائيًا" /> : (
                  <div className="max-h-[420px] overflow-auto rounded-xl border border-slate-200">
                    <Table>
                      <thead>
                        <tr>
                          <Th>الرقم</Th>
                          <Th>المصدر</Th>
                          <Th>البيان</Th>
                          <Th>الحالة</Th>
                          <Th></Th>
                        </tr>
                      </thead>
                      <tbody>
                        {journals.map((row) => {
                          const st = STATUS[row.status] || { label: row.status, tone: 'slate' as Tone };
                          const src = SOURCE_LABEL[row.sourceType || 'MANUAL'] || row.sourceType || '—';
                          const lineDebit = (row.lines || []).reduce((s, l) => s + (l.debit || 0), 0);
                          return (
                            <tr
                              key={row.id}
                              className={`cursor-pointer ${selectedJournalId === row.id ? 'bg-brand-50/60' : 'hover:bg-slate-50'}`}
                              onClick={() => openJournal(row.id)}
                            >
                              <Td className="font-mono text-xs font-bold ltr text-left">{row.number}</Td>
                              <Td><Badge tone={row.sourceType && row.sourceType !== 'MANUAL' ? 'slate' : 'brand'}>{src}</Badge></Td>
                              <Td className="max-w-[160px]">
                                <div className="truncate font-semibold text-slate-800">{row.description || '—'}</div>
                                <div className="text-[11px] text-slate-400">{formatDate(row.entryDate)} · {formatMoney(lineDebit)}</div>
                              </Td>
                              <Td><Badge tone={st.tone}>{st.label}</Badge></Td>
                              <Td>
                                <div
                                  className="flex flex-wrap gap-1"
                                  onClick={(e) => e.stopPropagation()}
                                  onKeyDown={(e) => e.stopPropagation()}
                                  role="presentation"
                                >
                                  {row.status === 'DRAFT' && (
                                    <>
                                      <Button size="sm" variant="soft" disabled={busy} onClick={() => run(() => api(`/accounting/journals/${row.id}/post`, { method: 'POST', body: '{}' }), 'تم ترحيل القيد')}>ترحيل</Button>
                                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => api(`/accounting/journals/${row.id}`, { method: 'DELETE' }), 'تم حذف المسودة')}>حذف</Button>
                                    </>
                                  )}
                                  {row.status === 'POSTED' && (
                                    <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(() => api(`/accounting/journals/${row.id}/reverse`, { method: 'POST', body: JSON.stringify({ entryDate: todayIso() }) }), 'تم عكس القيد')}>عكس</Button>
                                  )}
                                </div>
                              </Td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </Table>
                  </div>
                )}
              </Card>

              {selectedJournal && (
                <Card>
                  <CardHeader
                    title={selectedJournal.number}
                    subtitle={selectedJournal.description || 'تفاصيل القيد'}
                    icon={ScrollText}
                    actions={(
                      <Button type="button" variant="ghost" size="sm" onClick={() => { setSelectedJournal(null); setSelectedJournalId(null); }}>
                        إغلاق
                      </Button>
                    )}
                  />
                  <div className="mb-3 flex flex-wrap gap-2 text-xs font-bold text-slate-500">
                    <span>{formatDate(selectedJournal.entryDate)}</span>
                    <Badge tone={(STATUS[selectedJournal.status] || { tone: 'slate' as Tone }).tone}>
                      {(STATUS[selectedJournal.status] || { label: selectedJournal.status }).label}
                    </Badge>
                    <Badge tone="slate">{SOURCE_LABEL[selectedJournal.sourceType || 'MANUAL'] || selectedJournal.sourceType}</Badge>
                  </div>
                  <Table>
                    <thead>
                      <tr><Th>الحساب</Th><Th>مدين</Th><Th>دائن</Th></tr>
                    </thead>
                    <tbody>
                      {(selectedJournal.lines || []).map((line) => (
                        <tr key={line.id || `${line.accountId}-${line.debit}-${line.credit}`}>
                          <Td className="font-semibold">
                            <span className="font-mono text-xs text-slate-400 ltr" dir="ltr">{line.account?.code}</span>
                            {' '}{line.account?.name}
                          </Td>
                          <Td className="font-mono ltr text-left"><span dir="ltr">{line.debit ? formatMoney(line.debit) : '—'}</span></Td>
                          <Td className="font-mono ltr text-left"><span dir="ltr">{line.credit ? formatMoney(line.credit) : '—'}</span></Td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                  <div className="mt-3 text-sm font-bold text-slate-700">
                    الإجمالي{' '}
                    <span className="font-mono ltr" dir="ltr">
                      {formatMoney((selectedJournal.lines || []).reduce((s, l) => s + (l.debit || 0), 0))}
                    </span>
                    {' = '}
                    <span className="font-mono ltr" dir="ltr">
                      {formatMoney((selectedJournal.lines || []).reduce((s, l) => s + (l.credit || 0), 0))}
                    </span>
                  </div>
                </Card>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === 'adjustments' && <AdjustmentsPanel />}

      {tab === 'daybook' && <JournalDaybook />}

      {tab === 'trial' && <TrialBalancePanel />}

      {tab === 'gl' && <GeneralLedgerPanel />}

      {tab === 'subledger' && <SubledgerPanel />}

      {tab === 'statements' && (
        <div className="space-y-4">
          <div className="flex w-fit max-w-full flex-wrap rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
            {([
              { id: 'balance' as const, label: 'قائمة المركز المالي' },
              { id: 'income' as const, label: 'قائمة الدخل' },
              { id: 'cash' as const, label: 'التدفقات النقدية' },
            ]).map((v) => (
              <button
                key={v.id}
                type="button"
                onClick={() => setStatementView(v.id)}
                className={`inline-flex h-9 items-center rounded-lg px-4 text-[13px] font-bold transition ${statementView === v.id ? 'bg-slate-800 text-white' : 'text-slate-500 hover:text-slate-800'}`}
              >
                {v.label}
              </button>
            ))}
          </div>

          {statementView === 'balance' && <BalanceSheetPanel />}

          {statementView === 'income' && <IncomeStatementPanel />}

          {statementView === 'cash' && <CashFlowPanel />}
        </div>
      )}

      {tab === 'centers' && <CostCentersPanel />}

      {tab === 'closing' && <ClosingPanel />}

      {tab === 'budget' && <BudgetPanel />}

      {tab === 'ratios' && <RatiosPanel />}

      {tab === 'control' && <ControlCenterPanel />}
    </div>
  );
}
