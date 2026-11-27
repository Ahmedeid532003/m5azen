/**
 * Wipe ALL Turso data by rebuilding schema from Prisma, then bootstrap admin.
 * Usage: node scripts/wipe-turso-data.mjs
 */
import { createClient } from '@libsql/client';
import { randomBytes } from 'node:crypto';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apiRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(apiRoot, '../..');
const shadowPath = path.join(apiRoot, 'prisma', 'shadow-wipe.db');

function loadEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

function cuidLike() {
  return 'c' + randomBytes(12).toString('hex');
}

async function main() {
  const turso = loadEnvFile(path.join(repoRoot, '.env.turso'));
  const url = turso.TURSO_DATABASE_URL || process.env.TURSO_DATABASE_URL;
  const authToken = turso.TURSO_AUTH_TOKEN || process.env.TURSO_AUTH_TOKEN;
  if (!url || !authToken) {
    console.error('Missing TURSO credentials');
    process.exit(1);
  }

  console.log(`Rebuilding empty DB on: ${new URL(url).host}`);

  if (fs.existsSync(shadowPath)) fs.unlinkSync(shadowPath);
  const shadowUrl = `file:${shadowPath.replace(/\\/g, '/')}`;
  console.log('Building shadow schema…');
  execSync('npx prisma db push --skip-generate --accept-data-loss', {
    cwd: apiRoot,
    env: { ...process.env, DATABASE_URL: shadowUrl },
    stdio: 'inherit',
  });

  const local = createClient({ url: shadowUrl });
  const remote = createClient({ url, authToken });

  const remoteObjects = await remote.execute(
    `SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name`,
  );

  // Drop remote indexes then tables (IF EXISTS)
  const remoteTables = remoteObjects.rows
    .filter((r) => String(r.type) === 'table')
    .map((r) => String(r.name));
  const remoteIndexes = remoteObjects.rows
    .filter((r) => String(r.type) === 'index' && r.sql)
    .map((r) => String(r.name));

  console.log(`Dropping ${remoteIndexes.length} indexes + ${remoteTables.length} tables…`);
  try {
    await remote.execute('PRAGMA foreign_keys=OFF');
  } catch {
    /* Turso may ignore; still try drops */
  }
  for (const name of remoteIndexes) {
    try {
      await remote.execute(`DROP INDEX IF EXISTS "${name}"`);
    } catch (err) {
      console.warn(`  drop index ${name}: ${err.message?.split('\n')[0]}`);
    }
  }
  // Multiple passes for FK order
  let left = [...remoteTables];
  for (let pass = 1; pass <= 40 && left.length; pass++) {
    const next = [];
    for (const name of left) {
      try {
        // فك العلاقات الذاتية قبل الحذف (Account.parentId وغيرها)
        if (name === 'Account') {
          try {
            await remote.execute(
              `UPDATE "Account" SET "parentId" = NULL, "cashAccountId" = NULL, "costCenterId" = NULL`,
            );
          } catch {
            /* ignore — e.g. CostCenter already dropped */
          }
        }
        if (name === 'CostCenter') {
          try {
            await remote.execute(`UPDATE "CostCenter" SET "parentId" = NULL`);
          } catch {
            /* ignore */
          }
        }
        // Skip DELETE when child FKs point at already-dropped tables (blocks wipe)
        await remote.execute(`DROP TABLE IF EXISTS "${name}"`);
      } catch {
        next.push(name);
      }
    }
    left = [];
    for (const name of next) {
      const check = await remote.execute({
        sql: `SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?`,
        args: [name],
      });
      if (check.rows.length) left.push(name);
    }
    if (left.length) console.log(`  drop pass ${pass}: ${left.length} remaining (${left.join(', ')})`);
  }
  if (left.length) {
    console.error('Could not drop tables:', left.join(', '));
    process.exit(1);
  }

  const localSchema = await local.execute(
    `SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name`,
  );
  console.log(`Creating ${localSchema.rows.length} schema objects…`);
  for (const row of localSchema.rows) {
    const sql = String(row.sql);
    try {
      await remote.execute(sql);
    } catch (err) {
      const msg = err.message || '';
      if (/already exists/i.test(msg)) continue;
      console.error(`Failed: ${row.type} ${row.name}`);
      console.error(msg);
      process.exit(1);
    }
  }

  const now = new Date().toISOString();
  const passwordHash = await bcrypt.hash('admin123', 10);

  await remote.execute({
    sql: `INSERT INTO "User" ("id","username","passwordHash","fullName","role","isActive","createdAt","updatedAt")
          VALUES (?,?,?,?,?,?,?,?)`,
    args: [cuidLike(), 'admin', passwordHash, 'مدير النظام', 'ADMIN', 1, now, now],
  });
  await remote.execute({
    sql: `INSERT INTO "Setting" ("id","key","value") VALUES (?,?,?)`,
    args: [cuidLike(), 'companyName', 'نظام AK Tech لإدارة المخازن'],
  });
  await remote.execute({
    sql: `INSERT INTO "Warehouse" ("id","code","name","location","description","isActive","createdAt","updatedAt")
          VALUES (?,?,?,?,?,?,?,?)`,
    args: [cuidLike(), 'WH01', 'المخزن الرئيسي', 'القاهرة', 'المخزن الافتراضي', 1, now, now],
  });
  await remote.execute({
    sql: `INSERT INTO "Warehouse" ("id","code","name","location","description","isActive","createdAt","updatedAt")
          VALUES (?,?,?,?,?,?,?,?)`,
    args: [cuidLike(), 'RETURNS', 'مخزن المرتجعات', null, 'مخزن ثابت لاستلام مرتجعات البيع', 1, now, now],
  });
  await remote.execute({
    sql: `INSERT INTO "CashAccount" ("id","code","name","accountType","balance","isActive","createdAt","updatedAt")
          VALUES (?,?,?,?,?,?,?,?)`,
    args: [cuidLike(), 'CASH01', 'الخزنة الرئيسية', 'CASH', 0, 1, now, now],
  });
  await remote.execute({
    sql: `INSERT INTO "Customer" ("id","code","name","notes","balance","creditLimit","priceList","isActive","createdAt","updatedAt")
          VALUES (?,?,?,?,?,?,?,?,?,?)`,
    args: [cuidLike(), 'WALKIN', 'عميل سريع', 'عميل نقدي يشتري مرة ويمشي', 0, 0, 'RETAIL', 1, now, now],
  });

  const counts = {};
  for (const t of ['User', 'Warehouse', 'CashAccount', 'Customer', 'Product', 'SalesInvoice', 'PurchaseInvoice', 'StockBalance', 'JournalEntry']) {
    const c = await remote.execute(`SELECT COUNT(*) AS n FROM "${t}"`);
    counts[t] = Number(c.rows[0].n);
  }
  console.log('Counts:', counts);
  console.log('Done. Login: admin / admin123');

  local.close();
  remote.close();
  if (fs.existsSync(shadowPath)) fs.unlinkSync(shadowPath);
}

main().catch((e) => {
  console.error(e?.message || e);
  process.exit(1);
});
