# Deploying Queueless OS

The app runs as three pieces:

| Piece | Host | What it does |
|---|---|---|
| Frontend (`frontend/`) | Vercel | React app (patient, reception, doctor, TV, admin, founder) |
| REST API (`backend/`) | Vercel (`queueless-api-rho.vercel.app`) | All `/api/v1/...` requests |
| Socket server (`backend/`, same code) | Render (`queueless-backend.onrender.com`, see `render.yaml`) | Live updates over socket.io |

Vercel functions can't hold sockets, so the API on Vercel pushes every live event to Render
over a signed HTTP call (`POST /internal/socket-relay`). Render checks the signature and sends
the event to the clinic's screens. If the relay is missing or down, screens still update by
polling every 3 to 20 seconds.

## Environment variables

Set these in the Vercel project of the API **and** in the Render service, unless noted.
Never put real values in `render.yaml` or anywhere in git.

| Variable | Where | Notes |
|---|---|---|
| `DATABASE_URL`, `DATABASE_URL_POOLED` | both | Postgres (Neon). Same database for both. |
| `SESSION_SECRET` | both | **Same value on both**, 32+ random characters. Signs staff and patient sessions. |
| `SOCKET_RELAY_SECRET` | both | **Same value on both**, 32+ random characters. Signs Vercel → Render events. |
| `SOCKET_RELAY_URL` | Vercel API only | `https://queueless-backend.onrender.com` (no trailing slash). |
| `FOUNDER_PASSWORD` | both | 12+ characters. Comma-separate to allow more than one. |
| `CLIENT_URL` / `FRONTEND_URL` / `CORS_ORIGIN` | both | The public frontend URL(s). |
| `DODO_PAYMENTS_API_KEY` (or `DODO_API_KEY`) | both | Dodo key for the mode below. |
| `DODO_ENVIRONMENT` | both | `test_mode` until launch, then `live_mode`. |
| `DODO_WEBHOOK_SECRET` | both | From the Dodo dashboard webhook. Webhook URL: `<API>/api/v1/payments/dodo/webhook`. |
| `DODO_PRODUCT_<PLAN>_<CYCLE>` | both | Optional: Dodo product IDs per plan, e.g. `DODO_PRODUCT_STARTER_MONTHLY`. Needed in test mode. |
| `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY`, `CASHFREE_ENVIRONMENT` | both | Patient fee payments in India. |
| `RAZORPAY_WEBHOOK_SECRET` | both | Only if Razorpay is used. |
| `BREVO_API_KEY` / `RESEND_API_KEY`, `FROM_EMAIL`, `FROM_NAME` | both | Email. |
| `GEMINI_API_KEY(S)` | both | AI assistant. |
| `FIREBASE_PROJECT_ID` | both | Google sign-in. |

Frontend (Vercel project of `frontend/`): `VITE_API_URL` and `VITE_SOCKET_URL` if they differ
from the defaults in `frontend/src/config/api.ts`.

Make a secret with: `openssl rand -hex 32`

## How a new hospital signs up

1. `/signup` (or the pricing modal on the home page) saves the form in the browser and opens
   Dodo's hosted checkout (`/payments/saas/dodo-create-order`). The server logs the checkout.
2. Dodo calls the webhook. The server marks that checkout as paid.
3. Dodo sends the browser back to `/signup?dodo_order_id=...`. The page calls
   `/clinics/subscribe` with that reference. The server only creates the workspace once the
   checkout is confirmed paid (webhook, or a direct lookup at Dodo), and each payment can create
   only one workspace.

## Staff passwords

Admin, reception and doctor passwords/PINs are stored as scrypt hashes. Old plain-text values
still work once and are converted to a hash on that login. Nobody, including the hospital admin,
can read a password back: the admin panel only sets new ones. Logging in with a factory default
(`admin123`, `1234`, ...) returns `mustChangePassword: true`.

## Before going live

- Rotate every key that was ever committed to git (the old `render.yaml` held the production
  database URL and a Resend key; `backend/.env` holds live payment keys). Then set the new
  values only in the Vercel and Render dashboards.
- Change the passwords of any hospital that still uses a factory default.
- Switch `DODO_ENVIRONMENT` to `live_mode` and use live product IDs and a live webhook secret.

## How each piece actually deploys (checked 2026-12-10)

- **Frontend (`queueless-os`)**: builds on every push to `main`, but the public domain
  `queueless-os.vercel.app` is a manual alias. After a deploy, point it at the new build:
  `vercel alias set <new-deployment-url> queueless-os.vercel.app` (run in `frontend/`).
- **API (`queueless-api`, served at `queueless-api-rho.vercel.app`)**: not connected to git.
  Deploy from `backend/` with `vercel deploy --prod`. `backend/.vercelignore` keeps `.env*`
  files out of the upload.
- **Sockets (Render `queueless-backend`)**: auto-deploys from `main` (free plan sleeps; first
  request after idle can take ~1 minute).
- Vercel API already has `SOCKET_RELAY_URL` and `SOCKET_RELAY_SECRET`. Render still needs the
  same `SOCKET_RELAY_SECRET` (value in `private/SOCKET_RELAY_SECRET.txt`, git-ignored), plus
  `FOUNDER_PASSWORD` (12+ chars) on both hosts to open the founder console.
