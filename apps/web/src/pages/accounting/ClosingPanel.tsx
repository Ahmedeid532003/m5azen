import { useEffect, useState } from 'react';
import { CheckCircle2, Lock, Unlock, AlertTriangle, Circle, BookMarked } from 'lucide-react';
import { api, formatDate, formatMoney } from '../../lib/api';
import { useToast } from '../../lib/feedback';
import {
  Badge, Button, Card, CardHeader, Empty, ErrorState, Input, Label,
  PageSkeleton, Select, StatCard, Table, Td, Th,
} from '../../components/ui';

type CheckStep = {
  key: string;
  step: number;
  title: string;
  how: string;
  status: 'ok' | 'warn' | 'block' | 'info';
  detail: string;
  count?: number;
};

type MonthChecklist = {
  title: string;
  year: number;
  month: number;
  label: string;
  from: string;
  to: string;
  closed: boolean;
  closedAt: string | null;
  closedBy: string | null;
  yearClosed: boolean;
  ready: boolean;
  blockers: number;
  warnings: number;
  steps: CheckStep[];
  summary: {
    salesPosted: number;
    purchasePosted: number;
    draftJournals: number;
    netIncome: number;
    assets: number;
    trialBalanced: boolean;
    balanceBalanced: boolean;
  };
  tip?: string;
};

type PeriodRow = {
  year: number;
  month: number;
  label: string;
  closed: boolean;
  closedAt: string | null;
  closedBy: string;
};

type PeriodLog = {
  id: string;
  label: string;
  action: string;
  reason: string;
  userName: string;
  createdAt: string;
};

type YearPreview = {
  year: number;
  alreadyClosed: boolean;
  revenueTotal: number;
  expenseTotal: number;
  netIncome: number;
  revenue: { code: string; name: string; balance: number }[];
  expense: { code: string; name: string; balance: number }[];
};

const STATUS_UI: Record<CheckStep['status'], { label: string; tone: 'emerald' | 'amber' | 'rose' | 'sky'; Icon: typeof CheckCircle2 }> = {
  ok: { label: 'جاهز', tone: 'emerald', Icon: CheckCircle2 },
  warn: { label: 'راجع', tone: 'amber', Icon: AlertTriangle },
  block: { label: 'مانع', tone: 'rose', Icon: AlertTriangle },
  info: { label: 'مراجعة', tone: 'sky', Icon: Circle },
};

export function ClosingPanel() {
  const toast = useToast();
  const now = new Date();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [mode, setMode] = useState<'month' | 'year'>('month');
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [checklist, setChecklist] = useState<MonthChecklist | null>(null);
  const [periods, setPeriods] = useState<PeriodRow[]>([]);
  const [periodLog, setPeriodLog] = useState<PeriodLog[]>([]);
  const [yearPreview, setYearPreview] = useState<YearPreview | null>(null);
  const [reopenReason, setReopenReason] = useState('');
  const [yearReopenReason, setYearReopenReason] = useState('');

  async function loadPeriods() {
    const data = await api<{ periods: PeriodRow[]; log: PeriodLog[] }>('/accounting/closing/periods');
    setPeriods(data.periods || []);
    setPeriodLog(data.log || []);
  }

  async function loadChecklist() {
    const data = await api<MonthChecklist>(
      `/accounting/closing/month-checklist?year=${year}&month=${month}`,
    );
    setChecklist(data);
  }

  async function loadYearPreview() {
    const data = await api<YearPreview>('/accounting/closing/preview', {
      method: 'POST',
      body: JSON.stringify({ year }),
    });
    setYearPreview(data);
  }

  async function loadAll() {
    setBusy(true);
    setError('');
    try {
      await loadPeriods();
      if (mode === 'month') await loadChecklist();
      else await loadYearPreview();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل الإقفال');
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }

  useEffect(() => {
    loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, year, month]);

  async function closeMonth() {
    if (!checklist?.ready) {
      toast.error('في موانع إقفال — خلّص الخطوات الحمراء الأول');
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ periods: PeriodRow[]; log: PeriodLog[] }>(
        '/accounting/closing/month/close',
        { method: 'POST', body: JSON.stringify({ year, month }) },
      );
      setPeriods(res.periods || []);
      setPeriodLog(res.log || []);
      toast.success(`تم إقفال ${checklist.label}`);
      await loadChecklist();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر إقفال الشهر');
    } finally {
      setBusy(false);
    }
  }

  async function reopenMonth() {
    if (reopenReason.trim().length < 3) {
      toast.error('اكتب سبب فتح الشهر');
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ periods: PeriodRow[]; log: PeriodLog[] }>(
        '/accounting/closing/month/reopen',
        { method: 'POST', body: JSON.stringify({ year, month, reason: reopenReason.trim() }) },
      );
      setPeriods(res.periods || []);
      setPeriodLog(res.log || []);
      setReopenReason('');
      toast.success('تم إعادة فتح الشهر');
      await loadChecklist();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر فتح الشهر');
    } finally {
      setBusy(false);
    }
  }

  async function closeYear() {
    setBusy(true);
    try {
      const res = await api<{ netIncome: number; entry: { number: string } }>(
        '/accounting/closing/close',
        { method: 'POST', body: JSON.stringify({ year }) },
      );
      toast.success(
        `تم إقفال سنة ${year} · صافي ${formatMoney(res.netIncome)} · قيد ${res.entry?.number || ''}`,
      );
      await loadYearPreview();
      await loadPeriods();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر إقفال السنة');
    } finally {
      setBusy(false);
    }
  }

  async function reopenYear() {
    if (yearReopenReason.trim().length < 3) {
      toast.error('اكتب سبب إعادة فتح السنة');
      return;
    }
    setBusy(true);
    try {
      await api('/accounting/closing/reopen-year', {
        method: 'POST',
        body: JSON.stringify({ year, reason: yearReopenReason.trim() }),
      });
      setYearReopenReason('');
      toast.success(`تم إعادة فتح سنة ${year}`);
      await loadYearPreview();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر فتح السنة');
    } finally {
      setBusy(false);
    }
  }

  if (!loaded) return <PageSkeleton />;

  return (
    <div className="space-y-4">
      <Card className="border-indigo-100 bg-indigo-50/70">
        <div className="space-y-2 text-sm leading-relaxed text-slate-800">
          <p className="text-base font-extrabold text-slate-900">الإقفال المالي</p>
          <p>
            مسؤول عن إنهاء الفترة بشكل صحيح: تراجع كل حاجة، تعتمد النتائج، وبعدين{' '}
            <strong className="font-extrabold">تقفل الشهر/السنة</strong> عشان محدش يعدّل ورا الاعتماد.
          </p>
          <ol className="list-decimal space-y-1 pr-5 text-xs font-semibold text-slate-600">
            <li>اختار إقفال شهر أو سنة.</li>
            <li>اتبع قائمة التحقق (فواتير → نقدية → ذمم → مخزون → تسويات → ميزان → قوائم).</li>
            <li>لما الخطوات الحرجة تخلص: اضغط إقفال.</li>
            <li>لو حصل خطأ بعد الإقفال: أعد الفتح بسبب مكتوب، أو سجّل تسوية في فترة مفتوحة.</li>
          </ol>
        </div>
      </Card>

      {error && <Card><ErrorState text={error} onRetry={() => loadAll()} /></Card>}

      <div className="flex w-fit max-w-full flex-wrap rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
        {([
          { id: 'month' as const, label: 'إقفال الشهر' },
          { id: 'year' as const, label: 'إقفال السنة' },
        ]).map((v) => (
          <button
            key={v.id}
            type="button"
            onClick={() => setMode(v.id)}
            className={`inline-flex h-9 items-center rounded-lg px-4 text-[13px] font-bold transition ${
              mode === v.id ? 'bg-slate-800 text-white' : 'text-slate-500 hover:text-slate-800'
            }`}
          >
            {v.label}
          </button>
        ))}
      </div>

      <Card>
        <CardHeader title="الفترة" subtitle="السنة والشهر" icon={Lock} />
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <Label>السنة</Label>
            <Input
              type="number"
              className="ltr text-left w-28"
              value={year}
              onChange={(e) => setYear(Number(e.target.value) || now.getFullYear())}
            />
          </div>
          {mode === 'month' && (
            <div>
              <Label>الشهر</Label>
              <Select value={String(month)} onChange={(e) => setMonth(Number(e.target.value))}>
                {Array.from({ length: 12 }, (_, i) => (
                  <option key={i + 1} value={String(i + 1)}>{i + 1}</option>
                ))}
              </Select>
            </div>
          )}
          <Button type="button" disabled={busy} onClick={() => loadAll()}>تحديث</Button>
        </div>
      </Card>

      {mode === 'month' && checklist && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard
              label="حالة الشهر"
              value={checklist.closed ? 'مقفول' : 'مفتوح'}
              hint={checklist.label}
              icon={checklist.closed ? Lock : Unlock}
              tone={checklist.closed ? 'rose' : 'emerald'}
            />
            <StatCard label="صافي ربح الفترة" value={formatMoney(checklist.summary.netIncome)} icon={BookMarked} tone="brand" />
            <StatCard label="موانع / تحذيرات" value={`${checklist.blockers} / ${checklist.warnings}`} icon={AlertTriangle} tone={checklist.blockers ? 'rose' : 'amber'} />
            <StatCard
              label="ميزان / مركز مالي"
              value={checklist.summary.trialBalanced && checklist.summary.balanceBalanced ? 'متوازن' : 'راجع'}
              icon={CheckCircle2}
              tone={checklist.summary.trialBalanced ? 'emerald' : 'rose'}
            />
          </div>

          <Card>
            <CardHeader
              title={`خطوات إقفال ${checklist.label}`}
              subtitle="اتبع الترتيب — الأحمر بيمنع الإقفال"
              icon={CheckCircle2}
            />
            <div className="space-y-2">
              {checklist.steps.map((s) => {
                const ui = STATUS_UI[s.status];
                const Icon = ui.Icon;
                return (
                  <div
                    key={s.key}
                    className={`rounded-2xl border px-4 py-3 ${
                      s.status === 'block'
                        ? 'border-rose-200 bg-rose-50/80'
                        : s.status === 'warn'
                          ? 'border-amber-200 bg-amber-50/70'
                          : s.status === 'ok'
                            ? 'border-emerald-100 bg-emerald-50/50'
                            : 'border-slate-200 bg-white'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="grid h-7 w-7 place-items-center rounded-full bg-slate-900 text-xs font-extrabold text-white">
                            {s.step}
                          </span>
                          <span className="text-sm font-extrabold text-slate-900">{s.title}</span>
                          <Badge tone={ui.tone}>{ui.label}</Badge>
                        </div>
                        <p className="mt-1 text-xs font-semibold text-slate-500">{s.how}</p>
                        <p className="mt-1 text-sm font-bold text-slate-700">{s.detail}</p>
                      </div>
                      <Icon size={18} className="shrink-0 text-slate-400" />
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="mt-4 flex flex-wrap items-end gap-2 border-t border-slate-100 pt-4">
              {!checklist.closed ? (
                <Button type="button" disabled={busy || !checklist.ready} onClick={() => closeMonth()}>
                  <Lock size={14} /> إقفال واعتماد {checklist.label}
                </Button>
              ) : (
                <>
                  <div className="min-w-[220px] flex-1">
                    <Label>سبب إعادة الفتح</Label>
                    <Input
                      value={reopenReason}
                      onChange={(e) => setReopenReason(e.target.value)}
                      placeholder="مثال: فاتورة بيع نسيت تتسجل"
                    />
                  </div>
                  <Button type="button" variant="danger" disabled={busy} onClick={() => reopenMonth()}>
                    <Unlock size={14} /> إعادة فتح الشهر
                  </Button>
                </>
              )}
            </div>
            {checklist.tip && <p className="mt-3 text-xs font-semibold text-slate-500">{checklist.tip}</p>}
          </Card>
        </>
      )}

      {mode === 'year' && (
        <>
          <Card className="border-violet-100 bg-violet-50/50">
            <p className="text-sm font-semibold leading-relaxed text-slate-800">
              في نهاية السنة: بنقفل حسابات الإيرادات والمصروفات وننقل صافي النتيجة إلى{' '}
              <strong className="font-extrabold">حقوق الملكية (أرباح مرحّلة)</strong> بقيد إقفال واحد.
              بعد كده السنة تعتبر مقفولة محاسبيًا.
            </p>
          </Card>

          {yearPreview && (
            <>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <StatCard
                  label="حالة السنة"
                  value={yearPreview.alreadyClosed ? 'مقفولة' : 'مفتوحة'}
                  icon={yearPreview.alreadyClosed ? Lock : Unlock}
                  tone={yearPreview.alreadyClosed ? 'rose' : 'emerald'}
                />
                <StatCard label="إجمالي الإيرادات" value={formatMoney(yearPreview.revenueTotal)} icon={BookMarked} tone="emerald" />
                <StatCard label="إجمالي المصروفات" value={formatMoney(yearPreview.expenseTotal)} icon={BookMarked} tone="amber" />
                <StatCard
                  label="صافي النتيجة"
                  value={formatMoney(yearPreview.netIncome)}
                  icon={CheckCircle2}
                  tone={yearPreview.netIncome >= 0 ? 'emerald' : 'rose'}
                />
              </div>

              <div className="grid gap-4 lg:grid-cols-2">
                <Card>
                  <CardHeader title="إيرادات هتتقفل" subtitle={`${yearPreview.revenue.length} حساب`} icon={BookMarked} />
                  {yearPreview.revenue.length === 0 ? <Empty text="لا أرصدة إيراد" /> : (
                    <Table>
                      <thead><tr><Th>الحساب</Th><Th>الرصيد</Th></tr></thead>
                      <tbody>
                        {yearPreview.revenue.map((r) => (
                          <tr key={r.code}>
                            <Td className="font-semibold"><span className="font-mono text-xs text-slate-400 ltr">{r.code}</span> {r.name}</Td>
                            <Td className="font-bold tabular-nums ltr text-left"><span dir="ltr">{formatMoney(r.balance)}</span></Td>
                          </tr>
                        ))}
                      </tbody>
                    </Table>
                  )}
                </Card>
                <Card>
                  <CardHeader title="مصروفات هتتقفل" subtitle={`${yearPreview.expense.length} حساب`} icon={BookMarked} />
                  {yearPreview.expense.length === 0 ? <Empty text="لا أرصدة مصروف" /> : (
                    <Table>
                      <thead><tr><Th>الحساب</Th><Th>الرصيد</Th></tr></thead>
                      <tbody>
                        {yearPreview.expense.map((r) => (
                          <tr key={r.code}>
                            <Td className="font-semibold"><span className="font-mono text-xs text-slate-400 ltr">{r.code}</span> {r.name}</Td>
                            <Td className="font-bold tabular-nums ltr text-left"><span dir="ltr">{formatMoney(r.balance)}</span></Td>
                          </tr>
                        ))}
                      </tbody>
                    </Table>
                  )}
                </Card>
              </div>

              <Card>
                {!yearPreview.alreadyClosed ? (
                  <div className="flex flex-wrap items-center gap-3">
                    <Button type="button" disabled={busy} onClick={() => closeYear()}>
                      <Lock size={14} /> إقفال السنة {year} ونقل الصافي لحقوق الملكية
                    </Button>
                    <p className="text-xs font-semibold text-slate-500">
                      هيتعمل قيد YEARCLOSE ويصفر الإيرادات والمصروفات.
                    </p>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="min-w-[240px] flex-1">
                      <Label>سبب إعادة فتح السنة</Label>
                      <Input
                        value={yearReopenReason}
                        onChange={(e) => setYearReopenReason(e.target.value)}
                        placeholder="مثال: تصحيح إهلاك سنوي"
                      />
                    </div>
                    <Button type="button" variant="danger" disabled={busy} onClick={() => reopenYear()}>
                      <Unlock size={14} /> إعادة فتح السنة (عكس قيد الإقفال)
                    </Button>
                  </div>
                )}
              </Card>
            </>
          )}
        </>
      )}

      <Card>
        <CardHeader title="الفترات الأخيرة" subtitle="قفل / فتح" icon={Lock} />
        {periods.length === 0 ? <Empty text="لا فترات" /> : (
          <div className="flex flex-wrap gap-2">
            {periods.slice(0, 12).map((p) => (
              <button
                key={`${p.year}-${p.month}`}
                type="button"
                onClick={() => {
                  setMode('month');
                  setYear(p.year);
                  setMonth(p.month);
                }}
                className={`rounded-xl border px-3 py-2 text-xs font-bold ${
                  p.closed ? 'border-rose-200 bg-rose-50 text-rose-800' : 'border-emerald-200 bg-emerald-50 text-emerald-800'
                }`}
              >
                {p.label} · {p.closed ? 'مقفول' : 'مفتوح'}
              </button>
            ))}
          </div>
        )}
        {periodLog.length > 0 && (
          <div className="mt-4 border-t border-slate-100 pt-3">
            <p className="mb-2 text-sm font-extrabold text-slate-800">سجل الإقفال</p>
            <Table>
              <thead>
                <tr><Th>الإجراء</Th><Th>الفترة</Th><Th>المستخدم</Th><Th>التاريخ</Th></tr>
              </thead>
              <tbody>
                {periodLog.slice(0, 10).map((row) => (
                  <tr key={row.id}>
                    <Td>
                      <Badge tone={row.action === 'CLOSE' ? 'rose' : 'emerald'}>
                        {row.action === 'CLOSE' ? 'قفل' : 'فتح'}
                      </Badge>
                      {row.reason && <span className="mr-2 text-xs text-slate-500">{row.reason}</span>}
                    </Td>
                    <Td className="font-semibold">{row.label}</Td>
                    <Td>{row.userName}</Td>
                    <Td className="whitespace-nowrap text-slate-500">{formatDate(row.createdAt)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </Card>
    </div>
  );
}
