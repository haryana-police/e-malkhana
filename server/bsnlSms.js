// server/bsnlSms.js — BSNL (MSDG / crid.cerfgs.com) OTP SMS helper for e-Malkhana.
// Same design as HRMS server/services/bsnlSms.js:
//   - Falls back to dry-run automatically when BSNL_* credentials are missing,
//     so the entire Mobile/UPC OTP flow is testable locally without waiting for DLT.
//   - OTP itself is generated with crypto.randomInt and hashed with HMAC-SHA256.

import crypto from 'node:crypto';

const DEFAULT_ENDPOINT = 'https://crid.cerfgs.com/index.php/sendmsg';
const DEFAULT_TEMPLATE_LOGIN =
  'Your OTP for registration on {#alp#} is {#alp#}. Valid for 03 minutes. Cyber & IT Wing, Haryana Police, Govt. Of Haryana.';

export function smsConfig() {
  return {
    endpoint: process.env.BSNL_SMS_URL || DEFAULT_ENDPOINT,
    username: String(process.env.BSNL_USERNAME || '').trim(),
    key: String(process.env.BSNL_KEY || '').trim(),
    senderId: String(process.env.BSNL_SENDER_ID || '').trim(),
    entityId: String(process.env.BSNL_ENTITY_ID || '').trim(),
    templateId: String(process.env.BSNL_TEMPLATE_ID || '').trim(),
    templateText: String(process.env.BSNL_TEMPLATE_TEXT || DEFAULT_TEMPLATE_LOGIN),
    platform: String(process.env.BSNL_PLATFORM_NAME || 'e-Malkhana').trim(),
    unicode: String(process.env.BSNL_UNICODE || '').toLowerCase() === 'true',
  };
}

export function isDryRun() {
  if (String(process.env.BSNL_DRY_RUN || '').toLowerCase() === 'true') return true;
  const cfg = smsConfig();
  return !(cfg.username && cfg.key && cfg.senderId && cfg.entityId && cfg.templateId);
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

function formatMessage(template, platform, otp) {
  let out = String(template || DEFAULT_TEMPLATE_LOGIN);
  if (out.includes('{otp}')) return out.replace(/\{otp\}/g, otp).replace(/\{platform\}/g, platform);
  let idx = 0;
  return out.replace(/\{#alp#\}/g, () => {
    idx += 1;
    return idx === 1 ? platform : otp;
  });
}

export async function sendOtpSms(mobile, otp) {
  const norm = normalizeMobile(mobile);
  if (!norm) return { ok: false, dryRun: false, error: 'Invalid mobile number' };
  if (isDryRun()) {
    console.log(`[otp:dry-run] e-Malkhana OTP for ${maskMobile(norm)} => ${otp}`);
    return { ok: true, dryRun: true, gateway: 'dry-run' };
  }
  const cfg = smsConfig();
  const content = formatMessage(cfg.templateText, cfg.platform, otp);
  const body = new URLSearchParams({
    username: cfg.username,
    password: '',
    senderid: cfg.senderId,
    content,
    smsservicetype: cfg.unicode ? 'unicodeotpmsg' : 'otpmsg',
    mobileno: `91${norm}`,
    key: cfg.key,
    templateid: cfg.templateId,
    entityid: cfg.entityId,
  });
  const res = await fetch(cfg.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const text = await res.text().catch(() => '');
  return { ok: res.ok, dryRun: false, status: res.status, gateway: text.slice(0, 200) };
}
