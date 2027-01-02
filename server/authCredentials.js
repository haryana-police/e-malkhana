// server/authCredentials.js — Per-officer hashed passwords stored in e-Malkhana's
// own PostgreSQL database (HRMS stays strictly read-only).
// Supports:
//   - Forgot Password (OTP via HRMS-registered mobile -> set hashed password)
//   - Change Password (logged-in officer -> verify current -> set new hash)
//   - Session revocation stamp (`session_valid_after`) bumped on every change/reset.

import crypto from 'node:crypto';
import { pool } from './db.js';

let _schemaReady = null;
export async function ensureCredentialsSchema() {
  if (_schemaReady) return _schemaReady;
  _schemaReady = pool.query(`
    CREATE TABLE IF NOT EXISTS officer_credentials (
      login_id            TEXT PRIMARY KEY,
      password_hash       TEXT NOT NULL,
      session_valid_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `).catch((err) => {
    _schemaReady = null;
    throw err;
  });
  return _schemaReady;
}

const normId = (id) => String(id || '').trim().toUpperCase();

export function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plain), salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPasswordHash(plain, stored) {
  const s = String(stored || '');
  const parts = s.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  if (!salt || !hex) return false;
  try {
    const derived = crypto.scryptSync(String(plain), salt, 32);
    const expected = Buffer.from(hex, 'hex');
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export async function getCredential(loginId) {
  await ensureCredentialsSchema();
  const id = normId(loginId);
  if (!id) return null;
  const { rows } = await pool.query(
    `SELECT login_id, password_hash, session_valid_after, updated_at
       FROM officer_credentials
      WHERE login_id = $1
      LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

export async function hasCustomPassword(loginId) {
  const cred = await getCredential(loginId);
  return Boolean(cred?.password_hash);
}

export async function verifyCustomPassword(loginId, plain) {
  const cred = await getCredential(loginId);
  if (!cred?.password_hash) return { hasCustom: false, ok: false };
  return { hasCustom: true, ok: verifyPasswordHash(plain, cred.password_hash), cred };
}

export async function setCustomPassword(loginId, plain) {
  await ensureCredentialsSchema();
  const id = normId(loginId);
  if (!id) throw new Error('Invalid login ID');
  const pwHash = hashPassword(plain);
  const { rows } = await pool.query(
    `INSERT INTO officer_credentials (login_id, password_hash, session_valid_after, updated_at)
     VALUES ($1, $2, NOW(), NOW())
     ON CONFLICT (login_id) DO UPDATE
       SET password_hash = EXCLUDED.password_hash,
           session_valid_after = NOW(),
           updated_at = NOW()
     RETURNING login_id, session_valid_after, updated_at`,
    [id, pwHash]
  );
  return rows[0] || { login_id: id };
}
