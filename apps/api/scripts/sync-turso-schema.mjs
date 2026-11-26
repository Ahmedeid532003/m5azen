/**
 * Sync Prisma schema → Turso by diffing a local shadow DB against the remote.
 * Usage (from apps/api): node scripts/sync-turso-schema.mjs
 * Reads TURSO_* from ../../.env.turso (does not print secrets).
 */
import { createClient } from '@libsql/client';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apiRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(apiRoot, '../..');
const shadowPath = path.join(apiRoot, 'prisma', 'shadow-target.db');
const tursoEnvPath = path.join(repoRoot, '.env.turso');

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

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '(invalid-url)';
  }
}

async function listTables(client) {
  const res = await client.execute(
    `SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
  );
  return res.rows.map((r) => ({ name: String(r.name), sql: r.sql ? String(r.sql) : null }));
}

async function listIndexes(client) {
  const res = await client.execute(
    `SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name`,
  );
  return res.rows.map((r) => ({
    name: String(r.name),
    table: String(r.tbl_name),
    sql: String(r.sql),
  }));
}

async function columnsOf(client, table) {
  const res = await client.execute(`PRAGMA table_info("${table}")`);
  return res.rows.map((r) => ({
    name: String(r.name),
    type: String(r.type || ''),
    notnull: Number(r.notnull) === 1,
    dflt: r.dflt_value == null ? null : String(r.dflt_value),
    pk: Number(r.pk) > 0,
  }));
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function addColumnSql(table, col) {
  const parts = [`ALTER TABLE ${quoteIdent(table)} ADD COLUMN ${quoteIdent(col.name)} ${col.type || 'TEXT'}`];
  if (col.dflt != null) parts.push(`DEFAULT ${col.dflt}`);
  else if (col.notnull && !col.pk) parts.push(`DEFAULT NULL`);
  // SQLite cannot ADD COLUMN with NOT NULL unless a default is present; keep nullable when unsure.
  return parts.join(' ');
}

async function main() {
  const turso = loadEnvFile(tursoEnvPath);
  const url = turso.TURSO_DATABASE_URL || process.env.TURSO_DATABASE_URL;
  const authToken = turso.TURSO_AUTH_TOKEN || process.env.TURSO_AUTH_TOKEN;
  if (!url || !authToken) {
    console.error('Missing TURSO_DATABASE_URL / TURSO_AUTH_TOKEN in .env.turso');
    process.exit(1);
  }

  console.log(`Target Turso host: ${hostOf(url)}`);

  if (fs.existsSync(shadowPath)) fs.unlinkSync(shadowPath);
  const shadowUrl = `file:${shadowPath.replace(/\\/g, '/')}`;
  console.log('Building local shadow DB from Prisma schema…');
  execSync('npx prisma db push --skip-generate --accept-data-loss', {
    cwd: apiRoot,
    env: { ...process.env, DATABASE_URL: shadowUrl },
    stdio: 'inherit',
  });

  const local = createClient({ url: shadowUrl });
  const remote = createClient({ url, authToken });

  const localTables = await listTables(local);
  const remoteTables = await listTables(remote);
  const remoteTableNames = new Set(remoteTables.map((t) => t.name));
  const statements = [];

  for (const table of localTables) {
    if (!remoteTableNames.has(table.name)) {
      if (!table.sql) {
        console.warn(`Skip create ${table.name}: no SQL`);
        continue;
      }
      statements.push({ kind: 'create-table', sql: table.sql });
      continue;
    }

    const localCols = await columnsOf(local, table.name);
    const remoteCols = await columnsOf(remote, table.name);
    const remoteColNames = new Set(remoteCols.map((c) => c.name));
    for (const col of localCols) {
      if (!remoteColNames.has(col.name)) {
        statements.push({ kind: 'add-column', sql: addColumnSql(table.name, col) });
      }
    }
  }

  const localIndexes = await listIndexes(local);
  const remoteIndexes = await listIndexes(remote);
  const remoteIndexNames = new Set(remoteIndexes.map((i) => i.name));
  for (const idx of localIndexes) {
    if (!remoteIndexNames.has(idx.name) && remoteTableNames.has(idx.table)) {
      // Only add indexes for tables that already exist remotely (new tables get indexes from CREATE)
      const tableExistsRemotely = remoteTableNames.has(idx.table);
      const creatingTable = statements.some(
        (s) => s.kind === 'create-table' && s.sql.includes(`"${idx.table}"`),
      );
      if (tableExistsRemotely && !creatingTable) {
        statements.push({ kind: 'create-index', sql: idx.sql });
      }
    }
  }

  // Indexes for newly created tables
  for (const idx of localIndexes) {
    const creatingTable = statements.some(
      (s) => s.kind === 'create-table' && (s.sql.includes(`CREATE TABLE "${idx.table}"`) || s.sql.includes(`CREATE TABLE ${idx.table}`)),
    );
    if (creatingTable && !remoteIndexNames.has(idx.name)) {
      statements.push({ kind: 'create-index', sql: idx.sql });
    }
  }

  console.log(`Pending statements: ${statements.length}`);
  if (!statements.length) {
    console.log('Remote schema already matches Prisma models.');
    local.close();
    remote.close();
    fs.unlinkSync(shadowPath);
    return;
  }

  for (const [i, stmt] of statements.entries()) {
    process.stdout.write(`[${i + 1}/${statements.length}] ${stmt.kind}… `);
    try {
      await remote.execute(stmt.sql);
      console.log('ok');
    } catch (err) {
      const msg = err?.message || String(err);
      // Ignore duplicate / already-exists style races
      if (/already exists|duplicate column/i.test(msg)) {
        console.log(`skip (${msg.split('\n')[0]})`);
        continue;
      }
      console.log('FAILED');
      console.error(msg);
      console.error('SQL:', stmt.sql.slice(0, 200));
      process.exitCode = 1;
      break;
    }
  }

  local.close();
  remote.close();
  if (fs.existsSync(shadowPath)) fs.unlinkSync(shadowPath);
  if (!process.exitCode) console.log('Turso schema sync complete.');
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
