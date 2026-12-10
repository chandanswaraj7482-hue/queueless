// Central runtime configuration. Secrets come ONLY from environment variables —
// never hardcode keys or connection strings in source (they end up in git and bundles).
import crypto from 'crypto';
import dotenv from 'dotenv';
dotenv.config();

export const IS_PROD = process.env.NODE_ENV === 'production';

export function getDatabaseUrl(): string {
  const url = process.env.DATABASE_URL_POOLED || process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL (or DATABASE_URL_POOLED) is not set. Refusing to start without an explicit database.');
  }
  return url;
}

/** Dodo Payments mode: "live_mode" or "test_mode". Defaults to test_mode outside production. */
export function dodoMode(): 'live_mode' | 'test_mode' {
  const raw = String(process.env.DODO_ENVIRONMENT || process.env.DODO_PAYMENTS_ENVIRONMENT || '').toLowerCase();
  if (raw === 'live_mode' || raw === 'live' || raw === 'production') return 'live_mode';
  if (raw === 'test_mode' || raw === 'test' || raw === 'sandbox') return 'test_mode';
  return IS_PROD ? 'live_mode' : 'test_mode';
}

export function dodoBaseUrl(): string {
  return dodoMode() === 'live_mode' ? 'https://live.dodopayments.com' : 'https://test.dodopayments.com';
}

export function dodoApiKey(): string {
  return process.env.DODO_API_KEY || process.env.DODO_PAYMENTS_API_KEY || '';
}

/** Public URL of the frontend, used for payment return URLs and email links. */
export function frontendUrl(): string {
  return (process.env.CLIENT_URL || process.env.FRONTEND_URL || 'https://queueless-os.vercel.app').replace(/\/$/, '');
}

/**
 * Secret used to sign staff/patient session tokens. Set SESSION_SECRET in every environment
 * (Render + Vercel must share the same value). If missing, a stable value is derived from the
 * database URL so existing deployments keep working, but a dedicated secret is strongly preferred.
 */
let cachedSessionSecret: Buffer | null = null;
export function sessionSecret(): Buffer {
  if (cachedSessionSecret) return cachedSessionSecret;
  const explicit = process.env.SESSION_SECRET;
  if (explicit && explicit.length >= 32) {
    cachedSessionSecret = Buffer.from(explicit, 'utf8');
  } else {
    if (IS_PROD) {
      console.warn('[security] SESSION_SECRET is not set (or < 32 chars). Deriving one from DATABASE_URL — set SESSION_SECRET explicitly.');
    }
    // Use the direct DATABASE_URL (both Vercel and Render have it); the pooled URL differs per host
    // and would make tokens signed on one platform fail on the other.
    cachedSessionSecret = crypto
      .createHash('sha256')
      .update('queueless-session-v1:' + (process.env.DATABASE_URL || getDatabaseUrl()))
      .digest();
  }
  return cachedSessionSecret;
}
