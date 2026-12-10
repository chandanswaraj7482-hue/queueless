// Stateless signed session tokens + role/tenant guards for every protected API route.
//
// Token format: base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload, SESSION_SECRET))
// The frontend sends every session it holds (a browser can be logged in as admin AND
// reception at once) as:  Authorization: Bearer <token1>,<token2>
// A route passes if ANY presented token satisfies its role + clinic requirement.
import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { sessionSecret } from './config';

export type StaffRole = 'ADMIN' | 'RECEPTION' | 'DOCTOR';
export type Role = StaffRole | 'FOUNDER' | 'PATIENT';

export interface Principal {
  role: Role;
  clinicId?: string;
  doctorId?: string;
  /** Patient sessions: normalized last-10-digit mobile number. */
  mobile?: string;
  iat: number;
  exp: number;
}

const DEFAULT_TTL_SECONDS: Record<Role, number> = {
  ADMIN: 12 * 3600,
  RECEPTION: 24 * 3600,
  DOCTOR: 24 * 3600,
  FOUNDER: 8 * 3600,
  PATIENT: 30 * 24 * 3600,
};

const b64url = (buf: Buffer) => buf.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const fromB64url = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export function signSession(p: Omit<Principal, 'iat' | 'exp'>, ttlSeconds?: number): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: Principal = { ...p, iat: now, exp: now + (ttlSeconds || DEFAULT_TTL_SECONDS[p.role]) };
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = b64url(crypto.createHmac('sha256', sessionSecret()).update(body).digest());
  return `${body}.${sig}`;
}

export function verifySession(token: string): Principal | null {
  if (!token || typeof token !== 'string' || token.length > 2048) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  // Compare the canonical base64url strings (decoding is lenient about trailing bits).
  const expected = Buffer.from(b64url(crypto.createHmac('sha256', sessionSecret()).update(body).digest()), 'utf8');
  const given = Buffer.from(sig, 'utf8');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(fromB64url(body).toString('utf8')) as Principal;
    if (!p || typeof p.exp !== 'number' || p.exp < Math.floor(Date.now() / 1000)) return null;
    return p;
  } catch {
    return null;
  }
}

export function parseTokens(raw: string | undefined | null): Principal[] {
  if (!raw) return [];
  const cleaned = String(raw).replace(/^Bearer\s+/i, '');
  return cleaned
    .split(/[,\s]+/)
    .filter(Boolean)
    .slice(0, 8)
    .map(verifySession)
    .filter((p): p is Principal => !!p);
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      principals?: Principal[];
    }
  }
}

/** Global middleware: decode any presented session tokens (never rejects on its own). */
export function attachPrincipals(req: Request, _res: Response, next: NextFunction) {
  req.principals = parseTokens(req.headers.authorization);
  next();
}

export const isFounder = (req: Request) => (req.principals || []).some((p) => p.role === 'FOUNDER');

/** Returns the first principal allowed to act on `clinicId` with one of `roles` (founder always allowed). */
export function findStaff(req: Request, clinicId: string | null | undefined, roles: StaffRole[]): Principal | null {
  const list = req.principals || [];
  const founder = list.find((p) => p.role === 'FOUNDER');
  if (founder) return founder;
  return (
    list.find((p) => roles.includes(p.role as StaffRole) && (!clinicId || p.clinicId === clinicId)) || null
  );
}

export function denyAuth(res: Response, status = 401) {
  return res.status(status).json({
    success: false,
    error: status === 401 ? 'Login required. Please sign in again.' : 'You do not have access to this hospital.',
    code: status === 401 ? 'AUTH_REQUIRED' : 'FORBIDDEN',
  });
}

/**
 * Express guard: requires a staff session for the clinic in `req.params[param]`
 * (or any clinic if param is omitted). Founder sessions pass everything.
 */
export function requireStaff(roles: StaffRole[], param?: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const list = req.principals || [];
    if (list.length === 0) return denyAuth(res, 401);
    const clinicId = param ? req.params[param] : undefined;
    if (findStaff(req, clinicId, roles)) return next();
    return denyAuth(res, 403);
  };
}

export function requireFounder(req: Request, res: Response, next: NextFunction) {
  if (isFounder(req)) return next();
  return denyAuth(res, (req.principals || []).length ? 403 : 401);
}

export const ALL_STAFF: StaffRole[] = ['ADMIN', 'RECEPTION', 'DOCTOR'];

export function normalizeMobile(m: string | null | undefined): string {
  return String(m || '').replace(/\D/g, '').slice(-10);
}

export function findPatient(req: Request, mobile: string | null | undefined): Principal | null {
  const want = normalizeMobile(mobile);
  if (!want) return null;
  return (req.principals || []).find((p) => p.role === 'PATIENT' && p.mobile === want) || null;
}

// ---------------------------------------------------------------------------
// Response sanitizers — never send credentials or gateway secrets to a browser.
// ---------------------------------------------------------------------------
const SECRET_SETTING_KEY = /(secret|password|passwd|apikey|api_key|privatekey|private_key|token|webhook)/i;
const SAFE_SETTING_KEYS = new Set(['razorpayKeyId', 'cashfreeAppId']); // public identifiers

export function sanitizeSettings(settings: any): any {
  if (!settings) return settings;
  let obj: any = settings;
  const wasString = typeof settings === 'string';
  if (wasString) {
    try {
      obj = JSON.parse(settings);
    } catch {
      return settings;
    }
  }
  if (!obj || typeof obj !== 'object') return settings;
  const out: any = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_SETTING_KEY.test(k) && !SAFE_SETTING_KEYS.has(k)) {
      out[k] = v ? '__configured__' : '';
      continue;
    }
    out[k] = v;
  }
  return wasString ? JSON.stringify(out) : out;
}

export function sanitizeDoctor<T extends Record<string, any>>(d: T): Omit<T, 'pin' | 'password'> {
  if (!d || typeof d !== 'object') return d;
  const { pin, password, ...rest } = d as any;
  return rest;
}

export function sanitizeClinic<T extends Record<string, any>>(c: T): any {
  if (!c || typeof c !== 'object') return c;
  const { adminPassword, receptionPassword, ...rest } = c as any;
  if ('settings' in rest) rest.settings = sanitizeSettings(rest.settings);
  if (Array.isArray(rest.doctors)) rest.doctors = rest.doctors.map(sanitizeDoctor);
  return rest;
}

/** Merge settings from an update with existing settings: keeps masked secrets and founder-only plan fields. */
const FOUNDER_ONLY_KEYS = ['plan', 'planStatus', 'monthlyFee', 'commissionPercent', 'features', 'planExpiresAt', 'subscriptionStatus', 'trialEndsAt'];
export function mergeClinicSettings(existingRaw: string | null | undefined, incoming: any, allowPlanFields: boolean): string {
  let existing: any = {};
  try {
    existing = existingRaw ? JSON.parse(existingRaw) : {};
  } catch {}
  let next: any = incoming;
  if (typeof incoming === 'string') {
    try {
      next = JSON.parse(incoming);
    } catch {
      next = {};
    }
  }
  if (!next || typeof next !== 'object') next = {};
  const merged: any = { ...existing, ...next };
  for (const [k, v] of Object.entries(next)) {
    if (v === '__configured__') merged[k] = existing[k]; // masked secret echoed back unchanged
  }
  if (!allowPlanFields) {
    for (const k of FOUNDER_ONLY_KEYS) {
      if (k in existing) merged[k] = existing[k];
      else delete merged[k];
    }
  }
  return JSON.stringify(merged);
}

// ---------------------------------------------------------------------------
// Password hashing (scrypt) for patient vault passwords. Legacy plaintext values still verify
// and callers upgrade them to a hash on the next successful login.
// ---------------------------------------------------------------------------
export function hashSecret(plain: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(plain), salt, 32);
  return ['scrypt', salt.toString('base64'), hash.toString('base64')].join('$');
}

export function isHashedSecret(stored: string | null | undefined): boolean {
  return typeof stored === 'string' && stored.startsWith('scrypt$');
}

export function verifySecret(plain: string, stored: string | null | undefined): boolean {
  if (!stored || plain === undefined || plain === null) return false;
  if (isHashedSecret(stored)) {
    const [, saltB64, hashB64] = stored.split('$');
    try {
      const expected = Buffer.from(hashB64, 'base64');
      const actual = crypto.scryptSync(String(plain), Buffer.from(saltB64, 'base64'), expected.length);
      return crypto.timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }
  const a = Buffer.from(String(plain));
  const b = Buffer.from(String(stored));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Last line of defence: strip credentials from EVERY JSON response unless a route opts in
// (res.locals.allowCredentialFields = true, used only by the admin security panel).
// ---------------------------------------------------------------------------
const CREDENTIAL_KEYS = new Set(['adminPassword', 'receptionPassword', 'password', 'pin', 'vaultPin', 'vaultPassword']);

function stripDeep(value: any, depth = 0): any {
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map((v) => stripDeep(v, depth + 1));
  const out: any = {};
  for (const [k, v] of Object.entries(value)) {
    if (CREDENTIAL_KEYS.has(k)) continue;
    if (k === 'emergencyContact' && typeof v === 'string' && /^(PWD|PIN):/.test(v)) {
      out[k] = null;
      continue;
    }
    if (k === 'settings') {
      out[k] = sanitizeSettings(v);
      continue;
    }
    out[k] = stripDeep(v, depth + 1);
  }
  return out;
}

export function credentialResponseFilter(_req: Request, res: Response, next: NextFunction) {
  const originalJson = res.json.bind(res);
  res.json = (body: any) => {
    if (res.locals.allowCredentialFields) return originalJson(body);
    try {
      return originalJson(stripDeep(body));
    } catch {
      return originalJson(body);
    }
  };
  next();
}
