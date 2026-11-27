import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { BookMarked, ExternalLink, Filter, ScrollText } from 'lucide-react';
import { api, formatDate, formatMoney } from '../../lib/api';
import { useToast } from '../../lib/feedback';
import {
  AmountTd, AmountTh, Badge, Button, Card, CardHeader, Empty, ErrorState, Input, Label,
  PageSkeleton, Select, Table, Td, Th, todayIso, type Tone,
} from '../../components/ui';

type AccountOpt = { id: string; code: string; name: string; isPostable?: boolean; isActive?: boolean };

type DaybookLine = {
  debit: number;
  credit: number;
  accountId: string;
  account?: { code: string; name: string };
};

type DaybookEntry = {
  id: string;
  number: string;
  entryDate: string;
  description: string;
  status: string;
  sourceType?: string | null;
  sourceId?: string | null;
  createdBy?: { id: string; fullName: string; username: string } | null;
  lines?: DaybookLine[];
};

const STATUS: Record<string, { label: string; tone: Tone }> = {
  DRAFT: { label: 'مسودة — غير معتمد', tone: 'amber' },
  POSTED: { label: 'مرحّل', tone: 'emerald' },
  REVERSED: { label: 'معكوس', tone: 'rose' },
};

const SOURCE_OPTIONS: { id: string; label: string }[] = [
  { id: '', label: 'كل المصادر' },
  { id: 'MANUAL', label: 'قيد يدوي' },
  { id: 'SALE_CONFIRM', label: 'تأكيد بيع' },
  { id: 'SALE_RECEIPT', label: 'تحصيل / بيع نقدي' },
  { id: 'PURCHASE_CONFIRM', label: 'تأكيد شراء' },
  { id: 'PURCHASE_PAYMENT', label: 'سداد / شراء نقدي' },
  { id: 'EXPENSE_CREATE', label: 'مصروف' },
  { id: 'SALE_RETURN', label: 'مرتجع بيع' },
  { id: 'PURCHASE_RETURN', label: 'مرتجع شراء' },
  { id: 'CASH_TXN_IN', label: 'قبض نقدي' },
  { id: 'CASH_TXN_OUT', label: 'صرف نقدي' },
  { id: 'CASH_TRANSFER', label: 'تحويل نقدي' },
  { id: 'PAYROLL_POST', label: 'رواتب' },
  { id: 'MFG_MATERIAL_ISSUE', label: 'صرف تصنيع' },
  { id: 'MFG_FINISHED_GOODS', label: 'إنتاج تام' },
];

const SOURCE_LABEL = Object.fromEntries(SOURCE_OPTIONS.filter((s) => s.id).map((s) => [s.id, s.label]));

function asList<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object') {
    const obj = payload as { items?: T[]; rows?: T[]; accounts?: T[] };
    return obj.items || obj.rows || obj.accounts || [];
  }
  return [];
}

/** يستخرج رقم المستند من sourceId (يشيل REV- و #v…) */
export function documentIdFromSource(sourceId?: string | null): string | null {
  if (!sourceId?.trim()) return null;
  let id = sourceId.trim();
  if (id.startsWith('REV-')) id = id.slice(4);
  const hash = id.indexOf('#');
  if (hash >= 0) id = id.slice(0, hash);
  return id || null;
}

/** رابط صفحة العملية الأصلية — null لو قيد يدوي بلا مصدر */
export function sourcePath(sourceType?: string | null, sourceId?: string | null): { href: string; label: string } | null {
  const docId = documentIdFromSource(sourceId);
  const type = sourceType || 'MANUAL';
  const label = SOURCE_LABEL[type] || type;

  if (!docId || type === 'MANUAL') return null;

  if (type === 'SALE_RECEIPT' || type === 'PURCHASE_PAYMENT') {
    return { href: `/cash`, label: `خزنة · ${label}` };
  }
  if (type.startsWith('SALE_') && type !== 'SALE_RETURN') {
    return { href: `/sales?open=${encodeURIComponent(docId)}`, label: `فاتورة بيع · ${label}` };
  }
  if (type.startsWith('PURCHASE_') && type !== 'PURCHASE_RETURN') {
    return { href: `/purchases?open=${encodeURIComponent(docId)}`, label: `فاتورة شراء · ${label}` };
  }
  if (type === 'SALE_RETURN' || type === 'PURCHASE_RETURN') {
    return { href: `/returns`, label: `مرتجع · ${label}` };
  }
  if (type.startsWith('CASH_') || type.startsWith('CHECK_') || type === 'OPENING_BALANCE') {
    return { href: `/cash`, label: `خزنة · ${label}` };
  }
  if (type.startsWith('MFG_')) {
    return { href: `/manufacturing`, label: `تصنيع · ${label}` };
  }
  if (type.startsWith('PAYROLL_')) {
    return { href: `/hr`, label: `موارد بشرية · ${label}` };
  }
  if (type === 'EXPENSE_CREATE' || type === 'DEPRECIATION') {
    return { href: `/finance`, label: `مالية · ${label}` };
  }
  if (type === 'STOCK_ADJUSTMENT' || type === 'STOCK_TRANSFER') {
    return { href: `/stock`, label: `مخزون · ${label}` };
  }
  return null;
}

function monthStartIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

export function JournalDaybook() {
  const toast = useToast();
  const navigate = useNavigate();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [accounts, setAccounts] = useState<AccountOpt[]>([]);
  const [rows, setRows] = useState<DaybookEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [selected, setSelected] = useState<DaybookEntry | null>(null);

  const [from, setFrom] = useState(monthStartIso);
  const [to, setTo] = useState(todayIso);
  const [number, setNumber] = useState('');
  const [sourceType, setSourceType] = useState('');
  const [accountId, setAccountId] = useState('');
  const [createdById, setCreatedById] = useState('');
  const [status, setStatus] = useState('');
  const [users, setUsers] = useState<{ id: string; fullName: string; username: string }[]>([]);

  async function load() {
    setError('');
    setBusy(true);
    try {
      const params = new URLSearchParams({
        from,
        to,
        sort: 'asc',
        pageSize: '200',
      });
      if (number.trim()) params.set('number', number.trim());
      if (sourceType) params.set('sourceType', sourceType);
      if (accountId) params.set('accountId', accountId);
      if (createdById) params.set('createdById', createdById);
      if (status) params.set('status', status);

      const [je, acc] = await Promise.all([
        api<{ items?: DaybookEntry[]; total?: number } | DaybookEntry[]>(`/accounting/journals?${params}`),
        accounts.length ? Promise.resolve(null) : api<unknown>('/accounting/accounts?includeSystem=1&activeOnly=1'),
      ]);

      const items = asList<DaybookEntry>(je);
      setRows(items);
      setTotal(typeof je === 'object' && je && 'total' in je ? Number(je.total) || items.length : items.length);
      if (acc) {
        setAccounts(
          asList<AccountOpt>(acc).filter((a) => a.isPostable !== false && a.isActive !== false),
        );
      }

      // مستخدمون من البيانات الحالية + محاولة قائمة المستخدمين للأدمن
      const fromRows = items
        .map((r) => r.createdBy)
        .filter((u): u is NonNullable<typeof u> => Boolean(u?.id));
      setUsers((prev) => {
        const map = new Map(prev.map((u) => [u.id, u]));
        for (const u of fromRows) map.set(u.id, u);
        return [...map.values()];
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل دفتر اليومية');
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }

  useEffect(() => {
    load();
    api<{ id: string; fullName: string; username: string }[]>('/users')
      .then((list) => {
        if (Array.isArray(list)) setUsers(list.map((u) => ({ id: u.id, fullName: u.fullName, username: u.username })));
      })
      .catch(() => { /* المحاسب قد لا يملك صلاحية قائمة المستخدمين */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function openEntry(id: string) {
    try {
      const detail = await api<DaybookEntry>(`/accounting/journals/${id}`);
      setSelected(detail);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر فتح القيد');
    }
  }

  const periodDebit = useMemo(
    () => rows.reduce((s, r) => s + (r.lines || []).reduce((a, l) => a + (l.debit || 0), 0), 0),
    [rows],
  );
  const periodCredit = useMemo(
    () => rows.reduce((s, r) => s + (r.lines || []).reduce((a, l) => a + (l.credit || 0), 0), 0),
    [rows],
  );
  const draftCount = rows.filter((r) => r.status === 'DRAFT').length;

  if (!loaded) return <PageSkeleton />;

  return (
    <div className="space-y-4">
      <Card className="border-sky-100 bg-sky-50/70">
        <div className="space-y-2 text-sm leading-relaxed text-slate-800">
          <p className="text-base font-extrabold text-slate-900">دفتر اليومية العامة</p>
          <p>
            هنا تشوف <strong className="font-extrabold">كل القيود بالترتيب الزمني</strong> — زي سجل اليوم:
            شراء، بيع، كهرباء، تحصيل… مش شاشة إنشاء قيد، دي شاشة مراجعة.
          </p>
          <p className="text-xs font-semibold text-slate-500">
            اضغط الصف لفتح التفاصيل · اضغط «المصدر» عشان تفتح الفاتورة أو العملية الأصلية
          </p>
        </div>
      </Card>

      <Card>
        <CardHeader title="فلاتر" subtitle="حدّد الفترة والمصدر والحالة" icon={Filter} />
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
          <div>
            <Label>من تاريخ</Label>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <Label>إلى تاريخ</Label>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div>
            <Label>رقم القيد</Label>
            <Input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="JE-…" dir="ltr" />
          </div>
          <div>
            <Label>مصدر العملية</Label>
            <Select value={sourceType} onChange={(e) => setSourceType(e.target.value)}>
              {SOURCE_OPTIONS.map((s) => <option key={s.id || 'all'} value={s.id}>{s.label}</option>)}
            </Select>
          </div>
          <div>
            <Label>الحساب</Label>
            <Select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">كل الحسابات</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
              ))}
            </Select>
          </div>
          <div>
            <Label>المستخدم</Label>
            <Select value={createdById} onChange={(e) => setCreatedById(e.target.value)}>
              <option value="">الكل</option>
              {users.map((u) => (
                <option key={u.id} value={u.id}>{u.fullName || u.username}</option>
              ))}
            </Select>
          </div>
          <div>
            <Label>حالة القيد</Label>
            <Select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">الكل</option>
              <option value="DRAFT">مسودة (غير معتمد)</option>
              <option value="POSTED">مرحّل</option>
              <option value="REVERSED">معكوس</option>
            </Select>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button type="button" disabled={busy} onClick={load}>عرض الدفتر</Button>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setFrom(monthStartIso());
              setTo(todayIso());
              setNumber('');
              setSourceType('');
              setAccountId('');
              setCreatedById('');
              setStatus('');
            }}
          >
            إعادة ضبط
          </Button>
          {draftCount > 0 && (
            <Badge tone="amber">{draftCount} مسودة تحتاج اعتماد</Badge>
          )}
        </div>
      </Card>

      {error && <Card><ErrorState text={error} onRetry={load} /></Card>}

      <Card>
        <CardHeader
          title="سجل دفتر اليومية"
          subtitle={`${total} قيد · مدين ${formatMoney(periodDebit)} · دائن ${formatMoney(periodCredit)}`}
          icon={BookMarked}
        />
        {rows.length === 0 ? (
          <Empty
            text="مفيش قيود في الفترة دي"
            hint={
              sourceType === 'PURCHASE_PAYMENT' || sourceType === 'SALE_RECEIPT'
                ? 'الشراء/البيع النقدي بيظهر كمان تحت «تأكيد شراء/بيع» لأن السداد مطوي في نفس القيد — جرّب تأكيد الشراء أو امسح الفلتر'
                : 'وسّع التاريخ أو امسح الفلاتر · القيود اليدوية من تبويب «القيود»'
            }
          />
        ) : (
          <div className="overflow-auto rounded-xl border border-slate-200">
            <Table>
              <thead>
                <tr>
                  <Th>رقم القيد</Th>
                  <Th>التاريخ</Th>
                  <Th>البيان</Th>
                  <Th>المصدر</Th>
                  <AmountTh>مدين</AmountTh>
                  <AmountTh>دائن</AmountTh>
                  <Th>الحالة</Th>
                  <Th>المستخدم</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const debit = (row.lines || []).reduce((s, l) => s + (l.debit || 0), 0);
                  const credit = (row.lines || []).reduce((s, l) => s + (l.credit || 0), 0);
                  const st = STATUS[row.status] || { label: row.status, tone: 'slate' as Tone };
                  const src = sourcePath(row.sourceType, row.sourceId);
                  const srcLabel = row.description?.includes('شراء نقدي')
                    ? 'شراء نقدي'
                    : row.description?.includes('بيع نقدي')
                      ? 'بيع نقدي'
                      : (SOURCE_LABEL[row.sourceType || 'MANUAL'] || row.sourceType || '—');
                  return (
                    <tr
                      key={row.id}
                      className={`cursor-pointer ${selected?.id === row.id ? 'bg-brand-50/70' : 'hover:bg-slate-50'}`}
                      onClick={() => openEntry(row.id)}
                    >
                      <Td className="font-mono text-xs font-bold ltr text-left">{row.number}</Td>
                      <Td className="whitespace-nowrap text-slate-500">{formatDate(row.entryDate)}</Td>
                      <Td className="max-w-[220px] truncate font-semibold text-slate-800">{row.description || '—'}</Td>
                      <Td>
                        {src ? (
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 text-xs font-bold text-brand-700 hover:underline"
                            onClick={(e) => {
                              e.stopPropagation();
                              navigate(src.href);
                            }}
                            title={src.label}
                          >
                            {srcLabel}
                            <ExternalLink size={12} />
                          </button>
                        ) : (
                          <Badge tone={row.sourceType === 'MANUAL' || !row.sourceType ? 'brand' : 'slate'}>{srcLabel}</Badge>
                        )}
                      </Td>
                      <AmountTd className="text-xs">{debit ? formatMoney(debit) : '—'}</AmountTd>
                      <AmountTd className="text-xs">{credit ? formatMoney(credit) : '—'}</AmountTd>
                      <Td><Badge tone={st.tone}>{st.label}</Badge></Td>
                      <Td className="text-xs text-slate-500">{row.createdBy?.fullName || row.createdBy?.username || '—'}</Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          </div>
        )}
      </Card>

      {selected && (
        <Card>
          <CardHeader
            title={selected.number}
            subtitle={selected.description || 'تفاصيل القيد'}
            icon={ScrollText}
            actions={(
              <div className="flex flex-wrap gap-2">
                {sourcePath(selected.sourceType, selected.sourceId) && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      const src = sourcePath(selected.sourceType, selected.sourceId);
                      if (src) navigate(src.href);
                    }}
                  >
                    <ExternalLink size={14} /> فتح المصدر
                  </Button>
                )}
                <Button type="button" variant="ghost" size="sm" onClick={() => setSelected(null)}>إغلاق</Button>
              </div>
            )}
          />
          <div className="mb-3 flex flex-wrap gap-2 text-xs font-bold text-slate-500">
            <span>{formatDate(selected.entryDate)}</span>
            <Badge tone={(STATUS[selected.status] || { tone: 'slate' as Tone }).tone}>
              {(STATUS[selected.status] || { label: selected.status }).label}
            </Badge>
            <Badge tone="slate">{SOURCE_LABEL[selected.sourceType || 'MANUAL'] || selected.sourceType}</Badge>
            {selected.createdBy && (
              <span>بواسطة {selected.createdBy.fullName || selected.createdBy.username}</span>
            )}
          </div>
          <Table>
            <thead>
              <tr><Th>الحساب</Th><AmountTh>مدين</AmountTh><AmountTh>دائن</AmountTh></tr>
            </thead>
            <tbody>
              {(selected.lines || []).map((line, idx) => (
                <tr key={`${line.accountId}-${idx}`}>
                  <Td className="font-semibold">
                    <span className="font-mono text-xs text-slate-400 ltr" dir="ltr">{line.account?.code}</span>
                    {' '}{line.account?.name}
                  </Td>
                  <AmountTd>{line.debit ? formatMoney(line.debit) : '—'}</AmountTd>
                  <AmountTd>{line.credit ? formatMoney(line.credit) : '—'}</AmountTd>
                </tr>
              ))}
            </tbody>
          </Table>
          <div className="mt-3 text-sm font-bold text-slate-700">
            الإجمالي{' '}
            <span className="font-mono ltr" dir="ltr">
              {formatMoney((selected.lines || []).reduce((s, l) => s + (l.debit || 0), 0))}
            </span>
            {' = '}
            <span className="font-mono ltr" dir="ltr">
              {formatMoney((selected.lines || []).reduce((s, l) => s + (l.credit || 0), 0))}
            </span>
          </div>
        </Card>
      )}
    </div>
  );
}
