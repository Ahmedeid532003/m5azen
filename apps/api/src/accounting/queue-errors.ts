import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export type QueueErrorKind = 'TRANSIENT' | 'PERMANENT';

/** الحد الأقصى لمحاولات claim قبل تحويل الرسالة إلى dead-letter (CANCELLED). */
export const QUEUE_MAX_ATTEMPTS = 8;

/** تأخير إعادة المحاولة الأساسي (يتضاعف مع عدد المحاولات). */
export const QUEUE_RETRY_BASE_MS = 5_000;

const PERMANENT_MESSAGE_PATTERNS = [
  /الربط المحاسبي غير موجود/,
  /الربط المحاسبي غير مفعّل/,
  /تعذر بناء قيد متوازن/,
  /حدث الترحيل .+ غير مدعوم/,
  /مصدر القيد التلقائي ناقص/,
  /معرّف المصدر ناقص/,
  /ترحيل فواتير .+ فقط/,
  /القيد لازم يكون فيه/,
  /القيد غير متوازن/,
  /حساب في سطور القيد غير موجود/,
  /السطر لازم يكون فيه مبلغ/,
  /الدفع الجزئي غير مدعوم/,
  /صافي كشف المرتبات صفر/,
  /مبلغ الصرف صفر/,
];

export function classifyPostingError(err: unknown): { kind: QueueErrorKind; message: string } {
  const message = extractErrorMessage(err);

  if (err instanceof NotFoundException) {
    return { kind: 'PERMANENT', message };
  }
  if (err instanceof BadRequestException) {
    return { kind: 'PERMANENT', message };
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    // تعارض فريد يُعالَج عادة عبر idempotency — إن وصل هنا فهو غالباً سباق عابر
    if (err.code === 'P2002') return { kind: 'TRANSIENT', message: `تعارض فريد: ${message}` };
    if (err.code === 'P2025') return { kind: 'PERMANENT', message };
    if (err.code === 'P1001' || err.code === 'P1002' || err.code === 'P1017') {
      return { kind: 'TRANSIENT', message };
    }
  }

  const lower = message.toLowerCase();
  if (
    lower.includes('sqlite_busy')
    || lower.includes('database is locked')
    || lower.includes('timeout')
    || lower.includes('econnreset')
    || lower.includes('econnrefused')
    || lower.includes('temporar')
    || lower.includes('deadlock')
  ) {
    return { kind: 'TRANSIENT', message };
  }

  for (const pattern of PERMANENT_MESSAGE_PATTERNS) {
    if (pattern.test(message)) return { kind: 'PERMANENT', message };
  }

  // افتراضي: عابر حتى لا نُسقط عمليات بسبب أخطاء بنية تحتية غير مُصنّفة
  return { kind: 'TRANSIENT', message };
}

export function formatQueueError(kind: QueueErrorKind, message: string): string {
  const clean = (message || 'فشل الترحيل').slice(0, 1900);
  return `[${kind}] ${clean}`;
}

export function retryDelayMs(attemptsAfterFail: number, baseMs = QUEUE_RETRY_BASE_MS): number {
  const n = Math.max(1, attemptsAfterFail);
  const capped = Math.min(n, 6);
  return baseMs * 2 ** (capped - 1);
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof BadRequestException || err instanceof NotFoundException) {
    const body = err.getResponse();
    if (typeof body === 'string') return body;
    if (body && typeof body === 'object' && 'message' in body) {
      const msg = (body as { message?: string | string[] }).message;
      if (Array.isArray(msg)) return msg.join('; ');
      if (typeof msg === 'string') return msg;
    }
    return err.message;
  }
  if (err instanceof Error) return err.message;
  return String(err || 'فشل الترحيل');
}

export function isPrismaUniqueConflict(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}
