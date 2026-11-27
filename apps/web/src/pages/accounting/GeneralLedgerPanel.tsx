import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, LineChart, Printer, ScrollText } from 'lucide-react';
import { api, formatDate, formatMoney } from '../../lib/api';
import { useToast } from '../../lib/feedback';
import {
  Badge, Button, Card, CardHeader, Empty, ErrorState, Input, Label,
  PageSkeleton, Select, Table, Td, Th, todayIso, type Tone,
} from '../../components/ui';

type AccountOpt = {
  id: string;
  code: string;
  name: string;
  type?: string;
  isPostable?: boolean;
  isActive?: boolean;
};

type GlRow = {
  kind?: 'opening' | 'movement';
  entryId?: string | null;
  number: string;
  entryDate: string;
  description?: string | null;
  debit: number;
  credit: number;
  balance: number;
  status?: string | null;
  sourceType?: string | null;
};

type GlReport = {
  account?: {
    id: string;
    code: string;
    name: string;
    type?: string;
    normalBalance?: string;
  };
  from: string | null;
  to: string | null;
  openingBalance: number;
  closingBalance: number;
  totals: { periodDebit: number; periodCredit: number; movementCount: number };
  rows: GlRow[];
};

type JournalDetail = {
  id: string;
  number: string;
  entryDate: string;
  description: string;
  status: string;
  sourceType?: string;
  lines?: {
    debit: number;
    credit: number;
    account?: { code: string; name: string };
  }[];
};

const STATUS: Record<string, { label: string; tone: Tone }> = {
  DRAFT: { label: 'مسودة', tone: 'amber' },
  POSTED: { label: 'مرحّل', tone: 'emerald' },
  REVERSED: { label: 'معكوس', tone: 'rose' },
};

const QUICK_CODES = ['CA-CASH01', '1300', '1200', '2100', '4100', '5100', '5250'];

function asList<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object') {
    const obj = payload as { items?: T[]; accounts?: T[] };
    return obj.items || obj.accounts || [];
  }
  return [];
}

function monthStartIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

function shiftPeriod(from: string, to: string): { from: string; to: string } {
  const a = new Date(from);
  const b = new Date(to);
  const days = Math.max(1, Math.round((b.getTime() - a.getTime()) / 86400000) + 1);
  const prevTo = new Date(a);
  prevTo.setDate(prevTo.getDate() - 1);
  const prevFrom = new Date(prevTo);
  prevFrom.setDate(prevFrom.getDate() - (days - 1));
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { from: iso(prevFrom), to: iso(prevTo) };
}

export function GeneralLedgerPanel() {
  const toast = useToast();
  const printRef = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [accounts, setAccounts] = useState<AccountOpt[]>([]);
  const [accountId, setAccountId] = useState('');
  const [from, setFrom] = useState(monthStartIso);
  const [to, setTo] = useState(todayIso);
  const [report, setReport] = useState<GlReport | null>(null);
  const [compare, setCompare] = useState<GlReport | null>(null);
  const [showCompare, setShowCompare] = useState(false);
  const [journal, setJournal] = useState<JournalDetail | null>(null);

  const postable = useMemo(
    () => accounts.filter((a) => a.isPostable !== false && a.isActive !== false),
    [accounts],
  );
  const quickAccounts = useMemo(
    () => QUICK_CODES.map((code) => postable.find((a) => a.code === code)).filter(Boolean) as AccountOpt[],
    [postable],
  );

  async function loadAccounts() {
    // includeSystem: عشان تقدر تفتح حركة المخزون/الذمم حتى لو متخفية من دليل الحسابات
    const data = await api<unknown>('/accounting/accounts?includeSystem=1&activeOnly=1');
    const list = asList<AccountOpt>(data);
    setAccounts(list);
    if (!accountId) {
      const cash = list.find((a) => a.code?.startsWith('CA-') && a.isPostable !== false)
        || list.find((a) => a.code === '1100' && a.isPostable !== false);
      if (cash) setAccountId(cash.id);
    }
  }

  async function loadReport(opts?: { compare?: boolean }) {
    if (!accountId) {
      setReport(null);
      setCompare(null);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const params = new URLSearchParams({ accountId, from, to });
      const data = await api<GlReport>(`/accounting/reports/gl?${params}`);
      setReport(data);

      if (opts?.compare ?? showCompare) {
        const prev = shiftPeriod(from, to);
        const prevParams = new URLSearchParams({
          accountId,
          from: prev.from,
          to: prev.to,
        });
        const prevData = await api<GlReport>(`/accounting/reports/gl?${prevParams}`);
        setCompare(prevData);
      } else {
        setCompare(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل دفتر الأستاذ');
      setReport(null);
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }

  useEffect(() => {
    loadAccounts()
      .catch((e) => setError(e instanceof Error ? e.message : 'تعذر تحميل الحسابات'))
      .finally(() => setLoaded(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (accountId) loadReport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

  async function openJournal(entryId?: string | null) {
    if (!entryId) return;
    try {
      const detail = await api<JournalDetail>(`/accounting/journals/${entryId}`);
      setJournal(detail);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر فتح القيد');
    }
  }

  function exportCsv() {
    if (!report?.rows?.length) {
      toast.error('لا توجد بيانات للتصدير');
      return;
    }
    const header = ['التاريخ', 'رقم القيد', 'البيان', 'مدين', 'دائن', 'الرصيد'];
    const lines = report.rows.map((r) => [
      formatDate(r.entryDate),
      r.number,
      `"${(r.description || '').replace(/"/g, '""')}"`,
      String(r.debit || 0),
      String(r.credit || 0),
      String(r.balance || 0),
    ].join(','));
    const bom = '\uFEFF';
    const blob = new Blob([bom + [header.join(','), ...lines].join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ledger-${report.account?.code || 'account'}-${from}_${to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success('تم تنزيل الملف');
  }

  function printLedger() {
    if (!printRef.current) return;
    const win = window.open('', '_blank', 'width=900,height=700');
    if (!win) {
      toast.error('اسمح بالنوافذ المنبثقة للطباعة');
      return;
    }
    win.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"/><title>دفتر الأستاذ</title>
      <style>
        body{font-family:Tahoma,Arial,sans-serif;padding:24px;color:#111}
        h1{font-size:18px;margin:0 0 4px}
        .meta{color:#555;font-size:13px;margin-bottom:16px}
        table{width:100%;border-collapse:collapse;font-size:13px}
        th,td{border:1px solid #ddd;padding:8px;text-align:right}
        th{background:#f5f5f5}
        .num{direction:ltr;text-align:left;font-variant-numeric:tabular-nums}
        .totals{margin-top:12px;font-weight:bold}
      </style></head><body>`);
    win.document.write(printRef.current.innerHTML);
    win.document.write('</body></html>');
    win.document.close();
    win.focus();
    win.print();
  }

  if (!loaded && !accounts.length) return <PageSkeleton />;

  return (
    <div className="space-y-4">
      <Card className="border-sky-100 bg-sky-50/70">
        <div className="space-y-2 text-sm leading-relaxed text-slate-800">
          <p className="text-base font-extrabold text-slate-900">دفتر الأستاذ — حركة حساب واحد</p>
          <p>
            القيود كتيرة؛ دفتر الأستاذ بيجمع <strong className="font-extrabold">حركات حساب معيّن فقط</strong>
            (خزنة، عملاء، كهرباء…) مع الرصيد بعد كل عملية.
          </p>
          <p className="text-xs font-semibold text-slate-500">
            مش كشف حساب عميل/مورد التفصيلي — ده سجل الحسابات العامة. اختار الحساب → الفترة → عرض.
          </p>
        </div>
      </Card>

      <Card>
        <CardHeader title="اختار الحساب والفترة" subtitle="ثم اضغط عرض الحركة" icon={LineChart} />
        {quickAccounts.length > 0 && (
          <div className="mb-3 flex flex-wrap gap-2">
            {quickAccounts.map((a) => (
              <Button
                key={a.id}
                type="button"
                size="sm"
                variant={accountId === a.id ? 'soft' : 'secondary'}
                onClick={() => setAccountId(a.id)}
              >
                {a.code} · {a.name}
              </Button>
            ))}
          </div>
        )}
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div className="lg:col-span-2">
            <Label>الحساب</Label>
            <Select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">— اختر حسابًا —</option>
              {postable.map((a) => (
                <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
              ))}
            </Select>
          </div>
          <div>
            <Label>من تاريخ</Label>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <Label>إلى تاريخ</Label>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button type="button" disabled={busy || !accountId} onClick={() => loadReport()}>
            عرض الحركة
          </Button>
          <label className="inline-flex items-center gap-2 text-sm font-semibold text-slate-700">
            <input
              type="checkbox"
              checked={showCompare}
              onChange={(e) => {
                const on = e.target.checked;
                setShowCompare(on);
                if (on && accountId) loadReport({ compare: true });
                else setCompare(null);
              }}
            />
            مقارنة بالفترة السابقة
          </label>
          <Button type="button" variant="secondary" disabled={!report?.rows?.length} onClick={exportCsv}>
            <Download size={14} /> تصدير Excel/CSV
          </Button>
          <Button type="button" variant="secondary" disabled={!report?.rows?.length} onClick={printLedger}>
            <Printer size={14} /> طباعة
          </Button>
        </div>
      </Card>

      {error && <Card><ErrorState text={error} onRetry={() => loadReport()} /></Card>}

      {!accountId ? (
        <Card><Empty text="اختار حسابًا من الأزرار أو القائمة" hint="ابدأ بالخزنة الرئيسية CA-CASH01 لو حابب تشوف الفلوس الداخلة والطلعة" /></Card>
      ) : report && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Card className="!p-4">
              <div className="text-xs font-bold text-slate-500">رصيد افتتاحي</div>
              <div className="mt-1 text-lg font-extrabold tabular-nums ltr" dir="ltr">{formatMoney(report.openingBalance)}</div>
            </Card>
            <Card className="!p-4">
              <div className="text-xs font-bold text-slate-500">إجمالي مدين الفترة</div>
              <div className="mt-1 text-lg font-extrabold tabular-nums text-emerald-700 ltr" dir="ltr">{formatMoney(report.totals.periodDebit)}</div>
            </Card>
            <Card className="!p-4">
              <div className="text-xs font-bold text-slate-500">إجمالي دائن الفترة</div>
              <div className="mt-1 text-lg font-extrabold tabular-nums text-rose-700 ltr" dir="ltr">{formatMoney(report.totals.periodCredit)}</div>
            </Card>
            <Card className="!p-4">
              <div className="text-xs font-bold text-slate-500">رصيد ختامي</div>
              <div className="mt-1 text-lg font-extrabold tabular-nums ltr" dir="ltr">{formatMoney(report.closingBalance)}</div>
            </Card>
          </div>

          {compare && (
            <Card className="border-violet-100 bg-violet-50/50">
              <p className="text-sm font-extrabold text-violet-950">مقارنة بالفترة السابقة</p>
              <p className="mt-1 text-xs font-semibold text-violet-800">
                {formatDate(compare.from || '')} → {formatDate(compare.to || '')}
                {' · '}افتتاحي {formatMoney(compare.openingBalance)}
                {' · '}ختامي {formatMoney(compare.closingBalance)}
                {' · '}حركات {compare.totals.movementCount}
              </p>
              <p className="mt-2 text-sm font-bold text-violet-900">
                فرق الرصيد الختامي عن الفترة الحالية:{' '}
                <span className="font-mono ltr" dir="ltr">
                  {formatMoney(report.closingBalance - compare.closingBalance)}
                </span>
              </p>
            </Card>
          )}

          <Card>
            <div ref={printRef}>
              <CardHeader
                title={`أستاذ ${report.account?.code} — ${report.account?.name}`}
                subtitle={`${formatDate(from)} → ${formatDate(to)} · ${report.totals.movementCount} حركة`}
                icon={LineChart}
              />
              {!report.rows.length ? (
                <Empty text="لا توجد حركات في الفترة" hint="غيّر التاريخ أو تأكد إن الحساب عليه قيود مرحّلة" />
              ) : (
                <div className="overflow-auto rounded-xl border border-slate-200">
                  <Table>
                    <thead>
                      <tr>
                        <Th>التاريخ</Th>
                        <Th>رقم القيد</Th>
                        <Th>البيان</Th>
                        <Th>مدين</Th>
                        <Th>دائن</Th>
                        <Th>الرصيد</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.rows.map((row, idx) => {
                        const isOpening = row.kind === 'opening' || row.number === '—';
                        return (
                          <tr
                            key={`${row.entryId || 'open'}-${idx}`}
                            className={isOpening ? 'bg-slate-50 font-semibold' : 'cursor-pointer hover:bg-brand-50/50'}
                            onClick={() => !isOpening && openJournal(row.entryId)}
                          >
                            <Td className="whitespace-nowrap text-slate-500">{formatDate(row.entryDate)}</Td>
                            <Td className="font-mono text-xs font-bold ltr text-left">
                              {isOpening ? 'افتتاحي' : row.number}
                            </Td>
                            <Td className="max-w-[280px] truncate">{row.description || '—'}</Td>
                            <Td className="font-bold tabular-nums ltr text-left">
                              <span dir="ltr">{row.debit ? formatMoney(row.debit) : '—'}</span>
                            </Td>
                            <Td className="font-bold tabular-nums ltr text-left">
                              <span dir="ltr">{row.credit ? formatMoney(row.credit) : '—'}</span>
                            </Td>
                            <Td className="font-extrabold tabular-nums ltr text-left">
                              <span dir="ltr">{formatMoney(row.balance)}</span>
                            </Td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </Table>
                </div>
              )}
              <div className="totals mt-3 flex flex-wrap gap-4 text-sm font-bold text-slate-700">
                <span>مدين الفترة: <span className="font-mono ltr" dir="ltr">{formatMoney(report.totals.periodDebit)}</span></span>
                <span>دائن الفترة: <span className="font-mono ltr" dir="ltr">{formatMoney(report.totals.periodCredit)}</span></span>
                <span>الرصيد النهائي: <span className="font-mono ltr" dir="ltr">{formatMoney(report.closingBalance)}</span></span>
              </div>
            </div>
            <p className="mt-2 text-xs font-semibold text-slate-400">اضغط أي حركة لفتح القيد الأصلي</p>
          </Card>
        </>
      )}

      {journal && (
        <Card>
          <CardHeader
            title={journal.number}
            subtitle={journal.description || 'القيد الأصلي'}
            icon={ScrollText}
            actions={(
              <Button type="button" variant="ghost" size="sm" onClick={() => setJournal(null)}>إغلاق</Button>
            )}
          />
          <div className="mb-3 flex flex-wrap gap-2 text-xs font-bold text-slate-500">
            <span>{formatDate(journal.entryDate)}</span>
            <Badge tone={(STATUS[journal.status] || { tone: 'slate' as Tone }).tone}>
              {(STATUS[journal.status] || { label: journal.status }).label}
            </Badge>
          </div>
          <Table>
            <thead><tr><Th>الحساب</Th><Th>مدين</Th><Th>دائن</Th></tr></thead>
            <tbody>
              {(journal.lines || []).map((line, i) => (
                <tr key={i}>
                  <Td className="font-semibold">
                    <span className="font-mono text-xs text-slate-400 ltr" dir="ltr">{line.account?.code}</span>
                    {' '}{line.account?.name}
                  </Td>
                  <Td className="font-mono ltr text-left"><span dir="ltr">{line.debit ? formatMoney(line.debit) : '—'}</span></Td>
                  <Td className="font-mono ltr text-left"><span dir="ltr">{line.credit ? formatMoney(line.credit) : '—'}</span></Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </div>
  );
}
