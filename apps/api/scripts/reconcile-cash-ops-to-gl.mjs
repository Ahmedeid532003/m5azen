/**
 * سوّي رصيد CashAccount التشغيلي مع رصيد حساب الدليل المربوط
 * (قيود MANUAL القديمة كانت بتعدّل الدليل بس).
 */
import { createClient } from '@libsql/client';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomBytes } from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const env = {};
for (const line of fs.readFileSync(path.resolve(__dirname, '../../../.env.turso'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}
const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });

function cuid() {
  return 'c' + randomBytes(12).toString('hex');
}

const rows = await db.execute(
  `SELECT a.id AS glId, a.code AS glCode, a.name AS glName, a.cashAccountId,
          c.code AS cashCode, c.name AS cashName, c.balance AS opsBalance,
          (
            SELECT COALESCE(SUM(jl.debit - jl.credit), 0)
            FROM JournalLine jl
            INNER JOIN JournalEntry je ON je.id = jl.entryId
            WHERE jl.accountId = a.id AND je.status != 'DRAFT'
          ) AS glBalance
   FROM Account a
   INNER JOIN CashAccount c ON c.id = a.cashAccountId
   WHERE a.cashAccountId IS NOT NULL`,
);

console.log('Before:');
for (const r of rows.rows) {
  const ops = Number(r.opsBalance) || 0;
  const gl = Number(r.glBalance) || 0;
  const diff = Math.round((ops - gl) * 100) / 100;
  console.log(`  ${r.cashCode} ops=${ops} gl=${gl} diff=${diff}`);
  if (Math.abs(diff) < 0.005) continue;

  await db.execute({
    sql: `UPDATE CashAccount SET balance = ?, updatedAt = datetime('now') WHERE id = ?`,
    args: [gl, r.cashAccountId],
  });

  const delta = Math.round((gl - ops) * 100) / 100;
  await db.execute({
    sql: `INSERT INTO CashTransaction
      (id, accountId, direction, amount, description, paymentMethod, reference, createdAt)
      VALUES (?, ?, ?, ?, ?, '', ?, datetime('now'))`,
    args: [
      cuid(),
      r.cashAccountId,
      delta >= 0 ? 'IN' : 'OUT',
      Math.abs(delta),
      `تسوية رصيد الخزنة مع الدليل (${r.glCode})`,
      'RECONCILE-GL',
    ],
  });
  console.log(`  → set ${r.cashCode} balance=${gl} (txn ${delta >= 0 ? 'IN' : 'OUT'} ${Math.abs(delta)})`);
}

const after = await db.execute(
  `SELECT c.code, c.balance,
          (SELECT COALESCE(SUM(jl.debit - jl.credit), 0)
           FROM JournalLine jl
           INNER JOIN JournalEntry je ON je.id = jl.entryId
           INNER JOIN Account a ON a.id = jl.accountId
           WHERE a.cashAccountId = c.id AND je.status != 'DRAFT') AS gl
   FROM CashAccount c`,
);
console.log('\nAfter:');
for (const r of after.rows) console.log(`  ${r.code} ops=${r.balance} gl=${r.gl}`);

db.close();
