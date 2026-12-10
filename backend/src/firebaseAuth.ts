// Verifies Firebase Auth ID tokens (Google sign-in) server-side without extra dependencies.
// Never trust an email sent by the browser — only the email inside a verified ID token.
import crypto from 'crypto';

const CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let certCache: { certs: Record<string, string>; expiresAt: number } | null = null;

function projectId(): string {
  return process.env.FIREBASE_PROJECT_ID || 'queueless-74dbb';
}

async function getCerts(): Promise<Record<string, string>> {
  if (certCache && certCache.expiresAt > Date.now()) return certCache.certs;
  const res = await fetch(CERTS_URL);
  if (!res.ok) throw new Error('Unable to fetch Google signing certificates');
  const certs = (await res.json()) as Record<string, string>;
  const maxAge = Number((res.headers.get('cache-control') || '').match(/max-age=(\d+)/)?.[1] || 3600);
  certCache = { certs, expiresAt: Date.now() + maxAge * 1000 };
  return certs;
}

const b64urlJson = (s: string) => JSON.parse(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));

export interface VerifiedGoogleUser {
  email: string;
  name?: string;
  uid: string;
}

export async function verifyFirebaseIdToken(idToken: unknown): Promise<VerifiedGoogleUser | null> {
  if (typeof idToken !== 'string' || idToken.split('.').length !== 3 || idToken.length > 4096) return null;
  try {
    const [h, p, sig] = idToken.split('.');
    const header = b64urlJson(h);
    const payload = b64urlJson(p);
    if (header.alg !== 'RS256' || !header.kid) return null;
    const certs = await getCerts();
    const cert = certs[header.kid];
    if (!cert) return null;
    const ok = crypto
      .createVerify('RSA-SHA256')
      .update(`${h}.${p}`)
      .verify(cert, Buffer.from(sig.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
    if (!ok) return null;
    const now = Math.floor(Date.now() / 1000);
    const pid = projectId();
    if (payload.aud !== pid || payload.iss !== `https://securetoken.google.com/${pid}`) return null;
    if (typeof payload.exp !== 'number' || payload.exp < now - 60) return null;
    if (typeof payload.iat !== 'number' || payload.iat > now + 300) return null;
    if (!payload.sub || !payload.email || payload.email_verified === false) return null;
    return { email: String(payload.email).toLowerCase(), name: payload.name, uid: payload.sub };
  } catch (e) {
    console.warn('[auth] Firebase ID token verification failed:', (e as Error).message);
    return null;
  }
}
