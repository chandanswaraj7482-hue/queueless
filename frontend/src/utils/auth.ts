// Role-based session management for Queueless Clinic OS.
// Every session holds a server-signed token; the backend rejects API calls without one.

export type StaffRole = 'ADMIN' | 'RECEPTION' | 'DOCTOR';

export interface AuthSession {
  role: StaffRole;
  clinicId?: string;
  doctorId?: string;
  doctorName?: string;
  name?: string;
  /** Server-signed session token (sent as Authorization: Bearer ...). */
  token?: string;
  authenticatedAt: number;
}

const SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FOUNDER_TOKEN_KEY = 'queueless_founder_token';
const PATIENT_TOKEN_KEY = 'queueless_patient_token';

const notifyAuthChanged = () => {
  try {
    window.dispatchEvent(new Event('queueless-auth-changed'));
  } catch (e) {}
};

const storageFor = (role: StaffRole) => (role === 'ADMIN' ? sessionStorage : localStorage);
const keyFor = (role: StaffRole) => `queueless_session_${role.toLowerCase()}`;

/** Reads the expiry from a signed token without verifying it (the server verifies). */
const tokenExpired = (token?: string): boolean => {
  if (!token) return true;
  try {
    const body = token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(body));
    return typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now();
  } catch {
    return true;
  }
};

export const getAuthSession = (role: StaffRole): AuthSession | null => {
  try {
    const raw = storageFor(role).getItem(keyFor(role));
    if (!raw) return null;
    const session: AuthSession = JSON.parse(raw);
    if (Date.now() - session.authenticatedAt > SESSION_MAX_AGE_MS || tokenExpired(session.token)) {
      clearAuthSession(role);
      return null;
    }
    return session;
  } catch (e) {
    return null;
  }
};

export const setAuthSession = (role: StaffRole, data: Partial<AuthSession>) => {
  if (!data.token) return; // never create an unauthenticated session
  const session: AuthSession = {
    role,
    clinicId: data.clinicId,
    doctorId: data.doctorId,
    doctorName: data.doctorName,
    name: data.name,
    token: data.token,
    authenticatedAt: Date.now(),
  };
  try {
    if (role === 'ADMIN') {
      sessionStorage.setItem(keyFor(role), JSON.stringify(session));
      localStorage.removeItem(keyFor(role)); // Clear any legacy persistent storage
    } else {
      localStorage.setItem(keyFor(role), JSON.stringify(session));
    }
  } catch (e) {}
  notifyAuthChanged();
};

export const clearAuthSession = (role: StaffRole) => {
  try {
    sessionStorage.removeItem(keyFor(role));
    localStorage.removeItem(keyFor(role));
  } catch (e) {}
};

// ---- Founder (platform owner) session ----
export const setFounderToken = (token: string) => {
  try {
    sessionStorage.setItem(FOUNDER_TOKEN_KEY, token);
  } catch (e) {}
  notifyAuthChanged();
};
export const getFounderToken = (): string | null => {
  try {
    const t = sessionStorage.getItem(FOUNDER_TOKEN_KEY);
    if (t && !tokenExpired(t)) return t;
    if (t) sessionStorage.removeItem(FOUNDER_TOKEN_KEY);
  } catch (e) {}
  return null;
};
export const clearFounderToken = () => {
  try {
    sessionStorage.removeItem(FOUNDER_TOKEN_KEY);
  } catch (e) {}
};

// ---- Patient portal session ----
export const setPatientToken = (token: string) => {
  try {
    localStorage.setItem(PATIENT_TOKEN_KEY, token);
  } catch (e) {}
};
export const getPatientToken = (): string | null => {
  try {
    const t = localStorage.getItem(PATIENT_TOKEN_KEY);
    if (t && !tokenExpired(t)) return t;
    if (t) localStorage.removeItem(PATIENT_TOKEN_KEY);
  } catch (e) {}
  return null;
};
export const clearPatientToken = () => {
  try {
    localStorage.removeItem(PATIENT_TOKEN_KEY);
  } catch (e) {}
};

/** All valid tokens this browser holds — attached to every API request. */
export const getAllAuthTokens = (): string[] => {
  const tokens: string[] = [];
  (['ADMIN', 'RECEPTION', 'DOCTOR'] as StaffRole[]).forEach((r) => {
    const s = getAuthSession(r);
    if (s?.token) tokens.push(s.token);
  });
  const f = getFounderToken();
  if (f) tokens.push(f);
  const p = getPatientToken();
  if (p) tokens.push(p);
  return tokens;
};
