import { useEffect, useState } from 'react';
import { Activity, Gauge } from 'lucide-react';
import { api, formatDate, formatMoney } from '../../lib/api';
import {
  Button, Card, CardHeader, Empty, ErrorState, Input, Label, PageSkeleton, todayIso,
} from '../../components/ui';

type Indicator = {
  key: string;
  label: string;
  value: number | null;
  unit: string;
  measures: string;
  hint: string;
};

type RatiosReport = {
  title?: string;
  from: string;
  to: string;
  indicators: Indicator[];
  inputs: Record<string, number>;
  tip?: string;
};

function monthStartIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

function formatValue(v: number | null, unit: string) {
  if (v == null) return '—';
  if (unit === '%') return `${v}%`;
  return String(v);
}

export function RatiosPanel() {
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [from, setFrom] = useState(monthStartIso);
  const [to, setTo] = useState(todayIso);
  const [report, setReport] = useState<RatiosReport | null>(null);

  async function load() {
    setBusy(true);
    setError('');
    try {
      const params = new URLSearchParams({ from, to });
      const data = await api<RatiosReport>(`/accounting/reports/ratios?${params}`);
      setReport(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل المؤشرات');
      setReport(null);
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!loaded) return <PageSkeleton />;

  return (
    <div className="space-y-4">
      <Card className="overflow-hidden border-0 bg-gradient-to-l from-slate-900 via-slate-800 to-slate-700 text-white shadow-lg">
        <div className="space-y-2 p-5 sm:p-6">
          <p className="text-lg font-extrabold">تحليل النسب والمؤشرات المالية</p>
          <p className="text-sm font-semibold text-slate-200">
            بدل مليون رقم — مؤشرات تلخّص وضع الشركة للإدارة: ربحية، سيولة، دوران، مديونية.
          </p>
          <ol className="list-decimal space-y-1 pr-5 text-xs font-semibold text-slate-300">
            <li>اختار من / إلى (شهر أو سنة).</li>
            <li>اضغط عرض واقرأ كل مؤشر: بيقس إيه + الرقم + جملة تفسير.</li>
            <li>مثال: هامش صافي 10% ≈ كل 100 مبيعات تحقق 10 صافي ربح.</li>
          </ol>
        </div>
      </Card>

      {error && <Card><ErrorState text={error} onRetry={() => load()} /></Card>}

      <Card>
        <CardHeader title="الفترة" subtitle="المبيعات من قائمة الدخل · المركز من الميزانية" icon={Gauge} />
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <Label>من</Label>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <Label>إلى</Label>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <Button type="button" disabled={busy} onClick={() => load()}>عرض المؤشرات</Button>
        </div>
      </Card>

      {report && (
        <>
          <p className="text-xs font-bold text-slate-500">
            {formatDate(report.from)} → {formatDate(report.to)}
            {report.tip ? ` · ${report.tip}` : ''}
          </p>

          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {report.indicators.map((ind) => (
              <Card key={ind.key} className="!p-4 border-slate-200">
                <div className="flex items-start justify-between gap-2">
                  <div className="text-xs font-bold text-slate-500">{ind.label}</div>
                  <Activity size={14} className="text-slate-300" />
                </div>
                <div className="mt-2 text-2xl font-extrabold tabular-nums ltr text-slate-900" dir="ltr">
                  {formatValue(ind.value, ind.unit)}
                  {ind.value != null && ind.unit === '×' && <span className="text-sm font-bold text-slate-400"> ×</span>}
                </div>
                <p className="mt-2 text-xs font-semibold text-slate-600">{ind.measures}</p>
                <p className="mt-1 text-[11px] font-semibold text-slate-400">{ind.hint}</p>
              </Card>
            ))}
          </div>

          <Card>
            <CardHeader title="الأرقام وراء المؤشرات" subtitle="شفافية الحساب" icon={Gauge} />
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4 text-sm font-semibold">
              <div>المبيعات: <span className="font-mono ltr" dir="ltr">{formatMoney(report.inputs.sales || 0)}</span></div>
              <div>تكلفة المبيعات: <span className="font-mono ltr" dir="ltr">{formatMoney(report.inputs.cogs || 0)}</span></div>
              <div>مجمل الربح: <span className="font-mono ltr" dir="ltr">{formatMoney(report.inputs.grossProfit || 0)}</span></div>
              <div>صافي الربح: <span className="font-mono ltr" dir="ltr">{formatMoney(report.inputs.netIncome || 0)}</span></div>
              <div>أصول متداولة: <span className="font-mono ltr" dir="ltr">{formatMoney(report.inputs.currentAssets || 0)}</span></div>
              <div>التزامات متداولة: <span className="font-mono ltr" dir="ltr">{formatMoney(report.inputs.currentLiabilities || 0)}</span></div>
              <div>المخزون: <span className="font-mono ltr" dir="ltr">{formatMoney(report.inputs.inventory || 0)}</span></div>
              <div>الذمم المدينة: <span className="font-mono ltr" dir="ltr">{formatMoney(report.inputs.arBalance || 0)}</span></div>
            </div>
          </Card>
        </>
      )}

      {!report && !error && <Card><Empty text="اختار الفترة واضغط عرض" /></Card>}
    </div>
  );
}
