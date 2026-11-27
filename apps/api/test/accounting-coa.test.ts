/**
 * تحقق دليل الحسابات: شجرة، كود تلقائي، منع ترحيل على رئيسي، حذف محمي، استيراد
 */
import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountType, JournalEntryStatus, PrismaClient } from '@prisma/client';
import { seedDefaultChartAndMappings } from '../src/accounting/mapping.service';
import { AccountsService } from '../src/accounting/accounts.service';
import { assertPartyOnLine } from '../src/accounting/party';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testDb = path.join(__dirname, '../prisma/accounting-coa-test.db');

process.env.TURSO_DATABASE_URL = '';
process.env.DATABASE_URL = `file:${testDb}`;

const prisma = new PrismaClient({ datasources: { db: { url: `file:${testDb}` } } });

const auditStub = { log: async () => null };
const accounts = new AccountsService(prisma as never, auditStub as never);

describe('chart of accounts tree + API helpers', () => {
  before(async () => {
    if (fs.existsSync(testDb)) fs.unlinkSync(testDb);
    execSync('npx prisma db push --skip-generate', {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: `file:${testDb}`, TURSO_DATABASE_URL: '' },
      stdio: 'pipe',
    });
    await prisma.$connect();
    await seedDefaultChartAndMappings(prisma);
  });

  it('seed: خمسة جذور تجميعية + أوراق مربوطة تحتها', async () => {
    const roots = await prisma.account.findMany({ where: { parentId: null }, orderBy: { code: 'asc' } });
    assert.deepEqual(
      roots.map((r) => r.code),
      ['1000', '2000', '3000', '4000', '5000'],
    );
    for (const root of roots) {
      assert.equal(root.isPostable, false, `${root.code} يجب أن يكون تجميعي`);
    }
    const cash = await prisma.account.findUniqueOrThrow({ where: { code: '1100' } });
    const assets = await prisma.account.findUniqueOrThrow({ where: { code: '1000' } });
    assert.equal(cash.parentId, assets.id);
    assert.equal(cash.isPostable, true);

    const salary = await prisma.account.findUniqueOrThrow({ where: { code: '5210' } });
    const opex = await prisma.account.findUniqueOrThrow({ where: { code: '5200' } });
    assert.equal(salary.parentId, opex.id);
    assert.equal(opex.isPostable, false);

    const tree = await accounts.tree();
    assert.equal(tree.length, 5);
    assert.ok(tree.find((n) => n.code === '1000')?.children?.length);
  });

  it('suggest-code تحت 5000 ثم إنشاء فرع يظهر في الشجرة', async () => {
    const parent = await prisma.account.findUniqueOrThrow({ where: { code: '5000' } });
    const suggested = await accounts.suggestCode(parent.id);
    assert.ok(suggested.code);
    assert.match(suggested.code, /^\d+$/);

    const created = await accounts.create({
      name: 'مصروف اختبار فرعي',
      type: AccountType.EXPENSE,
      parentId: parent.id,
    });
    assert.equal(created.code, suggested.code);
    assert.equal(created.isPostable, true);

    const tree = await accounts.tree();
    const exp = tree.find((n) => n.code === '5000');
    assert.ok(exp?.children?.some((c) => c.code === created.code));
  });

  it('منع الترحيل على حساب رئيسي', async () => {
    const header = await prisma.account.findUniqueOrThrow({ where: { code: '1000' } });
    assert.throws(
      () => assertPartyOnLine(header, {}),
      /قابل للترحيل|حساب أب/,
    );
  });

  it('حذف حساب عليه قيد يُرفض', async () => {
    const cash = await prisma.account.findUniqueOrThrow({ where: { code: '1100' } });
    const equity = await prisma.account.findUniqueOrThrow({ where: { code: '3100' } });
    const entry = await prisma.journalEntry.create({
      data: {
        number: `COA-TEST-${Date.now()}`,
        entryDate: new Date('2026-01-01'),
        description: 'قيد اختبار حماية الحذف',
        status: JournalEntryStatus.POSTED,
        fiscalYear: 2026,
        fiscalMonth: 1,
        lines: {
          create: [
            { accountId: cash.id, debit: 100, credit: 0, lineOrder: 0 },
            { accountId: equity.id, debit: 0, credit: 100, lineOrder: 1 },
          ],
        },
      },
    });
    assert.ok(entry.id);
    await assert.rejects(() => accounts.remove(cash.id), /قيود/);
  });

  it('استيراد صف Excel يضيف حساباً تحت الأب بالكود parentCode', async () => {
    const result = await accounts.importRows([
      {
        code: '5255',
        name: 'مصروف مستورد',
        type: 'EXPENSE',
        parentCode: '5200',
        isPostable: '1',
      },
    ]);
    assert.equal(result.created, 1);
    assert.equal(result.errors.length, 0);
    const row = await prisma.account.findUniqueOrThrow({ where: { code: '5255' } });
    const parent = await prisma.account.findUniqueOrThrow({ where: { code: '5200' } });
    assert.equal(row.parentId, parent.id);
    assert.equal(row.isPostable, true);
  });

  it('تحويل أب قابل للترحيل بلا قيود إلى تجميعي عند إضافة فرع', async () => {
    // 5400 محجوز في الـ seed — نستخدم أكواد حرة
    const leaf = await accounts.create({
      code: '5490',
      name: 'مجموعة مؤقتة',
      type: AccountType.EXPENSE,
      parentId: (await prisma.account.findUniqueOrThrow({ where: { code: '5000' } })).id,
      isPostable: true,
    });
    assert.equal(leaf.isPostable, true);

    await accounts.create({
      code: '5491',
      name: 'فرع تحت المؤقت',
      type: AccountType.EXPENSE,
      parentId: leaf.id,
    });

    const refreshed = await prisma.account.findUniqueOrThrow({ where: { id: leaf.id } });
    assert.equal(refreshed.isPostable, false);
  });
});
