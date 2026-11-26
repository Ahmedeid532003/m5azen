import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronLeft, Plus, Sparkles, Target, TrendingDown } from 'lucide-react';
import { api, formatDate, formatMoney } from '../../lib/api';
import { useToast } from '../../lib/feedback';
import {
  Badge, Button, Card, CardHeader, Empty, ErrorState, Input, Label,
  NumberInput, PageSkeleton, Select, StatCard, Table, Td, Th, todayIso,
} from '../../components/ui';

type Center = {
  id: string;
  code: string;
  name: string;
  parentId?: string | null;
  budgetAmount?: number | null;
  isActive: boolean;
  parent?: { id: string; code: string; name: string } | null;
  _count?: { children: number; journalLines: number };
  children?: Center[];
};

type ReportRow = {
  costCenterId: string;
  code: string;
  name: string;
  parentId: string | null;
  budgetAmount: number | null;
  revenue: number;
  expense: number;
  net: number;
  variance: number | null;
  overBudget: boolean;
  expenseAccounts: { accountId: string; code: string; name: string; amount: number }[];
  rolledExpense: number;
  rolledRevenue: number;
  rolledNet: number;
  rolledBudget: number | null;
  rolledVariance: number | null;
};

type CcReport = {
  title?: string;
  from: string | null;
  to: string | null;
  rows: ReportRow[];
  ranking: { rank: number; code: string; name: string; expense: number; pctOfTotal: number | null }[];
  totals: {
    revenue: number;
    expense: number;
    net: number;
    budget: number;
    unallocatedExpense: number;
  };
  tip?: string;
};

function monthStartIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

function CenterTreeNode({
  node,
  depth,
  expanded,
  onToggle,
  selectedId,
  onSelect,
  reportById,
}: {
  node: Center;
  depth: number;
  expanded: Set<string>;
  onToggle: (id: string) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  reportById: Map<string, ReportRow>;
}) {
  const kids = node.children || [];
  const open = expanded.has(node.id);
  const rep = reportById.get(node.id);
  const active = selectedId === node.id;
  return (
    <div>
      <button
        type="button"
        onClick={() => onSelect(node.id)}
        className={`flex w-full items-center gap-2 rounded-xl px-2 py-2 text-right transition ${
          active ? 'bg-slate-800 text-white' : 'hover:bg-slate-50 text-slate-800'
        }`}
        style={{ paddingInlineStart: 8 + depth * 16 }}
      >
        {kids.length > 0 ? (
          <span
            role="button"
            tabIndex={0}
            className={`grid h-6 w-6 shrink-0 place-items-center rounded-md ${active ? 'bg-white/10' : 'bg-slate-100'}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggle(node.id);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                onToggle(node.id);
              }
            }}
          >
            {open ? <ChevronDown size={14} /> : <ChevronLeft size={14} />}
          </span>
        ) : (
          <span className="w-6" />
        )}
        <span className={`font-mono text-[11px] font-bold ltr ${active ? 'text-slate-300' : 'text-slate-400'}`}>
          {node.code}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-extrabold">{node.name}</span>
        {rep && (
          <span className={`shrink-0 text-xs font-bold tabular-nums ltr ${active ? 'text-amber-200' : 'text-amber-700'}`} dir="ltr">
            {formatMoney(rep.rolledExpense || rep.expense)}
          </span>
        )}
      </button>
      {open && kids.map((ch) => (
        <CenterTreeNode
          key={ch.id}
          node={ch}
          depth={depth + 1}
          expanded={expanded}
          onToggle={onToggle}
          selectedId={selectedId}
          onSelect={onSelect}
          reportById={reportById}
        />
      ))}
    </div>
  );
}

export function CostCentersPanel() {
  const toast = useToast();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [roots, setRoots] = useState<Center[]>([]);
  const [flat, setFlat] = useState<Center[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [from, setFrom] = useState(monthStartIso);
  const [to, setTo] = useState(todayIso);
  const [report, setReport] = useState<CcReport | null>(null);
  const [form, setForm] = useState({
    code: '',
    name: '',
    parentId: '',
    budgetAmount: '' as number | '',
  });
  const [editingId, setEditingId] = useState<string | null>(null);

  const reportById = useMemo(() => {
    const m = new Map<string, ReportRow>();
    for (const r of report?.rows || []) m.set(r.costCenterId, r);
    return m;
  }, [report]);

  const selected = useMemo(
    () => flat.find((c) => c.id === selectedId) || null,
    [flat, selectedId],
  );
  const selectedReport = selectedId ? reportById.get(selectedId) || null : null;

  async function loadCenters() {
    const data = await api<{ roots: Center[]; flat: Center[] }>('/accounting/cost-centers/tree');
    setRoots(data.roots || []);
    setFlat(data.flat || []);
    setExpanded((prev) => {
      if (prev.size) return prev;
      return new Set((data.roots || []).map((r) => r.id));
    });
  }

  async function loadReport() {
    const params = new URLSearchParams({ from, to });
    const data = await api<CcReport>(`/accounting/reports/cost-centers?${params}`);
    setReport(data);
  }

  async function loadAll() {
    setBusy(true);
    setError('');
    try {
      await Promise.all([loadCenters(), loadReport()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل مراكز التكلفة');
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }

  useEffect(() => {
    loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function toggleExpand(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function resetForm() {
    setEditingId(null);
    setForm({ code: '', name: '', parentId: '', budgetAmount: '' });
  }

  function startEdit(row: Center) {
    setEditingId(row.id);
    setForm({
      code: row.code,
      name: row.name,
      parentId: row.parentId || '',
      budgetAmount: row.budgetAmount ?? '',
    });
    setSelectedId(row.id);
  }

  async function saveCenter() {
    if (!form.code.trim() || !form.name.trim()) {
      toast.error('أدخل الكود والاسم');
      return;
    }
    setBusy(true);
    try {
      const body = {
        code: form.code.trim(),
        name: form.name.trim(),
        parentId: form.parentId || null,
        budgetAmount: form.budgetAmount === '' ? null : Number(form.budgetAmount),
      };
      if (editingId) {
        await api(`/accounting/cost-centers/${editingId}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        });
        toast.success('تم تحديث مركز التكلفة');
      } else {
        await api('/accounting/cost-centers', {
          method: 'POST',
          body: JSON.stringify(body),
        });
        toast.success('تم إنشاء مركز التكلفة');
      }
      resetForm();
      await loadCenters();
      await loadReport();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر الحفظ');
    } finally {
      setBusy(false);
    }
  }

  async function toggleActive(row: Center) {
    setBusy(true);
    try {
      await api(`/accounting/cost-centers/${row.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !row.isActive }),
      });
      toast.success(row.isActive ? 'تم إيقاف المركز' : 'تم تفعيل المركز');
      await loadCenters();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر التحديث');
    } finally {
      setBusy(false);
    }
  }

  async function seedDefaults() {
    setBusy(true);
    try {
      const res = await api<{ message: string; created: string[] }>(
        '/accounting/cost-centers/seed-defaults',
        { method: 'POST', body: '{}' },
      );
      toast.success(res.message || 'تم');
      await loadCenters();
      await loadReport();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر التهيئة');
    } finally {
      setBusy(false);
    }
  }

  if (!loaded) return <PageSkeleton />;

  const maxRankExpense = report?.ranking?.[0]?.expense || 1;

  return (
    <div className="space-y-4">
      <Card className="overflow-hidden border-0 bg-gradient-to-l from-teal-800 via-teal-700 to-cyan-700 text-white shadow-lg">
        <div className="space-y-3 p-5 sm:p-6">
          <p className="text-lg font-extrabold tracking-tight">مراكز التكلفة — فين اتصرفت الفلوس؟</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl bg-white/10 p-3 backdrop-blur">
              <div className="text-xs font-bold text-teal-100">الحساب يقول</div>
              <div className="mt-1 text-sm font-extrabold">الفلوس اتصرفت على إيه؟</div>
              <div className="mt-1 text-xs font-semibold text-teal-50/80">مثال: مصروف كهرباء</div>
            </div>
            <div className="rounded-2xl bg-white/10 p-3 backdrop-blur">
              <div className="text-xs font-bold text-cyan-100">مركز التكلفة يقول</div>
              <div className="mt-1 text-sm font-extrabold">الفلوس اتصرفت فين / لصالح مين؟</div>
              <div className="mt-1 text-xs font-semibold text-cyan-50/80">مثال: مصنع التعبئة</div>
            </div>
          </div>
          <ol className="list-decimal space-y-1 pr-5 text-xs font-semibold text-teal-50">
            <li>أنشئ المصانع/الأقسام (رئيسي وفرعي) أو اضغط «مراكز مصنع جاهزة».</li>
            <li>عند كتابة القيد: اختار مركز التكلفة على السطر.</li>
            <li>اختار الفترة هنا وشوف تكلفة كل قسم والأعلى إنفاقًا والميزانية.</li>
          </ol>
        </div>
      </Card>

      {error && <Card><ErrorState text={error} onRetry={() => loadAll()} /></Card>}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="إجمالي المصروفات المربوطة" value={formatMoney(report?.totals.expense || 0)} icon={TrendingDown} tone="amber" />
        <StatCard label="الإيرادات المربوطة" value={formatMoney(report?.totals.revenue || 0)} icon={Target} tone="emerald" />
        <StatCard label="ميزانية الجذور (تجميعي)" value={formatMoney(report?.totals.budget || 0)} icon={Target} tone="sky" />
        <StatCard
          label="مصروف بلا مركز"
          value={formatMoney(report?.totals.unallocatedExpense || 0)}
          hint="قيود بدون مركز تكلفة"
          icon={TrendingDown}
          tone="rose"
        />
      </div>

      <Card>
        <CardHeader
          title="فترة التقرير"
          subtitle={report?.from && report?.to ? `${formatDate(report.from)} → ${formatDate(report.to)}` : 'اختر من / إلى'}
          icon={Target}
        />
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <Label>من</Label>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <Label>إلى</Label>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <Button type="button" disabled={busy} onClick={() => loadReport()}>عرض التقرير</Button>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => seedDefaults()}>
            <Sparkles size={14} /> مراكز مصنع جاهزة
          </Button>
        </div>
        {report?.tip && <p className="mt-2 text-xs font-semibold text-slate-500">{report.tip}</p>}
      </Card>

      <div className="grid gap-4 xl:grid-cols-[340px_1fr]">
        <Card>
          <CardHeader
            title="الشجرة"
            subtitle={`${flat.length} مركز · رئيسي وفرعي`}
            icon={Target}
            actions={(
              <Button type="button" size="sm" variant="soft" onClick={() => resetForm()}>
                <Plus size={14} /> جديد
              </Button>
            )}
          />
          {roots.length === 0 ? (
            <Empty text="لا توجد مراكز — أضف أو استخدم المراكز الجاهزة" />
          ) : (
            <div className="max-h-[420px] space-y-0.5 overflow-auto">
              {roots.map((node) => (
                <CenterTreeNode
                  key={node.id}
                  node={node}
                  depth={0}
                  expanded={expanded}
                  onToggle={toggleExpand}
                  selectedId={selectedId}
                  onSelect={setSelectedId}
                  reportById={reportById}
                />
              ))}
            </div>
          )}
        </Card>

        <div className="space-y-4">
          <Card>
            <CardHeader
              title={editingId ? 'تعديل مركز تكلفة' : 'إضافة مركز تكلفة'}
              subtitle="رئيسي أو فرعي تحت مصنع/قسم"
              icon={Plus}
            />
            <div className="grid gap-2 sm:grid-cols-2">
              <div>
                <Label>الكود</Label>
                <Input
                  value={form.code}
                  onChange={(e) => setForm({ ...form, code: e.target.value })}
                  className="ltr text-left"
                  placeholder="MFG-PACK"
                />
              </div>
              <div>
                <Label>الاسم</Label>
                <Input
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="مصنع التعبئة"
                />
              </div>
              <div>
                <Label>تحت مركز رئيسي (اختياري)</Label>
                <Select
                  value={form.parentId}
                  onChange={(e) => setForm({ ...form, parentId: e.target.value })}
                >
                  <option value="">— رئيسي (بدون أب) —</option>
                  {flat
                    .filter((c) => c.id !== editingId)
                    .map((c) => (
                      <option key={c.id} value={c.id}>{c.code} — {c.name}</option>
                    ))}
                </Select>
              </div>
              <div>
                <Label>ميزانية مصروفات تقديرية</Label>
                <NumberInput
                  value={form.budgetAmount}
                  onValueChange={(v) => setForm({ ...form, budgetAmount: v })}
                  placeholder="100000"
                />
              </div>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button type="button" disabled={busy} onClick={() => saveCenter()}>
                {editingId ? 'حفظ التعديل' : 'إضافة المركز'}
              </Button>
              {editingId && (
                <Button type="button" variant="ghost" onClick={() => resetForm()}>إلغاء</Button>
              )}
            </div>
          </Card>

          {selected && (
            <Card className="border-teal-100 bg-teal-50/40">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="text-base font-extrabold text-slate-900">
                    <span className="font-mono text-sm text-slate-500 ltr">{selected.code}</span>
                    {' '}{selected.name}
                  </p>
                  <p className="mt-1 text-xs font-semibold text-slate-500">
                    {selected.parent
                      ? `فرعي تحت ${selected.parent.code} — ${selected.parent.name}`
                      : 'مركز رئيسي'}
                    {' · '}
                    <Badge tone={selected.isActive ? 'emerald' : 'rose'}>
                      {selected.isActive ? 'نشط' : 'موقوف'}
                    </Badge>
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" variant="secondary" onClick={() => startEdit(selected)}>تعديل</Button>
                  <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => toggleActive(selected)}>
                    {selected.isActive ? 'إيقاف' : 'تفعيل'}
                  </Button>
                </div>
              </div>

              {selectedReport ? (
                <div className="mt-4 space-y-3">
                  <div className="grid gap-2 sm:grid-cols-3">
                    <div className="rounded-xl bg-white px-3 py-2 border border-teal-100">
                      <div className="text-[11px] font-bold text-slate-500">مصروف مباشر</div>
                      <div className="font-extrabold tabular-nums ltr" dir="ltr">{formatMoney(selectedReport.expense)}</div>
                    </div>
                    <div className="rounded-xl bg-white px-3 py-2 border border-teal-100">
                      <div className="text-[11px] font-bold text-slate-500">مع الأبناء (تجميعي)</div>
                      <div className="font-extrabold tabular-nums ltr" dir="ltr">{formatMoney(selectedReport.rolledExpense)}</div>
                    </div>
                    <div className="rounded-xl bg-white px-3 py-2 border border-teal-100">
                      <div className="text-[11px] font-bold text-slate-500">الميزانية / الفرق</div>
                      <div className="font-extrabold tabular-nums ltr" dir="ltr">
                        {selectedReport.rolledBudget != null
                          ? `${formatMoney(selectedReport.rolledBudget)} · فرق ${formatMoney(selectedReport.rolledVariance || 0)}`
                          : '—'}
                      </div>
                      {selectedReport.overBudget && (
                        <div className="text-[11px] font-bold text-rose-600">تجاوز الميزانية المباشرة</div>
                      )}
                    </div>
                  </div>
                  {selectedReport.expenseAccounts.length > 0 ? (
                    <Table>
                      <thead>
                        <tr><Th>حساب المصروف</Th><Th>المبلغ</Th></tr>
                      </thead>
                      <tbody>
                        {selectedReport.expenseAccounts.map((a) => (
                          <tr key={a.accountId}>
                            <Td className="font-semibold">
                              <span className="font-mono text-xs text-slate-400 ltr">{a.code}</span> {a.name}
                            </Td>
                            <Td className="font-bold tabular-nums ltr text-left">
                              <span dir="ltr">{formatMoney(a.amount)}</span>
                            </Td>
                          </tr>
                        ))}
                      </tbody>
                    </Table>
                  ) : (
                    <p className="text-sm text-slate-500">لا مصروفات مربوطة على هذا المركز في الفترة — اربط المركز في سطر القيد.</p>
                  )}
                </div>
              ) : (
                <p className="mt-3 text-sm text-slate-500">لا حركة في الفترة المحددة.</p>
              )}
            </Card>
          )}
        </div>
      </div>

      {report && report.ranking.length > 0 && (
        <Card>
          <CardHeader title="الأعلى إنفاقًا" subtitle="ترتيب المصروفات المباشرة في الفترة" icon={TrendingDown} />
          <div className="space-y-2">
            {report.ranking.map((r) => (
              <div key={r.code} className="flex items-center gap-3">
                <span className="w-6 text-xs font-extrabold text-slate-400">{r.rank}</span>
                <div className="min-w-0 flex-1">
                  <div className="mb-1 flex justify-between gap-2 text-sm">
                    <span className="truncate font-extrabold text-slate-800">
                      <span className="font-mono text-xs text-slate-400 ltr">{r.code}</span> {r.name}
                    </span>
                    <span className="shrink-0 font-bold tabular-nums ltr" dir="ltr">
                      {formatMoney(r.expense)}
                      {r.pctOfTotal != null && (
                        <span className="mr-2 text-xs font-semibold text-slate-400">{r.pctOfTotal}%</span>
                      )}
                    </span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-slate-100">
                    <div
                      className="h-full rounded-full bg-gradient-to-l from-amber-500 to-orange-400"
                      style={{ width: `${Math.min(100, (r.expense / maxRankExpense) * 100)}%` }}
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      {report && report.rows.length > 0 && (
        <Card>
          <CardHeader title="ملخص كل المراكز" subtitle="مباشر · تجميعي · ميزانية" icon={Target} />
          <Table>
            <thead>
              <tr>
                <Th>المركز</Th>
                <Th>مصروف</Th>
                <Th>تجميعي</Th>
                <Th>ميزانية</Th>
                <Th>الفرق</Th>
              </tr>
            </thead>
            <tbody>
              {report.rows.map((r) => (
                <tr
                  key={r.costCenterId}
                  className="cursor-pointer hover:bg-slate-50"
                  onClick={() => setSelectedId(r.costCenterId)}
                >
                  <Td className="font-semibold">
                    <span className="font-mono text-xs text-slate-400 ltr">{r.code}</span>{' '}
                    {r.name}
                    {r.parentId && <Badge tone="slate">فرعي</Badge>}
                  </Td>
                  <Td className="font-bold tabular-nums ltr text-left"><span dir="ltr">{formatMoney(r.expense)}</span></Td>
                  <Td className="font-bold tabular-nums ltr text-left"><span dir="ltr">{formatMoney(r.rolledExpense)}</span></Td>
                  <Td className="tabular-nums ltr text-left">
                    <span dir="ltr">{r.rolledBudget != null ? formatMoney(r.rolledBudget) : '—'}</span>
                  </Td>
                  <Td className={`font-bold tabular-nums ltr text-left ${(r.rolledVariance ?? 0) < 0 ? 'text-rose-600' : 'text-emerald-700'}`}>
                    <span dir="ltr">{r.rolledVariance != null ? formatMoney(r.rolledVariance) : '—'}</span>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </div>
  );
}
