import { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

// ============================================================================
// LAYER 1: ENTERPRISE HTTP SECURITY ARMOR (HELMET)
// ============================================================================
export const securityHeadersMiddleware = helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://sdk.cashfree.com', 'https://checkout.razorpay.com'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:', 'https:', 'blob:'],
      connectSrc: ["'self'", 'https:', 'wss:', 'ws:'],
      frameSrc: ["'self'", 'https://sdk.cashfree.com', 'https://api.cashfree.com', 'https://checkout.razorpay.com'],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: [],
    },
  },
  crossOriginEmbedderPolicy: false, // Allows cross-origin avatars and PDF renders
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  dnsPrefetchControl: { allow: false },
  frameguard: { action: 'sameorigin' },
  hidePoweredBy: true,
  hsts: {
    maxAge: 31536000, // 1 Year HSTS
    includeSubDomains: true,
    preload: true,
  },
  ieNoOpen: true,
  noSniff: true,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  xssFilter: true,
});

// ============================================================================
// LAYER 2: ANTI-DDOS & BRUTE-FORCE RATE LIMITERS
// ============================================================================

// General API Rate Limiter. Live screens (reception, doctor, TV, patient phones) refresh every
// few seconds and a whole hospital often shares one public IP, so this must be generous:
// 1500 requests / 5 minutes per IP (~5 req/s) still stops scraping and floods.
export const generalApiLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 1500,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Firewall: Rate limit exceeded. Too many requests from this IP. Please try again after 15 minutes.',
    code: 'RATE_LIMIT_EXCEEDED',
  },
});

// Strict Auth Rate Limiter (Prevents password guessing & credential stuffing)
// 10 FAILED attempts per 15 minutes per IP. Successful logins are not counted, so a
// whole hospital shift logging in from one shared Wi-Fi IP is never locked out.
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: '🛡️ Security Shield: Too many failed login attempts. This IP address has been temporarily locked out for 15 minutes to prevent brute-force attacks.',
    code: 'AUTH_LOCKOUT',
  },
});

// Payment & Checkout Rate Limiter (Prevents card testing & payment order flooding)
export const paymentLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Payment Firewall: Too many order creation requests. Please try again in 10 minutes.',
    code: 'PAYMENT_LIMIT_EXCEEDED',
  },
});

// ============================================================================
// LAYER 3: DEEP PACKET INSPECTION (SQL INJECTION & XSS SHIELD)
// ============================================================================

// Dangerous script / SQL signatures. Defence in depth only: all DB access goes through Prisma's
// parameterized queries and React escapes output. Patterns are deliberately narrow so normal clinical
// text ("BP=120/80; review in 2 days", "select a doctor from the list") is never blocked.
// NOTE: no /g flag — RegExp.test() with /g keeps lastIndex state and gives alternating results.
const MALICIOUS_PATTERNS = [
  /\bunion(\s+all)?\s+select\b/i,
  /;\s*(drop|alter|truncate)\s+table\b/i,
  /<\s*script\b/i,
  /<\s*\/\s*script\s*>/i,
  /javascript\s*:/i,
  /<[^>]+\s(on[a-z]+)\s*=/i, // inline event handlers inside a tag, e.g. <img onerror=...>
  /<\s*(iframe|object|embed)\b/i,
];
const TRAVERSAL_PATTERN = /\.\.(\/|\\|%2f|%5c)/i;

function containsMaliciousPayload(value: any): boolean {
  if (value === null || value === undefined) return false;

  if (typeof value === 'string') {
    for (const pattern of MALICIOUS_PATTERNS) {
      if (pattern.test(value)) {
        return true;
      }
    }
    return false;
  }

  if (typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (containsMaliciousPayload(key) || containsMaliciousPayload(value[key])) {
        return true;
      }
    }
  }

  return false;
}

// Signed provider webhooks are verified cryptographically and must not be altered/blocked by the WAF.
const WAF_EXEMPT = [/^\/api\/v1\/payments\/(dodo|cashfree|razorpay)\/webhook/];

export const wafInspectionMiddleware = (req: Request, res: Response, next: NextFunction) => {
  if (WAF_EXEMPT.some((re) => re.test(req.path))) return next();
  // Inspect URL, Query Parameters, and Body
  const isMaliciousQuery = containsMaliciousPayload(req.query);
  const isMaliciousParams = containsMaliciousPayload(req.params);
  const isMaliciousBody = containsMaliciousPayload(req.body);
  const isTraversal = TRAVERSAL_PATTERN.test(req.originalUrl);

  if (isMaliciousQuery || isMaliciousParams || isMaliciousBody || isTraversal) {
    const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1';
    console.warn(`🚨 [WAF FIREWALL BLOCKED] Malicious SQLi/XSS signature detected from IP: ${clientIp} on route: ${req.originalUrl}`);

    return res.status(403).json({
      success: false,
      error: '🛡️ Queueless WAF Security Firewall: Malicious injection signature detected and blocked. Incident logged.',
      code: 'WAF_INJECTION_BLOCKED',
    });
  }

  next();
};

// ============================================================================
// LAYER 4: STRICT CORS & ORIGIN VALIDATION
// ============================================================================
const ALLOWED_ORIGINS = [
  'https://queueless-os.vercel.app',
  'https://queueless-96kw.onrender.com',
  'https://queueless-96kv.onrender.com',
  'https://queueless-backend.onrender.com',
  'https://queueless-api-rho.vercel.app',
];
// Vercel preview deployments of this project only (not every *.vercel.app site on the internet).
const VERCEL_PREVIEW = /^https:\/\/queueless[a-z0-9-]*\.vercel\.app$/i;
const LOCALHOST = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

export function isAllowedOrigin(origin: string): boolean {
  const extra = String(process.env.CORS_ORIGIN || '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean);
  if (ALLOWED_ORIGINS.includes(origin) || extra.includes(origin)) return true;
  if (VERCEL_PREVIEW.test(origin)) return true;
  if (process.env.NODE_ENV !== 'production' && LOCALHOST.test(origin)) return true;
  return false;
}

export const corsPolicy = {
  origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
    // Allow non-browser requests (e.g. webhooks, cURL, server-to-server) — they carry no Origin header
    if (!origin) return callback(null, true);
    if (isAllowedOrigin(origin)) return callback(null, true);
    console.warn(`[CORS] Blocked origin: ${origin}`);
    return callback(null, false);
  },
  // Auth uses the Authorization header, not cookies — no need for credentialed CORS.
  credentials: false,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Clinic-Tenant', 'X-Founder-Key'],
};

