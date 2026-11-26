import { useEffect, useState } from 'react';
import { Download, Scale } from 'lucide-react';
import { api, formatDate, formatMoney } from '../../lib/api';
import { useToast } from '../../lib/feedback';
import {
  Badge, Button, Card, CardHeader, Empty, ErrorState, Input, Label,
  PageSkeleton, Table, Td, Th, todayIso,
} from '../../components/ui';

type BsLine = {
  accountId: string;
  code: string;
  name: string;
  amount: number;
  bucket?: string;
};

type BalanceSheetReport = {
  title?: string;
  asOf: string | null;
  assets: BsLine[];
  liabilities: BsLine[];
  equity: BsLine[];
  netIncome: number;
  groups: {
    currentAssets: BsLine[];
    nonCurrentAssets: BsLine[];
    currentLiabilities: BsLine[];
    nonCurrentLiabilities: BsLine[];
    equityLines: BsLine[];
  };
  subtotals: {
    currentAssets: number;
    nonCurrentAssets: number;
    currentLiabilities: number;
    nonCurrentLiabilities: number;
    equityCapital: number;
  };
  totals: {
    assets: number;
    liabilities: number;
    equity: number;
    liabilitiesAndEquity: number;
    balanced: boolean;
  };
  analysis: {
    workingCapital: number;
    currentRatio: number | null;
    debtToAssets: number | null;
    equityRatio: number | null;
    debtToEquity: number | null;
  };
};

function SectionTable({
  title,
  rows,
  total,
  totalLabel,
}: {
  title: string;
  rows: BsLine[];
  total: number;
  totalLabel?: string;
}) {
  return (
    <div>
      <p className="mb-2 text-sm font-extrabold text-slate-800">{title}</p>
      {rows.length === 0 ? (
        <p className="text-sm text-slate-400">لا توجد بنود</p>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>الكود</Th>
              <Th>البند</Th>
              <Th>المبلغ</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.accountId || row.code}>
                <Td className="font-mono text-xs font-bold ltr text-left">{row.code}</Td>
                <Td className="font-semibold text-slate-800">{row.name}</Td>
                <Td className="font-bold tabular-nums ltr text-left">
                  <span dir="ltr">{formatMoney(row.amount)}</span>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <p className="mt-2 text-sm font-extrabold">
        {totalLabel || 'الإجمالي'}: <span className="font-mono ltr" dir="ltr">{formatMoney(total)}</span>
      </p>
    </div>
  );
}

export function BalanceSheetPanel() {
  const toast = useToast();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [asOf, setAsOf] = useState(todayIso());
  const [compareAsOf, setCompareAsOf] = useState('');
  const [showCompare, setShowCompare] = useState(false);
  const [report, setReport] = useState<BalanceSheetReport | null>(null);
  const [compare, setCompare] = useState<BalanceSheetReport | null>(null);

  async function load(opts?: { compare?: boolean }) {
    setBusy(true);
    setError('');
    try {
      const params = asOf ? new URLSearchParams({ asOf }) : new URLSearchParams();
      const data = await api<BalanceSheetReport>(`/accounting/reports/balance-sheet?${params}`);
      setReport(data);

      const doCompare = opts?.compare ?? showCompare;
      if (doCompare && compareAsOf) {
        const prev = await api<BalanceSheetReport>(
          `/accounting/reports/balance-sheet?asOf=${encodeURIComponent(compareAsOf)}`,
        );
        setCompare(prev);
      } else {
        setCompare(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل قائمة المركز المالي');
      setReport(null);
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }

  useEffect(() => {
    // تاريخ مقارنة افتراضي: قبل شهر
    const d = new Date();
    d.setMonth(d.getMonth() - 1);
    setCompareAsOf(d.toISOString().slice(0, 10));
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function exportCsv() {
    if (!report) {
      toast.error('لا توجد بيانات');
      return;
    }
    const lines = [
      'القسم,الكود,البند,المبلغ',
      ...report.groups.currentAssets.map((r) => `أصول متداولة,${r.code},"${r.name}",${r.amount}`),
      ...report.groups.nonCurrentAssets.map((r) => `أصول غير متداولة,${r.code},"${r.name}",${r.amount}`),
      ...report.groups.currentLiabilities.map((r) => `التزامات متداولة,${r.code},"${r.name}",${r.amount}`),
      ...report.groups.nonCurrentLiabilities.map((r) => `التزامات غير متداولة,${r.code},"${r.name}",${r.amount}`),
      ...report.groups.equityLines.map((r) => `حقوق ملكية,${r.code},"${r.name}",${r.amount}`),
      `حقوق ملكية,—,صافي ربح الفترة,${report.netIncome}`,
    ];
    const bom = '\uFEFF';
    const blob = new Blob([bom + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `balance-sheet-${asOf || 'all'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success('تم التنزيل');
  }

  if (!loaded) return <PageSkeleton />;

  const balanced = report?.totals.balanced ?? false;

  return (
    <div className="space-y-4">
      <Card className="border-sky-100 bg-sky-50/70">
        <div className="space-y-2 text-sm leading-relaxed text-slate-800">
          <p className="text-base font-extrabold text-slate-900">قائمة المركز المالي (الميزانية العمومية)</p>
          <p>
            بتجاوب على سؤال واحد: الشركة وضعها المالي عامل إزاي{' '}
            <strong className="font-extrabold">في لحظة محددة</strong>؟
            أصولها إيه، عليها إيه، وحقوق الملاك كام — مش خلال شهر أو سنة زي قائمة الدخل.
          </p>
          <ol className="list-decimal space-y-1 pr-5 text-xs font-semibold text-slate-600">
            <li>اختار «حتى تاريخ» (مثلاً آخر الشهر أو آخر السنة).</li>
            <li>اضغط «عرض المركز المالي» وشوف الأصول شمال والالتزامات والملكية يمين.</li>
            <li>فعّل «مقارنة بتاريخ سابق» لو عايز تعرف التغيّر (نمو أصول؟ زيادة ديون؟).</li>
            <li>اقرأ النسب فوق: رأس المال العامل والسيولة والمديونية — دي بتلخّص الصحة المالية بسرعة.</li>
          </ol>
          <p className="text-xs font-semibold text-slate-500">
            فايدتها: ممكن تحقق أرباح ومعاك مديونية كبيرة، أو مخزون ضخم وسيولة ضعيفة — القائمة بتكشف الصورة كاملة.
          </p>
        </div>
      </Card>

      <Card>
        <CardHeader title="تاريخ المركز المالي" subtitle="لحظة زمنية واحدة" icon={Scale} />
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <Label>حتى تاريخ</Label>
            <Input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
          </div>
          <div className="flex flex-col justify-end gap-2 pb-1 lg:col-span-2">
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
              مقارنة بتاريخ سابق
            </label>
            {showCompare && (
              <div>
                <Label>تاريخ المقارنة</Label>
                <Input type="date" value={compareAsOf} onChange={(e) => setCompareAsOf(e.target.value)} />
              </div>
            )}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button type="button" disabled={busy} onClick={() => load()}>عرض المركز المالي</Button>
          <Button type="button" variant="secondary" disabled={!report} onClick={exportCsv}>
            <Download size={14} /> تصدير
          </Button>
        </div>
      </Card>

      {error && <Card><ErrorState text={error} onRetry={() => load()} /></Card>}

      {report && (
        <>
          <div className={`rounded-xl border px-4 py-3 ${balanced ? 'border-emerald-200 bg-emerald-50' : 'border-rose-200 bg-rose-50'}`}>
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm font-bold">
              <div>
                حتى {report.asOf ? formatDate(report.asOf) : 'آخر القيود'}
                {' · '}أصول <span className="font-mono ltr" dir="ltr">{formatMoney(report.totals.assets)}</span>
                {' = '}التزامات+ملكية{' '}
                <span className="font-mono ltr" dir="ltr">{formatMoney(report.totals.liabilitiesAndEquity)}</span>
              </div>
              <div className={`text-base font-extrabold ${balanced ? 'text-emerald-700' : 'text-rose-700'}`}>
                {balanced ? 'المعادلة متوازنة ✓' : 'غير متوازنة'}
              </div>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Card className="!p-4">
              <div className="text-xs font-bold text-slate-500">صافي رأس المال العامل</div>
              <div className={`mt-1 text-lg font-extrabold tabular-nums ltr ${report.analysis.workingCapital >= 0 ? 'text-emerald-700' : 'text-rose-700'}`} dir="ltr">
                {formatMoney(report.analysis.workingCapital)}
              </div>
              <div className="mt-1 text-[11px] font-semibold text-slate-400">أصول متداولة − التزامات متداولة</div>
            </Card>
            <Card className="!p-4">
              <div className="text-xs font-bold text-slate-500">نسبة التداول (سيولة)</div>
              <div className="mt-1 text-lg font-extrabold tabular-nums ltr" dir="ltr">
                {report.analysis.currentRatio != null ? report.analysis.currentRatio : '—'}
              </div>
              <div className="mt-1 text-[11px] font-semibold text-slate-400">أصول متداولة ÷ التزامات متداولة</div>
            </Card>
            <Card className="!p-4">
              <div className="text-xs font-bold text-slate-500">المديونية / الأصول</div>
              <div className="mt-1 text-lg font-extrabold tabular-nums ltr" dir="ltr">
                {report.analysis.debtToAssets != null ? report.analysis.debtToAssets : '—'}
              </div>
              <div className="mt-1 text-[11px] font-semibold text-slate-400">كل ما ارتفعت زادت الاعتماد على الديون</div>
            </Card>
            <Card className="!p-4">
              <div className="text-xs font-bold text-slate-500">حقوق الملكية / الأصول</div>
              <div className="mt-1 text-lg font-extrabold tabular-nums ltr" dir="ltr">
                {report.analysis.equityRatio != null ? report.analysis.equityRatio : '—'}
              </div>
              <div className="mt-1 text-[11px] font-semibold text-slate-400">نسبة تمويل الملاك</div>
            </Card>
          </div>

          {compare && (
            <Card className="border-violet-100 bg-violet-50/60">
              <p className="text-sm font-extrabold text-violet-950">
                مقارنة مع {compare.asOf ? formatDate(compare.asOf) : 'تاريخ سابق'}
              </p>
              <div className="mt-2 grid gap-2 sm:grid-cols-3 text-xs font-semibold text-violet-900">
                <div>
                  الأصول: {formatMoney(compare.totals.assets)} → {formatMoney(report.totals.assets)}
                  {' '}(<span className="font-mono ltr" dir="ltr">{formatMoney(report.totals.assets - compare.totals.assets)}</span>)
                </div>
                <div>
                  الالتزامات: {formatMoney(compare.totals.liabilities)} → {formatMoney(report.totals.liabilities)}
                  {' '}(<span className="font-mono ltr" dir="ltr">{formatMoney(report.totals.liabilities - compare.totals.liabilities)}</span>)
                </div>
                <div>
                  الملكية: {formatMoney(compare.totals.equity)} → {formatMoney(report.totals.equity)}
                  {' '}(<span className="font-mono ltr" dir="ltr">{formatMoney(report.totals.equity - compare.totals.equity)}</span>)
                </div>
              </div>
            </Card>
          )}

          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader title="الأصول" subtitle={`إجمالي ${formatMoney(report.totals.assets)}`} icon={Scale} />
              <div className="space-y-5">
                <SectionTable
                  title="أصول متداولة"
                  rows={report.groups.currentAssets}
                  total={report.subtotals.currentAssets}
                />
                <SectionTable
                  title="أصول غير متداولة"
                  rows={report.groups.nonCurrentAssets}
                  total={report.subtotals.nonCurrentAssets}
                />
              </div>
            </Card>

            <Card>
              <CardHeader
                title="الالتزامات وحقوق الملكية"
                subtitle={`إجمالي ${formatMoney(report.totals.liabilitiesAndEquity)}`}
                icon={Scale}
              />
              <div className="space-y-5">
                <SectionTable
                  title="التزامات متداولة"
                  rows={report.groups.currentLiabilities}
                  total={report.subtotals.currentLiabilities}
                />
                <SectionTable
                  title="التزامات غير متداولة"
                  rows={report.groups.nonCurrentLiabilities}
                  total={report.subtotals.nonCurrentLiabilities}
                />
                <div>
                  <p className="mb-2 text-sm font-extrabold text-slate-800">حقوق الملكية</p>
                  {report.groups.equityLines.length === 0 && !report.netIncome ? (
                    <p className="text-sm text-slate-400">لا توجد بنود</p>
                  ) : (
                    <Table>
                      <thead>
                        <tr><Th>الكود</Th><Th>البند</Th><Th>المبلغ</Th></tr>
                      </thead>
                      <tbody>
                        {report.groups.equityLines.map((row) => (
                          <tr key={row.accountId || row.code}>
                            <Td className="font-mono text-xs font-bold ltr text-left">{row.code}</Td>
                            <Td className="font-semibold">{row.name}</Td>
                            <Td className="font-bold tabular-nums ltr text-left"><span dir="ltr">{formatMoney(row.amount)}</span></Td>
                          </tr>
                        ))}
                        <tr className="bg-slate-50">
                          <Td className="font-mono text-xs text-slate-400">—</Td>
                          <Td className="font-semibold">
                            صافي ربح / خسارة الفترة حتى التاريخ
                            <Badge tone={report.netIncome >= 0 ? 'emerald' : 'rose'}>
                              {report.netIncome >= 0 ? 'ربح' : 'خسارة'}
                            </Badge>
                          </Td>
                          <Td className="font-extrabold tabular-nums ltr text-left">
                            <span dir="ltr">{formatMoney(report.netIncome)}</span>
                          </Td>
                        </tr>
                      </tbody>
                    </Table>
                  )}
                  <p className="mt-2 text-sm font-extrabold">
                    إجمالي حقوق الملكية: <span className="font-mono ltr" dir="ltr">{formatMoney(report.totals.equity)}</span>
                  </p>
                </div>
              </div>
            </Card>
          </div>

          {report.analysis.debtToEquity != null && (
            <p className="text-xs font-semibold text-slate-500">
              الدين إلى حقوق الملكية: <span className="font-mono ltr" dir="ltr">{report.analysis.debtToEquity}</span>
              {' '}— لو الرقم كبير فالتمويل معتمد على الديون أكتر من رأس المال.
            </p>
          )}
        </>
      )}

      {!report && !error && (
        <Card><Empty text="اختار تاريخ واضغط عرض" /></Card>
      )}
    </div>
  );
}
