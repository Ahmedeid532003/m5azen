import { useCallback, useEffect, useState } from 'react';
import { Factory, RefreshCw } from 'lucide-react';
import { api, formatMoney } from '../lib/api';
import { useToast } from '../lib/feedback';
import {
  Badge, Button, Card, CardHeader, Empty, Label, NumberInput, PageHeader, Select, StatCard, StatGrid, Table, Td, Th,
} from '../components/ui';

type Warehouse = { id: string; code: string; name: string };
type Product = { id: string; sku: string; name: string };
type OrderRow = {
  id: string;
  number: string;
  status: string;
  plannedQty: number;
  acceptedQty: number;
  materialsCost: number;
  laborCost: number;
  overheadCost: number;
  wipBalance: number;
  unitCost: number;
  finishedProduct: Product;
};

type WipRecon = {
  opsWip: number;
  glWip: number;
  delta: number;
  matched: boolean;
};

const num = (v: number | '') => (v === '' ? 0 : v);

export function ManufacturingPage() {
  const toast = useToast();
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [wip, setWip] = useState<WipRecon | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<Record<string, unknown> | null>(null);
  const [form, setForm] = useState({
    finishedProductId: '',
    plannedQty: 1 as number | '',
    materialWarehouseId: '',
    outputWarehouseId: '',
    rawProductId: '',
    qtyPerUnit: 1 as number | '',
  });

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [o, w, p, recon] = await Promise.all([
        api<OrderRow[] | { items: OrderRow[] }>('/manufacturing/orders'),
        api<Warehouse[] | { items: Warehouse[] }>('/warehouses'),
        api<Product[] | { items: Product[] }>('/products?take=500'),
        api<WipRecon>('/manufacturing/wip-reconciliation'),
      ]);
      setOrders(Array.isArray(o) ? o : o.items || []);
      setWarehouses(Array.isArray(w) ? w : w.items || []);
      setProducts(Array.isArray(p) ? p : p.items || []);
      setWip(recon);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر التحميل');
    } finally {
      setBusy(false);
    }
  }, [toast.error]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      await load();
      if (selected) setDetail(await api(`/manufacturing/orders/${selected}`));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'فشلت العملية');
    } finally {
      setBusy(false);
    }
  }

  async function createAndRelease() {
    await run(async () => {
      if (form.rawProductId && form.finishedProductId) {
        await api('/manufacturing/boms', {
          method: 'POST',
          body: JSON.stringify({
            finishedProductId: form.finishedProductId,
            lines: [{ componentProductId: form.rawProductId, quantityPerUnit: num(form.qtyPerUnit) || 1 }],
          }),
        });
      }
      const order = await api<OrderRow>('/manufacturing/orders', {
        method: 'POST',
        body: JSON.stringify({
          finishedProductId: form.finishedProductId,
          plannedQty: num(form.plannedQty) || 1,
          materialWarehouseId: form.materialWarehouseId,
          outputWarehouseId: form.outputWarehouseId,
          release: true,
        }),
      });
      setSelected(order.id);
    }, 'تم إنشاء الأمر وإصداره مع لقطة BOM');
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="التصنيع"
        subtitle="أوامر إنتاج · WIP · مطابقة الأستاذ"
        icon={Factory}
        actions={
          <Button variant="soft" disabled={busy} onClick={() => void load()}>
            <RefreshCw className="h-4 w-4" /> تحديث
          </Button>
        }
      />

      <StatGrid>
        <StatCard label="أوامر" value={String(orders.length)} />
        <StatCard label="WIP تشغيلي" value={formatMoney(wip?.opsWip || 0)} />
        <StatCard label="GL 1320" value={formatMoney(wip?.glWip || 0)} />
        <StatCard label="مطابقة WIP" value={wip?.matched ? 'متطابق' : formatMoney(wip?.delta || 0)} />
      </StatGrid>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="أمر إنتاج جديد" subtitle="مع BOM ولقطة عند الإصدار" icon={Factory} />
          <div className="grid gap-3">
            <div>
              <Label>منتج تام</Label>
              <Select
                value={form.finishedProductId}
                onChange={(e) => setForm((f) => ({ ...f, finishedProductId: e.target.value }))}
              >
                <option value="">—</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>
                ))}
              </Select>
            </div>
            <div>
              <Label>مادة خام (BOM)</Label>
              <Select
                value={form.rawProductId}
                onChange={(e) => setForm((f) => ({ ...f, rawProductId: e.target.value }))}
              >
                <option value="">—</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>
                ))}
              </Select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <Label>كمية مخططة</Label>
                <NumberInput value={form.plannedQty} onValueChange={(v) => setForm((f) => ({ ...f, plannedQty: v }))} />
              </div>
              <div>
                <Label>كمية خام/وحدة</Label>
                <NumberInput value={form.qtyPerUnit} onValueChange={(v) => setForm((f) => ({ ...f, qtyPerUnit: v }))} />
              </div>
            </div>
            <div>
              <Label>مخزن مواد</Label>
              <Select
                value={form.materialWarehouseId}
                onChange={(e) => setForm((f) => ({ ...f, materialWarehouseId: e.target.value }))}
              >
                <option value="">—</option>
                {warehouses.map((w) => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </Select>
            </div>
            <div>
              <Label>مخزن تام</Label>
              <Select
                value={form.outputWarehouseId}
                onChange={(e) => setForm((f) => ({ ...f, outputWarehouseId: e.target.value }))}
              >
                <option value="">—</option>
                {warehouses.map((w) => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </Select>
            </div>
            <Button
              disabled={busy || !form.finishedProductId || !form.materialWarehouseId || !form.outputWarehouseId}
              onClick={() => void createAndRelease()}
            >
              إنشاء + إصدار
            </Button>
          </div>
        </Card>

        <Card>
          <CardHeader title="تفاصيل الأمر" subtitle="صرف · تكاليف · استلام · إغلاق" />
          {!selected ? (
            <Empty text="اختر أمراً" hint="من الجدول أدناه" />
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => run(
                    () => api(`/manufacturing/orders/${selected}/issue`, { method: 'POST', body: JSON.stringify({ fromBom: true }) }),
                    'تم صرف BOM',
                  )}
                >
                  صرف BOM
                </Button>
                <Button
                  size="sm"
                  variant="soft"
                  disabled={busy}
                  onClick={() => run(
                    () => api(`/manufacturing/orders/${selected}/labor`, {
                      method: 'POST',
                      body: JSON.stringify({ description: 'عمالة مباشرة', amount: 50, sourceKind: 'ACCRUED' }),
                    }),
                    'أُضيفت عمالة مستحقة',
                  )}
                >
                  + عمالة 50
                </Button>
                <Button
                  size="sm"
                  variant="soft"
                  disabled={busy}
                  onClick={() => run(
                    () => api(`/manufacturing/orders/${selected}/overhead`, {
                      method: 'POST',
                      body: JSON.stringify({ description: 'أعباء', amount: 20, sourceKind: 'ACCRUED' }),
                    }),
                    'أُضيفت أعباء مستحقة',
                  )}
                >
                  + أعباء 20
                </Button>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    const qty = Number(detail?.plannedQty || 1);
                    return run(
                      () => api(`/manufacturing/orders/${selected}/receive`, {
                        method: 'POST',
                        body: JSON.stringify({ acceptedQty: qty }),
                      }),
                      'تم الاستلام',
                    );
                  }}
                >
                  استلام تام
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => run(
                    () => api(`/manufacturing/orders/${selected}/close`, {
                      method: 'POST',
                      body: JSON.stringify({ writeOffVariance: true }),
                    }),
                    'أُغلق الأمر',
                  )}
                >
                  إغلاق
                </Button>
              </div>
              {detail && (
                <div className="space-y-1 text-sm text-muted">
                  <div>الحالة: <Badge>{String(detail.status)}</Badge></div>
                  <div>
                    مواد: {formatMoney(Number(detail.materialsCost || 0))} ·
                    عمالة: {formatMoney(Number(detail.laborCost || 0))} ·
                    أعباء: {formatMoney(Number(detail.overheadCost || 0))}
                  </div>
                  <div>
                    WIP: {formatMoney(Number(detail.wipBalance || 0))} ·
                    تكلفة وحدة: {formatMoney(Number(detail.unitCost || 0))}
                  </div>
                </div>
              )}
            </div>
          )}
        </Card>
      </div>

      <Card>
        <CardHeader title="أوامر الإنتاج" subtitle={`${orders.length} أمر`} />
        {!orders.length ? (
          <Empty text="لا أوامر" hint="أنشئ أمر إنتاج للبدء" />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>الرقم</Th>
                <Th>المنتج</Th>
                <Th>الحالة</Th>
                <Th>كمية</Th>
                <Th>WIP</Th>
                <Th></Th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.id} className={selected === o.id ? 'bg-muted/40' : undefined}>
                  <Td>{o.number}</Td>
                  <Td>{o.finishedProduct?.name}</Td>
                  <Td><Badge>{o.status}</Badge></Td>
                  <Td>{o.acceptedQty}/{o.plannedQty}</Td>
                  <Td>{formatMoney(o.wipBalance)}</Td>
                  <Td>
                    <Button
                      size="sm"
                      variant="soft"
                      onClick={async () => {
                        setSelected(o.id);
                        setDetail(await api(`/manufacturing/orders/${o.id}`));
                      }}
                    >
                      فتح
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
