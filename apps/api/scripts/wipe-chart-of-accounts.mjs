/**
 * صفّر دليل الحسابات + القيود المرتبطة (Turso) بدون مسح الخزنة التشغيلية.
 * Usage: node scripts/wipe-chart-of-accounts.mjs
 */
import { createClient } from '@libsql/client';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const env = {};
for (const line of fs.readFileSync(path.resolve(__dirname, '../../../.env.turso'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}
const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });

async function run(sql, args = []) {
  return db.execute({ sql, args });
}

async function tryRun(sql, args = []) {
  try {
    return await run(sql, args);
  } catch (e) {
    console.warn('  skip:', sql.slice(0, 60), '—', e.message?.split('\n')[0]);
    return null;
  }
}

const before = await run(`SELECT COUNT(*) AS n FROM Account`);
console.log('Accounts before:', before.rows[0]?.n);

await tryRun(`PRAGMA foreign_keys=OFF`);

// فك الإحالات قبل الحذف
await tryRun(`UPDATE Account SET parentId = NULL, cashAccountId = NULL`);
await tryRun(`UPDATE AccountMappingLine SET accountId = NULL`);
await tryRun(`UPDATE FixedAsset SET glAccountId = NULL, accumDepAccountId = NULL`);
await tryRun(`UPDATE BudgetLine SET accountId = NULL`);
await tryRun(`UPDATE ExpenseCategory SET accountId = NULL`);

await tryRun(`DELETE FROM JournalLine`);
await tryRun(`DELETE FROM JournalEntry`);
await tryRun(`DELETE FROM AccountOpeningBalance`);
await tryRun(`DELETE FROM AccountOpeningBatch`);
await tryRun(`DELETE FROM AccountingPostQueue`);
await tryRun(`DELETE FROM AccountingAuditLog`);
await tryRun(`DELETE FROM AccountingCogsDirty`);
await tryRun(`DELETE FROM AccountingCogsLock`);
await tryRun(`DELETE FROM AccountMappingLine`);
await tryRun(`DELETE FROM AccountMapping`);
await tryRun(`DELETE FROM Account`);

const after = await run(`SELECT COUNT(*) AS n FROM Account`);
const cash = await run(`SELECT code, balance FROM CashAccount`);
console.log('Accounts after:', after.rows[0]?.n);
console.log('Cash ops kept:', cash.rows);
await tryRun(`PRAGMA foreign_keys=ON`);
db.close();
console.log('Done — COA wiped; no auto-seed on next movements.');
