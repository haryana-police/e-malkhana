// server/otp.js — Single-use HMAC-hashed OTP challenges for e-Malkhana login.
// Same security model as HRMS server/services/otp.js:
//   - OTP code is NEVER stored in plaintext (only HMAC-SHA256 of challengeId:code).
//   - 5-minute TTL (env OTP_TTL_MINUTES), max 5 wrong guesses (env OTP_MAX_ATTEMPTS).
//   - Single-use (consumed_at). Sending a fresh code cancels older unused codes.

import crypto from 'node:crypto';
import { pool } from './db.js';
import {
  sendOtpSms, generateOtp, hashOtp, matchesOtp,
  normalizeMobile, maskMobile, isDryRun,
} from './bsnlSms.js';

const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};

export const OTP_TTL_MINUTES = num(process.env.OTP_TTL_MINUTES, 5);
export const OTP_MAX_ATTEMPTS = num(process.env.OTP_MAX_ATTEMPTS, 5);

export function isOtpLoginEnabled() {
  return String(process.env.OTP_PERSON_LOGIN || 'on').toLowerCase() !== 'off';
}

let _schemaReady = null;
export async function ensureOtpSchema() {
  if (_schemaReady) return _schemaReady;
  _schemaReady = pool.query(`
    CREATE TABLE IF NOT EXISTS otp_challenges (
      id           TEXT PRIMARY KEY,
      login_id     TEXT NOT NULL,
      mobile       TEXT NOT NULL,
      code_hash    TEXT NOT NULL,
      user_json    JSONB NOT NULL,
      attempts     INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      expires_at   TIMESTAMPTZ NOT NULL,
      consumed_at  TIMESTAMPTZ,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ip           TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_otp_challenges_login ON otp_challenges (login_id);
  `).catch((err) => {
    _schemaReady = null;
    throw err;
  });
  return _schemaReady;
}

const makeErr = (status, message, extra = {}) =>
  Object.assign(new Error(message), { status, ...extra });

/**
 * Create a new single-use OTP challenge for an authorised Panipat SHO/MM user
 * and send it via BSNL SMS (or dry-run log in local dev).
 */
export async function startOtpChallenge({ user, mobile, ip = '' }) {
  await ensureOtpSchema();
  const norm = normalizeMobile(mobile);
  if (!norm) {
    throw makeErr(404, 'No valid mobile number is registered for this account in HRMS.');
  }
  const loginId = String(user.id || '').toUpperCase();
  const challengeId = `otp_${crypto.randomBytes(12).toString('hex')}`;
  const code = generateOtp(6);
  const codeHash = hashOtp(challengeId, code);
  const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60_000).toISOString();

  // Invalidate any previous unused challenges for this officer.
  await pool.query(
    `UPDATE otp_challenges
        SET consumed_at = NOW()
      WHERE login_id = $1 AND consumed_at IS NULL`,
    [loginId]
  );

  await pool.query(
    `INSERT INTO otp_challenges (id, login_id, mobile, code_hash, user_json, attempts, max_attempts, expires_at, ip)
     VALUES ($1, $2, $3, $4, $5::jsonb, 0, $6, $7, $8)`,
    [challengeId, loginId, norm, codeHash, JSON.stringify(user), OTP_MAX_ATTEMPTS, expiresAt, String(ip || '').slice(0, 64)]
  );

  const purpose = user?.__purpose === 'reset' ? 'reset' : 'login';
  const sms = await sendOtpSms(norm, code, { purpose });
  if (!sms.ok) {
    throw makeErr(502, 'Could not send OTP SMS via gateway.', { gateway: sms.error || sms.gateway });
  }

  return {
    challengeId,
    maskedMobile: maskMobile(norm),
    ttlMinutes: OTP_TTL_MINUTES,
    dryRun: Boolean(sms.dryRun),
    // Expose OTP in response ONLY during dry-run (when BSNL SMS is not configured).
    ...(sms.dryRun && process.env.NODE_ENV !== 'production' ? { devOtp: code } : {}),
  };
}

/**
 * Verify a submitted 6-digit OTP against a stored challenge.
 * Returns the authorised session user object on success.
 */
export async function verifyOtpChallenge({ challengeId, code }) {
  await ensureOtpSchema();
  const id = String(challengeId || '').trim();
  const digits = String(code || '').replace(/\D/g, '').slice(0, 6);
  if (!id || digits.length !== 6) {
    throw makeErr(400, 'Enter the 6-digit OTP.');
  }

  const { rows } = await pool.query(
    `SELECT * FROM otp_challenges WHERE id = $1 LIMIT 1`,
    [id]
  );
  if (!rows.length) {
    throw makeErr(404, 'OTP session not found. Please request a new OTP.');
  }
  const ch = rows[0];
  if (ch.consumed_at) {
    throw makeErr(410, 'This OTP has already been used or replaced. Please request a new OTP.');
  }
  if (new Date(ch.expires_at).getTime() < Date.now()) {
    await pool.query(`UPDATE otp_challenges SET consumed_at = NOW() WHERE id = $1`, [id]);
    throw makeErr(410, 'OTP expired. Please request a new OTP.');
  }
  if (ch.attempts >= ch.max_attempts) {
    await pool.query(`UPDATE otp_challenges SET consumed_at = NOW() WHERE id = $1`, [id]);
    throw makeErr(429, 'Too many wrong attempts. Please request a new OTP.');
  }

  if (!matchesOtp(id, digits, ch.code_hash)) {
    const nextAttempts = ch.attempts + 1;
    const locked = nextAttempts >= ch.max_attempts;
    await pool.query(
      `UPDATE otp_challenges
          SET attempts = $2, consumed_at = CASE WHEN $3 THEN NOW() ELSE consumed_at END
        WHERE id = $1`,
      [id, nextAttempts, locked]
    );
    throw makeErr(
      locked ? 429 : 401,
      locked
        ? 'Too many wrong attempts. Please request a new OTP.'
        : `Incorrect OTP. ${ch.max_attempts - nextAttempts} attempt(s) remaining.`
    );
  }

  await pool.query(`UPDATE otp_challenges SET consumed_at = NOW() WHERE id = $1`, [id]);
  return {
    user: ch.user_json,
    dryRun: isDryRun(),
  };
}
