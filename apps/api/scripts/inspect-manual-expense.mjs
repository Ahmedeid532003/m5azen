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

const cash = await db.execute('SELECT code, name, balance FROM CashAccount');
console.log('CASH OPS', cash.rows);

const gl = await db.execute(
  `SELECT a.code, a.name,
          (SELECT COALESCE(SUM(debit-credit),0) FROM JournalLine WHERE accountId=a.id) AS glBal
   FROM Account a WHERE a.cashAccountId IS NOT NULL`,
);
console.log('CASH GL', gl.rows);

const jes = await db.execute(
  `SELECT id, number, sourceType, description, status FROM JournalEntry
   WHERE sourceType='MANUAL' OR description LIKE '%مصروف%' OR description LIKE '%حقيد%'
   ORDER BY createdAt`,
);
for (const je of jes.rows) {
  const lines = await db.execute({
    sql: `SELECT jl.debit, jl.credit, a.code, a.name FROM JournalLine jl
          LEFT JOIN Account a ON a.id=jl.accountId WHERE jl.entryId=? ORDER BY jl.lineOrder`,
    args: [je.id],
  });
  console.log('\n', je.number, je.sourceType, je.description, je.status);
  for (const l of lines.rows) console.log('  ', l.code, 'Dr', l.debit, 'Cr', l.credit);
}
db.close();
