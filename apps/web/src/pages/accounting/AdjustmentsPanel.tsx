import { useEffect, useMemo, useState } from 'react';
import { BookMarked, CheckCircle2, Sparkles } from 'lucide-react';
import { api, formatDate, formatMoney } from '../../lib/api';
import { useToast } from '../../lib/feedback';
import {
  Badge, Button, Card, CardHeader, Empty, ErrorState, Input, Label,
  NumberInput, PageSkeleton, Select, Table, Td, Th, todayIso,
} from '../../components/ui';

type Template = {
  key: string;
  title: string;
  purpose: string;
  example: string;
  entryHint: string;
  debitCode?: string;
  creditCode?: string;
  needsCash?: boolean;
  needsMonths?: boolean;
  external?: 'stock';
};

type Account = {
  id: string;
  code: string;
  name: string;
  type: string;
  isPostable: boolean;
  isActive: boolean;
};

type AdjEntry = {
  id: string;
  number: string;
  entryDate: string;
  description: string;
  status: string;
  lines: { code: string; name: string; debit: number; credit: number }[];
};

function asList<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object' && Array.isArray((data as { items?: unknown }).items)) {
    return (data as { items: T[] }).items;
  }
  return [];
}

const STATUS: Record<string, { label: string; tone: 'amber' | 'emerald' | 'rose' | 'slate' }> = {
  DRAFT: { label: 'مسودة', tone: 'amber' },
  POSTED: { label: 'مرحّل', tone: 'emerald' },
  REVERSED: { label: 'معكوس', tone: 'rose' },
};

export function AdjustmentsPanel() {
  const toast = useToast();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [templates, setTemplates] = useState<Template[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [items, setItems] = useState<AdjEntry[]>([]);
  const [selectedKey, setSelectedKey] = useState('accrued_expense');
  const [entryDate, setEntryDate] = useState(todayIso());
  const [amount, setAmount] = useState<number | ''>('');
  const [note, setNote] = useState('');
  const [months, setMonths] = useState<number | ''>(12);
  const [debitAccountId, setDebitAccountId] = useState('');
  const [creditAccountId, setCreditAccountId] = useState('');
  const [cashAccountId, setCashAccountId] = useState('');
  const [andPost, setAndPost] = useState(true);

  const selected = useMemo(
    () => templates.find((t) => t.key === selectedKey) || null,
    [templates, selectedKey],
  );

  const postable = useMemo(
    () => accounts.filter((a) => a.isPostable && a.isActive).sort((a, b) => a.code.localeCompare(b.code)),
    [accounts],
  );

  const cashAccounts = useMemo(
    () => postable.filter((a) => a.code.startsWith('11')),
    [postable],
  );

  async function load() {
    setBusy(true);
    setError('');
    try {
      const [tpl, acc, list] = await Promise.all([
        api<{ items: Template[] }>('/accounting/adjustments/templates'),
        api<unknown>('/accounting/accounts'),
        api<{ items: AdjEntry[] }>('/accounting/adjustments'),
      ]);
      const next = tpl.items || [];
      setTemplates(next);
      setAccounts(asList<Account>(acc));
      setItems(list.items || []);
      if (next.length && !next.some((t) => t.key === selectedKey)) {
        setSelectedKey(next[0].key);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل التسويات');
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!selected || !postable.length) return;
    if (selected.debitCode) {
      const d = postable.find((a) => a.code === selected.debitCode);
      if (d) setDebitAccountId(d.id);
    }
    if (selected.creditCode && !selected.needsCash) {
      const c = postable.find((a) => a.code === selected.creditCode);
      if (c) setCreditAccountId(c.id);
    }
    if (selected.needsCash) {
      const cash = cashAccounts.find((a) => a.code === '1100') || cashAccounts[0];
      if (cash) setCashAccountId(cash.id);
    }
  }, [selected, postable, cashAccounts]);

  async function ensureAccounts() {
    setBusy(true);
    try {
      const res = await api<{ created: string[] }>('/accounting/adjustments/ensure-accounts', {
        method: 'POST',
        body: '{}',
      });
      toast.success(
        res.created?.length
          ? `تمت إضافة حسابات: ${res.created.join(', ')}`
          : 'حسابات التسوية موجودة بالفعل',
      );
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر تجهيز الحسابات');
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (!selected) return;
    if (selected.external === 'stock') {
      toast.error('افتح شاشة المخزون ← جرد / تسوية كمية');
      return;
    }
    const amt = Number(amount);
    if (!(amt > 0)) {
      toast.error('أدخل المبلغ');
      return;
    }

    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        templateKey: selected.key,
        entryDate,
        amount: amt,
        note: note.trim() || undefined,
        post: andPost,
      };
      if (selected.key === 'custom' || debitAccountId) body.debitAccountId = debitAccountId;
      if (selected.key === 'custom' || (!selected.needsCash && creditAccountId)) {
        body.creditAccountId = creditAccountId;
      }
      if (selected.needsCash) body.cashAccountId = cashAccountId || creditAccountId;
      if (selected.needsMonths && months) body.months = Number(months);

      const res = await api<{ entry: { number: string }; posted: boolean }>('/accounting/adjustments', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      toast.success(
        res.posted
          ? `تم ترحيل التسوية ${res.entry.number}`
          : `تم حفظ مسودة التسوية ${res.entry.number}`,
      );
      setAmount('');
      setNote('');
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر إنشاء التسوية');
    } finally {
      setBusy(false);
    }
  }

  if (!loaded) return <PageSkeleton />;

  return (
    <div className="space-y-4">
      <Card className="border-sky-100 bg-sky-50/70">
        <div className="space-y-2 text-sm leading-relaxed text-slate-800">
          <p className="text-base font-extrabold text-slate-900">التسويات المحاسبية</p>
          <p>
            الجزء اللي بيخلي الحسابات تعكس <strong className="font-extrabold">الواقع في الفترة الصح</strong> —
            مش بس الفلوس اللي دخلت وخرجت (أساس الاستحقاق).
          </p>
          <ol className="list-decimal space-y-1 pr-5 text-xs font-semibold text-slate-600">
            <li>اختار نوع التسوية من الكروت (كهرباء مستحقة، إيجار مقدم…).</li>
            <li>أدخل التاريخ والمبلغ وبيان قصير.</li>
            <li>اضغط «حفظ وترحيل» — النظام يعمل القيد بعلامة [قيد تسوية].</li>
            <li>راجع ميزان المراجعة / قائمة الدخل بعد التسوية عشان الفترة تبقى صحيحة.</li>
          </ol>
          <p className="text-xs font-semibold text-slate-500">
            فايدتها: مصروف نوفمبر يظهر في نوفمبر حتى لو الدفع في ديسمبر — والأرباح تبقى أدق.
          </p>
        </div>
      </Card>

      {error && <Card><ErrorState text={error} onRetry={() => load()} /></Card>}

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" disabled={busy} onClick={() => ensureAccounts()}>
          <Sparkles size={14} /> تجهيز حسابات التسوية
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {templates.map((tpl) => {
          const active = tpl.key === selectedKey;
          return (
            <button
              key={tpl.key}
              type="button"
              onClick={() => setSelectedKey(tpl.key)}
              className={`rounded-2xl border p-4 text-right transition ${
                active
                  ? 'border-slate-800 bg-slate-800 text-white shadow-md'
                  : 'border-slate-200 bg-white hover:border-slate-300'
              }`}
            >
              <div className={`text-sm font-extrabold ${active ? 'text-white' : 'text-slate-900'}`}>
                {tpl.title}
              </div>
              <div className={`mt-1 text-xs font-semibold leading-relaxed ${active ? 'text-slate-200' : 'text-slate-500'}`}>
                {tpl.purpose}
              </div>
            </button>
          );
        })}
      </div>

      {selected && (
        <Card>
          <CardHeader
            title={selected.title}
            subtitle={selected.entryHint}
            icon={BookMarked}
          />
          <p className="mb-3 text-sm font-semibold text-slate-600">
            مثال: {selected.example}
          </p>

          {selected.external === 'stock' ? (
            <div className="rounded-xl border border-amber-100 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-950">
              فروق الجرد والتالف من <strong>المخزون ← جرد / تسوية كمية</strong> عشان الكميات والرصيد المالي يتظبطوا مع بعض.
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <Label>تاريخ التسوية</Label>
                  <Input type="date" value={entryDate} onChange={(e) => setEntryDate(e.target.value)} />
                </div>
                <div>
                  <Label>
                    {selected.needsMonths ? 'إجمالي المبلغ المقدم' : 'المبلغ'}
                  </Label>
                  <NumberInput value={amount} onValueChange={setAmount} />
                </div>
                {selected.needsMonths && (
                  <div>
                    <Label>عدد الأشهر</Label>
                    <NumberInput value={months} onValueChange={setMonths} />
                  </div>
                )}
                <div className={selected.needsMonths ? '' : 'lg:col-span-2'}>
                  <Label>بيان مختصر</Label>
                  <Input
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="مثال: كهرباء مصنع نوفمبر"
                  />
                </div>
              </div>

              {(selected.key === 'custom' || selected.needsCash) && (
                <div className="grid gap-2 sm:grid-cols-2">
                  <div>
                    <Label>حساب المدين</Label>
                    <Select value={debitAccountId} onChange={(e) => setDebitAccountId(e.target.value)}>
                      <option value="">— اختار —</option>
                      {postable.map((a) => (
                        <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                      ))}
                    </Select>
                  </div>
                  {selected.needsCash ? (
                    <div>
                      <Label>حساب النقدية / الخزنة</Label>
                      <Select value={cashAccountId} onChange={(e) => setCashAccountId(e.target.value)}>
                        <option value="">— اختار —</option>
                        {cashAccounts.map((a) => (
                          <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                        ))}
                      </Select>
                    </div>
                  ) : (
                    <div>
                      <Label>حساب الدائن</Label>
                      <Select value={creditAccountId} onChange={(e) => setCreditAccountId(e.target.value)}>
                        <option value="">— اختار —</option>
                        {postable.map((a) => (
                          <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                        ))}
                      </Select>
                    </div>
                  )}
                </div>
              )}

              {selected.needsMonths && Number(amount) > 0 && Number(months) > 0 && (
                <p className="text-xs font-bold text-sky-800">
                  نصيب الشهر الواحد ≈ {formatMoney(Number(amount) / Number(months))} —
                  استخدم «اعتراف بجزء من المقدم» كل شهر بهذا المبلغ.
                </p>
              )}

              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex items-center gap-2 text-sm font-semibold text-slate-700">
                  <input type="checkbox" checked={andPost} onChange={(e) => setAndPost(e.target.checked)} />
                  ترحيل فورًا بعد الحفظ
                </label>
                <Button type="button" disabled={busy} onClick={() => submit()}>
                  <CheckCircle2 size={14} /> {andPost ? 'حفظ وترحيل التسوية' : 'حفظ كمسودة'}
                </Button>
              </div>
            </div>
          )}
        </Card>
      )}

      <Card>
        <CardHeader title="آخر التسويات" subtitle={`${items.length} قيد بعلامة [قيد تسوية]`} icon={BookMarked} />
        {items.length === 0 ? (
          <Empty text="لسه مفيش تسويات — ابدأ بمصروف مستحق أو إيجار مقدم" />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>الرقم</Th>
                <Th>التاريخ</Th>
                <Th>البيان</Th>
                <Th>الحالة</Th>
                <Th>المبلغ</Th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => {
                const st = STATUS[row.status] || { label: row.status, tone: 'slate' as const };
                const amt = row.lines.reduce((s, l) => s + (l.debit || 0), 0);
                return (
                  <tr key={row.id}>
                    <Td className="font-mono text-xs font-bold">{row.number}</Td>
                    <Td>{formatDate(row.entryDate)}</Td>
                    <Td className="max-w-[280px] truncate font-semibold text-slate-800">{row.description}</Td>
                    <Td><Badge tone={st.tone}>{st.label}</Badge></Td>
                    <Td className="font-bold tabular-nums ltr text-left">
                      <span dir="ltr">{formatMoney(amt)}</span>
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}
