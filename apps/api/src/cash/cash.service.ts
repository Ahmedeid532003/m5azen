import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AccountingEvent, CashDirection, InvoiceStatus, PayMethodKind } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SequenceService } from '../common/sequence.service';
import { assertPeriodsOpen } from '../settings/period-lock';
import { pageResult, readPage } from '../common/paging';
import { PostingService } from '../accounting/posting.service';
import { QueueService } from '../accounting/queue.service';
import { ensureCashAccountGlLink } from '../accounting/cash-gl-link';
import { seedDefaultChartAndMappings } from '../accounting/mapping.service';

@Injectable()
export class CashService {
  constructor(
    private prisma: PrismaService,
    private sequence: SequenceService,
    private posting: PostingService,
    private accountingQueue: QueueService,
  ) {}

  async accounts() {
    // ربط تلقائي دائمًا — أي خزنة بدون دليل تتعمل فور التحميل
    await this.syncGlLinks();
    const rows = await this.prisma.cashAccount.findMany({
      orderBy: [{ accountType: 'asc' }, { name: 'asc' }],
    });
    const links = await this.prisma.account.findMany({
      where: { cashAccountId: { in: rows.map((r) => r.id) } },
      select: { id: true, code: true, name: true, cashAccountId: true },
    });
    const byCash = new Map(links.map((l) => [l.cashAccountId!, l]));
    return rows.map((r) => ({
      ...r,
      glAccount: byCash.get(r.id)
        ? {
            id: byCash.get(r.id)!.id,
            code: byCash.get(r.id)!.code,
            name: byCash.get(r.id)!.name,
          }
        : null,
    }));
  }

  /** يربط كل الخزن غير المربوطة بدليل الحسابات (يُستدعى تلقائيًا) */
  async syncGlLinks() {
    const hasChart = await this.prisma.account.findUnique({ where: { code: '1100' } });
    if (!hasChart) await seedDefaultChartAndMappings(this.prisma);
    const rows = await this.prisma.cashAccount.findMany();
    const linked: string[] = [];
    const failed: { code: string; error: string }[] = [];
    for (const account of rows) {
      try {
        await ensureCashAccountGlLink(this.prisma, account, {
          sequence: this.sequence,
          openingBalance: 0,
        });
        linked.push(account.code);
      } catch (error) {
        failed.push({ code: account.code, error: (error as Error).message });
      }
    }
    return { linked: linked.length, failed };
  }

  async createAccount(data: { code: string; name: string; balance?: number; accountType?: string }) {
    const hasChart = await this.prisma.account.findUnique({ where: { code: '1100' } });
    if (!hasChart) await seedDefaultChartAndMappings(this.prisma);
    const account = await this.prisma.cashAccount.create({
      data: {
        code: data.code,
        name: data.name,
        balance: data.balance ?? 0,
        accountType: data.accountType || 'CASH',
      },
    });
    await ensureCashAccountGlLink(this.prisma, account, {
      sequence: this.sequence,
      openingBalance: data.balance ?? 0,
    });
    return account;
  }

  async updateAccount(
    id: string,
    data: Partial<{ code: string; name: string; isActive: boolean; accountType: string }>,
  ) {
    const updated = await this.prisma.cashAccount.update({ where: { id }, data });
    if (data.name) {
      await this.prisma.account.updateMany({
        where: { cashAccountId: id },
        data: { name: data.name },
      });
    }
    return updated;
  }

  async transactions(accountId?: string, pageQuery?: { page?: string; pageSize?: string; q?: string }) {
    const page = readPage(pageQuery);
    const where = {
      ...(accountId ? { accountId } : {}),
      ...(pageQuery?.q ? { description: { contains: pageQuery.q } } : {}),
    };
    if (!page) {
      return this.prisma.cashTransaction.findMany({
        where,
        include: { account: true, createdBy: { select: { fullName: true } } },
        orderBy: { createdAt: 'desc' },
        take: 200,
      });
    }
    const [total, items] = await Promise.all([
      this.prisma.cashTransaction.count({ where }),
      this.prisma.cashTransaction.findMany({
        where,
        include: { account: true, createdBy: { select: { fullName: true } } },
        orderBy: { createdAt: 'desc' },
        skip: page.skip,
        take: page.take,
      }),
    ]);
    return pageResult(items, total, page);
  }

  async createTransaction(data: {
    accountId: string;
    direction: CashDirection;
    amount: number;
    description: string;
    paymentMethod?: string;
    reference?: string;
    createdById?: string;
    /** حساب دليل اختياري للمقابل (بدل إيراد/مصروف الافتراضي في AccountMapping) */
    counterpartAccountId?: string;
  }) {
    if (data.amount <= 0) throw new BadRequestException('المبلغ يجب أن يكون أكبر من صفر');
    await assertPeriodsOpen(this.prisma, new Date());
    if (data.counterpartAccountId) {
      const gl = await this.prisma.account.findUnique({ where: { id: data.counterpartAccountId } });
      if (!gl || !gl.isActive || !gl.isPostable) {
        throw new BadRequestException('حساب المقابل المحاسبي غير صالح');
      }
    }
    const created = await this.prisma.$transaction(async (tx) => {
      const account = await tx.cashAccount.findUnique({ where: { id: data.accountId } });
      if (!account) throw new NotFoundException('حساب الخزنة غير موجود');
      const method = await tx.payMethod.findUnique({ where: { cashAccountId: data.accountId } });
      const delta = data.direction === CashDirection.IN ? data.amount : -data.amount;
      if (account.balance + delta < 0) {
        throw new BadRequestException('رصيد الخزنة غير كافٍ');
      }
      await tx.cashAccount.update({
        where: { id: data.accountId },
        data: { balance: { increment: delta } },
      });
      return tx.cashTransaction.create({
        data: {
          accountId: data.accountId,
          direction: data.direction,
          amount: data.amount,
          description: data.description,
          paymentMethod: method?.id || data.paymentMethod || '',
          reference: data.reference,
          createdById: data.createdById,
        },
        include: { account: true },
      });
    });
    const event =
      created.direction === CashDirection.IN ? AccountingEvent.CASH_TXN_IN : AccountingEvent.CASH_TXN_OUT;
    try {
      await this.posting.postCashTxn(created.id, {
        counterpartAccountId: data.counterpartAccountId,
      });
    } catch (error) {
      console.error('Accounting cash txn post failed', error);
      try {
        await this.accountingQueue.enqueue(event, created.id, {
          reason: (error as Error).message,
          counterpartAccountId: data.counterpartAccountId || null,
        });
      } catch (queueError) {
        console.error('Accounting cash txn enqueue failed', queueError);
      }
    }
    return created;
  }

  /**
   * تحويل بين خزنتين: حركتان تشغيليتان + قيد محاسبي واحد (لا إيراد/مصروف).
   */
  async transfer(data: {
    fromAccountId: string;
    toAccountId: string;
    amount: number;
    description?: string;
    createdById?: string;
  }) {
    if (data.amount <= 0) throw new BadRequestException('المبلغ يجب أن يكون أكبر من صفر');
    if (data.fromAccountId === data.toAccountId) {
      throw new BadRequestException('اختر خزنتين مختلفتين');
    }
    await assertPeriodsOpen(this.prisma, new Date());
    const transferKey = `CTF-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const note = data.description?.trim() || 'تحويل بين خزائن';

    const result = await this.prisma.$transaction(async (tx) => {
      const from = await tx.cashAccount.findUnique({ where: { id: data.fromAccountId } });
      const to = await tx.cashAccount.findUnique({ where: { id: data.toAccountId } });
      if (!from || !to) throw new NotFoundException('حساب الخزنة غير موجود');
      if (!from.isActive || !to.isActive) throw new BadRequestException('الخزنة غير نشطة');
      if (from.balance < data.amount) throw new BadRequestException('رصيد الخزنة المرسلة غير كافٍ');

      await tx.cashAccount.update({
        where: { id: from.id },
        data: { balance: { decrement: data.amount } },
      });
      await tx.cashAccount.update({
        where: { id: to.id },
        data: { balance: { increment: data.amount } },
      });

      const outTx = await tx.cashTransaction.create({
        data: {
          accountId: from.id,
          direction: CashDirection.OUT,
          amount: data.amount,
          description: `${note} → ${to.name}`,
          reference: transferKey,
          createdById: data.createdById,
        },
        include: { account: true },
      });
      const inTx = await tx.cashTransaction.create({
        data: {
          accountId: to.id,
          direction: CashDirection.IN,
          amount: data.amount,
          description: `${note} ← ${from.name}`,
          reference: transferKey,
          createdById: data.createdById,
        },
        include: { account: true },
      });
      return { transferKey, from: outTx, to: inTx, amount: data.amount };
    });

    try {
      await this.posting.postCashTransfer(transferKey, {
        fromAccountId: data.fromAccountId,
        toAccountId: data.toAccountId,
        amount: data.amount,
        description: note,
      });
    } catch (error) {
      console.error('Accounting cash transfer post failed', error);
      try {
        await this.accountingQueue.enqueue(AccountingEvent.CASH_TRANSFER, transferKey, {
          reason: (error as Error).message,
          fromAccountId: data.fromAccountId,
          toAccountId: data.toAccountId,
          amount: data.amount,
        });
      } catch (queueError) {
        console.error('Accounting cash transfer enqueue failed', queueError);
      }
    }
    return result;
  }

  async supplierSummary(supplierId: string) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier) throw new NotFoundException('المورد غير موجود');
    const openInvoices = await this.prisma.purchaseInvoice.findMany({
      where: {
        supplierId,
        status: { in: [InvoiceStatus.CONFIRMED, InvoiceStatus.PARTIAL] },
      },
      orderBy: { invoiceDate: 'asc' },
      select: {
        id: true,
        number: true,
        total: true,
        paidAmount: true,
        invoiceDate: true,
        status: true,
      },
    });
    return {
      supplier,
      balance: supplier.balance,
      openInvoices: openInvoices.map((i) => ({
        ...i,
        remaining: Math.max(0, i.total - i.paidAmount),
      })),
    };
  }

  async customerSummary(customerId: string) {
    const customer = await this.prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer) throw new NotFoundException('العميل غير موجود');
    const openInvoices = await this.prisma.salesInvoice.findMany({
      where: {
        customerId,
        status: { in: [InvoiceStatus.CONFIRMED, InvoiceStatus.PARTIAL] },
      },
      orderBy: { invoiceDate: 'asc' },
      select: {
        id: true,
        number: true,
        total: true,
        paidAmount: true,
        invoiceDate: true,
        status: true,
      },
    });
    return {
      customer,
      balance: customer.balance,
      openInvoices: openInvoices.map((i) => ({
        ...i,
        remaining: Math.max(0, i.total - i.paidAmount),
      })),
    };
  }

  async createReceipt(data: {
    customerId: string;
    methodId: string;
    amount: number;
    salesInvoiceId?: string;
    referenceNo?: string;
    note?: string;
  }) {
    if (data.amount <= 0) throw new BadRequestException('المبلغ يجب أن يكون أكبر من صفر');
    const method = await this.prisma.payMethod.findUnique({ where: { id: data.methodId } });
    if (!method || !method.isActive) throw new BadRequestException('طريقة الدفع غير موجودة');
    const methodLabel = method.name;
    const isCheck = method.kind === PayMethodKind.CHECK;

    const openInvoices = await this.prisma.salesInvoice.findMany({
      where: {
        customerId: data.customerId,
        status: { in: [InvoiceStatus.CONFIRMED, InvoiceStatus.PARTIAL, InvoiceStatus.PAID] },
        ...(data.salesInvoiceId ? { id: data.salesInvoiceId } : {}),
      },
      orderBy: { invoiceDate: 'asc' },
    });

    type Slice = { invoiceId: string; invoiceNumber: string; amount: number; nextPaid: number; nextStatus: InvoiceStatus };
    const slices: Slice[] = [];
    let left = data.amount;
    for (const inv of openInvoices) {
      if (left <= 0) break;
      const due = Math.max(0, inv.total - inv.paidAmount);
      if (due <= 0) continue;
      const pay = Math.min(due, left);
      const nextPaid = inv.paidAmount + pay;
      slices.push({
        invoiceId: inv.id,
        invoiceNumber: inv.number,
        amount: pay,
        nextPaid,
        nextStatus: nextPaid >= inv.total - 0.001 ? InvoiceStatus.PAID : InvoiceStatus.PARTIAL,
      });
      left -= pay;
      if (data.salesInvoiceId) break;
    }
    await assertPeriodsOpen(
      this.prisma,
      new Date(),
      ...slices.map((slice) => openInvoices.find((inv) => inv.id === slice.invoiceId)?.invoiceDate),
    );

    const receiptCount = slices.length + (left > 0.001 ? 1 : 0);
    const numbers: string[] = [];
    for (let i = 0; i < Math.max(1, receiptCount); i++) {
      numbers.push(await this.sequence.next('receipts', 'RCP'));
    }

    return this.prisma.$transaction(async (tx) => {
      const customer = await tx.customer.findUnique({ where: { id: data.customerId } });
      if (!customer) throw new NotFoundException('العميل غير موجود');

      await tx.customer.update({
        where: { id: data.customerId },
        data: { balance: { decrement: data.amount } },
      });
      if (!isCheck && method.cashAccountId) {
        await tx.cashAccount.update({
          where: { id: method.cashAccountId },
          data: { balance: { increment: data.amount } },
        });
      }

      const created = [];
      let idx = 0;
      for (const slice of slices) {
        const number = numbers[idx++];
        await tx.salesInvoice.update({
          where: { id: slice.invoiceId },
          data: {
            paidAmount: slice.nextPaid,
            status: slice.nextStatus,
          },
        });
        const desc = `تحصيل من ${customer.name} — ${slice.invoiceNumber} (${methodLabel})`;
        if (!isCheck && method.cashAccountId) {
          await tx.cashTransaction.create({
            data: {
              accountId: method.cashAccountId,
              direction: CashDirection.IN,
              amount: slice.amount,
              description: data.note || desc,
              paymentMethod: method.id,
              reference: number,
            },
          });
        }
        const receipt = await tx.receipt.create({
          data: {
            number,
            customerId: data.customerId,
            cashAccountId: isCheck ? null : method.cashAccountId,
            salesInvoiceId: slice.invoiceId,
            amount: slice.amount,
            paymentMethod: method.id,
            referenceNo: data.referenceNo,
            note: data.note || (isCheck ? `${desc} — معلّق حتى التحصيل` : desc),
          },
          include: { customer: true, cashAccount: true, salesInvoice: true },
        });
        if (isCheck) {
          await tx.bankCheck.create({
            data: {
              direction: 'IN',
              checkNumber: data.referenceNo || number,
              bankName: 'شيك',
              amount: slice.amount,
              dueDate: new Date(),
              customerId: data.customerId,
              salesInvoiceId: slice.invoiceId,
              methodId: method.id,
              receiptId: receipt.id,
              notes: desc,
            },
          });
        }
        created.push(receipt);
      }

      if (left > 0.001 || created.length === 0) {
        const number = numbers[idx] || numbers[0];
        const desc = data.note || `تحصيل من ${customer.name} (${methodLabel})`;
        const unapplied = created.length === 0 ? data.amount : left;
        if (!isCheck && method.cashAccountId) {
          await tx.cashTransaction.create({
            data: {
              accountId: method.cashAccountId,
              direction: CashDirection.IN,
              amount: unapplied,
              description: desc,
              paymentMethod: method.id,
              reference: number,
            },
          });
        }
        const receipt = await tx.receipt.create({
          data: {
            number,
            customerId: data.customerId,
            cashAccountId: isCheck ? null : method.cashAccountId,
            amount: unapplied,
            paymentMethod: method.id,
            referenceNo: data.referenceNo,
            note: data.note || (isCheck ? `${desc} — معلّق حتى التحصيل` : desc),
          },
          include: { customer: true, cashAccount: true, salesInvoice: true },
        });
        if (isCheck) {
          await tx.bankCheck.create({
            data: {
              direction: 'IN',
              checkNumber: data.referenceNo || number,
              bankName: 'شيك',
              amount: unapplied,
              dueDate: new Date(),
              customerId: data.customerId,
              methodId: method.id,
              receiptId: receipt.id,
              notes: desc,
            },
          });
        }
        created.push(receipt);
      }

      return created;
    }).then(async (created) => {
      for (const receipt of created) {
        try {
          if (isCheck) {
            const check = await this.prisma.bankCheck.findFirst({
              where: { receiptId: receipt.id },
              select: { id: true },
            });
            if (check) await this.posting.postCheckReceiveIn(check.id);
          } else {
            await this.posting.postSaleReceipt(receipt.id);
          }
        } catch (error) {
          console.error('Accounting receipt/check post failed', error);
          try {
            if (isCheck) {
              const check = await this.prisma.bankCheck.findFirst({
                where: { receiptId: receipt.id },
                select: { id: true },
              });
              if (check) {
                await this.accountingQueue.enqueue(AccountingEvent.CHECK_RECEIVE_IN, check.id);
              }
            } else {
              await this.accountingQueue.enqueue(AccountingEvent.SALE_RECEIPT, receipt.id);
            }
          } catch (queueError) {
            console.error('Accounting receipt/check enqueue failed', queueError);
          }
        }
      }
      return created[0];
    });
  }

  async createPayment(data: {
    supplierId: string;
    methodId: string;
    amount: number;
    purchaseInvoiceId?: string;
    referenceNo?: string;
    note?: string;
  }) {
    if (data.amount <= 0) throw new BadRequestException('المبلغ يجب أن يكون أكبر من صفر');
    await assertPeriodsOpen(this.prisma, new Date());
    if (data.purchaseInvoiceId) {
      const linked = await this.prisma.purchaseInvoice.findUnique({
        where: { id: data.purchaseInvoiceId },
        select: { invoiceDate: true },
      });
      if (linked) await assertPeriodsOpen(this.prisma, linked.invoiceDate);
    }
    const method = await this.prisma.payMethod.findUnique({ where: { id: data.methodId } });
    if (!method || !method.isActive) throw new BadRequestException('طريقة الدفع غير موجودة');
    const number = await this.sequence.next('payments', 'PAY');
    const methodLabel = method.name;
    const isCheck = method.kind === PayMethodKind.CHECK;

    return this.prisma.$transaction(async (tx) => {
      const supplier = await tx.supplier.findUnique({ where: { id: data.supplierId } });
      if (!supplier) throw new NotFoundException('المورد غير موجود');
      if (!isCheck && method.cashAccountId) {
        const account = await tx.cashAccount.findUnique({ where: { id: method.cashAccountId } });
        if (!account || account.balance < data.amount) {
          throw new BadRequestException('رصيد الحساب غير كافٍ');
        }
        await tx.cashAccount.update({
          where: { id: method.cashAccountId },
          data: { balance: { decrement: data.amount } },
        });
      }

      await tx.supplier.update({
        where: { id: data.supplierId },
        data: { balance: { decrement: data.amount } },
      });

      let invRef = '';
      if (data.purchaseInvoiceId) {
        const inv = await tx.purchaseInvoice.findUnique({ where: { id: data.purchaseInvoiceId } });
        if (inv) {
          invRef = inv.number;
          const paidAmount = inv.paidAmount + data.amount;
          let status: InvoiceStatus = InvoiceStatus.PARTIAL;
          if (paidAmount >= inv.total) status = InvoiceStatus.PAID;
          await tx.purchaseInvoice.update({
            where: { id: inv.id },
            data: { paidAmount, status },
          });
        }
      }

      const desc =
        data.note ||
        `سداد لـ ${supplier.name}${invRef ? ` — ${invRef}` : ''} (${methodLabel})`;

      if (!isCheck && method.cashAccountId) {
        await tx.cashTransaction.create({
          data: {
            accountId: method.cashAccountId,
            direction: CashDirection.OUT,
            amount: data.amount,
            description: desc,
            paymentMethod: method.id,
            reference: number,
          },
        });
      }

      const payment = await tx.payment.create({
        data: {
          number,
          supplierId: data.supplierId,
          cashAccountId: isCheck ? null : method.cashAccountId,
          purchaseInvoiceId: data.purchaseInvoiceId,
          amount: data.amount,
          paymentMethod: method.id,
          referenceNo: data.referenceNo,
          note: data.note || (isCheck ? `${desc} — معلّق حتى الصرف` : desc),
        },
        include: { supplier: true, cashAccount: true, purchaseInvoice: true },
      });
      if (isCheck) {
        await tx.bankCheck.create({
          data: {
            direction: 'OUT',
            checkNumber: data.referenceNo || number,
            bankName: 'شيك',
            amount: data.amount,
            dueDate: new Date(),
            supplierId: data.supplierId,
            purchaseInvoiceId: data.purchaseInvoiceId,
            methodId: method.id,
            paymentId: payment.id,
            notes: desc,
          },
        });
      }
      return payment;
    }).then(async (payment) => {
      try {
        if (isCheck) {
          const check = await this.prisma.bankCheck.findFirst({
            where: { paymentId: payment.id },
            select: { id: true },
          });
          if (check) await this.posting.postCheckIssueOut(check.id);
        } else {
          await this.posting.postPurchasePayment(payment.id);
        }
      } catch (error) {
        console.error('Accounting payment/check post failed', error);
        try {
          if (isCheck) {
            const check = await this.prisma.bankCheck.findFirst({
              where: { paymentId: payment.id },
              select: { id: true },
            });
            if (check) {
              await this.accountingQueue.enqueue(AccountingEvent.CHECK_ISSUE_OUT, check.id);
            }
          } else {
            await this.accountingQueue.enqueue(AccountingEvent.PURCHASE_PAYMENT, payment.id);
          }
        } catch (queueError) {
          console.error('Accounting payment/check enqueue failed', queueError);
        }
      }
      return payment;
    });
  }

  async receipts(query?: { page?: string; pageSize?: string; q?: string }) {
    const page = readPage(query);
    const where = query?.q
      ? { OR: [{ number: { contains: query.q } }, { customer: { name: { contains: query.q } } }] }
      : undefined;
    if (!page) {
      return this.prisma.receipt.findMany({ where, include: { customer: true, cashAccount: true, salesInvoice: true }, orderBy: { receivedAt: 'desc' } });
    }
    const [total, items, sum] = await Promise.all([
      this.prisma.receipt.count({ where }),
      this.prisma.receipt.findMany({ where, include: { customer: true, cashAccount: true, salesInvoice: true }, orderBy: { receivedAt: 'desc' }, skip: page.skip, take: page.take }),
      this.prisma.receipt.aggregate({ where, _sum: { amount: true } }),
    ]);
    return pageResult(items, total, page, { amount: sum._sum.amount || 0 });
  }

  async payments(query?: { page?: string; pageSize?: string; q?: string }) {
    const page = readPage(query);
    const where = query?.q
      ? { OR: [{ number: { contains: query.q } }, { supplier: { name: { contains: query.q } } }] }
      : undefined;
    if (!page) {
      return this.prisma.payment.findMany({ where, include: { supplier: true, cashAccount: true, purchaseInvoice: true }, orderBy: { paidAt: 'desc' } });
    }
    const [total, items, sum] = await Promise.all([
      this.prisma.payment.count({ where }),
      this.prisma.payment.findMany({ where, include: { supplier: true, cashAccount: true, purchaseInvoice: true }, orderBy: { paidAt: 'desc' }, skip: page.skip, take: page.take }),
      this.prisma.payment.aggregate({ where, _sum: { amount: true } }),
    ]);
    return pageResult(items, total, page, { amount: sum._sum.amount || 0 });
  }
}
