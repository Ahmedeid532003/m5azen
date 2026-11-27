import { useEffect, useState } from 'react';
import { Building2, CalendarClock, FileCheck2, Plus, Receipt, Scale, Tags, Trash2 } from 'lucide-react';
import { api, formatDate, formatMoney } from '../lib/api';
import { useConfirm, useToast } from '../lib/feedback';
import { BarList } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, Empty, ErrorState, Input, Label, NumberInput, PageHeader, PageSkeleton, Pager, Select, StatCard, StatGrid, Table, Td, Th, todayIso,
  type Tone,
} from '../components/ui';

type Tab = 'expenses' | 'checks' | 'assets';

type Expense = { id: string; amount: number; expenseDate: string; notes?: string | null; category: { name: string }; account: { name: string } };
type Check = { id: string; direction: string; checkNumber: string; bankName: string; amount: number; dueDate: string; status: string; customer?: { name: string } | null; supplier?: { name: string } | null };
type FixedAsset = { id: string; name: string; value: number; acquiredAt: string; notes?: string | null; isActive: boolean };
const CHECK_STATUS: Record<string, { label: string; tone: Tone }> = {
  PENDING: { label: 'قيد الانتظار', tone: 'amber' },
  CLEARED: { label: 'تم التحصيل / الصرف', tone: 'emerald' },
  BOUNCED: { label: 'مرتد', tone: 'rose' },
  CANCELLED: { label: 'ملغي', tone: 'slate' },
};

const num = (v: number | '') => (v === '' ? 0 : v);

export function FinancePage() {
  const toast = useToast();
  const confirm = useConfirm();
  const [tab, setTab] = useState<Tab>('expenses');
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [methods, setMethods] = useState<{ id: string; name: string; kind: 'IMMEDIATE' | 'CHECK' }[]>([]);
  const [settleMethod, setSettleMethod] = useState<Record<string, string>>({});
  const [categories, setCategories] = useState<{ id: string; name: string }[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [checks, setChecks] = useState<Check[]>([]);
  const [catName, setCatName] = useState('');
  const [expense, setExpense] = useState({ categoryId: '', methodId: '', amount: '' as number | '', notes: '' });
  const [parties, setParties] = useState<{ customers: { id: string; name: string }[]; suppliers: { id: string; name: string }[] }>({ customers: [], suppliers: [] });
  const [checkForm, setCheckForm] = useState({
    direction: 'IN', checkNumber: '', bankName: '', amount: '' as number | '', dueDate: '',
    customerId: '', supplierId: '',
  });
  const [checkFilter, setCheckFilter] = useState<'ALL' | 'PENDING' | 'IN' | 'OUT'>('ALL');
  const [listPage, setListPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [expenseTotalCount, setExpenseTotalCount] = useState(0);
  const [checkTotal, setCheckTotal] = useState(0);
  const [expenseSummary, setExpenseSummary] = useState<{ totalAmount: number; monthAmount: number; byCategory: { label: string; value: number }[] }>({ totalAmount: 0, monthAmount: 0, byCategory: [] });
  const [checkSummary, setCheckSummary] = useState({ total: 0, pendingIn: 0, pendingInCount: 0, pendingOut: 0, pendingOutCount: 0 });
  const [assets, setAssets] = useState<FixedAsset[]>([]);
  const [assetCapital, setAssetCapital] = useState(0);
  const [assetForm, setAssetForm] = useState({ name: '', value: '' as number | '', acquiredAt: todayIso(), notes: '' });
  const [editingAssetId, setEditingAssetId] = useState<string | null>(null);

  async function load() {
    setLoadError('');
    try {
      const params = new URLSearchParams({ page: String(listPage), pageSize: String(pageSize) });
      const checkParams = new URLSearchParams(params);
      if (checkFilter === 'PENDING') checkParams.set('status', 'PENDING');
      if (checkFilter === 'IN' || checkFilter === 'OUT') checkParams.set('direction', checkFilter);
      const [a, cats, ex, ch, fa, customers, suppliers] = await Promise.all([
        api<{ id: string; name: string; kind: 'IMMEDIATE' | 'CHECK' }[]>('/cash/methods'),
        api<{ id: string; name: string }[]>('/finance/expense-categories'),
        api<{ items: Expense[]; total: number; summary: typeof expenseSummary }>(`/finance/expenses?${params}`),
        api<{ items: Check[]; total: number; summary: typeof checkSummary }>(`/finance/checks?${checkParams}`),
        api<{ items: FixedAsset[]; count: number; totalValue: number; capital: number }>('/finance/fixed-assets'),
        api<{ id: string; name: string }[] | { items: { id: string; name: string }[] }>('/customers?pageSize=500').catch(() => []),
        api<{ id: string; name: string }[] | { items: { id: string; name: string }[] }>('/suppliers?pageSize=500').catch(() => []),
      ]);
      setMethods(a);
      setCategories(cats);
      setExpenses(ex.items);
      setChecks(ch.items);
      setExpenseTotalCount(ex.total);
      setCheckTotal(ch.total);
      setExpenseSummary(ex.summary);
      setCheckSummary(ch.summary);
      setAssets(fa.items);
      setAssetCapital(fa.capital);
      setParties({
        customers: Array.isArray(customers) ? customers : customers.items || [],
        suppliers: Array.isArray(suppliers) ? suppliers : suppliers.items || [],
      });
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'تعذر تحميل البيانات المالية');
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => { setListPage(1); }, [tab, checkFilter, pageSize]);
  useEffect(() => { load(); }, [listPage, pageSize, tab, checkFilter]);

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

  const expenseTotal = expenseSummary.totalAmount;
  const expenseMonth = expenseSummary.monthAmount;
  const pendingIn = checkSummary.pendingIn;
  const pendingOut = checkSummary.pendingOut;
  const byCategory = expenseSummary.byCategory;
  const visibleChecks = checks;

  const tabs: { id: Tab; label: string; count: number }[] = [
    { id: 'expenses', label: 'المصروفات', count: expenseTotalCount },
    { id: 'checks', label: 'الشيكات', count: checkSummary.total },
    { id: 'assets', label: 'الأصول الثابتة', count: assets.length },
  ];

  function resetAssetForm() {
    setEditingAssetId(null);
    setAssetForm({ name: '', value: '', acquiredAt: todayIso(), notes: '' });
  }

  if (!loaded) return <div><PageHeader title="المالية" subtitle="مصروفات وشيكات وأصول ثابتة (رأس المال)" /><PageSkeleton /></div>;

  return (
    <div>
      <PageHeader title="المالية" subtitle="مصروفات وشيكات وأصول ثابتة (رأس المال)" />
      {loadError && <Card className="mb-4"><ErrorState text={loadError} onRetry={load} /></Card>}

      <StatGrid>
        <StatCard label="مصروفات الشهر" value={formatMoney(expenseMonth)} hint={`الإجمالي المسجل ${formatMoney(expenseTotal)}`} icon={Receipt} tone="amber" onClick={() => setTab('expenses')} active={tab === 'expenses'} />
        <StatCard label="شيكات واردة معلقة" value={formatMoney(pendingIn)} hint={`${checkSummary.pendingInCount} شيك`} icon={FileCheck2} tone="emerald" onClick={() => { setTab('checks'); setCheckFilter('IN'); }} />
        <StatCard label="شيكات صادرة معلقة" value={formatMoney(pendingOut)} hint={`${checkSummary.pendingOutCount} شيك`} icon={CalendarClock} tone="rose" onClick={() => { setTab('checks'); setCheckFilter('OUT'); }} />
        <StatCard label="رأس مال الشركة" value={formatMoney(assetCapital)} hint={`${assets.length} أصل ثابت`} icon={Building2} tone="brand" onClick={() => setTab('assets')} active={tab === 'assets'} />
      </StatGrid>

      <div className="mb-4 flex w-fit max-w-full flex-wrap rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
        {tabs.map((t) => (
          <button key={t.id} type="button" onClick={() => setTab(t.id)} className={`inline-flex h-9 items-center gap-2 rounded-lg px-4 text-[13px] font-bold transition ${tab === t.id ? 'bg-brand-700 text-white shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}>
            {t.label}
            <span className={`rounded-md px-1.5 text-[11px] tabular-nums ${tab === t.id ? 'bg-white/20' : 'bg-slate-100'}`}>{t.count}</span>
          </button>
        ))}
      </div>

      {tab === 'expenses' && (
        <div className="grid gap-4 lg:grid-cols-[340px_1fr]">
          <div className="space-y-4">
            <Card>
              <CardHeader title="تسجيل مصروف" subtitle="يُخصم من طريقة الدفع فورًا" icon={Plus} />
              <form
                className="space-y-3"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!expense.categoryId || !expense.methodId) return toast.error('اختر البند وطريقة الدفع');
                  if (num(expense.amount) <= 0) return toast.error('أدخل مبلغًا أكبر من صفر');
                  const ok = await run(() => api('/finance/expenses', { method: 'POST', body: JSON.stringify({ categoryId: expense.categoryId, methodId: expense.methodId, amount: num(expense.amount), notes: expense.notes || undefined }) }), 'تم تسجيل المصروف');
                  if (ok) setExpense({ ...expense, amount: '', notes: '' });
                }}
              >
                <div>
                  <Label>البند</Label>
                  <Select value={expense.categoryId} onChange={(e) => setExpense({ ...expense, categoryId: e.target.value })}>
                    <option value="">اختر</option>
                    {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </Select>
                </div>
                <div>
                  <Label>طريقة الدفع</Label>
                  <Select value={expense.methodId} onChange={(e) => setExpense({ ...expense, methodId: e.target.value })}>
                    <option value="">اختر</option>
                    {methods.filter((method) => method.kind === 'IMMEDIATE').map((method) => <option key={method.id} value={method.id}>{method.name}</option>)}
                  </Select>
                </div>
                <div><Label>المبلغ</Label><NumberInput value={expense.amount} onValueChange={(v) => setExpense({ ...expense, amount: v })} /></div>
                <div><Label>ملاحظة</Label><Input value={expense.notes} onChange={(e) => setExpense({ ...expense, notes: e.target.value })} placeholder="اختياري" /></div>
                <Button type="submit" className="w-full" disabled={busy}>تسجيل المصروف</Button>
              </form>
            </Card>
            <Card>
              <CardHeader title="بنود المصروفات" subtitle={`${categories.length} بند`} icon={Tags} />
              <form
                className="flex gap-2"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!catName.trim()) return toast.error('اكتب اسم البند');
                  const ok = await run(() => api('/finance/expense-categories', { method: 'POST', body: JSON.stringify({ name: catName.trim() }) }), 'تمت إضافة البند');
                  if (ok) setCatName('');
                }}
              >
                <Input value={catName} onChange={(e) => setCatName(e.target.value)} placeholder="بند مصروف جديد" />
                <Button type="submit" variant="secondary" disabled={busy}>إضافة</Button>
              </form>
              {categories.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {categories.map((c) => <Badge key={c.id} tone="slate">{c.name}</Badge>)}
                </div>
              )}
            </Card>
          </div>
          <div className="space-y-4">
            {byCategory.length > 0 && (
              <Card>
                <CardHeader title="توزيع المصروفات حسب البند" subtitle={`الإجمالي ${formatMoney(expenseTotal)}`} icon={Scale} />
                <BarList rows={byCategory} color="from-amber-400 to-amber-600" />
              </Card>
            )}
            <Card>
              <CardHeader title="سجل المصروفات" subtitle={`${expenseTotalCount} مصروف`} icon={Receipt} />
              {expenses.length === 0 ? <Empty text="لا توجد مصروفات مسجلة" hint="سجّل أول مصروف من النموذج" /> : (
                <Table>
                  <thead><tr><Th>التاريخ</Th><Th>البند</Th><Th>الخزنة</Th><Th>ملاحظة</Th><Th>المبلغ</Th></tr></thead>
                  <tbody>
                    {expenses.map((row) => (
                      <tr key={row.id} className="row-credit">
                        <Td className="whitespace-nowrap text-slate-500">{formatDate(row.expenseDate)}</Td>
                        <Td><Badge tone="amber">{row.category.name}</Badge></Td>
                        <Td className="text-slate-600">{row.account.name}</Td>
                        <Td className="max-w-xs truncate text-muted">{row.notes || '—'}</Td>
                        <Td className="whitespace-nowrap font-extrabold text-rose-600">{formatMoney(row.amount)}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
              <Pager page={listPage} pages={Math.max(1, Math.ceil(expenseTotalCount / pageSize))} total={expenseTotalCount} from={expenseTotalCount === 0 ? 0 : (listPage - 1) * pageSize + 1} to={Math.min(listPage * pageSize, expenseTotalCount)} pageSize={pageSize} onPageSize={setPageSize} onPage={setListPage} />
            </Card>
          </div>
        </div>
      )}

      {tab === 'checks' && (
        <div className="grid gap-4 lg:grid-cols-[340px_1fr]">
          <Card>
            <CardHeader title="تسجيل شيك" subtitle="وارد من عميل أو صادر لمورد" icon={Plus} />
            <form
              className="space-y-3"
              onSubmit={async (e) => {
                e.preventDefault();
                if (!checkForm.checkNumber.trim() || !checkForm.bankName.trim()) return toast.error('أدخل رقم الشيك واسم البنك');
                if (num(checkForm.amount) <= 0) return toast.error('أدخل مبلغًا أكبر من صفر');
                if (!checkForm.dueDate) return toast.error('حدد تاريخ الاستحقاق');
                if (checkForm.direction === 'IN' && !checkForm.customerId) return toast.error('اختر العميل للشيك الوارد');
                if (checkForm.direction === 'OUT' && !checkForm.supplierId) return toast.error('اختر المورد للشيك الصادر');
                const ok = await run(() => api('/finance/checks', {
                  method: 'POST',
                  body: JSON.stringify({
                    direction: checkForm.direction,
                    checkNumber: checkForm.checkNumber,
                    bankName: checkForm.bankName,
                    amount: num(checkForm.amount),
                    dueDate: checkForm.dueDate,
                    customerId: checkForm.direction === 'IN' ? checkForm.customerId : undefined,
                    supplierId: checkForm.direction === 'OUT' ? checkForm.supplierId : undefined,
                  }),
                }), 'تم تسجيل الشيك');
                if (ok) setCheckForm({ ...checkForm, checkNumber: '', bankName: '', amount: '', dueDate: '', customerId: '', supplierId: '' });
              }}
            >
              <div className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1">
                {[['IN', 'شيك وارد'], ['OUT', 'شيك صادر']].map(([v, l]) => (
                  <button key={v} type="button" onClick={() => setCheckForm({ ...checkForm, direction: v, customerId: '', supplierId: '' })} className={`h-9 rounded-lg text-[13px] font-bold transition ${checkForm.direction === v ? 'bg-white text-brand-800 shadow-sm' : 'text-slate-500'}`}>{l}</button>
                ))}
              </div>
              {checkForm.direction === 'IN' ? (
                <div>
                  <Label>العميل</Label>
                  <Select value={checkForm.customerId} onChange={(e) => setCheckForm({ ...checkForm, customerId: e.target.value })}>
                    <option value="">اختر العميل</option>
                    {parties.customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </Select>
                </div>
              ) : (
                <div>
                  <Label>المورد</Label>
                  <Select value={checkForm.supplierId} onChange={(e) => setCheckForm({ ...checkForm, supplierId: e.target.value })}>
                    <option value="">اختر المورد</option>
                    {parties.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </Select>
                </div>
              )}
              <div><Label>رقم الشيك</Label><Input value={checkForm.checkNumber} onChange={(e) => setCheckForm({ ...checkForm, checkNumber: e.target.value })} dir="ltr" /></div>
              <div><Label>البنك</Label><Input value={checkForm.bankName} onChange={(e) => setCheckForm({ ...checkForm, bankName: e.target.value })} /></div>
              <div className="grid grid-cols-2 gap-2">
                <div><Label>المبلغ</Label><NumberInput value={checkForm.amount} onValueChange={(v) => setCheckForm({ ...checkForm, amount: v })} /></div>
                <div><Label>الاستحقاق</Label><Input type="date" value={checkForm.dueDate} onChange={(e) => setCheckForm({ ...checkForm, dueDate: e.target.value })} /></div>
              </div>
              <Button type="submit" className="w-full" disabled={busy}>تسجيل الشيك</Button>
            </form>
          </Card>
          <Card>
            <CardHeader
              title="دفتر الشيكات"
              subtitle={`${checkTotal} شيك`}
              icon={FileCheck2}
              actions={
                <div className="flex rounded-xl bg-slate-100 p-1">
                  {([['ALL', 'الكل'], ['PENDING', 'معلقة'], ['IN', 'واردة'], ['OUT', 'صادرة']] as const).map(([v, l]) => (
                    <button key={v} type="button" onClick={() => setCheckFilter(v)} className={`h-8 rounded-lg px-3 text-xs font-bold transition ${checkFilter === v ? 'bg-white text-brand-800 shadow-sm' : 'text-slate-500'}`}>{l}</button>
                  ))}
                </div>
              }
            />
            {checkTotal === 0 ? <Empty text="لا توجد شيكات" /> : (
              <Table>
                <thead><tr><Th>الشيك</Th><Th>الطرف</Th><Th>البنك</Th><Th>الاستحقاق</Th><Th>المبلغ</Th><Th>الحالة</Th><Th></Th></tr></thead>
                <tbody>
                  {visibleChecks.map((row) => {
                    const st = CHECK_STATUS[row.status] || { label: row.status, tone: 'slate' as Tone };
                    const overdue = row.status === 'PENDING' && new Date(row.dueDate).getTime() < Date.now();
                    return (
                      <tr key={row.id} className={row.direction === 'IN' ? 'row-debit' : 'row-credit'}>
                        <Td>
                          <div className="font-mono text-xs font-bold text-slate-800" dir="ltr">{row.checkNumber}</div>
                          <div className="mt-0.5"><Badge tone={row.direction === 'IN' ? 'emerald' : 'rose'}>{row.direction === 'IN' ? 'وارد' : 'صادر'}</Badge></div>
                        </Td>
                        <Td className="font-semibold text-slate-700">{row.customer?.name || row.supplier?.name || '—'}</Td>
                        <Td className="text-slate-600">{row.bankName}</Td>
                        <Td className={`whitespace-nowrap ${overdue ? 'font-bold text-rose-600' : 'text-slate-500'}`}>{formatDate(row.dueDate)}{overdue && <div className="text-[11px]">مستحق</div>}</Td>
                        <Td className="whitespace-nowrap font-extrabold">{formatMoney(row.amount)}</Td>
                        <Td><Badge tone={st.tone}>{st.label}</Badge></Td>
                        <Td>
                          {row.status === 'PENDING' && (
                            <div className="flex items-center gap-1.5">
                              <Select value={settleMethod[row.id] || ''} onChange={(e) => setSettleMethod({ ...settleMethod, [row.id]: e.target.value })}>
                                <option value="">طريقة التحصيل</option>
                                {methods.filter((method) => method.kind === 'IMMEDIATE').map((method) => <option key={method.id} value={method.id}>{method.name}</option>)}
                              </Select>
                              <Button size="sm" variant="soft" disabled={busy} onClick={() => {
                                const methodId = settleMethod[row.id];
                                if (!methodId) return toast.error('اختر طريقة الدفع اللي هيدخل عليها الشيك');
                                return run(() => api(`/finance/checks/${row.id}`, {
                                  method: 'PATCH',
                                  body: JSON.stringify({ status: 'CLEARED', methodId }),
                                }), row.direction === 'IN' ? 'تم تحصيل الشيك' : 'تم صرف الشيك');
                              }}>{row.direction === 'IN' ? 'تحصيل' : 'صرف'}</Button>
                              <Button size="sm" variant="ghost" disabled={busy} onClick={async () => {
                                if (!(await confirm({ title: 'تسجيل شيك مرتد', message: `هل تريد تسجيل الشيك ${row.checkNumber} كمرتد؟`, confirmLabel: 'مرتد', danger: true }))) return;
                                await run(() => api(`/finance/checks/${row.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'BOUNCED' }) }), 'تم تسجيل الشيك كمرتد');
                              }}>مرتد</Button>
                            </div>
                          )}
                        </Td>
                      </tr>
                    );
                  })}
                </tbody>
              </Table>
            )}
            <Pager page={listPage} pages={Math.max(1, Math.ceil(checkTotal / pageSize))} total={checkTotal} from={checkTotal === 0 ? 0 : (listPage - 1) * pageSize + 1} to={Math.min(listPage * pageSize, checkTotal)} pageSize={pageSize} onPageSize={setPageSize} onPage={setListPage} />
          </Card>
        </div>
      )}

      {tab === 'assets' && (
        <div className="grid gap-4 lg:grid-cols-[340px_1fr]">
          <Card>
            <CardHeader
              title={editingAssetId ? 'تعديل أصل ثابت' : 'إضافة أصل ثابت'}
              subtitle="مجموع قيم الأصول = رأس مال الشركة"
              icon={Plus}
            />
            <form
              className="space-y-3"
              onSubmit={async (e) => {
                e.preventDefault();
                if (!assetForm.name.trim()) return toast.error('اكتب اسم الأصل');
                if (num(assetForm.value) <= 0) return toast.error('أدخل قيمة أكبر من صفر');
                const payload = {
                  name: assetForm.name.trim(),
                  value: num(assetForm.value),
                  acquiredAt: assetForm.acquiredAt || undefined,
                  notes: assetForm.notes.trim() || undefined,
                };
                const ok = await run(
                  () => editingAssetId
                    ? api(`/finance/fixed-assets/${editingAssetId}`, { method: 'PATCH', body: JSON.stringify(payload) })
                    : api('/finance/fixed-assets', { method: 'POST', body: JSON.stringify(payload) }),
                  editingAssetId ? 'تم تعديل الأصل' : 'تمت إضافة الأصل',
                );
                if (ok) resetAssetForm();
              }}
            >
              <div>
                <Label>اسم الأصل</Label>
                <Input value={assetForm.name} onChange={(e) => setAssetForm({ ...assetForm, name: e.target.value })} placeholder="مثال: سيارة نقل / ماكينة / أثاث" />
              </div>
              <div>
                <Label>القيمة</Label>
                <NumberInput value={assetForm.value} onValueChange={(v) => setAssetForm({ ...assetForm, value: v })} />
              </div>
              <div>
                <Label>تاريخ الاقتناء</Label>
                <Input type="date" value={assetForm.acquiredAt} onChange={(e) => setAssetForm({ ...assetForm, acquiredAt: e.target.value })} />
              </div>
              <div>
                <Label>ملاحظة</Label>
                <Input value={assetForm.notes} onChange={(e) => setAssetForm({ ...assetForm, notes: e.target.value })} placeholder="اختياري" />
              </div>
              <div className="flex gap-2">
                <Button type="submit" className="flex-1" disabled={busy}>{editingAssetId ? 'حفظ التعديل' : 'إضافة الأصل'}</Button>
                {editingAssetId && (
                  <Button type="button" variant="secondary" disabled={busy} onClick={resetAssetForm}>إلغاء</Button>
                )}
              </div>
            </form>
          </Card>
          <Card>
            <CardHeader
              title="سجل الأصول الثابتة"
              subtitle={`رأس المال ${formatMoney(assetCapital)}`}
              icon={Building2}
            />
            {assets.length === 0 ? (
              <Empty text="لا توجد أصول ثابتة" hint="أضف أول أصل من النموذج" />
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>الأصل</Th>
                    <Th>تاريخ الاقتناء</Th>
                    <Th>ملاحظة</Th>
                    <Th>القيمة</Th>
                    <Th></Th>
                  </tr>
                </thead>
                <tbody>
                  {assets.map((row) => (
                    <tr key={row.id}>
                      <Td className="font-semibold text-slate-800">{row.name}</Td>
                      <Td className="whitespace-nowrap text-slate-500">{formatDate(row.acquiredAt)}</Td>
                      <Td className="max-w-xs truncate text-muted">{row.notes || '—'}</Td>
                      <Td className="whitespace-nowrap font-extrabold text-brand-800">{formatMoney(row.value)}</Td>
                      <Td>
                        <div className="flex gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => {
                              setEditingAssetId(row.id);
                              setAssetForm({
                                name: row.name,
                                value: row.value,
                                acquiredAt: row.acquiredAt.slice(0, 10),
                                notes: row.notes || '',
                              });
                            }}
                          >
                            تعديل
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={async () => {
                              if (!(await confirm({
                                title: 'حذف أصل ثابت',
                                message: `حذف «${row.name}» من سجل رأس المال؟`,
                                confirmLabel: 'حذف',
                                danger: true,
                              }))) return;
                              await run(() => api(`/finance/fixed-assets/${row.id}`, { method: 'DELETE' }), 'تم حذف الأصل');
                              if (editingAssetId === row.id) resetAssetForm();
                            }}
                          >
                            <Trash2 size={14} />
                          </Button>
                        </div>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
            {assets.length > 0 && (
              <div className="mt-4 flex items-center justify-between rounded-2xl bg-brand-50 px-4 py-3 text-sm">
                <span className="font-bold text-brand-800">إجمالي رأس مال الشركة</span>
                <span className="text-lg font-extrabold text-brand-900">{formatMoney(assetCapital)}</span>
              </div>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
