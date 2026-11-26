import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Building2, Search, Users } from 'lucide-react';
import { api, formatDate, formatMoney } from '../../lib/api';
import { useToast } from '../../lib/feedback';
import {
  Badge, Button, Card, CardHeader, Empty, ErrorState, Input, Label,
  PageSkeleton, Table, Td, Th, todayIso,
} from '../../components/ui';

type Kind = 'customers' | 'suppliers';

type PartyRow = {
  partyId: string;
  code: string;
  name: string;
  balance: number;
  operationalBalance?: number;
  isActive?: boolean;
};

type PartyReport = {
  kind: 'customers' | 'suppliers';
  asOf: string | null;
  controlAccounts: { id: string; code: string; name: string }[];
  controlBalance: number;
  partiesTotal: number;
  unassigned: number;
  subledgerTotal: number;
  delta: number;
  matched: boolean;
  rows: PartyRow[];
};

type MovementReport = {
  kind: 'customers' | 'suppliers';
  party: { id: string; code: string; name: string };
  closingBalance: number;
  rows: {
    entryId: string;
    number: string;
    entryDate: string;
    description?: string | null;
    debit: number;
    credit: number;
    balance: number;
    sourceType?: string;
  }[];
};

const KINDS: { id: Kind; label: string; icon: typeof Users }[] = [
  { id: 'customers', label: 'العملاء', icon: Users },
  { id: 'suppliers', label: 'الموردون', icon: Building2 },
];

export function SubledgerPanel() {
  const toast = useToast();
  const navigate = useNavigate();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [kind, setKind] = useState<Kind>('customers');
  const [asOf, setAsOf] = useState(todayIso());
  const [q, setQ] = useState('');
  const [partyReport, setPartyReport] = useState<PartyReport | null>(null);
  const [movements, setMovements] = useState<MovementReport | null>(null);

  async function load() {
    setBusy(true);
    setError('');
    setMovements(null);
    try {
      const params = new URLSearchParams({ asOf });
      if (q.trim()) params.set('q', q.trim());
      const data = await api<PartyReport>(`/accounting/subledger/${kind}?${params}`);
      setPartyReport(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل الأستاذ المساعد');
      setPartyReport(null);
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);

  async function openParty(partyId: string) {
    try {
      const params = new URLSearchParams({ to: asOf });
      const data = await api<MovementReport>(
        `/accounting/subledger/${kind}/${partyId}/movements?${params}`,
      );
      setMovements(data);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر فتح حركات الطرف');
    }
  }

  if (!loaded) return <PageSkeleton />;

  const matched = partyReport?.matched;
  const delta = partyReport?.delta ?? 0;

  return (
    <div className="space-y-4">
      <Card className="border-sky-100 bg-sky-50/70">
        <div className="space-y-2 text-sm leading-relaxed text-slate-800">
          <p className="text-base font-extrabold text-slate-900">الأستاذ المساعد — تفصيل الأطراف</p>
          <p>
            حساب «العملاء» في الدليل رقم واحد كبير. الأستاذ المساعد بيورّيك
            <strong className="font-extrabold"> كل عميل عليه كام</strong>، ونفس الفكرة للموردين.
            مجموع التفاصيل لازم يطابق حساب الرقابة في دفتر الأستاذ.
          </p>
        </div>
      </Card>

      <Card>
        <div className="mb-4 flex w-fit max-w-full flex-wrap rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
          {KINDS.map((k) => (
            <button
              key={k.id}
              type="button"
              onClick={() => setKind(k.id)}
              className={`inline-flex h-9 items-center gap-2 rounded-lg px-4 text-[13px] font-bold transition ${kind === k.id ? 'bg-brand-700 text-white' : 'text-slate-500 hover:text-slate-800'}`}
            >
              <k.icon size={15} />
              {k.label}
            </button>
          ))}
        </div>

        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <Label>حتى تاريخ</Label>
            <Input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
          </div>
          <div>
            <Label>بحث</Label>
            <div className="relative">
              <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <Input
                className="pl-9"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={kind === 'customers' ? 'اسم أو كود عميل' : 'اسم أو كود مورد'}
              />
            </div>
          </div>
          <div className="flex items-end">
            <Button type="button" disabled={busy} onClick={load} className="w-full sm:w-auto">عرض</Button>
          </div>
        </div>
      </Card>

      {error && <Card><ErrorState text={error} onRetry={load} /></Card>}

      {partyReport && (
        <div className={`rounded-xl border px-4 py-3 ${matched ? 'border-emerald-200 bg-emerald-50' : 'border-amber-200 bg-amber-50'}`}>
          <div className="flex flex-wrap items-start justify-between gap-3 text-sm font-bold">
            <div className="space-y-1">
              <div>
                حساب الرقابة ({partyReport.controlAccounts.map((a) => a.code).join(', ') || '—'}):{' '}
                <span className="font-mono ltr" dir="ltr">{formatMoney(partyReport.controlBalance)}</span>
              </div>
              <div>
                مجموع الأطراف: <span className="font-mono ltr" dir="ltr">{formatMoney(partyReport.partiesTotal)}</span>
                {partyReport.unassigned !== 0 && (
                  <span className="text-amber-800">
                    {' '}+ غير مخصّص{' '}
                    <span className="font-mono ltr" dir="ltr">{formatMoney(partyReport.unassigned)}</span>
                  </span>
                )}
              </div>
            </div>
            <div className={`text-base font-extrabold ${matched ? 'text-emerald-700' : 'text-amber-800'}`}>
              {matched ? 'مطابق للأستاذ العام ✓' : `فرق مطابقة ${formatMoney(Math.abs(delta))}`}
            </div>
          </div>
        </div>
      )}

      {partyReport && (
        <Card>
          <CardHeader
            title={kind === 'customers' ? 'أرصدة العملاء' : 'أرصدة الموردين'}
            subtitle={`${partyReport.rows.length} طرف · اضغط الصف لعرض الحركات`}
            icon={kind === 'customers' ? Users : Building2}
          />
          {partyReport.rows.length === 0 ? (
            <Empty
              text="لا توجد أرصدة أطراف على حساب الرقابة"
              hint="تأكد إن قيود البيع/الشراء بتربط العميل أو المورد على سطر الذمم"
            />
          ) : (
            <div className="overflow-auto rounded-xl border border-slate-200">
              <Table>
                <thead>
                  <tr>
                    <Th>الكود</Th>
                    <Th>الاسم</Th>
                    <Th>الحالة</Th>
                    <Th>رصيد الأستاذ</Th>
                    <Th>رصيد تشغيلي</Th>
                  </tr>
                </thead>
                <tbody>
                  {partyReport.rows.map((row) => (
                    <tr
                      key={row.partyId}
                      className="cursor-pointer hover:bg-slate-50"
                      onClick={() => openParty(row.partyId)}
                    >
                      <Td className="font-mono text-xs font-bold">{row.code}</Td>
                      <Td className="font-semibold text-slate-800">{row.name}</Td>
                      <Td>
                        <Badge tone={row.isActive === false ? 'slate' : 'emerald'}>
                          {row.isActive === false ? 'موقوف' : 'نشط'}
                        </Badge>
                      </Td>
                      <Td className="font-extrabold tabular-nums ltr text-left">
                        <span dir="ltr">{formatMoney(row.balance)}</span>
                      </Td>
                      <Td className="text-slate-500 tabular-nums ltr text-left">
                        <span dir="ltr">{formatMoney(row.operationalBalance || 0)}</span>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => navigate(kind === 'customers' ? '/customers' : '/suppliers')}
            >
              فتح قائمة {kind === 'customers' ? 'العملاء' : 'الموردين'}
            </Button>
          </div>
        </Card>
      )}

      {movements && (
        <Card>
          <CardHeader
            title={`${movements.party.code} — ${movements.party.name}`}
            subtitle={`الرصيد ${formatMoney(movements.closingBalance)} · ${movements.rows.length} حركة`}
            icon={Users}
            actions={(
              <Button type="button" variant="ghost" size="sm" onClick={() => setMovements(null)}>إغلاق</Button>
            )}
          />
          {movements.rows.length === 0 ? (
            <Empty text="لا توجد حركات مرحلة لهذا الطرف" />
          ) : (
            <div className="max-h-[420px] overflow-auto rounded-xl border border-slate-200">
              <Table>
                <thead>
                  <tr>
                    <Th>التاريخ</Th>
                    <Th>القيد</Th>
                    <Th>البيان</Th>
                    <Th>مدين</Th>
                    <Th>دائن</Th>
                    <Th>الرصيد</Th>
                  </tr>
                </thead>
                <tbody>
                  {movements.rows.map((row) => (
                    <tr key={`${row.entryId}-${row.number}-${row.debit}-${row.credit}`}>
                      <Td className="whitespace-nowrap text-slate-500">{formatDate(row.entryDate)}</Td>
                      <Td className="font-mono text-xs font-bold ltr text-left">{row.number}</Td>
                      <Td className="max-w-[240px] truncate">{row.description || '—'}</Td>
                      <Td className="tabular-nums ltr text-left"><span dir="ltr">{row.debit ? formatMoney(row.debit) : '—'}</span></Td>
                      <Td className="tabular-nums ltr text-left"><span dir="ltr">{row.credit ? formatMoney(row.credit) : '—'}</span></Td>
                      <Td className="font-extrabold tabular-nums ltr text-left"><span dir="ltr">{formatMoney(row.balance)}</span></Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
