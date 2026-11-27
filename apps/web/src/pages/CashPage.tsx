import { useEffect, useMemo, useState } from 'react';
import {
  ArrowDownLeft, ArrowLeftRight, ArrowUpRight, Plus, Wallet, Banknote, Building2,
} from 'lucide-react';
import { api, formatDate, formatMoney } from '../lib/api';
import { dueTone } from '../lib/due';
import { DueAmount } from '../components/DueAmount';
import { useToast } from '../lib/feedback';
import {
  Badge, Button, Card, CardHeader, Empty, Input, Label, Modal, NumberInput, PageHeader, Pager, SearchBox, Select, StatCard, StatGrid, Table, Td, Th,
} from '../components/ui';

type PayMethod = {
  id: string; code: string; name: string; kind: 'IMMEDIATE' | 'CHECK';
  cashAccountId?: string | null; cashAccount?: { balance: number } | null;
};

type Account = {
  id: string; code: string; name: string; balance: number; accountType?: string;
  glAccount?: { id: string; code: string; name: string } | null;
};
type GlAccount = { id: string; code: string; name: string; isPostable?: boolean };
type Tx = {
  id: string; direction: 'IN' | 'OUT'; amount: number; description: string; createdAt: string;
  paymentMethod?: string; reference?: string | null;
  account: { name: string };
};
type Party = { id: string; name: string; balance?: number; code?: string };
type OpenInvoice = {
  id: string; number: string; total: number; paidAmount: number; remaining: number; status: string; invoiceDate: string;
};
type Receipt = {
  id: string; number: string; amount: number; paymentMethod: string; receivedAt: string;
  referenceNo?: string | null; note?: string | null;
  customer: { name: string }; cashAccount?: { name: string } | null;
  salesInvoice?: { number: string } | null;
};
type Payment = {
  id: string; number: string; amount: number; paymentMethod: string; paidAt: string;
  referenceNo?: string | null; note?: string | null;
  supplier: { name: string }; cashAccount?: { name: string } | null;
  purchaseInvoice?: { number: string } | null;
};

type Tab = 'overview' | 'receipts' | 'payments' | 'movements';

function oldestOpen(rows: OpenInvoice[]) {
  const open = rows.filter((row) => row.remaining > 0.009);
  const source = open.length ? open : rows;
  return source.reduce((best, row) => (row.invoiceDate < best ? row.invoiceDate : best), source[0].invoiceDate);
}

function dueBox(rows: OpenInvoice[]) {
  const tones = rows.filter((row) => row.remaining > 0.009).map((row) => dueTone(row.invoiceDate, row.remaining));
  if (tones.includes('red')) return 'border-rose-200 bg-rose-50';
  if (tones.includes('yellow')) return 'border-amber-200 bg-amber-50';
  if (tones.includes('green')) return 'border-emerald-200 bg-emerald-50';
  return 'border-slate-200 bg-slate-50';
}

export function CashPage() {
  const [tab, setTab] = useState<Tab>('overview');
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [methods, setMethods] = useState<PayMethod[]>([]);
  const [txs, setTxs] = useState<Tx[]>([]);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [customers, setCustomers] = useState<Party[]>([]);
  const [suppliers, setSuppliers] = useState<Party[]>([]);

  const [txOpen, setTxOpen] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [accOpen, setAccOpen] = useState(false);

  const [receiptForm, setReceiptForm] = useState({
    customerId: '', methodId: '', amount: '' as number | '', salesInvoiceId: '',
    referenceNo: '', note: '',
  });
  const [paymentForm, setPaymentForm] = useState({
    supplierId: '', methodId: '', amount: '' as number | '', purchaseInvoiceId: '',
    referenceNo: '', note: '',
  });
  const [accForm, setAccForm] = useState({ code: '', name: '', balance: '' as number | '', kind: 'IMMEDIATE', accountType: 'CASH' });

  const [customerSummary, setCustomerSummary] = useState<{ balance: number; openInvoices: OpenInvoice[] } | null>(null);
  const [supplierSummary, setSupplierSummary] = useState<{ balance: number; openInvoices: OpenInvoice[] } | null>(null);
  const [search, setSearch] = useState('');
  const [listPage, setListPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [totals, setTotals] = useState({ receipts: 0, payments: 0, movements: 0 });
  const [amounts, setAmounts] = useState({ receipts: 0, payments: 0 });
  const [glAccounts, setGlAccounts] = useState<GlAccount[]>([]);
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferForm, setTransferForm] = useState({
    fromAccountId: '', toAccountId: '', amount: '' as number | '', description: '',
  });
  const [txForm, setTxForm] = useState({
    accountId: '', direction: 'IN', amount: '' as number | '', description: '', counterpartAccountId: '',
  });
  const toast = useToast();

  async function load() {
    const params = new URLSearchParams({ page: String(listPage), pageSize: String(pageSize) });
    if (search.trim()) params.set('q', search.trim());
    // كل طلب لوحده عشان صلاحية ناقصة (زي الموردين للمبيعات) متوقفش الصفحة كلها
    const [a, m, t, c, s, r, p, chart] = await Promise.all([
      api<Account[]>('/cash/accounts').catch(() => [] as Account[]),
      api<PayMethod[]>('/cash/methods').catch(() => [] as PayMethod[]),
      api<{ items: Tx[]; total: number }>(`/cash/transactions?${params}`).catch(() => ({ items: [], total: 0 })),
      api<Party[]>('/customers').catch(() => [] as Party[]),
      api<Party[]>('/suppliers').catch(() => [] as Party[]),
      api<{ items: Receipt[]; total: number; amount: number }>(`/cash/receipts?${params}`).catch(() => ({ items: [], total: 0, amount: 0 })),
      api<{ items: Payment[]; total: number; amount: number }>(`/cash/payments?${params}`).catch(() => ({ items: [], total: 0, amount: 0 })),
      api<GlAccount[] | { items?: GlAccount[] }>('/accounting/accounts').catch(() => [] as GlAccount[]),
    ]);
    setAccounts(a);
    setMethods(m);
    setTxs(t.items);
    setCustomers(c);
    setSuppliers(s);
    setReceipts(r.items);
    setPayments(p.items);
    setTotals({ receipts: r.total, payments: p.total, movements: t.total });
    setAmounts({ receipts: r.amount, payments: p.amount });
    const chartRows = Array.isArray(chart) ? chart : chart.items || [];
    setGlAccounts(chartRows.filter((row) => row.isPostable !== false));
  }

  useEffect(() => { setListPage(1); }, [search, pageSize]);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      load().catch((e) => toast.error(e instanceof Error ? e.message : 'تعذر تحميل الخزنة'));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [listPage, pageSize, search]);

  const filteredReceipts = receipts;
  const filteredPayments = payments;
  const filteredTxs = txs;
  const pageCount = (count: number) => Math.max(1, Math.ceil(count / pageSize));
  const pageFrom = (count: number) => (count === 0 ? 0 : (Math.min(listPage, pageCount(count)) - 1) * pageSize + 1);
  const pageTo = (count: number) => Math.min(Math.min(listPage, pageCount(count)) * pageSize, count);

  useEffect(() => {
    if (!receiptForm.customerId) {
      setCustomerSummary(null);
      return;
    }
    api<{ balance: number; openInvoices: OpenInvoice[] }>(`/cash/customers/${receiptForm.customerId}/summary`)
      .then(setCustomerSummary)
      .catch(() => setCustomerSummary(null));
  }, [receiptForm.customerId]);

  useEffect(() => {
    if (!paymentForm.supplierId) {
      setSupplierSummary(null);
      return;
    }
    api<{ balance: number; openInvoices: OpenInvoice[] }>(`/cash/suppliers/${paymentForm.supplierId}/summary`)
      .then(setSupplierSummary)
      .catch(() => setSupplierSummary(null));
  }, [paymentForm.supplierId]);

  async function saveTx() {
    try {
      await api('/cash/transactions', {
        method: 'POST',
        body: JSON.stringify({
          accountId: txForm.accountId,
          direction: txForm.direction,
          amount: txForm.amount === '' ? 0 : txForm.amount,
          description: txForm.description,
          counterpartAccountId: txForm.counterpartAccountId || undefined,
        }),
      });
      setTxOpen(false);
      setTxForm({ accountId: '', direction: 'IN', amount: '', description: '', counterpartAccountId: '' });
      toast.success('تم تسجيل الحركة وترحيلها للحسابات');
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر حفظ الحركة');
    }
  }

  async function saveTransfer() {
    try {
      if (!transferForm.fromAccountId || !transferForm.toAccountId) {
        toast.error('اختر الخزنة المحوّل منها وإليها');
        return;
      }
      if (transferForm.fromAccountId === transferForm.toAccountId) {
        toast.error('لا يمكن التحويل لنفس الخزنة');
        return;
      }
      if (transferForm.amount === '' || Number(transferForm.amount) <= 0) {
        toast.error('أدخل مبلغًا أكبر من صفر');
        return;
      }
      await api('/cash/transfers', {
        method: 'POST',
        body: JSON.stringify({
          fromAccountId: transferForm.fromAccountId,
          toAccountId: transferForm.toAccountId,
          amount: transferForm.amount,
          description: transferForm.description || undefined,
        }),
      });
      setTransferOpen(false);
      setTransferForm({ fromAccountId: '', toAccountId: '', amount: '', description: '' });
      toast.success('تم التحويل وترحيله للحسابات');
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر التحويل');
    }
  }

  async function syncGl() {
    try {
      const res = await api<{ linked: number; failed: { code: string; error: string }[] }>('/cash/sync-gl', {
        method: 'POST',
        body: '{}',
      });
      toast.success(`تم ربط ${res.linked} خزنة بدليل الحسابات`);
      if (res.failed?.length) toast.error(`${res.failed.length} خزنة فشلت في الربط`);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر مزامنة الربط المحاسبي');
    }
  }

  async function saveReceipt() {
    try {
      await api('/cash/receipts', {
        method: 'POST',
        body: JSON.stringify({
          customerId: receiptForm.customerId,
          methodId: receiptForm.methodId,
          amount: receiptForm.amount === '' ? 0 : receiptForm.amount,
          salesInvoiceId: receiptForm.salesInvoiceId || undefined,
          referenceNo: receiptForm.referenceNo || undefined,
          note: receiptForm.note || undefined,
        }),
      });
      setReceiptOpen(false);
      setReceiptForm({
        customerId: '', methodId: '', amount: '', salesInvoiceId: '',
        referenceNo: '', note: '',
      });
      setTab('receipts');
      toast.success('تم تسجيل التحصيل');
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر حفظ التحصيل');
    }
  }

  async function savePayment() {
    try {
      await api('/cash/payments', {
        method: 'POST',
        body: JSON.stringify({
          supplierId: paymentForm.supplierId,
          methodId: paymentForm.methodId,
          amount: paymentForm.amount === '' ? 0 : paymentForm.amount,
          purchaseInvoiceId: paymentForm.purchaseInvoiceId || undefined,
          referenceNo: paymentForm.referenceNo || undefined,
          note: paymentForm.note || undefined,
        }),
      });
      setPaymentOpen(false);
      setPaymentForm({
        supplierId: '', methodId: '', amount: '', purchaseInvoiceId: '',
        referenceNo: '', note: '',
      });
      setTab('payments');
      toast.success('تم تسجيل السداد');
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر حفظ السداد');
    }
  }

  async function saveAccount() {
    try {
      await api('/cash/methods', {
        method: 'POST',
        body: JSON.stringify({
          ...accForm,
          balance: accForm.balance === '' ? 0 : accForm.balance,
        }),
      });
      setAccOpen(false);
      setAccForm({ code: '', name: '', balance: '', kind: 'IMMEDIATE', accountType: 'CASH' });
      toast.success('تم إنشاء طريقة الدفع / الخزنة');
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر حفظ الخزنة');
    }
  }

  const total = accounts.reduce((s, a) => s + a.balance, 0);
  const cashAccounts = useMemo(() => accounts.filter((a) => (a.accountType || 'CASH') === 'CASH'), [accounts]);
  const bankAccounts = useMemo(() => accounts.filter((a) => a.accountType === 'BANK'), [accounts]);

  const cashTotal = cashAccounts.reduce((s, a) => s + a.balance, 0);
  const bankTotal = bankAccounts.reduce((s, a) => s + a.balance, 0);
  const inflow = txs.filter((t) => t.direction === 'IN').reduce((s, t) => s + t.amount, 0);
  const outflow = txs.filter((t) => t.direction !== 'IN').reduce((s, t) => s + t.amount, 0);
  const netFlow = inflow - outflow;
  const methodName = (id?: string | null) => methods.find((m) => m.id === id)?.name || '—';
  const checkMethods = methods.filter((m) => m.kind === 'CHECK');

  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: 'overview', label: 'الحسابات', count: accounts.length },
    { id: 'receipts', label: 'التحصيلات', count: receipts.length },
    { id: 'payments', label: 'السدادات', count: payments.length },
    { id: 'movements', label: 'الحركات', count: txs.length },
  ];

  return (
    <div>
      <PageHeader
        title="الخزنة"
        subtitle="حسابات نقدية وبنكية · تحصيل · سداد · طرق دفع"
        actions={
          <>
            <SearchBox value={search} onChange={setSearch} placeholder="بحث في الخزنة..." />
            <Button variant="secondary" onClick={() => syncGl()}>ربط بالحسابات</Button>
            <Button variant="secondary" onClick={() => setAccOpen(true)}><Plus size={16} /> طريقة دفع</Button>
            <Button variant="secondary" onClick={() => setReceiptOpen(true)}><ArrowDownLeft size={16} /> تحصيل</Button>
            <Button variant="secondary" onClick={() => setPaymentOpen(true)}><ArrowUpRight size={16} /> سداد</Button>
            <Button variant="secondary" onClick={() => setTransferOpen(true)}><ArrowLeftRight size={16} /> تحويل</Button>
            <Button onClick={() => setTxOpen(true)}>حركة يدوية</Button>
          </>
        }
      />

      <StatGrid>
        <StatCard label="إجمالي الأرصدة" value={formatMoney(total)} hint={`${accounts.length} حساب نشط`} icon={Wallet} tone="brand" />
        <StatCard label="النقدية بالخزن" value={formatMoney(cashTotal)} hint={`${cashAccounts.length} خزنة`} icon={Banknote} tone="emerald" />
        <StatCard label="أرصدة البنوك" value={formatMoney(bankTotal)} hint={`${bankAccounts.length} حساب بنكي`} icon={Building2} tone="sky" />
        <StatCard label="صافي الحركة المسجلة" value={formatMoney(netFlow)} hint={`وارد ${formatMoney(inflow)} · صادر ${formatMoney(outflow)}`} icon={ArrowLeftRight} tone={netFlow >= 0 ? 'emerald' : 'rose'} />
      </StatGrid>

      <div className="mb-4 flex w-fit max-w-full flex-wrap rounded-xl border border-slate-200 bg-white p-1 shadow-sm no-print">
        {tabs.map((t) => (
          <button key={t.id} type="button" onClick={() => setTab(t.id)} className={`inline-flex h-9 items-center gap-2 rounded-lg px-4 text-[13px] font-bold transition ${tab === t.id ? 'bg-brand-700 text-white shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}>
            {t.label}
            {t.count !== undefined && <span className={`rounded-md px-1.5 text-[11px] tabular-nums ${tab === t.id ? 'bg-white/20' : 'bg-slate-100'}`}>{t.count}</span>}
          </button>
        ))}
      </div>

      {tab === 'overview' && (
        <>
        <div className="grid gap-4 lg:grid-cols-2">
          {([['الخزن النقدية', cashAccounts, Banknote, 'from-emerald-500 to-teal-800'], ['الحسابات البنكية', bankAccounts, Building2, 'from-brand-600 to-brand-950']] as const).map(([title, list, Icon, gradient]) => (
            <Card key={title}>
              <CardHeader title={title} subtitle={`الإجمالي ${formatMoney(list.reduce((s, a) => s + a.balance, 0))}`} icon={Icon} />
              {list.length === 0 ? <Empty text={`لا توجد ${title}`} /> : (
                <div className="grid gap-3 sm:grid-cols-2">
                  {list.map((a) => (
                    <div key={a.id} className={`relative overflow-hidden rounded-2xl bg-gradient-to-br ${gradient} p-4 text-white shadow-lg`}>
                      <div className="pointer-events-none absolute -left-6 -top-8 h-24 w-24 rounded-full bg-white/10" />
                      <div className="pointer-events-none absolute -bottom-10 left-12 h-24 w-24 rounded-full bg-white/5" />
                      <div className="relative flex items-center justify-between text-xs text-white/80">
                        <span className="flex items-center gap-1.5 font-semibold"><Icon size={14} />{a.name}</span>
                        <span className="font-mono tracking-widest" dir="ltr">{a.code}</span>
                      </div>
                      <div className="relative mt-5 text-[1.35rem] font-black tracking-tight tabular-nums">{formatMoney(a.balance)}</div>
                      <div className="relative mt-1 text-[11px] text-white/70">{total > 0 ? `${((a.balance / total) * 100).toFixed(1)}% من إجمالي الأرصدة` : '—'}</div>
                      <div className="relative mt-2 text-[11px] font-semibold text-white/85">
                        {a.glAccount
                          ? <>دليل الحسابات: <span className="font-mono" dir="ltr">{a.glAccount.code}</span> · {a.glAccount.name}</>
                          : 'غير مربوطة بالدليل — اضغط «ربط بالحسابات»'}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          ))}
        </div>
        {checkMethods.length > 0 && (
          <Card className="mt-4">
            <CardHeader title="طرق الشيك" subtitle="المبلغ مش بيدخل أي حساب غير لما تحصّل الشيك وتختار طريقة الدفع ساعتها" />
            <div className="flex flex-wrap gap-2 p-4">
              {checkMethods.map((m) => (
                <Badge key={m.id} tone="amber">{m.name}</Badge>
              ))}
            </div>
          </Card>
        )}
        </>
      )}

      {tab === 'receipts' && (
        <Card>
          <CardHeader title="سجل التحصيلات من العملاء" subtitle={`${totals.receipts} عملية · ${formatMoney(amounts.receipts)}`} icon={ArrowDownLeft} />
          {receipts.length === 0 ? <Empty /> : (
            <Table>
              <thead>
                <tr>
                  <Th>الرقم</Th><Th>العميل</Th><Th>الفاتورة</Th><Th>الحساب</Th>
                  <Th>طريقة الدفع</Th><Th>المبلغ</Th><Th>التاريخ</Th>
                </tr>
              </thead>
              <tbody>
                {filteredReceipts.map((r) => (
                  <tr key={r.id} className="row-debit">
                    <Td><span className="font-mono text-xs font-bold text-brand-700" dir="ltr">{r.number}</span></Td>
                    <Td className="font-bold text-slate-900">{r.customer.name}</Td>
                    <Td><span className="font-mono text-xs text-slate-500" dir="ltr">{r.salesInvoice?.number || '—'}</span></Td>
                    <Td className="text-slate-600">{r.cashAccount?.name || 'عند التحصيل'}</Td>
                    <Td><Badge tone="sky">{methodName(r.paymentMethod)}</Badge></Td>
                    <Td className="whitespace-nowrap font-extrabold text-emerald-700">+ {formatMoney(r.amount)}</Td>
                    <Td className="whitespace-nowrap text-slate-500">{formatDate(r.receivedAt)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          <Pager page={listPage} pages={pageCount(totals.receipts)} total={totals.receipts} from={pageFrom(totals.receipts)} to={pageTo(totals.receipts)} pageSize={pageSize} onPageSize={setPageSize} onPage={setListPage} />
        </Card>
      )}

      {tab === 'payments' && (
        <Card>
          <CardHeader title="سجل السداد للموردين" subtitle={`${totals.payments} عملية · ${formatMoney(amounts.payments)}`} icon={ArrowUpRight} />
          {payments.length === 0 ? <Empty /> : (
            <Table>
              <thead>
                <tr>
                  <Th>الرقم</Th><Th>المورد</Th><Th>الفاتورة</Th><Th>الحساب</Th>
                  <Th>طريقة الدفع</Th><Th>المبلغ</Th><Th>التاريخ</Th>
                </tr>
              </thead>
              <tbody>
                {filteredPayments.map((p) => (
                  <tr key={p.id} className="row-credit">
                    <Td><span className="font-mono text-xs font-bold text-brand-700" dir="ltr">{p.number}</span></Td>
                    <Td className="font-bold text-slate-900">{p.supplier.name}</Td>
                    <Td><span className="font-mono text-xs text-slate-500" dir="ltr">{p.purchaseInvoice?.number || '—'}</span></Td>
                    <Td className="text-slate-600">{p.cashAccount?.name || 'عند الصرف'}</Td>
                    <Td><Badge tone="sky">{methodName(p.paymentMethod)}</Badge></Td>
                    <Td className="whitespace-nowrap font-extrabold text-rose-600">− {formatMoney(p.amount)}</Td>
                    <Td className="whitespace-nowrap text-slate-500">{formatDate(p.paidAt)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          <Pager page={listPage} pages={pageCount(totals.payments)} total={totals.payments} from={pageFrom(totals.payments)} to={pageTo(totals.payments)} pageSize={pageSize} onPageSize={setPageSize} onPage={setListPage} />
        </Card>
      )}

      {tab === 'movements' && (
        <Card>
          <CardHeader title="كل حركات الخزنة" subtitle={`${totals.movements} حركة`} icon={ArrowLeftRight} />
          {txs.length === 0 ? <Empty /> : (
            <Table>
              <thead>
                <tr>
                  <Th>التاريخ</Th><Th>الحساب</Th><Th>الوصف</Th><Th>طريقة الدفع</Th><Th>النوع</Th><Th>المبلغ</Th>
                </tr>
              </thead>
              <tbody>
                {filteredTxs.map((t) => (
                  <tr key={t.id} className={t.direction === 'IN' ? 'row-debit' : 'row-credit'}>
                    <Td className="whitespace-nowrap text-slate-500">{formatDate(t.createdAt)}</Td>
                    <Td className="font-semibold text-slate-700">{t.account.name}</Td>
                    <Td className="max-w-md truncate text-slate-600" >{t.description}</Td>
                    <Td className="text-muted">{methodName(t.paymentMethod)}</Td>
                    <Td><Badge tone={t.direction === 'IN' ? 'emerald' : 'rose'}>{t.direction === 'IN' ? 'وارد' : 'صادر'}</Badge></Td>
                    <Td className={`whitespace-nowrap font-extrabold ${t.direction === 'IN' ? 'text-emerald-700' : 'text-rose-600'}`}>{t.direction === 'IN' ? '+' : '−'} {formatMoney(t.amount)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          <Pager page={listPage} pages={pageCount(totals.movements)} total={totals.movements} from={pageFrom(totals.movements)} to={pageTo(totals.movements)} pageSize={pageSize} onPageSize={setPageSize} onPage={setListPage} />
        </Card>
      )}

      <Modal open={receiptOpen} onClose={() => setReceiptOpen(false)} title="تحصيل من عميل" wide>
        <div className="space-y-3">
          <div>
            <Label>العميل</Label>
            <Select
              value={receiptForm.customerId}
              onChange={(e) => setReceiptForm({ ...receiptForm, customerId: e.target.value, salesInvoiceId: '', amount: '' })}
            >
              <option value="">اختر</option>
              {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
          </div>

          {customerSummary && (
            <div className={`rounded-xl border px-4 py-3 text-sm ${dueBox(customerSummary.openInvoices)}`}>
              <div className="font-bold">
                المستحق على العميل: {customerSummary.openInvoices.length > 0
                  ? <DueAmount date={oldestOpen(customerSummary.openInvoices)} remaining={customerSummary.balance} />
                  : formatMoney(customerSummary.balance)}
              </div>
              {customerSummary.openInvoices.filter((row) => row.remaining > 0.009).length > 0 && (
                <div className="mt-2 space-y-1">
                  {customerSummary.openInvoices.filter((row) => row.remaining > 0.009).map((row) => (
                    <div key={row.id} className="flex items-center justify-between gap-2 text-xs">
                      <span>{row.number}</span>
                      <DueAmount date={row.invoiceDate} remaining={row.remaining} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {customerSummary && customerSummary.openInvoices.length > 0 && (
            <div>
              <Label>ربط بفاتورة (اختياري)</Label>
              <Select
                value={receiptForm.salesInvoiceId}
                onChange={(e) => {
                  const inv = customerSummary.openInvoices.find((i) => i.id === e.target.value);
                  setReceiptForm({
                    ...receiptForm,
                    salesInvoiceId: e.target.value,
                    amount: inv ? inv.remaining : '',
                  });
                }}
              >
                <option value="">بدون فاتورة محددة</option>
                {customerSummary.openInvoices.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.number} — متبقي {formatMoney(i.remaining)}
                  </option>
                ))}
              </Select>
            </div>
          )}

          <div>
            <Label>طريقة الدفع</Label>
            <Select value={receiptForm.methodId} onChange={(e) => setReceiptForm({ ...receiptForm, methodId: e.target.value })}>
              <option value="">اختر</option>
              {methods.map((m) => <option key={m.id} value={m.id}>{m.name}{m.kind === 'CHECK' ? ' — يُحصَّل لاحقًا' : m.cashAccount ? ` (${formatMoney(m.cashAccount.balance)})` : ''}</option>)}
            </Select>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label>المبلغ المحصّل</Label>
              <NumberInput value={receiptForm.amount} onValueChange={(v) => setReceiptForm({ ...receiptForm, amount: v })} />
            </div>
            <div><Label>رقم مرجعي (شيك/تحويل)</Label><Input value={receiptForm.referenceNo} onChange={(e) => setReceiptForm({ ...receiptForm, referenceNo: e.target.value })} /></div>
          </div>
          <div><Label>ملاحظة</Label><Input value={receiptForm.note} onChange={(e) => setReceiptForm({ ...receiptForm, note: e.target.value })} /></div>
          <Button className="w-full" onClick={saveReceipt}>تأكيد التحصيل</Button>
        </div>
      </Modal>

      <Modal open={paymentOpen} onClose={() => setPaymentOpen(false)} title="سداد لمورد" wide>
        <div className="space-y-3">
          <div>
            <Label>المورد</Label>
            <Select
              value={paymentForm.supplierId}
              onChange={(e) => setPaymentForm({ ...paymentForm, supplierId: e.target.value, purchaseInvoiceId: '', amount: '' })}
            >
              <option value="">اختر</option>
              {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </div>

          {supplierSummary && (
            <div className={`rounded-xl border px-4 py-3 text-sm ${dueBox(supplierSummary.openInvoices)}`}>
              <div className="font-bold">
                المستحق للمورد: {supplierSummary.openInvoices.length > 0
                  ? <DueAmount date={oldestOpen(supplierSummary.openInvoices)} remaining={supplierSummary.balance} />
                  : formatMoney(supplierSummary.balance)}
              </div>
              {supplierSummary.openInvoices.filter((row) => row.remaining > 0.009).length > 0 && (
                <div className="mt-2 space-y-1">
                  {supplierSummary.openInvoices.filter((row) => row.remaining > 0.009).map((row) => (
                    <div key={row.id} className="flex items-center justify-between gap-2 text-xs">
                      <span>{row.number}</span>
                      <DueAmount date={row.invoiceDate} remaining={row.remaining} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {supplierSummary && supplierSummary.openInvoices.length > 0 && (
            <div>
              <Label>ربط بفاتورة (اختياري)</Label>
              <Select
                value={paymentForm.purchaseInvoiceId}
                onChange={(e) => {
                  const inv = supplierSummary.openInvoices.find((i) => i.id === e.target.value);
                  setPaymentForm({
                    ...paymentForm,
                    purchaseInvoiceId: e.target.value,
                    amount: inv ? inv.remaining : '',
                  });
                }}
              >
                <option value="">بدون فاتورة محددة</option>
                {supplierSummary.openInvoices.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.number} — متبقي {formatMoney(i.remaining)}
                  </option>
                ))}
              </Select>
            </div>
          )}

          <div>
            <Label>طريقة الدفع</Label>
            <Select value={paymentForm.methodId} onChange={(e) => setPaymentForm({ ...paymentForm, methodId: e.target.value })}>
              <option value="">اختر</option>
              {methods.map((m) => <option key={m.id} value={m.id}>{m.name}{m.kind === 'CHECK' ? ' — يُصرف عند التحصيل' : m.cashAccount ? ` (${formatMoney(m.cashAccount.balance)})` : ''}</option>)}
            </Select>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label>المبلغ المسدَّد</Label>
              <NumberInput value={paymentForm.amount} onValueChange={(v) => setPaymentForm({ ...paymentForm, amount: v })} />
            </div>
            <div><Label>رقم مرجعي (شيك/تحويل)</Label><Input value={paymentForm.referenceNo} onChange={(e) => setPaymentForm({ ...paymentForm, referenceNo: e.target.value })} /></div>
          </div>
          <div><Label>ملاحظة</Label><Input value={paymentForm.note} onChange={(e) => setPaymentForm({ ...paymentForm, note: e.target.value })} /></div>
          <Button className="w-full" onClick={savePayment}>تأكيد السداد</Button>
        </div>
      </Modal>

      <Modal open={txOpen} onClose={() => setTxOpen(false)} title="حركة خزنة يدوية">
        <div className="space-y-3">
          <div>
            <Label>الحساب</Label>
            <Select value={txForm.accountId} onChange={(e) => setTxForm({ ...txForm, accountId: e.target.value })}>
              <option value="">اختر</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}{a.glAccount ? ` · ${a.glAccount.code}` : ''}</option>)}
            </Select>
          </div>
          <div>
            <Label>النوع</Label>
            <Select value={txForm.direction} onChange={(e) => setTxForm({ ...txForm, direction: e.target.value })}>
              <option value="IN">وارد</option>
              <option value="OUT">صادر</option>
            </Select>
          </div>
          <div>
            <Label>المبلغ</Label>
            <NumberInput value={txForm.amount} onValueChange={(v) => setTxForm({ ...txForm, amount: v })} />
          </div>
          <div>
            <Label>حساب المقابل في الدليل (اختياري)</Label>
            <Select value={txForm.counterpartAccountId} onChange={(e) => setTxForm({ ...txForm, counterpartAccountId: e.target.value })}>
              <option value="">افتراضي (إيراد/مصروف تشغيلي)</option>
              {glAccounts.map((g) => <option key={g.id} value={g.id}>{g.code} — {g.name}</option>)}
            </Select>
          </div>
          <div><Label>وصف الحركة</Label><Input value={txForm.description} onChange={(e) => setTxForm({ ...txForm, description: e.target.value })} /></div>
          <Button className="w-full" onClick={saveTx}>حفظ وترحيل</Button>
        </div>
      </Modal>

      <Modal open={transferOpen} onClose={() => setTransferOpen(false)} title="تحويل بين الخزن">
        <div className="space-y-3">
          <div>
            <Label>من خزنة</Label>
            <Select value={transferForm.fromAccountId} onChange={(e) => setTransferForm({ ...transferForm, fromAccountId: e.target.value })}>
              <option value="">اختر</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({formatMoney(a.balance)})</option>)}
            </Select>
          </div>
          <div>
            <Label>إلى خزنة</Label>
            <Select value={transferForm.toAccountId} onChange={(e) => setTransferForm({ ...transferForm, toAccountId: e.target.value })}>
              <option value="">اختر</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({formatMoney(a.balance)})</option>)}
            </Select>
          </div>
          <div>
            <Label>المبلغ</Label>
            <NumberInput value={transferForm.amount} onValueChange={(v) => setTransferForm({ ...transferForm, amount: v })} />
          </div>
          <div><Label>بيان</Label><Input value={transferForm.description} onChange={(e) => setTransferForm({ ...transferForm, description: e.target.value })} /></div>
          <p className="text-xs font-semibold text-slate-500">التحويل ينشئ قيدًا محاسبيًا بين حسابي الدليل المربوطين بالخزنتين (بدون إيراد/مصروف).</p>
          <Button className="w-full" onClick={saveTransfer}>تنفيذ التحويل</Button>
        </div>
      </Modal>

      <Modal open={accOpen} onClose={() => setAccOpen(false)} title="طريقة دفع جديدة">
        <div className="space-y-3">
          <div>
            <Label>النوع</Label>
            <Select value={accForm.kind} onChange={(e) => setAccForm({ ...accForm, kind: e.target.value })}>
              <option value="IMMEDIATE">فوري — يدخل الحساب فورًا</option>
              <option value="CHECK">شيك — يدخل لما تحصّله</option>
            </Select>
          </div>
          {accForm.kind === 'IMMEDIATE' && (
            <div>
              <Label>نوع الحساب</Label>
              <Select value={accForm.accountType} onChange={(e) => setAccForm({ ...accForm, accountType: e.target.value })}>
                <option value="CASH">خزنة نقدية</option>
                <option value="BANK">حساب بنكي</option>
              </Select>
            </div>
          )}
          <div><Label>الكود</Label><Input value={accForm.code} onChange={(e) => setAccForm({ ...accForm, code: e.target.value })} /></div>
          <div><Label>الاسم</Label><Input value={accForm.name} onChange={(e) => setAccForm({ ...accForm, name: e.target.value })} /></div>
          {accForm.kind === 'IMMEDIATE' && (
            <div>
              <Label>رصيد افتتاحي</Label>
              <NumberInput value={accForm.balance} onValueChange={(v) => setAccForm({ ...accForm, balance: v })} />
            </div>
          )}
          <Button className="w-full" onClick={saveAccount}>حفظ</Button>
        </div>
      </Modal>
    </div>
  );
}
