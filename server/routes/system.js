// System Backup, Scheduling, Cloud Sync & Restore API Routes
// Mounted at /api/v1/system

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../store.js';
import { getBackupDir, getGoogleDriveClient, runBackup, uploadToDrive } from '../scripts/db-backup.js';
import { runRestore } from '../scripts/db-restore.js';
import {
  getBackupSchedule,
  setBackupTime,
  setBackupEnabled,
} from '../services/cronService.js';

const router = express.Router();

const DRIVE_FOLDER_ID = process.env.GOOGLE_DRIVE_FOLDER_ID || process.env.GDRIVE_FOLDER_ID || '1gcQEnhcF9cXCYnURwYDnJt6mTzt2Ur2b';
const DRIVE_FOLDER_URL = process.env.GDRIVE_FOLDER_URL || `https://drive.google.com/drive/folders/${DRIVE_FOLDER_ID}`;
const isDriveConfigured = () => Boolean(
  process.env.BACKUP_RELAY_URL
  || (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REFRESH_TOKEN)
  || process.env.GOOGLE_SERVICE_ACCOUNT_JSON
  || process.env.GOOGLE_APPLICATION_CREDENTIALS
);

// --- Auth Middleware (aligned with e-Malkhana's req.mm session headers) ---
function authenticate(req, res, next) {
  const raw = req.mm?.id || req.headers['x-mm-id'];
  const id = Array.isArray(raw) ? raw[0] : String(raw || '').trim();
  if (!id || id.toLowerCase() === 'anonymous') {
    return res.status(401).json({ error: 'Authentication required' });
  }
  next();
}

function requireRole(allowedRoles) {
  const allowed = allowedRoles.map(r => r.toLowerCase());
  return (req, res, next) => {
    const id = String(req.mm?.id || '').toUpperCase();
    const db = getDb();
    const user = (db?.users || []).find(u => String(u.id).toUpperCase() === id);
    const role = String(user?.role || '').toLowerCase();
    const isDevAdmin = id === 'DEV-ADMIN' || allowed.includes(role);
    if (!isDevAdmin) {
      return res.status(403).json({
        error: `Forbidden — requires role: ${allowedRoles.join(' or ')}`,
      });
    }
    next();
  };
}

// --- Path-traversal safe resolver ---
function resolveBackupPath(filename) {
  if (!filename || typeof filename !== 'string') {
    throw Object.assign(new Error('Invalid filename'), { status: 400 });
  }
  const base = path.basename(filename);
  if (base !== filename || !/\.(sql|sql\.gz)$/i.test(base)) {
    throw Object.assign(new Error('Invalid backup filename'), { status: 400 });
  }
  const backupDir = getBackupDir();
  const resolved = path.resolve(backupDir, base);
  const rel = path.relative(backupDir, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw Object.assign(new Error('Path traversal blocked'), { status: 400 });
  }
  return { backupDir, filename: base, fullPath: resolved };
}

// Allow any authenticated (logged-in) user to manage Backup & Restore.
router.use(authenticate);

// 1. GET /api/v1/system/settings/backup-time
router.get('/settings/backup-time', async (_req, res, next) => {
  try {
    const s = await getBackupSchedule();
    res.json({
      value: s.value,
      enabled: s.enabled,
      timezone: s.timezone,
      driveFolderId: DRIVE_FOLDER_ID,
      driveFolderUrl: DRIVE_FOLDER_URL,
      driveConfigured: isDriveConfigured(),
    });
  } catch (e) { next(e); }
});

// 2. POST /api/v1/system/settings/backup-time
router.post('/settings/backup-time', async (req, res, next) => {
  try {
    const raw = String(req.body?.value ?? req.body?.time ?? '').trim();
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(raw)) {
      return res.status(400).json({ error: 'Invalid time format. Use 24-hour HH:MM (e.g. 02:00 or 14:30).' });
    }
    const updated = await setBackupTime(raw);
    res.json({ ok: true, value: updated.value, enabled: updated.enabled, timezone: updated.timezone });
  } catch (e) { next(e); }
});

// 3. POST /api/v1/system/settings/backup-toggle
router.post('/settings/backup-toggle', async (req, res, next) => {
  try {
    if (typeof req.body?.enabled !== 'boolean') {
      return res.status(400).json({ error: '`enabled` must be a boolean' });
    }
    const updated = await setBackupEnabled(req.body.enabled);
    res.json({ ok: true, value: updated.value, enabled: updated.enabled, timezone: updated.timezone });
  } catch (e) { next(e); }
});

// 4. POST /api/v1/system/backup
router.post('/backup', async (_req, res, next) => {
  try {
    const result = await runBackup();
    if (!result.success) {
      return res.status(500).json(result);
    }
    res.json(result);
  } catch (e) { next(e); }
});

// 5. GET /api/v1/system/backups-list
router.get('/backups-list', async (_req, res, next) => {
  try {
    const dir = getBackupDir();
    const files = fs.readdirSync(dir)
      .filter(f => /\.(sql|sql\.gz)$/i.test(f))
      .map(filename => {
        const stat = fs.statSync(path.join(dir, filename));
        return {
          filename,
          size: stat.size,
          createdAt: stat.birthtime?.toISOString() || stat.mtime.toISOString(),
          mtimeMs: stat.mtimeMs,
        };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .map(({ mtimeMs: _drop, ...rest }) => rest);
    res.json({ backups: files, backupDir: dir });
  } catch (e) { next(e); }
});

// 6. GET /api/v1/system/backups/gdrive/latest
// NOTE: registered BEFORE /backups/download/:filename for clarity
router.get('/backups/gdrive/latest', async (_req, res, next) => {
  try {
    if (!DRIVE_FOLDER_ID) {
      return res.status(400).json({ error: 'GOOGLE_DRIVE_FOLDER_ID / GDRIVE_FOLDER_ID is not configured on the server.' });
    }
    const drive = await getGoogleDriveClient(['https://www.googleapis.com/auth/drive.readonly']);
    if (!drive) {
      return res.status(400).json({
        error: 'Google Drive API credentials not configured (set GOOGLE_CLIENT_ID/SECRET/REFRESH_TOKEN or GOOGLE_SERVICE_ACCOUNT_JSON).',
      });
    }

    const listResp = await drive.files.list({
      q: `'${DRIVE_FOLDER_ID}' in parents and trashed = false and (name contains '.sql.gz' or name contains '.sql')`,
      orderBy: 'createdTime desc',
      pageSize: 20,
      fields: 'files(id, name, size, createdTime)',
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });

    const files = (listResp.data.files || []).filter(f => Number(f.size || 0) > 0);
    if (files.length === 0) {
      return res.status(404).json({ error: 'No non-empty backup files found in Google Drive folder.' });
    }

    const latest = files[0];
    res.setHeader('Content-Type', latest.name.endsWith('.gz') ? 'application/gzip' : 'application/sql');
    res.setHeader('Content-Disposition', `attachment; filename="${latest.name.replace(/"/g, '')}"`);

    const streamResp = await drive.files.get(
      { fileId: latest.id, alt: 'media', supportsAllDrives: true },
      { responseType: 'stream' }
    );
    streamResp.data.on('error', err => next(err));
    streamResp.data.pipe(res);
  } catch (e) { next(e); }
});

// 7. GET /api/v1/system/backups/download/:filename
router.get('/backups/download/:filename', (req, res, next) => {
  try {
    const { fullPath, filename } = resolveBackupPath(req.params.filename);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'Backup file not found' });
    }
    res.download(fullPath, filename);
  } catch (e) { next(e); }
});

// 8. DELETE /api/v1/system/backups/:filename
router.delete('/backups/:filename', (req, res, next) => {
  try {
    const { fullPath, filename } = resolveBackupPath(req.params.filename);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'Backup file not found' });
    }
    fs.unlinkSync(fullPath);
    res.json({ ok: true, deleted: filename });
  } catch (e) { next(e); }
});

// 9b. POST /api/v1/system/backups/upload-drive — upload specified (or latest) local backup to Google Drive
router.post('/backups/upload-drive', async (req, res, next) => {
  try {
    let targetFile = String(req.body?.filename || '').trim();
    if (!targetFile) {
      const dir = getBackupDir();
      const files = fs.readdirSync(dir)
        .filter(f => /\.(sql|sql\.gz)$/i.test(f))
        .map(filename => ({ filename, mtimeMs: fs.statSync(path.join(dir, filename)).mtimeMs }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (files.length === 0) {
        return res.status(400).json({ ok: false, error: 'No local backup files found. Click "Create Backup Now" first.' });
      }
      targetFile = files[0].filename;
    }
    const { fullPath, filename } = resolveBackupPath(targetFile);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ ok: false, error: 'Backup file not found' });
    }
    const result = await uploadToDrive(fullPath, filename);
    if (!result.synced) {
      const status = result.skipped ? 400 : 500;
      return res.status(status).json({ ok: false, filename, ...result, error: result.error || result.reason || 'Google Drive upload failed' });
    }
    res.json({ ok: true, filename, ...result });
  } catch (e) { next(e); }
});

// 9. POST /api/v1/system/restore
router.post('/restore', async (req, res, next) => {
  try {
    const { fullPath, filename } = resolveBackupPath(req.body?.filename);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'Backup file not found' });
    }
    const result = await runRestore(fullPath);
    if (!result.success) {
      return res.status(500).json(result);
    }
    res.json({ ...result, filename });
  } catch (e) { next(e); }
});

export default router;
