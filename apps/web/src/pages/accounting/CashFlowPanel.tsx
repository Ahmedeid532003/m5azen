import { useEffect, useState } from 'react';
import { Building2, Calculator, Download, Landmark, Wallet } from 'lucide-react';
import { api, formatDate, formatMoney } from '../../lib/api';
import { useToast } from '../../lib/feedback';
import {
  Badge, Button, Card, CardHeader, Empty, ErrorState, Input, Label,
  PageSkeleton, Select, StatCard, Table, Td, Th, todayIso,
} from '../../components/ui';

type CfLine = {
  key: string;
  label: string;
  amount: number;
  section: string;
};

type CashFlowReport = {
  title?: string;
  from: string | null;
  to: string | null;
  method: 'direct' | 'indirect';
  methodLabel: string;
  sections: {
    operating: { label: string; total: number; lines: CfLine[] };
    investing: { label: string; total: number; lines: CfLine[] };
    financing: { label: string; total: number; lines: CfLine[] };
  };
  cash: {
    opening: number;
    closing: number;
    netChange: number;
    accounts: { accountId: string; code: string; name: string; amount: number }[];
  };
  totals: {
    operating: number;
    investing: number;
    financing: number;
    activities: number;
    netCashChange: number;
    reconciled: boolean;
  };
  note?: string;
  netIncome: number;
  operatingCash: number;
  investingCash: number;
  financingCash: number;
  netCashChange: number;
};

function monthStartIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

function SectionBlock({
  title,
  total,
  lines,
  tone,
}: {
  title: string;
  total: number;
  lines: CfLine[];
  tone: 'brand' | 'amber' | 'emerald';
}) {
  const toneClass =
    tone === 'brand'
      ? 'border-sky-100 bg-sky-50/50'
      : tone === 'amber'
        ? 'border-amber-100 bg-amber-50/50'
        : 'border-emerald-100 bg-emerald-50/50';
  return (
    <Card className={toneClass}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-extrabold text-slate-900">{title}</p>
        <span className={`text-base font-extrabold tabular-nums ltr ${total >= 0 ? 'text-emerald-700' : 'text-rose-700'}`} dir="ltr">
          {formatMoney(total)}
        </span>
      </div>
      {lines.length === 0 ? (
        <p className="text-sm text-slate-400">لا توجد بنود في الفترة</p>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>البند</Th>
              <Th>التدفق</Th>
            </tr>
          </thead>
          <tbody>
            {lines.map((row) => (
              <tr key={row.key}>
                <Td className="font-semibold text-slate-800">{row.label}</Td>
                <Td className={`font-bold tabular-nums ltr text-left ${row.amount >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                  <span dir="ltr">{formatMoney(row.amount)}</span>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

export function CashFlowPanel() {
  const toast = useToast();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [from, setFrom] = useState(monthStartIso);
  const [to, setTo] = useState(todayIso);
  const [method, setMethod] = useState<'indirect' | 'direct'>('indirect');
  const [report, setReport] = useState<CashFlowReport | null>(null);

  async function load() {
    setBusy(true);
    setError('');
    try {
      const params = new URLSearchParams({ from, to, method });
      const data = await api<CashFlowReport>(`/accounting/reports/cash-flow?${params}`);
      setReport(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل قائمة التدفقات النقدية');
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

  function exportCsv() {
    if (!report) {
      toast.error('لا توجد بيانات');
      return;
    }
    const rows = [
      'القسم,البند,المبلغ',
      ...report.sections.operating.lines.map((r) => `تشغيل,"${r.label}",${r.amount}`),
      `تشغيل,إجمالي التشغيل,${report.sections.operating.total}`,
      ...report.sections.investing.lines.map((r) => `استثمار,"${r.label}",${r.amount}`),
      `استثمار,إجمالي الاستثمار,${report.sections.investing.total}`,
      ...report.sections.financing.lines.map((r) => `تمويل,"${r.label}",${r.amount}`),
      `تمويل,إجمالي التمويل,${report.sections.financing.total}`,
      `صافي,صافي التغير في النقد,${report.totals.netCashChange}`,
    ];
    const bom = '\uFEFF';
    const blob = new Blob([bom + rows.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cash-flow-${method}-${from}_${to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success('تم التنزيل');
  }

  if (!loaded) return <PageSkeleton />;

  return (
    <div className="space-y-4">
      <Card className="border-sky-100 bg-sky-50/70">
        <div className="space-y-2 text-sm leading-relaxed text-slate-800">
          <p className="text-base font-extrabold text-slate-900">قائمة التدفقات النقدية</p>
          <p>
            مختلفة عن قائمة الدخل تمامًا: بتجاوب{' '}
            <strong className="font-extrabold">الفلوس دخلت وخرجت إزاي خلال الفترة؟</strong>
            ممكن تكون كسبان على الورق والسيولة ضعيفة — زي مبيعات بمليون وتحصيل 300 ألف فقط.
          </p>
          <ol className="list-decimal space-y-1 pr-5 text-xs font-semibold text-slate-600">
            <li>اختار من / إلى (الشهر أو السنة).</li>
            <li>اختار الطريقة: غير مباشرة (من صافي الربح) أو مباشرة (تحصيلات ومدفوعات).</li>
            <li>اضغط «عرض» وشوف التشغيل → الاستثمار → التمويل → صافي تغيّر النقد.</li>
            <li>قارن صافي التغيّر مع رصيد الخزائن والبنوك في أسفل التقرير.</li>
          </ol>
          <p className="text-xs font-semibold text-slate-500">
            فايدتها: تعرف هل التشغيل بيولّد نقد؟ وهل الفلوس رايحة لمعدات (استثمار) ولا قروض ورأس مال (تمويل)؟
          </p>
        </div>
      </Card>

      <Card>
        <CardHeader title="نطاق التقرير" subtitle="الفترة · الطريقة المحاسبية" icon={Wallet} />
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
            <Label>طريقة الإعداد</Label>
            <Select value={method} onChange={(e) => setMethod(e.target.value as 'direct' | 'indirect')}>
              <option value="indirect">غير مباشرة (من صافي الربح)</option>
              <option value="direct">مباشرة (تحصيلات ومدفوعات)</option>
            </Select>
          </div>
        </div>
        <p className="mt-2 text-xs font-semibold text-slate-500">
          {method === 'indirect'
            ? 'غير مباشرة: تبدأ من صافي الربح، تضيف الإهلاك، وتعدّل تغيّر العملاء والمخزون والموردين.'
            : 'مباشرة: تعرض تحصيلات العملاء ومدفوعات الموردين والمرتبات من حركة الخزائن فعليًا.'}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button type="button" disabled={busy} onClick={() => load()}>عرض التدفقات</Button>
          <Button type="button" variant="secondary" disabled={!report} onClick={exportCsv}>
            <Download size={14} /> تصدير
          </Button>
        </div>
      </Card>

      {error && <Card><ErrorState text={error} onRetry={() => load()} /></Card>}

      {report && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs font-bold text-slate-600">
            <Badge tone="sky">{report.methodLabel}</Badge>
            <span>
              {report.from ? formatDate(report.from) : '…'} → {report.to ? formatDate(report.to) : '…'}
            </span>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard label="التشغيل" value={formatMoney(report.totals.operating)} icon={Calculator} tone="brand" />
            <StatCard label="الاستثمار" value={formatMoney(report.totals.investing)} icon={Building2} tone="amber" />
            <StatCard label="التمويل" value={formatMoney(report.totals.financing)} icon={Landmark} tone="emerald" />
            <StatCard
              label="صافي تغيّر النقد"
              value={formatMoney(report.totals.netCashChange)}
              icon={Wallet}
              tone={report.totals.netCashChange >= 0 ? 'emerald' : 'rose'}
            />
          </div>

          <SectionBlock
            title="1) أنشطة التشغيل"
            total={report.sections.operating.total}
            lines={report.sections.operating.lines}
            tone="brand"
          />
          <SectionBlock
            title="2) أنشطة الاستثمار"
            total={report.sections.investing.total}
            lines={report.sections.investing.lines}
            tone="amber"
          />
          <SectionBlock
            title="3) أنشطة التمويل"
            total={report.sections.financing.total}
            lines={report.sections.financing.lines}
            tone="emerald"
          />

          <Card>
            <CardHeader title="حركة النقد (خزائن وبنوك)" subtitle="افتتاحي → تغيّر → ختامي" icon={Wallet} />
            <div className="grid gap-3 sm:grid-cols-3 mb-4">
              <div className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2">
                <div className="text-xs font-bold text-slate-500">رصيد أول المدة</div>
                <div className="mt-1 text-lg font-extrabold tabular-nums ltr" dir="ltr">{formatMoney(report.cash.opening)}</div>
              </div>
              <div className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2">
                <div className="text-xs font-bold text-slate-500">صافي التغيّر</div>
                <div className={`mt-1 text-lg font-extrabold tabular-nums ltr ${report.cash.netChange >= 0 ? 'text-emerald-700' : 'text-rose-700'}`} dir="ltr">
                  {formatMoney(report.cash.netChange)}
                </div>
              </div>
              <div className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2">
                <div className="text-xs font-bold text-slate-500">رصيد آخر المدة</div>
                <div className="mt-1 text-lg font-extrabold tabular-nums ltr" dir="ltr">{formatMoney(report.cash.closing)}</div>
              </div>
            </div>

            <div className={`mb-3 rounded-xl border px-3 py-2 text-sm font-bold ${report.totals.reconciled ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-amber-200 bg-amber-50 text-amber-900'}`}>
              {report.totals.reconciled
                ? 'تشغيل + استثمار + تمويل = صافي تغيّر حسابات النقد ✓'
                : `فرق تسوية: الأنشطة ${formatMoney(report.totals.activities)} مقابل تغيّر النقد ${formatMoney(report.totals.netCashChange)} (شائع مع بنود غير نقدية أو قيود مركّبة)`}
            </div>

            {report.cash.accounts.length > 0 && (
              <Table>
                <thead>
                  <tr>
                    <Th>الكود</Th>
                    <Th>حساب النقد</Th>
                    <Th>التغيّر</Th>
                  </tr>
                </thead>
                <tbody>
                  {report.cash.accounts.map((row) => (
                    <tr key={row.accountId}>
                      <Td className="font-mono text-xs font-bold ltr text-left">{row.code}</Td>
                      <Td className="font-semibold">{row.name}</Td>
                      <Td className="font-bold tabular-nums ltr text-left">
                        <span dir="ltr">{formatMoney(row.amount)}</span>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>

          {report.note && (
            <p className="text-xs font-semibold text-slate-500">{report.note}</p>
          )}
        </>
      )}

      {!report && !error && (
        <Card><Empty text="اختار الفترة والطريقة واضغط عرض" /></Card>
      )}
    </div>
  );
}
