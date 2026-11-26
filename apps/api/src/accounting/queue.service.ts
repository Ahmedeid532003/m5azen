import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  AccountingEvent,
  AccountingPostQueueStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { parseCogsAdjustSourceId } from './cogs-source';
import {
  QUEUE_MAX_ATTEMPTS,
  QueueErrorKind,
  classifyPostingError,
  formatQueueError,
  retryDelayMs,
} from './queue-errors';

@Injectable()
export class QueueService {
  constructor(private prisma: PrismaService) {}

  async enqueue(event: AccountingEvent, sourceId: string, payload: unknown = {}) {
    return this.enqueueInTx(this.prisma, event, sourceId, payload);
  }

  /** Outbox insert/update داخل معاملة موجودة (مثلاً صرف مرتبات). */
  async enqueueInTx(
    tx: Prisma.TransactionClient | PrismaService,
    event: AccountingEvent,
    sourceId: string,
    payload: unknown = {},
  ) {
    if (!sourceId) throw new BadRequestException('معرّف المصدر ناقص للطابور');
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
    const existing = await tx.accountingPostQueue.findUnique({
      where: { event_sourceId: { event, sourceId } },
    });
    if (existing) {
      // لا تعِد فتح صف POSTED أبدًا
      if (existing.status === AccountingPostQueueStatus.POSTED) return existing;

      if (existing.status === AccountingPostQueueStatus.CANCELLED && !existing.postedEntryId) {
        return tx.accountingPostQueue.update({
          where: { id: existing.id },
          data: {
            status: AccountingPostQueueStatus.PENDING,
            payload: body,
            availableAt: new Date(),
            lastError: null,
            lockedBy: null,
            leaseExpiresAt: null,
            attempts: 0,
          },
        });
      }

      if (
        existing.status === AccountingPostQueueStatus.PENDING
        || existing.status === AccountingPostQueueStatus.FAILED
      ) {
        // FAILED يجب أن يعود PENDING وإلا لن يُلتقط في claimNext السابق — الآن يُلتقط FAILED أيضاً،
        // لكن إعادة الطابور الصريحة تُصفّر التأخير وتحدّث الحمولة.
        return tx.accountingPostQueue.update({
          where: { id: existing.id },
          data: {
            status: AccountingPostQueueStatus.PENDING,
            payload: body,
            availableAt: new Date(),
            lockedBy: null,
            leaseExpiresAt: null,
          },
        });
      }

      // PROCESSING: لا تقطع المطالبة النشطة — أعد الصف كما هو
      return existing;
    }
    return tx.accountingPostQueue.create({
      data: {
        event,
        sourceId,
        payload: body,
        status: AccountingPostQueueStatus.PENDING,
        availableAt: new Date(),
      },
    });
  }

  async claimNext(workerId: string, leaseMs = 60_000) {
    if (!workerId) throw new BadRequestException('معرّف العامل ناقص');
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + Math.max(1000, leaseMs));

    return this.prisma.$transaction(async (tx) => {
      const candidates = await tx.accountingPostQueue.findMany({
        where: {
          OR: [
            {
              status: AccountingPostQueueStatus.PENDING,
              availableAt: { lte: now },
              attempts: { lt: QUEUE_MAX_ATTEMPTS },
            },
            {
              status: AccountingPostQueueStatus.FAILED,
              availableAt: { lte: now },
              attempts: { lt: QUEUE_MAX_ATTEMPTS },
            },
            {
              status: AccountingPostQueueStatus.PROCESSING,
              leaseExpiresAt: { lte: now },
            },
          ],
        },
        orderBy: [{ availableAt: 'asc' }, { createdAt: 'asc' }],
        take: 20,
      });

      for (const row of candidates) {
        const healed = await this.healIfPosted(tx, row.id, row.event, row.sourceId, row.payload);
        if (healed) continue;

        // PROCESSING منتهي الـ lease قد يكون تجاوز الحد — حوّله لـ dead-letter بدل إعادة claim بلا نهاية
        if (
          row.status === AccountingPostQueueStatus.PROCESSING
          && row.attempts >= QUEUE_MAX_ATTEMPTS
        ) {
          await tx.accountingPostQueue.updateMany({
            where: {
              id: row.id,
              claimVersion: row.claimVersion,
              status: AccountingPostQueueStatus.PROCESSING,
              leaseExpiresAt: { lte: now },
            },
            data: {
              status: AccountingPostQueueStatus.CANCELLED,
              lastError: formatQueueError(
                'PERMANENT',
                `تجاوز الحد الأقصى للمحاولات (${QUEUE_MAX_ATTEMPTS}) بعد انتهاء الـ lease`,
              ),
              lockedBy: null,
              leaseExpiresAt: null,
              availableAt: now,
            },
          });
          continue;
        }

        const updated = await tx.accountingPostQueue.updateMany({
          where: {
            id: row.id,
            claimVersion: row.claimVersion,
            OR: [
              {
                status: AccountingPostQueueStatus.PENDING,
                availableAt: { lte: now },
                attempts: { lt: QUEUE_MAX_ATTEMPTS },
              },
              {
                status: AccountingPostQueueStatus.FAILED,
                availableAt: { lte: now },
                attempts: { lt: QUEUE_MAX_ATTEMPTS },
              },
              {
                status: AccountingPostQueueStatus.PROCESSING,
                leaseExpiresAt: { lte: now },
              },
            ],
          },
          data: {
            status: AccountingPostQueueStatus.PROCESSING,
            lockedBy: workerId,
            leaseExpiresAt,
            claimVersion: { increment: 1 },
            attempts: { increment: 1 },
          },
        });
        if (updated.count !== 1) continue;
        return tx.accountingPostQueue.findUniqueOrThrow({ where: { id: row.id } });
      }
      return null;
    });
  }

  private async healIfPosted(
    tx: Prisma.TransactionClient,
    queueId: string,
    event: AccountingEvent,
    sourceId: string,
    payload?: string | null,
  ) {
    let entry = await tx.journalEntry.findUnique({
      where: { sourceType_sourceId: { sourceType: event, sourceId } },
      select: { id: true },
    });

    // توافق COGS: طابور قديم COGSADJ:… أو مفتاح موحّد invoice#eN
    if (!entry && event === AccountingEvent.SALE_COGS_ADJUST) {
      const parsed = parseCogsAdjustSourceId(sourceId);
      let invoiceId = parsed.invoiceId;
      let epoch = parsed.epoch;
      if ((!invoiceId || epoch == null) && payload) {
        try {
          const body = JSON.parse(payload) as { invoiceId?: string; generation?: number };
          invoiceId = invoiceId || String(body.invoiceId || '');
          if (epoch == null && body.generation != null) epoch = Number(body.generation);
        } catch {
          /* ignore */
        }
      }
      if (invoiceId && epoch != null) {
        entry = await tx.journalEntry.findUnique({
          where: {
            sourceType_sourceId: {
              sourceType: event,
              sourceId: `${invoiceId}#e${epoch}`,
            },
          },
          select: { id: true },
        });
      } else if (invoiceId) {
        entry = await tx.journalEntry.findFirst({
          where: {
            sourceType: event,
            sourceId: { startsWith: `${invoiceId}#` },
            status: { in: ['POSTED', 'REVERSED'] },
          },
          orderBy: { createdAt: 'desc' },
          select: { id: true },
        });
      }
    }

    if (!entry) return false;
    await tx.accountingPostQueue.update({
      where: { id: queueId },
      data: {
        status: AccountingPostQueueStatus.POSTED,
        postedEntryId: entry.id,
        lockedBy: null,
        leaseExpiresAt: null,
        lastError: null,
      },
    });
    return true;
  }

  async completePosted(id: string, workerId: string, claimVersion: number, entryId: string) {
    const updated = await this.prisma.accountingPostQueue.updateMany({
      where: {
        id,
        lockedBy: workerId,
        claimVersion,
        status: AccountingPostQueueStatus.PROCESSING,
      },
      data: {
        status: AccountingPostQueueStatus.POSTED,
        postedEntryId: entryId,
        lockedBy: null,
        leaseExpiresAt: null,
        lastError: null,
      },
    });
    if (updated.count !== 1) {
      throw new BadRequestException('تعذر إكمال عنصر الطابور — المطالبة غير صالحة');
    }
    return this.prisma.accountingPostQueue.findUniqueOrThrow({ where: { id } });
  }

  /** إكمال بلا قيد (مثلاً تعديل COGS بفرق صفر) — لا يُنشئ JournalEntry. */
  async completeNoop(id: string, workerId: string, claimVersion: number, reason?: string) {
    const updated = await this.prisma.accountingPostQueue.updateMany({
      where: {
        id,
        lockedBy: workerId,
        claimVersion,
        status: AccountingPostQueueStatus.PROCESSING,
      },
      data: {
        status: AccountingPostQueueStatus.POSTED,
        postedEntryId: null,
        lockedBy: null,
        leaseExpiresAt: null,
        lastError: reason?.slice(0, 2000) || 'لا يوجد أثر محاسبي للترحيل',
      },
    });
    if (updated.count !== 1) {
      throw new BadRequestException('تعذر إكمال عنصر الطابور — المطالبة غير صالحة');
    }
    return this.prisma.accountingPostQueue.findUniqueOrThrow({ where: { id } });
  }

  async fail(
    id: string,
    workerId: string,
    claimVersion: number,
    error: string | unknown,
    opts?: { retryDelayMs?: number; kind?: QueueErrorKind },
  ) {
    const classified =
      opts?.kind != null
        ? { kind: opts.kind, message: typeof error === 'string' ? error : classifyPostingError(error).message }
        : typeof error === 'string'
          ? classifyPostingError(new Error(error))
          : classifyPostingError(error);

    const row = await this.prisma.accountingPostQueue.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('عنصر الطابور غير موجود');

    const attempts = row.attempts;
    const dead =
      classified.kind === 'PERMANENT' || attempts >= QUEUE_MAX_ATTEMPTS;
    const delay =
      opts?.retryDelayMs != null
        ? Math.max(0, opts.retryDelayMs)
        : retryDelayMs(Math.max(1, attempts));
    const availableAt = new Date(Date.now() + (dead ? 0 : delay));
    const lastError = formatQueueError(
      classified.kind,
      dead && attempts >= QUEUE_MAX_ATTEMPTS && classified.kind === 'TRANSIENT'
        ? `${classified.message} — توقف بعد ${QUEUE_MAX_ATTEMPTS} محاولات`
        : classified.message,
    );

    const updated = await this.prisma.accountingPostQueue.updateMany({
      where: {
        id,
        lockedBy: workerId,
        claimVersion,
        status: AccountingPostQueueStatus.PROCESSING,
      },
      data: {
        status: dead ? AccountingPostQueueStatus.CANCELLED : AccountingPostQueueStatus.FAILED,
        lastError,
        lockedBy: null,
        leaseExpiresAt: null,
        availableAt,
      },
    });
    if (updated.count !== 1) {
      throw new BadRequestException('تعذر تسجيل فشل عنصر الطابور');
    }
    return this.prisma.accountingPostQueue.findUniqueOrThrow({ where: { id } });
  }

  async cancel(id: string, reason?: string) {
    const existing = await this.prisma.accountingPostQueue.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('عنصر الطابور غير موجود');
    if (existing.status === AccountingPostQueueStatus.POSTED) {
      throw new BadRequestException('العنصر مترحّل بالفعل');
    }
    return this.prisma.accountingPostQueue.update({
      where: { id },
      data: {
        status: AccountingPostQueueStatus.CANCELLED,
        lastError: reason?.slice(0, 2000) || existing.lastError,
        lockedBy: null,
        leaseExpiresAt: null,
      },
    });
  }

  /** إعادة فتح يدوية لرسالة FAILED/CANCELLED غير المرحّلة. */
  async retry(id: string, reason?: string) {
    const existing = await this.prisma.accountingPostQueue.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('عنصر الطابور غير موجود');
    if (existing.status === AccountingPostQueueStatus.POSTED || existing.postedEntryId) {
      throw new BadRequestException('العنصر مترحّل بالفعل');
    }
    if (existing.status === AccountingPostQueueStatus.PROCESSING) {
      throw new BadRequestException('العنصر قيد المعالجة — انتظر انتهاء الـ lease أو أكمل المطالبة');
    }
    return this.prisma.accountingPostQueue.update({
      where: { id },
      data: {
        status: AccountingPostQueueStatus.PENDING,
        availableAt: new Date(),
        attempts: 0,
        lockedBy: null,
        leaseExpiresAt: null,
        lastError: reason
          ? `إعادة محاولة يدوية: ${reason}`.slice(0, 2000)
          : existing.lastError,
      },
    });
  }

  async list(status?: AccountingPostQueueStatus) {
    return this.prisma.accountingPostQueue.findMany({
      where: status ? { status } : undefined,
      orderBy: [{ availableAt: 'asc' }, { createdAt: 'asc' }],
      take: 200,
    });
  }
}
