import { useEffect, useState } from 'react';
import { AlertTriangle, Plus, Target, Trash2 } from 'lucide-react';
import { api, formatMoney } from '../../lib/api';
import { useToast } from '../../lib/feedback';
import {
  Badge, Button, Card, CardHeader, Empty, ErrorState, Input, Label,
  NumberInput, PageSkeleton, Select, StatCard, Table, Td, Th,
} from '../../components/ui';

type Acc = { id: string; code: string; name: string; type: string; isPostable: boolean };
type Cc = { id: string; code: string; name: string };
type VarianceRow = {
  id: string;
  label: string;
  budget: number;
  actual: number;
  variance: number;
  pctUsed: number | null;
  overBudget: boolean;
  nearLimit: boolean;
  requireApprovalOverBudget: boolean;
  account?: { code: string; name: string } | null;
  costCenter?: { code: string; name: string } | null;
};

function asList<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object' && Array.isArray((data as { items?: unknown }).items)) {
    return (data as { items: T[] }).items;
  }
  return [];
}

export function BudgetPanel() {
  const toast = useToast();
  const now = new Date();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [accounts, setAccounts] = useState<Acc[]>([]);
  const [centers, setCenters] = useState<Cc[]>([]);
  const [report, setReport] = useState<{
    rows: VarianceRow[];
    totals: { budget: number; actual: number; variance: number; overCount: number; nearCount: number; approvalRequiredCount: number };
    tip?: string;
  } | null>(null);
  const [form, setForm] = useState({
    accountId: '',
    costCenterId: '',
    amount: '' as number | '',
    alertThresholdPct: 90 as number | '',
    requireApprovalOverBudget: true,
    notes: '',
  });

  async function load() {
    setBusy(true);
    setError('');
    try {
      const [acc, cc, variance] = await Promise.all([
        api<unknown>('/accounting/accounts'),
        api<unknown>('/accounting/cost-centers?activeOnly=1'),
        api<typeof report>(`/accounting/budgets/variance?year=${year}&month=${month}`),
      ]);
      setAccounts(asList<Acc>(acc).filter((a) => a.isPostable && a.type === 'EXPENSE'));
      setCenters(asList<Cc>(cc));
      setReport(variance);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل الميزانية');
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [year, month]);

  async function save() {
    const amount = Number(form.amount);
    if (!(amount > 0)) return toast.error('أدخل مبلغ الميزانية');
    if (!form.accountId && !form.costCenterId) return toast.error('اختار حساب أو مركز تكلفة');
    setBusy(true);
    try {
      await api('/accounting/budgets', {
        method: 'POST',
        body: JSON.stringify({
          fiscalYear: year,
          fiscalMonth: month,
          accountId: form.accountId || null,
          costCenterId: form.costCenterId || null,
          amount,
          alertThresholdPct: Number(form.alertThresholdPct) || 90,
          requireApprovalOverBudget: form.requireApprovalOverBudget,
          notes: form.notes.trim() || null,
        }),
      });
      toast.success('تم تسجيل بند الميزانية');
      setForm({ ...form, amount: '', notes: '' });
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر الحفظ');
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setBusy(true);
    try {
      await api(`/accounting/budgets/${id}`, { method: 'DELETE' });
      toast.success('تم الحذف');
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر الحذف');
    } finally {
      setBusy(false);
    }
  }

  if (!loaded) return <PageSkeleton />;

  return (
    <div className="space-y-4">
      <Card className="border-amber-100 bg-amber-50/70">
        <div className="space-y-2 text-sm leading-relaxed text-slate-800">
          <p className="text-base font-extrabold text-slate-900">الميزانية التقديرية — تخطيط مش تقرير</p>
          <p>
            مش بتوصف اللي حصل؛ بتحدد <strong className="font-extrabold">اللي المفروض يحصل</strong>
            (مثلاً كهرباء ≤ 30,000). آخر الشهر تشوف الميزانية × الفعلي × الانحراف.
          </p>
          <ol className="list-decimal space-y-1 pr-5 text-xs font-semibold text-slate-600">
            <li>اختار السنة والشهر.</li>
            <li>سجّل بند (حساب مصروف و/أو مركز تكلفة) + الحد + نسبة التنبيه.</li>
            <li>فعّل «موافقة عند التجاوز» للبنود الحساسة.</li>
            <li>راجع الجدول: أحمر = تجاوز · أصفر = قرب الحد.</li>
          </ol>
        </div>
      </Card>

      {error && <Card><ErrorState text={error} onRetry={() => load()} /></Card>}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="إجمالي الميزانية" value={formatMoney(report?.totals.budget || 0)} icon={Target} tone="sky" />
        <StatCard label="الفعلي" value={formatMoney(report?.totals.actual || 0)} icon={Target} tone="brand" />
        <StatCard label="الانحراف" value={formatMoney(report?.totals.variance || 0)} icon={AlertTriangle} tone={(report?.totals.variance || 0) > 0 ? 'rose' : 'emerald'} />
        <StatCard label="تجاوز / قرب الحد" value={`${report?.totals.overCount || 0} / ${report?.totals.nearCount || 0}`} icon={AlertTriangle} tone="amber" />
      </div>

      <Card>
        <CardHeader title="الفترة" subtitle="قارن شهر بشهر" icon={Target} />
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <Label>السنة</Label>
            <Input type="number" className="ltr text-left w-28" value={year} onChange={(e) => setYear(Number(e.target.value) || now.getFullYear())} />
          </div>
          <div>
            <Label>الشهر</Label>
            <Select value={String(month)} onChange={(e) => setMonth(Number(e.target.value))}>
              {Array.from({ length: 12 }, (_, i) => <option key={i + 1} value={String(i + 1)}>{i + 1}</option>)}
            </Select>
          </div>
          <Button type="button" disabled={busy} onClick={() => load()}>تحديث المقارنة</Button>
        </div>
      </Card>

      <Card>
        <CardHeader title="تسجيل بند ميزانية" subtitle="مثال: كهرباء 30,000" icon={Plus} />
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <Label>حساب المصروف</Label>
            <Select value={form.accountId} onChange={(e) => setForm({ ...form, accountId: e.target.value })}>
              <option value="">— اختياري —</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}
            </Select>
          </div>
          <div>
            <Label>مركز التكلفة</Label>
            <Select value={form.costCenterId} onChange={(e) => setForm({ ...form, costCenterId: e.target.value })}>
              <option value="">— اختياري —</option>
              {centers.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}
            </Select>
          </div>
          <div>
            <Label>مبلغ الميزانية</Label>
            <NumberInput value={form.amount} onValueChange={(v) => setForm({ ...form, amount: v })} />
          </div>
          <div>
            <Label>تنبيه عند % من الميزانية</Label>
            <NumberInput value={form.alertThresholdPct} onValueChange={(v) => setForm({ ...form, alertThresholdPct: v })} />
          </div>
          <div className="flex items-end pb-2">
            <label className="inline-flex items-center gap-2 text-sm font-semibold">
              <input
                type="checkbox"
                checked={form.requireApprovalOverBudget}
                onChange={(e) => setForm({ ...form, requireApprovalOverBudget: e.target.checked })}
              />
              موافقة عند التجاوز
            </label>
          </div>
          <div>
            <Label>ملاحظة</Label>
            <Input value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="كهرباء المصنع" />
          </div>
        </div>
        <div className="mt-3">
          <Button type="button" disabled={busy} onClick={() => save()}>حفظ البند</Button>
        </div>
      </Card>

      <Card>
        <CardHeader title="الميزانية × الفعلي × الانحراف" subtitle={report?.tip || ''} icon={Target} />
        {!report?.rows?.length ? (
          <Empty text="لا بنود ميزانية لهذه الفترة — سجّل أول بند فوق" />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>البند</Th>
                <Th>الميزانية</Th>
                <Th>الفعلي</Th>
                <Th>الانحراف</Th>
                <Th>%</Th>
                <Th>الحالة</Th>
                <Th></Th>
              </tr>
            </thead>
            <tbody>
              {report.rows.map((r) => (
                <tr key={r.id} className={r.overBudget ? 'bg-rose-50/60' : r.nearLimit ? 'bg-amber-50/50' : ''}>
                  <Td className="font-semibold">
                    {r.label}
                    {r.requireApprovalOverBudget && r.overBudget && (
                      <Badge tone="rose">يحتاج موافقة</Badge>
                    )}
                  </Td>
                  <Td className="font-bold tabular-nums ltr text-left"><span dir="ltr">{formatMoney(r.budget)}</span></Td>
                  <Td className="font-bold tabular-nums ltr text-left"><span dir="ltr">{formatMoney(r.actual)}</span></Td>
                  <Td className={`font-extrabold tabular-nums ltr text-left ${r.variance > 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
                    <span dir="ltr">{formatMoney(r.variance)}</span>
                  </Td>
                  <Td className="tabular-nums ltr text-left">{r.pctUsed != null ? `${r.pctUsed}%` : '—'}</Td>
                  <Td>
                    {r.overBudget ? <Badge tone="rose">تجاوز</Badge> : r.nearLimit ? <Badge tone="amber">قرب الحد</Badge> : <Badge tone="emerald">ضمن الحد</Badge>}
                  </Td>
                  <Td>
                    <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => remove(r.id)}>
                      <Trash2 size={14} />
                    </Button>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}
