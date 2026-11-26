/**
 * بيانات تجريبية متكاملة لاختبار كل مسار محاسبي عبر الـ API الحقيقي.
 * آمن لإعادة التشغيل: يتوقف إن وُجد المخزن WH-ACC.
 *
 * Usage: node scripts/seed-accounting-demo.mjs [baseUrl]
 * Login: admin / admin123
 */
const BASE = (process.argv[2] || process.env.M5AZEN_URL || 'http://localhost:3001').replace(/\/$/, '') + '/api';

let token = '';
async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    throw new Error(`${method} ${path} -> ${res.status} ${typeof data === 'string' ? data : JSON.stringify(data)}`);
  }
  return data;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}
function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}
function daysAhead(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}

async function ensureMethod(code, name, kind, accountType, balance) {
  const methods = await call('GET', '/cash/methods');
  const found = methods.find((m) => m.code === code);
  if (found) return found;
  return call('POST', '/cash/methods', { code, name, kind, accountType, balance });
}

async function linkCashToGl(cashAccountId, preferredCode = '1100') {
  const accounts = await call('GET', '/accounting/accounts');
  const list = Array.isArray(accounts) ? accounts : accounts.items || [];
  let gl = list.find((a) => a.cashAccountId === cashAccountId);
  if (gl) return gl;
  gl = list.find((a) => a.code === preferredCode && a.isPostable);
  if (!gl) gl = list.find((a) => a.code?.startsWith('11') && a.isPostable);
  if (!gl) return null;
  return call('PATCH', `/accounting/accounts/${gl.id}`, { cashAccountId });
}

async function processQueue(max = 40) {
  let processed = 0;
  for (let i = 0; i < max; i++) {
    const q = await call('GET', '/accounting/queue');
    const pending = (Array.isArray(q) ? q : q.items || []).filter(
      (x) => x.status === 'PENDING' || x.status === 'FAILED',
    );
    if (!pending.length) break;
    try {
      await call('POST', '/accounting/queue/process', {});
      processed += 1;
    } catch {
      break;
    }
  }
  return processed;
}

async function main() {
  console.log(`→ ${BASE}`);
  const login = await call('POST', '/auth/login', { username: 'admin', password: 'admin123' });
  token = login.accessToken || login.token;
  if (!token) throw new Error('تعذر تسجيل الدخول — تأكد من admin/admin123');

  const warehouses = await call('GET', '/warehouses');
  const whList = Array.isArray(warehouses) ? warehouses : warehouses.items || [];
  if (whList.some((w) => w.code === 'WH-ACC')) {
    console.log('بيانات اختبار الحسابات موجودة مسبقاً (WH-ACC). للحذف أعد بناء القاعدة أو غيّر الكود.');
    return;
  }

  console.log('1) تهيئة دليل الحسابات والربط...');
  await call('POST', '/accounting/seed', {});

  console.log('2) مخازن / أطراف / أصناف...');
  const whMat = await call('POST', '/warehouses', {
    code: 'WH-ACC',
    name: 'مخزن اختبار الحسابات',
    location: 'القاهرة',
    description: 'بيانات تجريبية للمسارات المحاسبية',
  });
  const whFg = await call('POST', '/warehouses', {
    code: 'WH-ACC-FG',
    name: 'مخزن تام — اختبار',
    location: 'القاهرة',
  });

  const supplier = await call('POST', '/suppliers', {
    code: 'SUP-ACC',
    name: 'مورد اختبار محاسبي',
    phone: '01001112233',
  });
  const customer = await call('POST', '/customers', {
    code: 'CUS-ACC',
    name: 'عميل اختبار محاسبي',
    phone: '01112223344',
    creditLimit: 500000,
  });

  const raw = await call('POST', '/products', {
    sku: 'RAW-ACC-01',
    name: 'مادة خام — بطارية خلية',
    unit: 'قطعة',
    costPrice: 40,
    salePrice: 0,
    minStock: 20,
  });
  const finished = await call('POST', '/products', {
    sku: 'FG-ACC-01',
    name: 'منتج تام — بطارية مجمّعة',
    unit: 'قطعة',
    costPrice: 0,
    salePrice: 180,
    minStock: 5,
  });
  const trade = await call('POST', '/products', {
    sku: 'TRD-ACC-01',
    name: 'صنف تجاري — شاحن',
    unit: 'قطعة',
    costPrice: 55,
    salePrice: 95,
    minStock: 10,
  });
  const scrapSku = await call('POST', '/products', {
    sku: 'SCR-ACC-01',
    name: 'خردة قابلة للاسترداد',
    unit: 'كجم',
    costPrice: 5,
    salePrice: 8,
    minStock: 0,
  });

  console.log('3) طرق دفع وخزائن + ربط GL...');
  const methodCash = await ensureMethod('ACC-CASH', 'نقدي اختبار', 'IMMEDIATE', 'CASH', 200000);
  const methodBank = await ensureMethod('ACC-BANK', 'تحويل بنكي اختبار', 'IMMEDIATE', 'BANK', 500000);
  const methods = await call('GET', '/cash/methods');
  const cashMethod = methods.find((m) => m.code === 'ACC-CASH') || methodCash;
  const bankMethod = methods.find((m) => m.code === 'ACC-BANK') || methodBank;
  const cashId = cashMethod.cashAccountId;
  const bankId = bankMethod.cashAccountId;
  if (cashId) await linkCashToGl(cashId, '1100');
  if (bankId) {
    // حساب بنك فرعي إن وُجد وإلا 1100
    const accounts = await call('GET', '/accounting/accounts');
    const list = Array.isArray(accounts) ? accounts : accounts.items || [];
    const bankGl = list.find((a) => a.code === '1100');
    if (bankGl && bankId !== cashId) {
      // أنشئ حساب GL مخصص للبنك إن أمكن
      try {
        await call('POST', '/accounting/accounts', {
          code: '1105',
          name: 'بنك اختبار محاسبي',
          type: 'ASSET',
          normalBalance: 'DEBIT',
          isPostable: true,
          cashAccountId: bankId,
        });
      } catch {
        await linkCashToGl(bankId, '1100');
      }
    }
  }

  console.log('4) مشتريات (تأكيد + سداد جزئي)...');
  const purchasePaid = await call('POST', '/purchases', {
    supplierId: supplier.id,
    warehouseId: whMat.id,
    invoiceDate: daysAgo(10),
    confirm: true,
    notes: 'شراء مواد خام + تجاري — مدفوع جزئياً',
    lines: [
      { productId: raw.id, quantity: 200, unitCost: 40 },
      { productId: trade.id, quantity: 80, unitCost: 55 },
    ],
    payments: [{ methodId: bankMethod.id, amount: 5000 }],
  });

  const purchaseCredit = await call('POST', '/purchases', {
    supplierId: supplier.id,
    warehouseId: whMat.id,
    invoiceDate: daysAgo(5),
    confirm: true,
    notes: 'شراء آجل — لاختبار الذمم الدائنة',
    lines: [{ productId: raw.id, quantity: 50, unitCost: 42 }],
  });

  // سداد جزئي لاحق على الآجل
  const openPay = Math.round((purchaseCredit.total - (purchaseCredit.paidAmount || 0)) * 0.4);
  if (openPay > 0) {
    await call('POST', '/cash/payments', {
      supplierId: supplier.id,
      methodId: bankMethod.id,
      amount: openPay,
      purchaseInvoiceId: purchaseCredit.id,
      note: 'سداد جزئي اختبار',
    });
  }

  console.log('5) مبيعات (نقدي + آجل + تحصيل)...');
  const saleCash = await call('POST', '/sales', {
    customerId: customer.id,
    warehouseId: whMat.id,
    invoiceDate: daysAgo(3),
    confirm: true,
    notes: 'بيع نقدي كامل',
    lines: [{ productId: trade.id, quantity: 10, unitPrice: 95 }],
    payments: [{ methodId: cashMethod.id, amount: 950 }],
  });

  const saleCredit = await call('POST', '/sales', {
    customerId: customer.id,
    warehouseId: whMat.id,
    invoiceDate: daysAgo(2),
    confirm: true,
    notes: 'بيع آجل — لاختبار الذمم المدينة',
    lines: [{ productId: trade.id, quantity: 15, unitPrice: 95 }],
  });

  const collect = Math.round((saleCredit.total - (saleCredit.paidAmount || 0)) * 0.5);
  if (collect > 0) {
    await call('POST', '/cash/receipts', {
      customerId: customer.id,
      methodId: bankMethod.id,
      amount: collect,
      salesInvoiceId: saleCredit.id,
      note: 'تحصيل جزئي اختبار',
    });
  }

  console.log('6) خزنة: قبض/صرف/تحويل...');
  await call('POST', '/cash/transactions', {
    accountId: cashId,
    direction: 'IN',
    amount: 2500,
    description: 'قبض يدوي — إيراد متنوع اختبار',
  });
  await call('POST', '/cash/transactions', {
    accountId: cashId,
    direction: 'OUT',
    amount: 400,
    description: 'صرف يدوي — مصروف نثري اختبار',
  });
  if (cashId && bankId && cashId !== bankId) {
    await call('POST', '/cash/transfers', {
      fromAccountId: cashId,
      toAccountId: bankId,
      amount: 1000,
      description: 'تحويل خزنة→بنك اختبار',
    });
  }

  console.log('7) مخزون: تسوية + تحويل...');
  await call('POST', '/stock/adjustments', {
    warehouseId: whMat.id,
    mode: 'delta',
    note: 'جرد زيادة اختبار محاسبي',
    lines: [{ productId: trade.id, quantity: 3, unitCost: 55 }],
  });
  await call('POST', '/stock/adjustments', {
    warehouseId: whMat.id,
    mode: 'delta',
    note: 'عجز/تالف اختبار محاسبي',
    lines: [{ productId: trade.id, quantity: -1, unitCost: 55 }],
  });
  await call('POST', '/stock/transfers', {
    fromWarehouseId: whMat.id,
    toWarehouseId: whFg.id,
    note: 'تحويل اختبار بين مخازن',
    lines: [{ productId: trade.id, quantity: 5 }],
  });

  console.log('8) مصروف مالي...');
  let expCats = await call('GET', '/finance/expense-categories');
  expCats = Array.isArray(expCats) ? expCats : [];
  let rentCat = expCats.find((c) => c.name === 'إيجار اختبار');
  if (!rentCat) rentCat = await call('POST', '/finance/expense-categories', { name: 'إيجار اختبار' });
  await call('POST', '/finance/expenses', {
    categoryId: rentCat.id,
    accountId: bankId || cashId,
    amount: 3500,
    expenseDate: daysAgo(1),
    notes: 'إيجار شهر اختبار محاسبي',
    paymentMethod: 'BANK_TRANSFER',
  });

  console.log('9) شيكات...');
  try {
    await call('POST', '/finance/checks', {
      direction: 'IN',
      checkNumber: 'ACC-IN-1001',
      bankName: 'بنك مصر',
      amount: 8000,
      dueDate: daysAhead(10),
      issueDate: today(),
      customerId: customer.id,
    });
    await call('POST', '/finance/checks', {
      direction: 'OUT',
      checkNumber: 'ACC-OUT-2001',
      bankName: 'CIB',
      amount: 4500,
      dueDate: daysAhead(7),
      issueDate: today(),
      supplierId: supplier.id,
    });
  } catch (e) {
    console.warn('  (شيكات) ', e.message);
  }

  console.log('10) تصنيع كامل (BOM → صرف → عمالة → استلام → إغلاق)...');
  await call('POST', '/manufacturing/boms', {
    finishedProductId: finished.id,
    name: 'BOM اختبار محاسبي',
    lines: [{ componentProductId: raw.id, quantityPerUnit: 2, scrapPercent: 0 }],
  });
  const order = await call('POST', '/manufacturing/orders', {
    finishedProductId: finished.id,
    plannedQty: 20,
    materialWarehouseId: whMat.id,
    outputWarehouseId: whFg.id,
    release: true,
    notes: 'أمر إنتاج اختبار محاسبي',
  });
  await call('POST', `/manufacturing/orders/${order.id}/issue`, { fromBom: true });
  await call('POST', `/manufacturing/orders/${order.id}/labor`, {
    description: 'تجميع — مستحق',
    amount: 800,
    sourceKind: 'ACCRUED',
  });
  await call('POST', `/manufacturing/orders/${order.id}/overhead`, {
    description: 'كهرباء ورشة — مستحق',
    amount: 200,
    sourceKind: 'ACCRUED',
  });
  await call('POST', `/manufacturing/orders/${order.id}/waste`, {
    kind: 'NORMAL',
    quantity: 1,
    amount: 0,
    reason: 'فاقد طبيعي ضمن التكلفة',
  });
  await call('POST', `/manufacturing/orders/${order.id}/waste`, {
    kind: 'RECOVERABLE_SCRAP',
    productId: scrapSku.id,
    warehouseId: whFg.id,
    quantity: 2,
    amount: 30,
    reason: 'خردة قابلة للبيع لاحقاً',
  });
  await call('POST', `/manufacturing/orders/${order.id}/receive`, {
    acceptedQty: 18,
    rejectedQty: 2,
  });
  await call('POST', `/manufacturing/orders/${order.id}/close`, { writeOffVariance: true });

  // بيع جزء من التام (COGS من طبقة الإنتاج)
  const fgSale = await call('POST', '/sales', {
    customerId: customer.id,
    warehouseId: whFg.id,
    invoiceDate: today(),
    confirm: true,
    notes: 'بيع منتج تام من أمر الإنتاج — اختبار سلسلة التكلفة',
    lines: [{ productId: finished.id, quantity: 5, unitPrice: 180 }],
    payments: [{ methodId: cashMethod.id, amount: 900 }],
  });

  console.log('11) معالجة طابور الترحيل...');
  const qn = await processQueue(50);

  const recon = await call('GET', '/accounting/reports/reconciliation');
  const wip = await call('GET', '/manufacturing/wip-reconciliation');
  const tb = await call('GET', '/accounting/reports/trial-balance');
  const journals = await call('GET', '/accounting/journals');
  const jeCount = Array.isArray(journals) ? journals.length : (journals.items || []).length;

  console.log('\n========== جاهز للاختبار ==========');
  console.log(`دخول: admin / admin123`);
  console.log(`قيود مرحّلة تقريباً: ${jeCount} · طابور عولج: ${qn}`);
  console.log(`WIP مطابقة: ${wip.matched ? 'نعم' : 'فرق ' + wip.delta} (تشغيلي ${wip.opsWip} / GL ${wip.glWip})`);
  console.log(`مطابقة عامة — أخطاء: ${recon.summary?.errorCount ?? '?'} · تحذيرات: ${recon.summary?.warnCount ?? '?'}`);
  console.log('\nماذا تختبر في الواجهة:');
  console.log('  • الحسابات → ميزان / أستاذ / قائمة دخل / مركز مالي / مطابقة');
  console.log('  • المشتريات: فاتورة مدفوعة جزئياً + آجل + سداد');
  console.log('  • المبيعات: نقدي + آجل + تحصيل + بيع تام بعد التصنيع');
  console.log('  • الخزنة: قبض/صرف/تحويل + طرق الدفع ACC-CASH / ACC-BANK');
  console.log('  • المخزون: تسوية زيادة/عجز + تحويل WH-ACC → WH-ACC-FG');
  console.log('  • المالية: مصروف إيجار + شيكات وارد/صادر');
  console.log('  • التصنيع: أمر مغلق + بطاقة تكلفة + خردة 1340');
  console.log(`\nمراجع: شراء ${purchasePaid.number || purchasePaid.id} · بيع ${saleCash.number || saleCash.id} · تام ${fgSale.number || fgSale.id} · أمر ${order.number}`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
