import crypto from 'node:crypto';
import nodemailer from 'nodemailer';

export const OTP_TTL_SECONDS = 10 * 60;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_COOLDOWN_SECONDS = 30;
export const SESSION_TTL_SECONDS = 12 * 60 * 60;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(email: unknown): string {
  return String(email ?? '').trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  const clean = normalizeEmail(email);
  return clean.length > 0 && clean.length <= 150 && EMAIL_RE.test(clean);
}

export function validatePasswordStrength(password: unknown): string | null {
  if (typeof password !== 'string' || password.length < 8) {
    return 'Password must be at least 8 characters long.';
  }
  if (password.length > 128) {
    return 'Password must be under 128 characters.';
  }
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    return 'Password must include at least one letter and one number.';
  }
  return null;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    const derived = crypto.scryptSync(password, salt, expected.length, { N: 16384, r: 8, p: 1 });
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function generateOtp(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export function hashOtp(email: string, purpose: string, code: string, saltHex?: string) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const digest = crypto
    .createHash('sha256')
    .update(`${salt}:${normalizeEmail(email)}:${purpose}:${code.trim()}`)
    .digest('hex');
  return { saltHex: salt, codeHash: digest };
}

export function verifyOtpHash(
  email: string,
  purpose: string,
  code: string,
  saltHex: string,
  expectedHex: string
): boolean {
  const { codeHash } = hashOtp(email, purpose, code, saltHex);
  const a = Buffer.from(codeHash, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function generateSessionToken() {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  return { rawToken, tokenHash: hashToken(rawToken) };
}

export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function getSmtpIssue(): string | null {
  const host = process.env.SMTP_HOST?.trim() || '';
  const user = process.env.SMTP_USER?.trim() || '';
  const pass = process.env.SMTP_PASS?.trim() || '';
  if (!host) {
    return 'SMTP_HOST is missing. Set SMTP_HOST=smtp.gmail.com.';
  }
  if (host.includes('@') || /\s/.test(host)) {
    return 'SMTP_HOST looks like an email address instead of a mail server. Set SMTP_HOST=smtp.gmail.com and put your email in SMTP_USER.';
  }
  if (!user) {
    return 'SMTP_USER is missing. Set SMTP_USER=bravechitti@gmail.com.';
  }
  if (!pass) {
    return 'SMTP_PASS is missing. Add a 16-character Gmail App Password.';
  }
  return null;
}

export function isSmtpConfigured(): boolean {
  return getSmtpIssue() === null;
}

export async function sendOtpEmail(
  toEmail: string,
  code: string,
  purpose: 'verify' | 'reset' | 'admin_login',
  recipientName = ''
): Promise<{ ok: boolean; error?: string }> {
  if (!isSmtpConfigured()) {
    return { ok: false, error: 'SMTP email is not configured on this server.' };
  }

  const host = process.env.SMTP_HOST!.trim();
  const port = Number(process.env.SMTP_PORT?.trim() || '587');
  const user = process.env.SMTP_USER!.trim();
  const pass = process.env.SMTP_PASS!.trim();
  const from = process.env.SMTP_FROM?.trim() || user;

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });

  const greeting = recipientName.trim() ? `Hello ${recipientName.trim()},` : 'Hello,';
  const subject =
    purpose === 'reset'
      ? 'UniVenue — Password Reset Verification Code'
      : purpose === 'admin_login'
      ? 'UniVenue — Admin Login OTP Code'
      : 'UniVenue — Verify Your Email Address';
  const actionText =
    purpose === 'reset'
      ? 'reset your UniVenue account password'
      : purpose === 'admin_login'
      ? 'complete your Admin Panel sign-in on UniVenue'
      : 'verify your email address and activate your UniVenue account';

  try {
    await transporter.sendMail({
      from,
      to: toEmail,
      subject,
      text:
        `${greeting}\n\n` +
        `Use the 6-digit verification code below to ${actionText}:\n\n` +
        `    ${code}\n\n` +
        `This code expires in 10 minutes. If you did not request this, you can safely ignore this email.\n\n` +
        `— UniVenue Campus Facilities`,
    });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to send verification email: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function sendBookingNotificationEmails(payload: {
  recipients: string[];
  title: string;
  message: string;
  venueName: string;
  department: string;
  date: string;
  startTime: string;
  endTime: string;
  status: string;
}): Promise<{ ok: boolean; sentCount: number; error?: string }> {
  const unique = Array.from(
    new Set(payload.recipients.map((e) => normalizeEmail(e)).filter((e) => isValidEmail(e)))
  );
  if (unique.length === 0) return { ok: true, sentCount: 0 };
  if (!isSmtpConfigured()) {
    return { ok: false, sentCount: 0, error: 'SMTP email is not configured on this server.' };
  }

  const host = process.env.SMTP_HOST!.trim();
  const port = Number(process.env.SMTP_PORT?.trim() || '587');
  const user = process.env.SMTP_USER!.trim();
  const pass = process.env.SMTP_PASS!.trim();
  const from = process.env.SMTP_FROM?.trim() || user;

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });

  try {
    const timeLine =
      payload.startTime && payload.endTime
        ? `Time: ${payload.startTime} – ${payload.endTime}\n`
        : '';
    await transporter.sendMail({
      from,
      to: from,
      bcc: unique,
      subject: `UniVenue Alert: ${payload.title} — ${payload.venueName} (${payload.date})`,
      text:
        `${payload.title}\n\n` +
        `${payload.message}\n\n` +
        `Room: ${payload.venueName}\n` +
        `Department: ${payload.department}\n` +
        `Date: ${payload.date}\n` +
        timeLine +
        `Status: ${payload.status}\n\n` +
        `Open UniVenue to see the latest schedule.\n` +
        `— UniVenue Campus Desk`,
    });
    return { ok: true, sentCount: unique.length };
  } catch (err) {
    return {
      ok: false,
      sentCount: 0,
      error: `Failed to send notification emails: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
