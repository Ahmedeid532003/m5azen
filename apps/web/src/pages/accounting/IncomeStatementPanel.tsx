import { useEffect, useState } from 'react';
import { Coins, Download, TrendingDown, TrendingUp } from 'lucide-react';
import { api, formatDate, formatMoney } from '../../lib/api';
import { useToast } from '../../lib/feedback';
import {
  Badge, Button, Card, CardHeader, Empty, ErrorState, Input, Label,
  PageSkeleton, Select, Table, Td, Th, todayIso,
} from '../../components/ui';

type Stage = {
  key: string;
  label: string;
  amount: number;
  emphasis: 'normal' | 'subtotal' | 'total';
  pctOfSales?: number | null;
};

type DetailRow = {
  accountId: string;
  code: string;
  name: string;
  section: string;
  amount: number;
  type: string;
};

type IncomeReport = {
  from: string | null;
  to: string | null;
  costCenter?: { id: string; code: string; name: string } | null;
  allocationNote?: string;
  stages: Stage[];
  sections: {
    sales: number;
    cogs: number;
    grossProfit: number;
    operatingProfit: number;
    profitBeforeTax: number;
    netIncome: number;
  };
  margins: {
    grossPct: number | null;
    operatingPct: number | null;
    netPct: number | null;
  };
  detailRows: DetailRow[];
  netIncome: number;
  revenue: number;
  expense: number;
};

type CostCenter = { id: string; code: string; name: string; isActive?: boolean };

function monthStartIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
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

function asList<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object') {
    const obj = payload as { items?: T[] };
    return obj.items || [];
  }
  return [];
}

const SECTION_LABEL: Record<string, string> = {
  sales: 'مبيعات',
  other_income: 'إيرادات أخرى',
  cogs: 'تكلفة البضاعة',
  admin: 'إدارية',
  operating: 'تشغيلية',
  marketing: 'تسويقية',
  finance: 'تمويلية',
  tax: 'ضريبة',
};

export function IncomeStatementPanel() {
  const toast = useToast();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [from, setFrom] = useState(monthStartIso);
  const [to, setTo] = useState(todayIso);
  const [costCenterId, setCostCenterId] = useState('');
  const [centers, setCenters] = useState<CostCenter[]>([]);
  const [report, setReport] = useState<IncomeReport | null>(null);
  const [compare, setCompare] = useState<IncomeReport | null>(null);
  const [showCompare, setShowCompare] = useState(false);
  const [showDetails, setShowDetails] = useState(false);

  async function load(opts?: { compare?: boolean }) {
    setBusy(true);
    setError('');
    try {
      const params = new URLSearchParams({ from, to });
      if (costCenterId) params.set('costCenterId', costCenterId);
      const data = await api<IncomeReport>(`/accounting/reports/income-statement?${params}`);
      setReport(data);

      if (opts?.compare ?? showCompare) {
        const prev = shiftPeriod(from, to);
        const prevParams = new URLSearchParams({ from: prev.from, to: prev.to });
        if (costCenterId) prevParams.set('costCenterId', costCenterId);
        const prevData = await api<IncomeReport>(`/accounting/reports/income-statement?${prevParams}`);
        setCompare(prevData);
      } else {
        setCompare(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل قائمة الدخل');
      setReport(null);
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }

  useEffect(() => {
    api<unknown>('/accounting/cost-centers')
      .then((data) => setCenters(asList<CostCenter>(data)))
      .catch(() => null)
      .finally(() => load());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function exportCsv() {
    if (!report?.stages?.length) {
      toast.error('لا توجد بيانات');
      return;
    }
    const lines = [
      ['البند', 'المبلغ'].join(','),
      ...report.stages.map((s) => `"${s.label}",${s.amount}`),
    ];
    const bom = '\uFEFF';
    const blob = new Blob([bom + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `income-statement-${from}_${to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success('تم التنزيل');
  }

  if (!loaded) return <PageSkeleton />;

  const profit = report?.netIncome ?? 0;
  const isProfit = profit >= 0;

  return (
    <div className="space-y-4">
      <Card className="border-sky-100 bg-sky-50/70">
        <div className="space-y-2 text-sm leading-relaxed text-slate-800">
          <p className="text-base font-extrabold text-slate-900">قائمة الدخل — كسبت ولا خسرت؟</p>
          <p>
            بتمرّ على مراحل الربح: المبيعات → التكلفة → مجمل الربح → المصروفات → الربح التشغيلي → التمويل والضريبة →
            <strong className="font-extrabold"> صافي الربح</strong>.
          </p>
          <p className="text-xs font-semibold text-slate-500">
            فلتر المصنع/الفرع عبر مركز التكلفة يعرض المربوط مباشرة فقط — التكاليف المشتركة تحتاج سياسة توزيع.
          </p>
        </div>
      </Card>

      <Card>
        <CardHeader title="نطاق التقرير" subtitle="الفترة · المصنع/الفرع · المقارنة" icon={Coins} />
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <Label>من تاريخ</Label>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <Label>إلى تاريخ</Label>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div>
            <Label>مصنع / فرع / قطاع (مركز تكلفة)</Label>
            <Select value={costCenterId} onChange={(e) => setCostCenterId(e.target.value)}>
              <option value="">الشركة بالكامل</option>
              {centers.filter((c) => c.isActive !== false).map((c) => (
                <option key={c.id} value={c.id}>{c.code} — {c.name}</option>
              ))}
            </Select>
          </div>
          <div className="flex flex-col justify-end gap-2 pb-1">
            <label className="inline-flex items-center gap-2 text-sm font-semibold text-slate-700">
              <input
                type="checkbox"
                checked={showCompare}
                onChange={(e) => {
                  const on = e.target.checked;
                  setShowCompare(on);
                  if (on) load({ compare: true });
                  else setCompare(null);
                }}
              />
              مقارنة بالفترة السابقة
            </label>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button type="button" disabled={busy} onClick={() => load()}>عرض قائمة الدخل</Button>
          <Button type="button" variant="secondary" disabled={!report} onClick={exportCsv}>
            <Download size={14} /> تصدير
          </Button>
          <Button type="button" variant="ghost" disabled={!report} onClick={() => setShowDetails((v) => !v)}>
            {showDetails ? 'إخفاء تفاصيل الحسابات' : 'تفاصيل الحسابات'}
          </Button>
        </div>
      </Card>

      {error && <Card><ErrorState text={error} onRetry={() => load()} /></Card>}

      {report && (
        <>
          <div className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-4 ${isProfit ? 'border-emerald-200 bg-emerald-50' : 'border-rose-200 bg-rose-50'}`}>
            <div>
              <div className="text-xs font-bold text-slate-500">
                {formatDate(from)} → {formatDate(to)}
                {report.costCenter ? ` · ${report.costCenter.code} ${report.costCenter.name}` : ' · الشركة بالكامل'}
              </div>
              <div className={`mt-1 flex items-center gap-2 text-xl font-extrabold ${isProfit ? 'text-emerald-800' : 'text-rose-800'}`}>
                {isProfit ? <TrendingUp size={22} /> : <TrendingDown size={22} />}
                {isProfit ? 'صافي ربح' : 'صافي خسارة'}: {formatMoney(Math.abs(profit))}
              </div>
            </div>
            <div className="flex flex-wrap gap-2 text-xs font-bold">
              {report.margins.grossPct != null && <Badge tone="slate">مجمل {report.margins.grossPct}%</Badge>}
              {report.margins.operatingPct != null && <Badge tone="slate">تشغيلي {report.margins.operatingPct}%</Badge>}
              {report.margins.netPct != null && <Badge tone={isProfit ? 'emerald' : 'rose'}>صافي {report.margins.netPct}%</Badge>}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Card className="!p-4">
              <div className="text-xs font-bold text-slate-500">المبيعات</div>
              <div className="mt-1 text-lg font-extrabold tabular-nums ltr" dir="ltr">{formatMoney(report.sections.sales)}</div>
            </Card>
            <Card className="!p-4">
              <div className="text-xs font-bold text-slate-500">مجمل الربح</div>
              <div className="mt-1 text-lg font-extrabold tabular-nums ltr" dir="ltr">{formatMoney(report.sections.grossProfit)}</div>
            </Card>
            <Card className="!p-4">
              <div className="text-xs font-bold text-slate-500">الربح التشغيلي</div>
              <div className="mt-1 text-lg font-extrabold tabular-nums ltr" dir="ltr">{formatMoney(report.sections.operatingProfit)}</div>
            </Card>
            <Card className="!p-4">
              <div className="text-xs font-bold text-slate-500">صافي الربح</div>
              <div className={`mt-1 text-lg font-extrabold tabular-nums ltr ${isProfit ? 'text-emerald-700' : 'text-rose-700'}`} dir="ltr">
                {formatMoney(report.sections.netIncome)}
              </div>
            </Card>
          </div>

          {compare && (
            <Card className="border-violet-100 bg-violet-50/60">
              <p className="text-sm font-extrabold text-violet-950">مقارنة بالفترة السابقة</p>
              <p className="mt-1 text-xs font-semibold text-violet-800">
                {formatDate(compare.from || '')} → {formatDate(compare.to || '')}
                {' · '}صافي {formatMoney(compare.netIncome)}
                {' · '}فرق{' '}
                <span className="font-mono ltr" dir="ltr">{formatMoney(report.netIncome - compare.netIncome)}</span>
              </p>
            </Card>
          )}

          <Card>
            <CardHeader
              title="مراحل قائمة الدخل"
              subtitle="من المبيعات إلى صافي الربح"
              icon={Coins}
            />
            <div className="overflow-auto rounded-xl border border-slate-200">
              <Table>
                <thead>
                  <tr>
                    <Th>البند</Th>
                    <Th>المبلغ</Th>
                    <Th>% من المبيعات</Th>
                  </tr>
                </thead>
                <tbody>
                  {report.stages.map((stage) => {
                    if (stage.key === 'other_income' && !stage.amount) return null;
                    if (['admin', 'operating', 'marketing', 'finance', 'tax'].includes(stage.key) && !stage.amount) return null;
                    const strong = stage.emphasis !== 'normal';
                    return (
                      <tr
                        key={stage.key}
                        className={
                          stage.emphasis === 'total'
                            ? 'bg-emerald-50/80'
                            : stage.emphasis === 'subtotal'
                              ? 'bg-slate-50'
                              : undefined
                        }
                      >
                        <Td className={strong ? 'font-extrabold text-slate-900' : 'font-semibold text-slate-700'}>
                          {stage.label}
                        </Td>
                        <Td className={`tabular-nums ltr text-left ${strong ? 'font-extrabold' : 'font-bold'} ${stage.amount < 0 ? 'text-rose-700' : ''}`}>
                          <span dir="ltr">{formatMoney(stage.amount)}</span>
                        </Td>
                        <Td className="text-slate-500 tabular-nums">
                          {stage.pctOfSales != null ? `${stage.pctOfSales}%` : '—'}
                        </Td>
                      </tr>
                    );
                  })}
                </tbody>
              </Table>
            </div>
            {report.allocationNote && (
              <p className="mt-3 text-xs font-semibold leading-relaxed text-slate-500">{report.allocationNote}</p>
            )}
          </Card>

          {showDetails && (
            <Card>
              <CardHeader title="تفاصيل الحسابات" subtitle={`${report.detailRows.length} حساب له حركة`} icon={Coins} />
              {report.detailRows.length === 0 ? (
                <Empty text="لا توجد حركات إيراد/مصروف في الفترة" />
              ) : (
                <div className="overflow-auto rounded-xl border border-slate-200">
                  <Table>
                    <thead>
                      <tr>
                        <Th>القسم</Th>
                        <Th>الكود</Th>
                        <Th>الحساب</Th>
                        <Th>المبلغ</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.detailRows.map((row) => (
                        <tr key={row.accountId}>
                          <Td><Badge tone="slate">{SECTION_LABEL[row.section] || row.section}</Badge></Td>
                          <Td className="font-mono text-xs font-bold ltr text-left">{row.code}</Td>
                          <Td className="font-semibold">{row.name}</Td>
                          <Td className="font-bold tabular-nums ltr text-left"><span dir="ltr">{formatMoney(row.amount)}</span></Td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                </div>
              )}
            </Card>
          )}
        </>
      )}
    </div>
  );
}
