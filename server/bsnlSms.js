// server/bsnlSms.js — BSNL (MSDG / crid.cerfgs.com) OTP SMS helper for e-Malkhana.
// Same design as HRMS server/services/bsnlSms.js:
//   - Falls back to dry-run automatically when BSNL_* credentials are missing,
//     so the entire Mobile/UPC OTP flow is testable locally without waiting for DLT.
//   - OTP itself is generated with crypto.randomInt and hashed with HMAC-SHA256.

import crypto from 'node:crypto';

const DEFAULT_ENDPOINT = 'https://crid.cerfgs.com/index.php/sendmsg';
// DLT-registered templates (exact match with HRMS server/services/bsnlSms.js).
// `{#alp#}` slots are filled IN ORDER:
//   login: "...on {PLATFORM} is {OTP}..."            -> [platform, otp]
//   reset: "...password reset is {OTP} for {PLATFORM}..." -> [otp, platform]
const DEFAULT_TEMPLATE_LOGIN =
  'Your OTP for login on {#alp#} is {#alp#}. Valid for 03 minutes. Cyber & IT Wing, Haryana Police, Govt. Of Haryana.';
const DEFAULT_TEMPLATE_RESET =
  'OTP for password reset is {#alp#} for {#alp#}. Valid for 03 minutes. Cyber & IT Wing. Haryana Police, Govt. Of Haryana.';

export function smsConfig() {
  return {
    endpoint: process.env.BSNL_SMS_URL || DEFAULT_ENDPOINT,
    username: String(process.env.BSNL_USERNAME || '').trim(),
    key: String(process.env.BSNL_KEY || '').trim(),
    senderId: String(process.env.BSNL_SENDER_ID || '').trim(),
    entityId: String(process.env.BSNL_ENTITY_ID || '').trim(),
    templateId: String(process.env.BSNL_TEMPLATE_ID || '').trim(),
    templateText: String(process.env.BSNL_TEMPLATE_TEXT || DEFAULT_TEMPLATE_LOGIN),
    login: {
      id: String(process.env.BSNL_TPL_LOGIN_ID || process.env.BSNL_TEMPLATE_ID || '').trim(),
      text: String(process.env.BSNL_TPL_LOGIN_TEXT || process.env.BSNL_TEMPLATE_TEXT || DEFAULT_TEMPLATE_LOGIN),
    },
    reset: {
      id: String(process.env.BSNL_TPL_RESET_ID || process.env.BSNL_TEMPLATE_ID || '').trim(),
      text: String(process.env.BSNL_TPL_RESET_TEXT || process.env.BSNL_TEMPLATE_TEXT || DEFAULT_TEMPLATE_RESET),
    },
    platform: String(process.env.BSNL_PLATFORM_NAME || 'e-Malkhana').trim(),
    unicode: String(process.env.BSNL_UNICODE || '').toLowerCase() === 'true',
  };
}

export function isDryRun() {
  if (String(process.env.BSNL_DRY_RUN || '').toLowerCase() === 'true') return true;
  const cfg = smsConfig();
  // Match HRMS: only the 4 core identifiers are required; templateId is optional.
  return !(cfg.username && cfg.key && cfg.senderId && cfg.entityId);
}

export function normalizeMobile(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return '';
}

export function maskMobile(raw) {
  const m = normalizeMobile(raw);
  if (!m) return '******';
  return `${'*'.repeat(Math.max(0, m.length - 4))}${m.slice(-4)}`;
}

export function generateOtp(digits = 6) {
  const min = 10 ** (digits - 1);
  const max = 10 ** digits;
  return String(crypto.randomInt(min, max));
}

function hmacSecret() {
  return process.env.OTP_HMAC_SECRET || process.env.QR_SECRET || 'eMalkhana-OTP-v1-dev-secret!!';
}

export function hashOtp(challengeId, code) {
  return crypto
    .createHmac('sha256', hmacSecret())
    .update(`${String(challengeId)}:${String(code).replace(/\D/g, '')}`)
    .digest('hex');
}

export function matchesOtp(challengeId, code, storedHash) {
  const computed = hashOtp(challengeId, code);
  const a = Buffer.from(computed, 'hex');
  const b = Buffer.from(String(storedHash || ''), 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function formatMessage(template, platform, otp, purpose = 'login') {
  let out = String(template || (purpose === 'reset' ? DEFAULT_TEMPLATE_RESET : DEFAULT_TEMPLATE_LOGIN));
  if (out.includes('{otp}')) return out.replace(/\{otp\}/g, otp).replace(/\{platform\}/g, platform);
  const values = purpose === 'reset' ? [otp, platform] : [platform, otp];
  let idx = 0;
  return out.replace(/\{#alp#\}/g, () => values[idx++] ?? '');
}

export async function sendOtpSms(mobile, otp, { purpose = 'login' } = {}) {
  const norm = normalizeMobile(mobile);
  if (!norm) return { ok: false, dryRun: false, error: 'Invalid mobile number' };
  const mode = purpose === 'reset' ? 'reset' : 'login';
  if (isDryRun()) {
    console.log(`[otp:dry-run] e-Malkhana ${mode.toUpperCase()} OTP for ${maskMobile(norm)} => ${otp}`);
    return { ok: true, dryRun: true, gateway: 'dry-run', purpose: mode };
  }
  const cfg = smsConfig();
  const tpl = cfg[mode];
  const content = formatMessage(tpl.text, cfg.platform, otp, mode);
  const params = {
    username: cfg.username,
    password: '',
    senderid: cfg.senderId,
    content,
    smsservicetype: cfg.unicode ? 'unicodeotpmsg' : 'otpmsg',
    mobileno: `91${norm}`,
    key: cfg.key,
    entityid: cfg.entityId,
  };
  if (tpl.id) params.templateid = tpl.id;
  const body = new URLSearchParams(params);
  const res = await fetch(cfg.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const text = await res.text().catch(() => '');
  return { ok: res.ok, dryRun: false, status: res.status, purpose: mode, gateway: text.slice(0, 200) };
}
