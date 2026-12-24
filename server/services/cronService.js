// Dynamic Cron Scheduler for automated PostgreSQL backups.
// Persists settings in `system_settings` table (`backup_time`, `backup_enabled`).

import cron from 'node-cron';
import { pool } from '../db.js';
import { runBackup } from '../scripts/db-backup.js';

const TIMEZONE = process.env.BACKUP_TIMEZONE || 'Asia/Kolkata';
const DEFAULT_TIME = '02:00';
const DEFAULT_ENABLED = true;

let backupJob = null;

async function ensureSettingsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS system_settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now()
    )
  `);
}

export async function getSetting(key, fallback = null) {
  await ensureSettingsTable();
  const res = await pool.query(`SELECT value FROM system_settings WHERE key = $1`, [key]);
  const rows = res?.rows || (Array.isArray(res) ? res : []);
  return rows[0]?.value ?? fallback;
}

export async function setSetting(key, value) {
  await ensureSettingsTable();
  await pool.query(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES ($1, $2, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
  `, [key, String(value)]);
}

export async function getBackupSchedule() {
  const time = (await getSetting('backup_time', DEFAULT_TIME)) || DEFAULT_TIME;
  const enabledRaw = await getSetting('backup_enabled', String(DEFAULT_ENABLED));
  const enabled = String(enabledRaw).toLowerCase() !== 'false';
  return { value: time, enabled, timezone: TIMEZONE };
}

export async function setBackupTime(timeStr) {
  await setSetting('backup_time', timeStr);
  return refreshBackupSchedule();
}

export async function setBackupEnabled(enabled) {
  await setSetting('backup_enabled', enabled ? 'true' : 'false');
  return refreshBackupSchedule();
}

/**
 * Stop any existing backup job and reschedule from `system_settings`.
 */
export async function refreshBackupSchedule() {
  if (backupJob) {
    try {
      backupJob.stop();
    } catch { /* ignore */ }
    backupJob = null;
  }

  let schedule;
  try {
    schedule = await getBackupSchedule();
  } catch (e) {
    console.error('[cron] failed to read backup schedule:', e.message);
    return { value: DEFAULT_TIME, enabled: false, timezone: TIMEZONE, error: e.message };
  }

  if (!schedule.enabled) {
    console.log(`[cron] Automated backup paused (saved time: ${schedule.value} ${TIMEZONE})`);
    return schedule;
  }

  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(schedule.value);
  const hh = m ? m[1] : '02';
  const mm = m ? m[2] : '00';
  const expr = `${mm} ${hh} * * *`;

  backupJob = cron.schedule(expr, async () => {
    console.log(`[cron] Triggering scheduled backup (${schedule.value} ${TIMEZONE})...`);
    try {
      const result = await runBackup();
      if (result.success) {
        console.log(`[cron] Backup succeeded: ${result.filename} (${result.size} bytes, cloud=${result.cloudSync?.synced ? 'ok' : 'skipped'})`);
      } else {
        console.error(`[cron] Backup failed: ${result.error}`);
      }
    } catch (e) {
      console.error('[cron] Backup threw error:', e.message);
    }
  }, { timezone: TIMEZONE });

  console.log(`[cron] Automated backup scheduled at ${hh}:${mm} (${TIMEZONE}) [expr: "${expr}"]`);
  return { ...schedule, expr };
}
