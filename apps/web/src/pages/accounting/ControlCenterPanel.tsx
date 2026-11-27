import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, ShieldAlert, RefreshCw } from 'lucide-react';
import { api, formatDate, formatMoney } from '../../lib/api';
import {
  Badge, Button, Card, CardHeader, Empty, ErrorState, PageSkeleton, StatCard, Table, Td, Th,
} from '../../components/ui';

type Issue = {
  code: string;
  severity: 'error' | 'warn' | 'info';
  message: string;
  detail?: unknown;
};

type CashCompareRow = {
  cashAccountId: string;
  cashCode: string;
  operational: number;
  glNet: number;
  delta: number;
};

type AuditReport = {
  title?: string;
  generatedAt: string;
  summary: {
    errorCount: number;
    warnCount: number;
    infoCount: number;
    trialBalanceBalanced: boolean;
    unbalancedEntries: number;
    draftJournalsPending?: number;
    salesMissingGl?: number;
    purchasesMissingGl?: number;
    missingMappings?: number;
    cashAccountsMismatched?: number;
  };
  issues: Issue[];
  assumptions?: string[];
  cashCompare?: CashCompareRow[];
  mismatchedCash?: CashCompareRow[];
};

const SEV: Record<Issue['severity'], { label: string; tone: 'rose' | 'amber' | 'sky'; title: string }> = {
  error: { label: 'خطأ حقيقي', tone: 'rose', title: 'أخطاء لازم تتعالج' },
  warn: { label: 'تنبيه مراجعة', tone: 'amber', title: 'يحتاج عين بشرية' },
  info: { label: 'معلومة', tone: 'sky', title: 'للمتابعة' },
};

export function ControlCenterPanel() {
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState<AuditReport | null>(null);
  const [filter, setFilter] = useState<'all' | 'error' | 'warn' | 'info'>('all');

  async function load() {
    setBusy(true);
    setError('');
    try {
      const data = await api<AuditReport>('/accounting/reports/reconciliation');
      setReport(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تشغيل الرقابة');
      setReport(null);
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }

  useEffect(() => {
    load();
  }, []);

  const filtered = useMemo(() => {
    const issues = report?.issues || [];
    if (filter === 'all') return issues;
    return issues.filter((i) => i.severity === filter);
  }, [report, filter]);

  if (!loaded) return <PageSkeleton />;

  const healthy =
    report &&
    report.summary.errorCount === 0 &&
    report.summary.trialBalanceBalanced &&
    !(report.summary.salesMissingGl || 0) &&
    !(report.summary.purchasesMissingGl || 0);

  return (
    <div className="space-y-4">
      <Card className="overflow-hidden border-0 bg-gradient-to-br from-rose-800 via-rose-700 to-orange-600 text-white shadow-lg">
        <div className="space-y-2 p-5 sm:p-6">
          <p className="text-lg font-extrabold flex items-center gap-2">
            <ShieldAlert size={22} /> مركز الرقابة والمراجعة
          </p>
          <p className="text-sm font-semibold text-rose-50">
            شاشة تكتشف المشاكل المحاسبية وتعرضها للإدارة والمحاسب — مع التفريق بين{' '}
            <strong className="font-extrabold">خطأ حقيقي</strong> و<strong className="font-extrabold">تنبيه يحتاج مراجعة</strong>.
          </p>
          <ol className="list-decimal space-y-1 pr-5 text-xs font-semibold text-rose-100">
            <li>اضغط «فحص الآن».</li>
            <li>ابدأ بالأخطاء الحمراء (غير متوازن، فاتورة بلا قيد…).</li>
            <li>راجع التنبيهات الصفراء (مسودات، فترة مقفلة، ربط ناقص…).</li>
            <li>صلح من الشاشة المختصة ثم أعد الفحص.</li>
          </ol>
        </div>
      </Card>

      {error && <Card><ErrorState text={error} onRetry={() => load()} /></Card>}

      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={busy} onClick={() => load()}>
          <RefreshCw size={14} /> فحص الآن
        </Button>
        {report && (
          <span className="self-center text-xs font-semibold text-slate-500">
            آخر فحص: {formatDate(report.generatedAt)}
          </span>
        )}
      </div>

      {report && (
        <>
          <div className={`rounded-2xl border px-4 py-3 text-sm font-extrabold ${
            healthy ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-900'
          }`}>
            {healthy
              ? 'الوضع العام سليم — لا أخطاء حرجة ظاهرة في هذا الفحص'
              : 'في مشاكل تحتاج تدخل — ركّز على الأخطاء الحقيقية أولًا'}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <StatCard label="أخطاء" value={String(report.summary.errorCount)} icon={AlertTriangle} tone="rose" />
            <StatCard label="تنبيهات" value={String(report.summary.warnCount)} icon={AlertTriangle} tone="amber" />
            <StatCard label="معلومات" value={String(report.summary.infoCount)} icon={Info} tone="sky" />
            <StatCard
              label="ميزان المراجعة"
              value={report.summary.trialBalanceBalanced ? 'متوازن' : 'غير متوازن'}
              icon={report.summary.trialBalanceBalanced ? CheckCircle2 : AlertTriangle}
              tone={report.summary.trialBalanceBalanced ? 'emerald' : 'rose'}
            />
            <StatCard
              label="فروق الخزن"
              value={String(report.summary.cashAccountsMismatched || report.mismatchedCash?.length || 0)}
              icon={AlertTriangle}
              tone={(report.summary.cashAccountsMismatched || report.mismatchedCash?.length) ? 'amber' : 'emerald'}
            />
          </div>

          {!!report.cashCompare?.length && (
            <Card>
              <CardHeader
                title="مطابقة الخزنة مع دليل الحسابات"
                subtitle="الرصيد التشغيلي مقابل صافي قيود الدليل المربوط بكل خزنة"
                icon={ShieldAlert}
              />
              <Table>
                <thead>
                  <tr>
                    <Th>الخزنة</Th>
                    <Th>تشغيلي</Th>
                    <Th>الدليل</Th>
                    <Th>الفرق</Th>
                  </tr>
                </thead>
                <tbody>
                  {report.cashCompare.map((row) => (
                    <tr key={row.cashAccountId} className={Math.abs(row.delta) > 0.005 ? 'row-credit' : ''}>
                      <Td className="font-bold">{row.cashCode}</Td>
                      <Td className="tabular-nums">{formatMoney(row.operational)}</Td>
                      <Td className="tabular-nums">{formatMoney(row.glNet)}</Td>
                      <Td className={`tabular-nums font-extrabold ${Math.abs(row.delta) > 0.005 ? 'text-amber-700' : 'text-emerald-700'}`}>
                        {formatMoney(row.delta)}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </Card>
          )}

          <div className="flex w-fit flex-wrap rounded-xl border border-slate-200 bg-white p-1">
            {([
              { id: 'all' as const, label: 'الكل' },
              { id: 'error' as const, label: 'أخطاء' },
              { id: 'warn' as const, label: 'تنبيهات' },
              { id: 'info' as const, label: 'معلومات' },
            ]).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilter(f.id)}
                className={`h-8 rounded-lg px-3 text-xs font-bold ${
                  filter === f.id ? 'bg-slate-800 text-white' : 'text-slate-500'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          {filtered.length === 0 ? (
            <Card><Empty text="لا عناصر في هذا التصنيف" /></Card>
          ) : (
            <div className="space-y-2">
              {filtered.map((issue, idx) => {
                const sev = SEV[issue.severity];
                return (
                  <Card
                    key={`${issue.code}-${idx}`}
                    className={
                      issue.severity === 'error'
                        ? 'border-rose-200 bg-rose-50/50'
                        : issue.severity === 'warn'
                          ? 'border-amber-200 bg-amber-50/40'
                          : 'border-sky-100 bg-sky-50/30'
                    }
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone={sev.tone}>{sev.label}</Badge>
                          <span className="font-mono text-[11px] text-slate-400">{issue.code}</span>
                        </div>
                        <p className="mt-1 text-sm font-extrabold text-slate-900">{issue.message}</p>
                      </div>
                    </div>
                    {issue.detail != null && (
                      <pre className="mt-2 max-h-28 overflow-auto rounded-lg bg-white/80 p-2 text-[11px] text-slate-600 ltr text-left" dir="ltr">
                        {typeof issue.detail === 'string'
                          ? issue.detail
                          : JSON.stringify(issue.detail, null, 2).slice(0, 800)}
                      </pre>
                    )}
                  </Card>
                );
              })}
            </div>
          )}

          {report.assumptions && report.assumptions.length > 0 && (
            <Card>
              <CardHeader title="ملاحظات منهجية" subtitle="عشان تفرّق الخطأ عن المتوقع" icon={Info} />
              <ul className="list-disc space-y-1 pr-5 text-xs font-semibold text-slate-600">
                {report.assumptions.slice(0, 6).map((a) => (
                  <li key={a}>{a}</li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
