import { Server as SocketIOServer, Socket } from 'socket.io';
import { Server as HTTPServer } from 'http';
import crypto from 'crypto';
import { parseTokens, Principal } from './auth';
import { prisma } from './prisma';
import { isAllowedOrigin } from './middleware/firewall';

let io: SocketIOServer | null = null;
// True only on a process whose HTTP server is actually listening (Render / local). On Vercel the
// server never listens, so events are relayed to the socket server instead (see relayToSocketServer).
let socketsLive = false;

// Rooms:
//   clinic_<id>  — public screens (TV display, patient status page). Gets "something changed"
//                  signals with no clinical details; clients refetch via the authenticated REST API.
//   staff_<id>   — signed-in staff of that clinic. Gets full payloads + intercom messages.
const publicRoom = (id: string) => `clinic_${id}`;
const staffRoom = (id: string) => `staff_${id}`;
// Private room of one queue entry (one patient visit), for desk replies to that patient only.
const patientRoom = (entryId: string) => `pt_${entryId}`;

// Keys that must never reach the public room.
const PRIVATE_KEYS = new Set(['prescription', 'insurance', 'smsMessage', 'mobile', 'email', 'diagnosis', 'clinicalNotes', 'vitals']);

function maskName(name: unknown): string | undefined {
  if (typeof name !== 'string' || !name.trim()) return undefined;
  const parts = name.trim().split(/\s+/);
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
}

function publicPayload(payload: any) {
  if (!payload || typeof payload !== 'object') return payload;
  const out: any = {};
  for (const [k, v] of Object.entries(payload)) {
    if (PRIVATE_KEYS.has(k)) continue;
    out[k] = k === 'patientName' ? maskName(v) : v;
  }
  return out;
}

function staffClinics(principals: Principal[]): { all: boolean; ids: Set<string> } {
  const ids = new Set<string>();
  let all = false;
  for (const p of principals) {
    if (p.role === 'FOUNDER') all = true;
    if ((p.role === 'ADMIN' || p.role === 'RECEPTION' || p.role === 'DOCTOR') && p.clinicId) ids.add(p.clinicId);
  }
  return { all, ids };
}

export function initSocket(server: HTTPServer) {
  server.on('listening', () => {
    socketsLive = true;
  });
  io = new SocketIOServer(server, {
    cors: {
      origin: (origin, cb) => cb(null, !origin || isAllowedOrigin(origin)),
      methods: ['GET', 'POST'],
    },
    pingInterval: 20000,
    pingTimeout: 20000,
    maxHttpBufferSize: 64 * 1024,
  });

  io.on('connection', (socket: Socket) => {
    const authRaw = (socket.handshake.auth && (socket.handshake.auth as any).token) || '';
    let principals = parseTokens(Array.isArray(authRaw) ? authRaw.join(',') : String(authRaw));
    let access = staffClinics(principals);

    const canStaff = (clinicId: string) => access.all || access.ids.has(clinicId);

    // Client joins a clinic-specific room to receive updates (safe to call again after reconnect)
    socket.on('join_clinic', (clinicId: unknown) => {
      if (typeof clinicId !== 'string' || !clinicId || clinicId.length > 100) return;
      socket.join(publicRoom(clinicId));
      if (canStaff(clinicId)) socket.join(staffRoom(clinicId));
    });

    socket.on('leave_clinic', (clinicId: unknown) => {
      if (typeof clinicId !== 'string') return;
      socket.leave(publicRoom(clinicId));
      socket.leave(staffRoom(clinicId));
    });

    // Refresh the socket's identity after login without reconnecting.
    socket.on('authenticate', (tokens: unknown) => {
      principals = parseTokens(Array.isArray(tokens) ? tokens.join(',') : String(tokens || ''));
      access = staffClinics(principals);
    });

    // A patient proves which visit they are (their secret publicToken) to receive desk replies.
    const verifyPatient = async (clinicId: unknown, publicToken: unknown) => {
      if (typeof clinicId !== 'string' || typeof publicToken !== 'string' || !publicToken || publicToken.length > 100) return null;
      try {
        return await prisma.queueEntry.findFirst({
          where: { publicToken, clinicId },
          select: { id: true, token: true, patient: { select: { name: true } } },
        });
      } catch {
        return null;
      }
    };

    socket.on('join_patient_channel', async (payload: any) => {
      const entry = await verifyPatient(payload?.clinicId, payload?.publicToken);
      if (entry) socket.join(patientRoom(entry.id));
    });

    // Real-time Clinical Intercom & Live Desk Messages (Doctor ⇄ Reception ⇄ Patient).
    // Staff talk inside their own clinic; a patient can only message the desk about their own visit,
    // and only receives replies addressed to their token. Nothing is broadcast across clinics.
    socket.on('send_intercom_message', async (payload: any) => {
      if (!payload || typeof payload.clinicId !== 'string' || payload.clinicId.length > 100) return;
      const clinicId: string = payload.clinicId;
      const text = String(payload.text || payload.message || '').slice(0, 2000);
      if (!text.trim()) return;
      const str = (v: unknown, max = 120) => (v === undefined || v === null ? undefined : String(v).slice(0, max));
      const base = {
        id: str(payload.id, 80) || `msg_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        clinicId,
        clinicSlug: str(payload.clinicSlug, 100),
        text,
        timestamp: new Date().toISOString(),
      };

      // A patient-screen message always goes through the patient path (identity from the database),
      // even if the same browser also holds a staff login.
      if (payload.fromRole !== 'PATIENT' && canStaff(clinicId)) {
        const fromRole = payload.fromRole === 'DOCTOR' ? 'DOCTOR' : 'RECEPTION';
        const messageObj = {
          ...base,
          fromRole,
          fromName: str(payload.fromName) || 'Staff',
          toTarget: str(payload.toTarget) || 'ALL', // 'ALL' | doctorId | 'RECEPTION' | patient token
          doctorCabin: str(payload.doctorCabin),
          token: str(payload.token, 40),
          patientName: str(payload.patientName),
        };
        io?.to(staffRoom(clinicId)).emit('intercom_message', messageObj);
        // A desk reply addressed to a patient token also reaches that patient's latest visit.
        const target = messageObj.toTarget;
        if (target && target !== 'ALL' && target !== 'RECEPTION' && target.length <= 40) {
          try {
            const entry = await prisma.queueEntry.findFirst({
              where: { clinicId, token: target },
              orderBy: { joinedAt: 'desc' },
              select: { id: true },
            });
            if (entry) io?.to(patientRoom(entry.id)).emit('intercom_message', messageObj);
          } catch {}
        }
        return;
      }

      // Patient message: identity comes from the database, never from the payload.
      const entry = await verifyPatient(clinicId, payload.publicToken);
      if (!entry) return;
      socket.join(patientRoom(entry.id));
      const patientName = entry.patient?.name || 'Patient';
      io?.to(staffRoom(clinicId)).emit('intercom_message', {
        ...base,
        fromRole: 'PATIENT',
        fromName: `${patientName} (${entry.token})`,
        toTarget: 'RECEPTION',
        token: entry.token,
        patientName,
      });
    });
  });

  return io;
}

/**
 * Notify every screen of a clinic. Staff get the full payload; public screens get a sanitized
 * signal. Never broadcasts across clinics.
 */
export function broadcastQueueUpdate(clinicId: string, event: string, data?: any) {
  if (!clinicId) return;
  if (io && socketsLive) {
    emitLocal(clinicId, event, data);
    return;
  }
  relayToSocketServer(clinicId, event, data);
}

function emitLocal(clinicId: string, event: string, data?: any) {
  if (!io) return;
  const payload = typeof data === 'object' && data !== null ? { ...data, clinicId } : { payload: data, clinicId };
  const pub = publicPayload(payload);
  // Staff sockets are in both rooms; .except() makes sure they get the event only once (full payload).
  io.to(staffRoom(clinicId)).emit(event, payload);
  io.to(publicRoom(clinicId)).except(staffRoom(clinicId)).emit(event, pub);
}

// ---------------------------------------------------------------------------
// Production real-time bridge. The REST API runs on Vercel (no long-lived sockets); the socket
// server runs on Render. Vercel POSTs each event to Render's /internal/socket-relay, signed with
// HMAC-SHA256(SOCKET_RELAY_SECRET, "<ts>.<body>"). Render checks the signature, the timestamp
// (±60 s) and replays, then emits to the clinic's rooms exactly like a local event.
// ---------------------------------------------------------------------------
const RELAY_PATH = '/internal/socket-relay';
// An explicit SOCKET_RELAY_SECRET wins. Otherwise both hosts derive the same key from the
// direct DATABASE_URL they already share (it is itself a full-access secret), so the bridge
// works without pasting a second secret into every dashboard.
let cachedRelaySecret: string | null = null;
const relaySecret = (): string => {
  if (cachedRelaySecret !== null) return cachedRelaySecret;
  const explicit = String(process.env.SOCKET_RELAY_SECRET || '');
  const db = String(process.env.DATABASE_URL || '');
  cachedRelaySecret =
    explicit.length >= 32
      ? explicit
      : db
      ? crypto.createHash('sha256').update('queueless-relay-v1:' + db).digest('hex')
      : '';
  return cachedRelaySecret;
};
const relayTarget = () => String(process.env.SOCKET_RELAY_URL || '').replace(/\/+$/, '');
const pendingRelays = new Set<Promise<void>>();
let warnedNoRelay = false;

function signRelay(ts: string, body: string) {
  return crypto.createHmac('sha256', relaySecret()).update(`${ts}.${body}`).digest('hex');
}

function relayToSocketServer(clinicId: string, event: string, data?: any) {
  const target = relayTarget();
  if (!target || relaySecret().length < 32) {
    if (!warnedNoRelay && process.env.VERCEL === '1') {
      warnedNoRelay = true;
      console.warn('[socket] SOCKET_RELAY_URL / SOCKET_RELAY_SECRET not set: live updates will rely on polling.');
    }
    return;
  }
  let body: string;
  try {
    body = JSON.stringify({ clinicId, event, data: data === undefined ? null : data });
  } catch {
    return;
  }
  if (body.length > 64 * 1024) return;
  const ts = Date.now().toString();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  const p = fetch(target + RELAY_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-relay-ts': ts, 'x-relay-sig': signRelay(ts, body) },
    body,
    signal: ctrl.signal,
  })
    .then((r) => {
      if (!r.ok) console.warn('[socket] relay rejected', r.status);
    })
    .catch((e) => console.warn('[socket] relay failed', e?.name || e))
    .finally(() => {
      clearTimeout(timer);
      pendingRelays.delete(p);
    });
  pendingRelays.add(p);
}

/** Wait (bounded) for queued relays, so a serverless function doesn't freeze before they leave. */
export async function flushSocketRelays(maxMs = 1500): Promise<void> {
  if (pendingRelays.size === 0) return;
  await Promise.race([Promise.allSettled([...pendingRelays]), new Promise((r) => setTimeout(r, maxMs))]);
}

const seenRelaySigs = new Map<string, number>();
const EVENT_NAME = /^[a-z][a-z0-9_]{2,48}$/;

/** Express handler for the socket server side of the bridge. */
export function socketRelayHandler(req: any, res: any) {
  const secret = relaySecret();
  if (secret.length < 32 || !io || !socketsLive) return res.status(404).json({ success: false, error: 'Not found' });
  const ts = String(req.header('x-relay-ts') || '');
  const sig = String(req.header('x-relay-sig') || '');
  const raw = typeof req.rawBody === 'string' ? req.rawBody : '';
  const tsNum = Number(ts);
  if (!raw || !/^[0-9a-f]{64}$/.test(sig) || !Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > 60_000) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  const expected = Buffer.from(signRelay(ts, raw), 'hex');
  const given = Buffer.from(sig, 'hex');
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  const now = Date.now();
  if (seenRelaySigs.has(sig)) return res.status(409).json({ success: false, error: 'Replay' });
  seenRelaySigs.set(sig, now);
  if (seenRelaySigs.size > 5000) {
    for (const [k, t] of seenRelaySigs) if (now - t > 120_000) seenRelaySigs.delete(k);
  }
  const { clinicId, event, data } = req.body || {};
  if (typeof clinicId !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(clinicId) || typeof event !== 'string' || !EVENT_NAME.test(event)) {
    return res.status(400).json({ success: false, error: 'Bad event' });
  }
  emitLocal(clinicId, event, data === null ? undefined : data);
  return res.json({ success: true });
}
