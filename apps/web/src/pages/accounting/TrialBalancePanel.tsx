import { useEffect, useMemo, useState } from 'react';
import { Download, Scale, LineChart } from 'lucide-react';
import { api, formatDate, formatMoney } from '../../lib/api';
import { useToast } from '../../lib/feedback';
import {
  AmountTd, AmountTh, Badge, Button, Card, CardHeader, Empty, ErrorState, Input, Label,
  PageSkeleton, Select, Table, Td, Th, todayIso,
} from '../../components/ui';

type Mode = 'opening' | 'movement' | 'closing' | 'adjusted';

type TbRow = {
  accountId: string;
  code: string;
  name: string;
  type?: string;
  isPostable?: boolean;
  debit: number;
  credit: number;
  balanceDebit?: number;
  balanceCredit?: number;
  movementDebit?: number;
  movementCredit?: number;
};

type TbReport = {
  from: string | null;
  to: string | null;
  mode: Mode;
  balanced: boolean;
  rows: TbRow[];
  totals: {
    debit: number;
    credit: number;
    balanceDebit: number;
    balanceCredit: number;
    movementDebit?: number;
    movementCredit?: number;
  };
};

type AccountOpt = { id: string; code: string; name: string; isPostable?: boolean; parentId?: string | null };
type CostCenter = { id: string; code: string; name: string; isActive?: boolean };

type GlMini = {
  account?: { code: string; name: string };
  openingBalance: number;
  closingBalance: number;
  totals: { periodDebit: number; periodCredit: number; movementCount: number };
  rows: {
    kind?: string;
    entryId?: string | null;
    number: string;
    entryDate: string;
    description?: string | null;
    debit: number;
    credit: number;
    balance: number;
  }[];
};

const MODES: { id: Mode; label: string; hint: string }[] = [
  { id: 'opening', label: 'افتتاحي', hint: 'أرصدة بداية الفترة' },
  { id: 'movement', label: 'بالحركة', hint: 'مدين/دائن خلال الفترة' },
  { id: 'closing', label: 'ختامي', hint: 'قبل قيود التسوية المعلّمة' },
  { id: 'adjusted', label: 'بعد التسويات', hint: 'الرصيد النهائي الشامل' },
];

function monthStartIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

function asList<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object') {
    const obj = payload as { items?: T[]; rows?: T[]; accounts?: T[] };
    return obj.items || obj.rows || obj.accounts || [];
  }
  return [];
}

function shiftPeriod(from: string, to: string) {
  const a = new Date(from);
  const b = new Date(to);
  const days = Math.max(1, Math.round((b.getTime() - a.getTime()) / 86400000) + 1);
  const prevTo = new Date(a);
  prevTo.setDate(prevTo.getDate() - 1);
  const prevFrom = new Date(prevTo);
  prevFrom.setDate(prevFrom.getDate() - (days - 1));
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { from: iso(prevFrom), to: iso(prevTo) };
}

export function TrialBalancePanel() {
  const toast = useToast();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [mode, setMode] = useState<Mode>('adjusted');
  const [from, setFrom] = useState(monthStartIso);
  const [to, setTo] = useState(todayIso);
  const [parentId, setParentId] = useState('');
  const [costCenterId, setCostCenterId] = useState('');
  const [onlyWithMovement, setOnlyWithMovement] = useState(true);
  const [includeNonPostable, setIncludeNonPostable] = useState(false);
  const [showCompare, setShowCompare] = useState(false);

  const [accounts, setAccounts] = useState<AccountOpt[]>([]);
  const [centers, setCenters] = useState<CostCenter[]>([]);
  const [report, setReport] = useState<TbReport | null>(null);
  const [compare, setCompare] = useState<TbReport | null>(null);
  const [ledger, setLedger] = useState<GlMini | null>(null);
  const [ledgerAccountId, setLedgerAccountId] = useState<string | null>(null);

  const parents = useMemo(
    () => accounts.filter((a) => a.isPostable === false || !a.parentId),
    [accounts],
  );

  async function loadMeta() {
    const [acc, cc] = await Promise.all([
      api<unknown>('/accounting/accounts?includeSystem=1&activeOnly=1'),
      api<unknown>('/accounting/cost-centers'),
    ]);
    setAccounts(asList<AccountOpt>(acc));
    setCenters(asList<CostCenter>(cc));
  }

  async function loadReport(opts?: { compare?: boolean }) {
    if (mode === 'opening' && !from) {
      toast.error('ميزان الافتتاحي محتاج تاريخ بداية');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const params = new URLSearchParams({
        from,
        to,
        mode,
        onlyWithMovement: onlyWithMovement ? '1' : '0',
        includeNonPostable: includeNonPostable ? '1' : '0',
      });
      if (parentId) params.set('parentId', parentId);
      if (costCenterId) params.set('costCenterId', costCenterId);

      const data = await api<TbReport>(`/accounting/reports/trial-balance?${params}`);
      setReport(data);

      if (opts?.compare ?? showCompare) {
        const prev = shiftPeriod(from, to);
        const prevParams = new URLSearchParams(params);
        prevParams.set('from', prev.from);
        prevParams.set('to', prev.to);
        const prevData = await api<TbReport>(`/accounting/reports/trial-balance?${prevParams}`);
        setCompare(prevData);
      } else {
        setCompare(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل ميزان المراجعة');
      setReport(null);
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }

  useEffect(() => {
    loadMeta()
      .then(() => loadReport())
      .catch((e) => setError(e instanceof Error ? e.message : 'تعذر التحميل'))
      .finally(() => setLoaded(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function openLedger(accountId: string) {
    setLedgerAccountId(accountId);
    try {
      const params = new URLSearchParams({ accountId, from, to });
      const data = await api<GlMini>(`/accounting/reports/gl?${params}`);
      setLedger(data);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر فتح دفتر الأستاذ');
      setLedger(null);
    }
  }

  function exportCsv() {
    if (!report?.rows?.length) {
      toast.error('لا توجد بيانات');
      return;
    }
    const header = ['الكود', 'الحساب', 'مدين', 'دائن'];
    const lines = report.rows.map((r) =>
      [r.code, `"${r.name.replace(/"/g, '""')}"`, String(r.debit || 0), String(r.credit || 0)].join(','),
    );
    const bom = '\uFEFF';
    const blob = new Blob([bom + [header.join(','), ...lines].join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `trial-balance-${mode}-${from}_${to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success('تم التنزيل');
  }

  const modeMeta = MODES.find((m) => m.id === mode);
  const debitTotal = report?.totals.debit ?? 0;
  const creditTotal = report?.totals.credit ?? 0;
  const balanced = report?.balanced ?? Math.abs(debitTotal - creditTotal) < 0.005;

  if (!loaded) return <PageSkeleton />;

  return (
    <div className="space-y-4">
      <Card className="border-sky-100 bg-sky-50/70">
        <div className="space-y-2 text-sm leading-relaxed text-slate-800">
          <p className="text-base font-extrabold text-slate-900">ميزان المراجعة — جدول كل الأرصدة</p>
          <p>
            بعد تسجيل القيود، الميزان بيجمع أرصدة الحسابات ويتأكد إن <strong className="font-extrabold">إجمالي المدين = إجمالي الدائن</strong>.
            لو متوازن ده شرط أساسي… بس مش ضمان إن مفيش قيد على حساب غلط.
          </p>
          <p className="text-xs font-semibold text-slate-500">
            اضغط أي حساب لفتح دفتر أستاذه · اختار نوع الميزان من الأزرار تحت
          </p>
        </div>
      </Card>

      <Card>
        <CardHeader title="نوع الميزان" subtitle={modeMeta?.hint} icon={Scale} />
        <div className="mb-4 flex w-fit max-w-full flex-wrap rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setMode(m.id)}
              className={`inline-flex h-9 items-center rounded-lg px-3 text-[13px] font-bold transition ${mode === m.id ? 'bg-brand-700 text-white' : 'text-slate-500 hover:text-slate-800'}`}
            >
              {m.label}
            </button>
          ))}
        </div>

        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
          <div>
            <Label>من تاريخ</Label>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <Label>إلى تاريخ</Label>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div>
            <Label>حساب رئيسي / قسم</Label>
            <Select value={parentId} onChange={(e) => setParentId(e.target.value)}>
              <option value="">كل الدليل</option>
              {parents.map((a) => (
                <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
              ))}
            </Select>
          </div>
          <div>
            <Label>مركز تكلفة / مصنع</Label>
            <Select value={costCenterId} onChange={(e) => setCostCenterId(e.target.value)}>
              <option value="">الكل</option>
              {centers.filter((c) => c.isActive !== false).map((c) => (
                <option key={c.id} value={c.id}>{c.code} — {c.name}</option>
              ))}
            </Select>
          </div>
          <div className="flex flex-col justify-end gap-2 pb-1">
            <label className="inline-flex items-center gap-2 text-sm font-semibold text-slate-700">
              <input type="checkbox" checked={onlyWithMovement} onChange={(e) => setOnlyWithMovement(e.target.checked)} />
              حسابات لها حركة/رصيد فقط
            </label>
            <label className="inline-flex items-center gap-2 text-sm font-semibold text-slate-700">
              <input type="checkbox" checked={includeNonPostable} onChange={(e) => setIncludeNonPostable(e.target.checked)} />
              إظهار الحسابات الرئيسية
            </label>
          </div>
          <div className="flex flex-col justify-end gap-2 pb-1">
            <label className="inline-flex items-center gap-2 text-sm font-semibold text-slate-700">
              <input
                type="checkbox"
                checked={showCompare}
                onChange={(e) => {
                  const on = e.target.checked;
                  setShowCompare(on);
                  if (on) loadReport({ compare: true });
                  else setCompare(null);
                }}
              />
              مقارنة بفترة سابقة
            </label>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap gap-2">
          <Button type="button" disabled={busy} onClick={() => loadReport()}>عرض الميزان</Button>
          <Button type="button" variant="secondary" disabled={!report?.rows?.length} onClick={exportCsv}>
            <Download size={14} /> تصدير
          </Button>
        </div>
      </Card>

      {error && <Card><ErrorState text={error} onRetry={() => loadReport()} /></Card>}

      {report && (
        <>
          <div className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 ${balanced ? 'border-emerald-200 bg-emerald-50' : 'border-rose-200 bg-rose-50'}`}>
            <div className="text-sm font-bold">
              <div>إجمالي مدين: <span className="font-mono ltr" dir="ltr">{formatMoney(debitTotal)}</span></div>
              <div>إجمالي دائن: <span className="font-mono ltr" dir="ltr">{formatMoney(creditTotal)}</span></div>
            </div>
            <div className={`text-base font-extrabold ${balanced ? 'text-emerald-700' : 'text-rose-700'}`}>
              {balanced ? 'الميزان متوازن ✓' : `غير متوازن — فرق ${formatMoney(Math.abs(debitTotal - creditTotal))}`}
            </div>
          </div>

          {compare && (
            <Card className="border-violet-100 bg-violet-50/60">
              <p className="text-sm font-extrabold text-violet-950">الفترة السابقة</p>
              <p className="mt-1 text-xs font-semibold text-violet-800">
                {formatDate(compare.from || '')} → {formatDate(compare.to || '')}
                {' · '}مدين {formatMoney(compare.totals.debit)}
                {' · '}دائن {formatMoney(compare.totals.credit)}
                {' · '}{compare.balanced ? 'متوازن' : 'غير متوازن'}
              </p>
            </Card>
          )}

          <Card>
            <CardHeader
              title={`ميزان ${modeMeta?.label || ''}`}
              subtitle={`${formatDate(from)} → ${formatDate(to)} · ${report.rows.length} حساب`}
              icon={Scale}
            />
            {report.rows.length === 0 ? (
              <Empty text="لا توجد أرصدة حسب الفلاتر" hint="وسّع الفترة أو ألغِ «حسابات لها حركة فقط»" />
            ) : (
              <div className="overflow-auto rounded-xl border border-slate-200">
                <Table>
                  <thead>
                    <tr>
                      <Th>الكود</Th>
                      <Th>الحساب</Th>
                      <AmountTh>مدين</AmountTh>
                      <AmountTh>دائن</AmountTh>
                      {mode !== 'movement' && <AmountTh>حركة الفترة (م/د)</AmountTh>}
                    </tr>
                  </thead>
                  <tbody>
                    {report.rows.map((row) => (
                      <tr
                        key={row.accountId}
                        className={`cursor-pointer hover:bg-brand-50/60 ${ledgerAccountId === row.accountId ? 'bg-brand-50/80' : ''}`}
                        onClick={() => openLedger(row.accountId)}
                      >
                        <Td className="font-mono text-xs font-bold ltr text-left">{row.code}</Td>
                        <Td className="font-semibold text-slate-800">
                          {row.name}
                          {row.isPostable === false && <Badge tone="amber">رئيسي</Badge>}
                        </Td>
                        <AmountTd>{row.debit ? formatMoney(row.debit) : '—'}</AmountTd>
                        <AmountTd>{row.credit ? formatMoney(row.credit) : '—'}</AmountTd>
                        {mode !== 'movement' && (
                          <AmountTd className="text-xs font-medium text-slate-500">
                            {formatMoney(row.movementDebit || 0)} / {formatMoney(row.movementCredit || 0)}
                          </AmountTd>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
            <p className="mt-2 text-xs font-semibold text-slate-400">اضغط الحساب لفتح دفتر الأستاذ</p>
          </Card>
        </>
      )}

      {ledger && (
        <Card>
          <CardHeader
            title={`أستاذ ${ledger.account?.code} — ${ledger.account?.name}`}
            subtitle={`افتتاحي ${formatMoney(ledger.openingBalance)} · ختامي ${formatMoney(ledger.closingBalance)} · ${ledger.totals.movementCount} حركة`}
            icon={LineChart}
            actions={(
              <Button type="button" variant="ghost" size="sm" onClick={() => { setLedger(null); setLedgerAccountId(null); }}>
                إغلاق
              </Button>
            )}
          />
          <div className="max-h-[360px] overflow-auto rounded-xl border border-slate-200">
            <Table>
              <thead>
                <tr>
                  <Th>التاريخ</Th>
                  <Th>القيد</Th>
                  <Th>البيان</Th>
                  <AmountTh>مدين</AmountTh>
                  <AmountTh>دائن</AmountTh>
                  <Th>الرصيد</Th>
                </tr>
              </thead>
              <tbody>
                {ledger.rows.map((row, idx) => (
                  <tr key={`${row.entryId || 'o'}-${idx}`}>
                    <Td className="whitespace-nowrap text-slate-500">{formatDate(row.entryDate)}</Td>
                    <Td className="font-mono text-xs font-bold ltr text-left">
                      {row.kind === 'opening' ? 'افتتاحي' : row.number}
                    </Td>
                    <Td className="max-w-[200px] truncate">{row.description || '—'}</Td>
                    <AmountTd>{row.debit ? formatMoney(row.debit) : '—'}</AmountTd>
                    <AmountTd>{row.credit ? formatMoney(row.credit) : '—'}</AmountTd>
                    <AmountTd className="font-extrabold">{formatMoney(row.balance)}</AmountTd>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        </Card>
      )}
    </div>
  );
}
