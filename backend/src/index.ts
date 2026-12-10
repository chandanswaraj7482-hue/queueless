import express from 'express';
import http from 'http';
import cors from 'cors';
import dotenv from 'dotenv';
import { initSocket, socketRelayHandler, flushSocketRelays } from './socket';
import { attachPrincipals, credentialResponseFilter } from './auth';
import {
  securityHeadersMiddleware,
  generalApiLimiter,
  authLimiter,
  paymentLimiter,
  wafInspectionMiddleware,
  corsPolicy,
} from './middleware/firewall';
import { clinicRouter } from './routes/clinic';
import { queueRouter } from './routes/queue';
import { reportRouter } from './routes/reports';
import { paymentRouter } from './routes/payment';
import { patientRouter } from './routes/patient';
import { reviewRouter } from './routes/review';
import { aiRouter } from './routes/ai';
import { notificationRouter } from './routes/notification';

dotenv.config();

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);

// Initialize Socket.io
initSocket(server);

// ============================================================================
// MULTI-LAYER CLINICAL CYBERSECURITY & FIREWALL ARCHITECTURE
// Layer 1: Helmet Enterprise HTTP Security Headers (HSTS, CSP, Anti-Clickjacking)
// Layer 2: Strict CORS & Origin Policy
// Layer 3: Payload Size Limitation (5MB Anti-Buffer Overflow)
// Layer 4: Deep Packet Inspection WAF (SQL Injection & XSS Signature Shield)
// Layer 5: Anti-Brute-Force & Anti-DDoS Rate Limiting
// ============================================================================

app.use(securityHeadersMiddleware);
app.use(cors(corsPolicy));
app.use(express.json({
  limit: '5mb',
  verify: (req: any, _res, buf) => {
    req.rawBody = buf.toString('utf8');
  },
}));
// Malformed JSON → clean 400 instead of an HTML stack trace
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ success: false, error: 'Invalid JSON body' });
  if (err?.type === 'entity.too.large') return res.status(413).json({ success: false, error: 'Request body too large' });
  return next(err);
});

// Real-time bridge (Vercel -> Render). Signed with SOCKET_RELAY_SECRET; mounted before the WAF so
// clinical text inside an event can't be mistaken for an attack.
app.post('/internal/socket-relay', socketRelayHandler);

// On Vercel, hold the response until queued socket relays have left (max 1.5 s), because the
// function can be frozen as soon as the response is sent.
if (process.env.VERCEL === '1') {
  app.use((_req, res, next) => {
    const origEnd = res.end.bind(res) as any;
    (res as any).end = (...args: any[]) => {
      flushSocketRelays(1500).finally(() => origEnd(...args));
      return res;
    };
    next();
  });
}

// Decode staff / founder / patient session tokens (Authorization: Bearer ...)
app.use(attachPrincipals);
app.use(credentialResponseFilter);

// Layer 4: Deep WAF Inspection on all incoming HTTP requests
app.use(wafInspectionMiddleware);

// Layer 5: Global API Rate Limiter (300 req / 15 min per IP)
app.use('/api', generalApiLimiter);

// Layer 5b: Anti-Brute Force Protection on Authentication Endpoints (10 attempts / 15 min lockout)
app.use('/api/v1/clinics/login', authLimiter);
app.use('/api/v1/clinics/auth/verify', authLimiter);
app.use('/api/v1/patient/login', authLimiter);
app.use('/api/v1/patient/set-pin', authLimiter);
app.use('/api/v1/patient/set-password', authLimiter);
app.use('/api/v1/patient/google-login', authLimiter);
app.use('/api/v1/clinics/google-login', authLimiter);
app.use('/api/v1/clinics/founder-login', authLimiter);
app.use('/api/v1/clinics/coupons/validate', authLimiter);
app.use('/api/v1/queue/track-verify', authLimiter);
app.use('/api/v1/notifications/send-token-email', paymentLimiter);
app.use('/api/v1/clinics/subscribe', paymentLimiter);
app.use('/api/v1/payments/create-order', paymentLimiter);

// Routes
app.use('/api/v1/clinics', clinicRouter);
app.use('/api/v1/queue', queueRouter);
app.use('/api/v1/reports', reportRouter);
app.use('/api/v1/payments', paymentRouter);
app.use('/api/v1/patient', patientRouter);
app.use('/api/v1/reviews', reviewRouter);
app.use('/api/v1/ai', aiRouter);
app.use('/api/v1/notifications', notificationRouter);

// Root route — service info
app.get('/', (req, res) => {
  res.json({
    service: 'Queueless Clinical OS API',
    version: '1.0.0',
    status: 'live',
    docs: '/health',
    timestamp: new Date().toISOString(),
  });
});

// Health Check with Firewall Telemetry (supports GET & HEAD for Render, Vercel & Uptime monitors)
app.all(['/health', '/healthz'], (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.status(200).json({
    status: 'healthy',
    product: 'Queueless Clinic Queue System',
    timestamp: new Date().toISOString(),
  });
});

// Unknown API routes → JSON 404
app.use('/api', (_req, res) => res.status(404).json({ success: false, error: 'Not found' }));

// Last-resort error handler: never leak stack traces to clients
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[unhandled]', err);
  res.status(500).json({ success: false, error: 'Internal server error' });
});

const PORT = Number(process.env.PORT) || 5001;
if (process.env.VERCEL !== '1') {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Queueless Backend API running on port ${PORT} (0.0.0.0)`);
  });
}

export default app;
export { app };

