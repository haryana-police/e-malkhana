// Pure Node.js PostgreSQL Restore Engine
// Decompresses `.sql.gz` or reads `.sql` and executes SQL safely inside
// a `pg` client session with `session_replication_role = replica`.

import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

dotenv.config({ path: join(__dirname, '..', '.env') });

/**
 * Restore a `.sql` or `.sql.gz` backup file into the configured PostgreSQL DB.
 * Returns { success: boolean, error: string | null }.
 */
export async function runRestore(backupPath) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    return { success: false, error: 'DATABASE_URL is not set' };
  }
  if (!backupPath || !fs.existsSync(backupPath)) {
    return { success: false, error: `Backup file not found: ${backupPath}` };
  }

  let sqlText;
  try {
    const raw = fs.readFileSync(backupPath);
    if (backupPath.toLowerCase().endsWith('.gz')) {
      sqlText = gunzipSync(raw).toString('utf8');
    } else {
      sqlText = raw.toString('utf8');
    }
    if (!sqlText || !sqlText.trim()) {
      return { success: false, error: 'Backup file is empty' };
    }
  } catch (e) {
    return { success: false, error: `Failed to read/decompress backup: ${e.message}` };
  }

  const isNeon = /neon\.tech|neon\.build/i.test(connectionString);
  const client = new pg.Client({
    connectionString,
    ...(isNeon ? { ssl: { rejectUnauthorized: false } } : {}),
  });

  try {
    await client.connect();
    await client.query(`SET session_replication_role = replica;`).catch(() => {
      // Non-superuser managed hosts may disallow changing replication role.
      // FK-ordered inserts + triggers inside the dump still run safely.
    });

    await client.query(sqlText);

    await client.query(`SET session_replication_role = DEFAULT;`).catch(() => {});
    return { success: true, error: null };
  } catch (e) {
    // Always attempt to reset replication role on error
    await client.query(`SET session_replication_role = DEFAULT;`).catch(() => {});
    return { success: false, error: e.message || String(e) };
  } finally {
    await client.end().catch(() => {});
  }
}

// Allow direct CLI run: `node server/scripts/db-restore.js <path>`
if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  const target = process.argv[2];
  runRestore(target).then(res => {
    console.log(JSON.stringify(res, null, 2));
    if (!res.success) process.exit(1);
  });
}
