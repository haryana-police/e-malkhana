// Pure Node.js PostgreSQL Backup Engine (no pg_dump binary required)
// Uses `pg`, `zlib`, and `fs` streams with FK-safe topological ordering,
// enum definitions, trigger handling, batched INSERTs, sequence resets,
// file validation (>= 1024 bytes), retention rotation, and optional
// Google Drive cloud sync.

import fs from 'node:fs';
import { createGzip } from 'node:zlib';
import path, { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import pg from 'pg';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

dotenv.config({ path: join(__dirname, '..', '.env') });

const APP_NAME       = (process.env.BACKUP_APP_NAME || 'e-malkhana').replace(/[^a-zA-Z0-9_-]/g, '-');
const BATCH_SIZE     = 1000;
const MIN_BYTES      = 1024;
const KEEP_LATEST    = 50;
const MAX_AGE_MS     = 30 * 24 * 60 * 60 * 1000; // 30 days
const DRIVE_FOLDER   = process.env.GOOGLE_DRIVE_FOLDER_ID || process.env.GDRIVE_FOLDER_ID || '';

export function getBackupDir() {
  const raw = process.env.BACKUP_DIR || join(__dirname, '..', 'backups');
  const dir = resolve(raw);
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.accessSync(dir, fs.constants.W_OK);
  } catch (e) {
    throw Object.assign(
      new Error(`Cannot write to backup directory "${dir}" — check folder permissions or set BACKUP_DIR in server/.env (${e.message})`),
      { status: 500 },
    );
  }
  return dir;
}

function makeTimestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function sqlLiteral(v) {
  if (v === null || v === undefined) return 'NULL';
  if (v instanceof Date) return `'${v.toISOString()}'`;
  if (Buffer.isBuffer(v)) return `'\\x${v.toString('hex')}'::bytea`;
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (Array.isArray(v)) {
    // Handle primitive PG arrays safely or JSON fallback
    const items = v.map(sqlLiteral);
    return `ARRAY[${items.join(', ')}]`;
  }
  if (typeof v === 'object') {
    return `'${JSON.stringify(v).replace(/'/g, "''")}'::jsonb`;
  }
  return `'${String(v).replace(/'/g, "''")}'`;
}

/**
 * Dynamic FK-safe topological sort of all BASE TABLEs in `public` schema
 * (parents before children). Cycles are broken safely so every table is
 * emitted exactly once.
 */
async function getSortedTables(client) {
  const tablesRes = await client.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `);
  const tables = tablesRes.rows.map(r => r.table_name);
  const tableSet = new Set(tables);

  const fkRes = await client.query(`
    SELECT
      cl.relname AS child_table,
      rf.relname AS parent_table
    FROM pg_constraint con
    JOIN pg_class cl ON cl.oid = con.conrelid
    JOIN pg_namespace ns ON ns.oid = cl.relnamespace
    JOIN pg_class rf ON rf.oid = con.confrelid
    JOIN pg_namespace rns ON rns.oid = rf.relnamespace
    WHERE con.contype = 'f'
      AND ns.nspname = 'public'
      AND rns.nspname = 'public'
  `);

  // deps[child] = Set of parent tables it depends on
  const deps = new Map();
  for (const t of tables) deps.set(t, new Set());
  for (const row of fkRes.rows) {
    if (row.child_table !== row.parent_table && tableSet.has(row.child_table) && tableSet.has(row.parent_table)) {
      deps.get(row.child_table).add(row.parent_table);
    }
  }

  const visited = new Set();
  const visiting = new Set();
  const sorted = [];

  function visit(t) {
    if (visited.has(t) || visiting.has(t)) return;
    visiting.add(t);
    for (const parent of deps.get(t) || []) {
      visit(parent);
    }
    visiting.delete(t);
    visited.add(t);
    sorted.push(t);
  }

  for (const t of tables) visit(t);
  return sorted;
}

/**
 * Generate idempotent CREATE TYPE statements for public enums.
 */
async function buildEnumStatements(client) {
  const res = await client.query(`
    SELECT
      t.typname AS enum_name,
      array_agg(e.enumlabel ORDER BY e.enumsortorder) AS labels
    FROM pg_type t
    JOIN pg_enum e ON e.enumtypid = t.oid
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public'
    GROUP BY t.typname
    ORDER BY t.typname
  `);

  const lines = [];
  for (const row of res.rows) {
    const labelsSql = row.labels.map(l => `'${String(l).replace(/'/g, "''")}'`).join(', ');
    lines.push(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = '${row.enum_name.replace(/'/g, "''")}' AND n.nspname = 'public') THEN CREATE TYPE public.${quoteIdent(row.enum_name)} AS ENUM (${labelsSql}); END IF; END $$;`
    );
  }
  return lines;
}

/**
 * Build Google Drive OAuth2 / Service Account client via googleapis.
 */
export async function getGoogleDriveClient(scopes = ['https://www.googleapis.com/auth/drive.file']) {
  const { google } = await import('googleapis');

  // Option 1: OAuth2 refresh token (works when GCP org policy blocks SA keys)
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REFRESH_TOKEN) {
    const auth = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
    );
    auth.setCredentials({ refresh_token: process.env.GOOGLE_REFRESH_TOKEN });
    return google.drive({ version: 'v3', auth });
  }

  // Option 2: Inline Service Account JSON string
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    const creds = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
    const auth = new google.auth.GoogleAuth({ credentials: creds, scopes });
    return google.drive({ version: 'v3', auth });
  }

  // Option 3: Service Account key file path
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS && fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
    const auth = new google.auth.GoogleAuth({ keyFile: process.env.GOOGLE_APPLICATION_CREDENTIALS, scopes });
    return google.drive({ version: 'v3', auth });
  }

  return null;
}

/**
 * Optional Google Drive upload after local backup succeeds.
 */
export async function uploadToDrive(backupPath, filename) {
  // Optional relay URL upload (if configured)
  if (process.env.BACKUP_RELAY_URL) {
    try {
      const buf = fs.readFileSync(backupPath);
      const res = await fetch(process.env.BACKUP_RELAY_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-backup-filename': filename,
          ...(process.env.BACKUP_RELAY_TOKEN ? { authorization: `Bearer ${process.env.BACKUP_RELAY_TOKEN}` } : {}),
        },
        body: buf,
      });
      if (!res.ok) throw new Error(`Relay upload failed: HTTP ${res.status}`);
      const data = await res.json().catch(() => ({}));
      return { synced: true, provider: 'relay', ...data };
    } catch (e) {
      return { synced: false, provider: 'relay', error: e.message };
    }
  }

  // Direct Google Drive API via googleapis
  try {
    const drive = await getGoogleDriveClient(['https://www.googleapis.com/auth/drive.file']);
    if (!drive) {
      return {
        synced: false,
        skipped: true,
        reason: 'Google Drive API credentials not configured (set GOOGLE_CLIENT_ID/SECRET/REFRESH_TOKEN or GOOGLE_SERVICE_ACCOUNT_JSON or BACKUP_RELAY_URL).',
      };
    }

    const requestBody = {
      name: filename,
      ...(DRIVE_FOLDER ? { parents: [DRIVE_FOLDER] } : {}),
    };
    const resp = await drive.files.create({
      requestBody,
      media: {
        mimeType: 'application/gzip',
        body: fs.createReadStream(backupPath),
      },
      fields: 'id, name, size, webViewLink',
      supportsAllDrives: true,
    });
    return {
      synced: true,
      provider: 'gdrive',
      fileId: resp.data.id,
      fileName: resp.data.name,
      webViewLink: resp.data.webViewLink || null,
    };
  } catch (e) {
    return { synced: false, provider: 'gdrive', error: e.message };
  }
}

/**
 * Retention / Rotation: Keep latest 50 backups; delete files older than
 * 30 days beyond the top 50.
 */
function pruneOldBackups(backupDir) {
  const entries = fs.readdirSync(backupDir)
    .filter(f => /\.(sql|sql\.gz)$/i.test(f))
    .map(f => {
      const fullPath = path.join(backupDir, f);
      const stat = fs.statSync(fullPath);
      return { name: f, fullPath, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs); // newest first

  const now = Date.now();
  const deleted = [];
  for (let i = KEEP_LATEST; i < entries.length; i++) {
    if (now - entries[i].mtimeMs > MAX_AGE_MS) {
      try {
        fs.unlinkSync(entries[i].fullPath);
        deleted.push(entries[i].name);
      } catch {
        // ignore individual delete error
      }
    }
  }
  return deleted;
}

/**
 * Main exported backup runner.
 * Returns { success, filename, backupPath, size, tables, rows, cloudSync, pruned, error }.
 */
export async function runBackup() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    return { success: false, filename: null, cloudSync: null, error: 'DATABASE_URL is not set' };
  }

  const backupDir = getBackupDir();
  const filename = `${APP_NAME}-backup-${makeTimestamp()}.sql.gz`;
  const backupPath = join(backupDir, filename);

  const isNeon = /neon\.tech|neon\.build/i.test(connectionString);
  const client = new pg.Client({
    connectionString,
    ...(isNeon ? { ssl: { rejectUnauthorized: false } } : {}),
  });

  let totalRows = 0;
  let tableCount = 0;

  try {
    await client.connect();

    const tables = await getSortedTables(client);
    tableCount = tables.length;

    const enumStmts = await buildEnumStatements(client);

    async function* sqlChunks() {
      yield `-- ${APP_NAME} PostgreSQL Backup (Pure Node.js)\n`;
      yield `-- Generated: ${new Date().toISOString()}\n`;
      yield `-- Tables (FK topological order): ${tables.length}\n\n`;
      yield `SET client_encoding = 'UTF8';\n`;
      yield `SET session_replication_role = replica;\n\n`;

      if (enumStmts.length > 0) {
        yield `-- === Enums ===\n`;
        for (const s of enumStmts) yield `${s}\n`;
        yield `\n`;
      }

      for (const table of tables) {
        const colsRes = await client.query(`
          SELECT column_name, data_type
          FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1
          ORDER BY ordinal_position
        `, [table]);
        const cols = colsRes.rows;
        if (cols.length === 0) continue;

        const colNames = cols.map(c => c.column_name);
        const colListSql = colNames.map(quoteIdent).join(', ');
        const qTable = `public.${quoteIdent(table)}`;

        // Prefer ordering by `id` when present (matches spec)
        const orderCol = colNames.includes('id') ? quoteIdent('id') : null;
        const orderSql = orderCol ? `ORDER BY ${orderCol}` : '';

        yield `-- Table: ${table}\n`;
        yield `ALTER TABLE ${qTable} DISABLE TRIGGER ALL;\n`;

        let offset = 0;
        let tableRows = 0;
        while (true) {
          const dataRes = await client.query(
            `SELECT ${colListSql} FROM ${qTable} ${orderSql} LIMIT ${BATCH_SIZE} OFFSET ${offset}`
          );
          if (dataRes.rows.length === 0) break;

          const lines = [];
          for (const row of dataRes.rows) {
            const vals = colNames.map(col => sqlLiteral(row[col])).join(', ');
            lines.push(`INSERT INTO ${qTable} (${colListSql}) VALUES (${vals}) ON CONFLICT DO NOTHING;`);
            tableRows++;
            totalRows++;
          }
          yield lines.join('\n') + '\n';

          offset += dataRes.rows.length;
          if (dataRes.rows.length < BATCH_SIZE) break;
        }

        yield `ALTER TABLE ${qTable} ENABLE TRIGGER ALL;\n`;
        yield `-- ${table}: ${tableRows} row(s)\n\n`;
      }

      // Reset all public sequences
      const seqRes = await client.query(`
        SELECT sequence_name
        FROM information_schema.sequences
        WHERE sequence_schema = 'public'
        ORDER BY sequence_name
      `);
      if (seqRes.rows.length > 0) {
        yield `-- === Sequences ===\n`;
        for (const row of seqRes.rows) {
          const seqName = row.sequence_name;
          const valRes = await client.query(`SELECT last_value, is_called FROM public.${quoteIdent(seqName)}`);
          const lastVal = valRes.rows[0]?.last_value ?? 1;
          yield `SELECT setval('public.${seqName.replace(/'/g, "''")}', ${lastVal}, true);\n`;
        }
        yield `\n`;
      }

      yield `SET session_replication_role = DEFAULT;\n`;
    }

    const gzip = createGzip({ level: 9 });
    const out = fs.createWriteStream(backupPath);
    await pipeline(Readable.from(sqlChunks()), gzip, out);

    // Validate minimum file size (>= 1024 bytes)
    const stat = fs.statSync(backupPath);
    if (stat.size < MIN_BYTES) {
      fs.unlinkSync(backupPath);
      throw new Error(`Generated backup file is too small (${stat.size} bytes < ${MIN_BYTES} bytes). Partial/corrupt file removed.`);
    }

    // Retention rotation
    const pruned = pruneOldBackups(backupDir);

    // Optional Google Drive cloud sync (hidden/off unless BACKUP_AUTO_UPLOAD=true)
    const cloudSync = process.env.BACKUP_AUTO_UPLOAD === 'true'
      ? await uploadToDrive(backupPath, filename)
      : { synced: false, skipped: true, reason: 'Auto-upload disabled' };

    return {
      success: true,
      filename,
      backupPath,
      size: stat.size,
      tables: tableCount,
      rows: totalRows,
      pruned,
      cloudSync,
      error: null,
    };
  } catch (e) {
    // Delete partial/corrupt file on error
    try {
      if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
    } catch { /* ignore */ }
    return {
      success: false,
      filename: null,
      cloudSync: null,
      error: e.message || String(e),
    };
  } finally {
    await client.end().catch(() => {});
  }
}

// Allow direct CLI run: `node server/scripts/db-backup.js`
if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  runBackup().then(result => {
    console.log(JSON.stringify(result, null, 2));
    if (!result.success) process.exit(1);
  });
}
