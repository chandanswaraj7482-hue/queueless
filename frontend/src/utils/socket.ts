import { io } from 'socket.io-client';
import { SOCKET_BASE_URL } from '../config/api';
import { getAllAuthTokens } from './auth';

// Cross-tab zero-latency local clinical sync bus
export const clinicalSyncChannel =
  typeof window !== 'undefined' && 'BroadcastChannel' in window
    ? new BroadcastChannel('queueless_clinical_sync')
    : null;

export const broadcastLocalSync = (type: string, data?: any) => {
  try {
    clinicalSyncChannel?.postMessage({ type, data, timestamp: Date.now() });
  } catch (e) {}
};

export const socket = io(SOCKET_BASE_URL, {
  autoConnect: true,
  transports: ['websocket', 'polling'],
  reconnection: true,
  reconnectionAttempts: Infinity, // hospital screens run all day — never give up reconnecting
  reconnectionDelay: 1000,
  reconnectionDelayMax: 10000,
  timeout: 8000,
  // Staff tokens let the server put this screen in the private staff room of its clinic.
  auth: (cb) => cb({ token: getAllAuthTokens().join(',') }),
});

// Remember which clinic rooms this tab joined so we can re-join after every reconnect
// (the server forgets room membership when a socket drops).
const joinedClinics = new Set<string>();
const rawEmit = socket.emit.bind(socket);
(socket as any).emit = (event: string, ...args: any[]) => {
  if (event === 'join_clinic' && typeof args[0] === 'string' && args[0]) joinedClinics.add(args[0]);
  if (event === 'leave_clinic' && typeof args[0] === 'string') joinedClinics.delete(args[0]);
  return rawEmit(event, ...args);
};

socket.on('connect', () => {
  joinedClinics.forEach((id) => rawEmit('join_clinic', id));
});

// Proof that this backend really pushes events (in a split deployment the REST API may run on a
// different server than the socket and never emit). Until we've seen one, keep fast polling.
let lastServerEventAt = 0;
socket.onAny(() => {
  lastServerEventAt = Date.now();
});
const socketProvenLive = () => socket.connected && Date.now() - lastServerEventAt < 5 * 60 * 1000;

/** Call after login/logout so the live connection picks up the new identity. */
export const refreshSocketAuth = () => {
  rawEmit('authenticate', getAllAuthTokens());
  joinedClinics.forEach((id) => rawEmit('join_clinic', id));
};

if (typeof window !== 'undefined') {
  window.addEventListener('queueless-auth-changed', refreshSocketAuth);
}

/**
 * Safety-net polling: every `fastMs` while the socket is down, every `slowMs` while it is live
 * (socket events trigger instant refreshes in between). Returns an id usable with clearInterval.
 */
export const startLivePolling = (fn: () => void, fastMs = 3000, slowMs = 20000): ReturnType<typeof setInterval> => {
  let last = Date.now();
  return setInterval(() => {
    const now = Date.now();
    const due = socketProvenLive() ? now - last >= slowMs : true;
    if (due) {
      last = now;
      fn();
    }
  }, fastMs);
};
