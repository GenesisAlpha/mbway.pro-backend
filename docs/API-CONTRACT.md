# MBWAY.PRO API Contract (Current `/api` Routes — EXEC-003)

Base URL: `https://api.mbway.pro`

All active runtime handlers are served under `/api/*` (and health probes under `/health/*`). Responses are MBWAY.PRO domain objects and never expose internal provider names, upstream Store codes, credentials, or internal routing errors to merchant clients.

## Health & Public Catalog
- `GET /health/live` — Liveness probe
- `GET /health/ready` — Readiness probe (verifies Supabase & catalog)
- `GET /api/catalog` — Public active license tiers (`D0_LIMITED`, `D0_UNLIMITED`, `D3_UNLIMITED`)

## Authentication & Merchant Profile
- `POST /api/auth/signup` — Merchant registration (requires email, password, WhatsApp or Telegram contact)
- `POST /api/auth/login` — Merchant login (Supabase Auth)
- `GET /api/me` — Authenticated merchant profile & session status (`Authorization: Bearer <jwt>`)

## Licenses, Virtual Balances & License-Scoped API Keys
- `GET /api/licenses/me` — List merchant's active licenses (`id`, `public_code`, `tier_code`, `account_reference`, `status`)
- `GET /api/licenses/balances` — Per-license virtual balances with `D0` and `D3` settlement separation
- `GET /api/merchant/api-keys` — List merchant's license-scoped API keys (metadata & prefix only)
- `POST /api/merchant/api-keys` — Issue/rotate a license-scoped API key (`{ "license_id": "<uuid>", "label": "..." }`)
- `DELETE /api/merchant/api-keys/:id` — Revoke an active API key

## Platform License Billing
- `POST /api/billing/checkout` — Create license checkout order (V2 idempotent multi-license cart when `MBWAY_LICENSE_ENGINE_V2=true`)
- `GET /api/billing/orders` — List merchant's license orders
- `GET /api/billing/orders/:id` — Order detail & payment status
- `POST /api/billing/orders/:id/reconcile` — Trigger reconciliation check (never auto-confirms without independent provider verification)

## Merchant Payment Processing (XPAY S2S Bridge)
- `POST /api/payments` — Create hosted checkout session for a customer payment
  - Required headers:
    - `x-mbway-api-key: mbp_live_<license_scoped_key>`
    - `idempotency-key: <unique_key_8_to_120_chars>`
  - Body: `{ "amount": 5.00, "currency": "EUR", "reference": "ORDER-001", "customer": { "email": "...", "name": "..." } }`
  - Returns `201` with `{ data: { payment_id, status: "REQUIRES_ACTION", checkout_url, amount, currency, merchant_reference, settlement_mode } }`
  - Note: `D0_LIMITED` enforces a concurrency-safe 200 EUR/day UTC cap via PostgreSQL advisory lock; overflow automatically settles as `D3`.
- `GET /api/payments` — List merchant payments (`Authorization: Bearer <jwt>`)

## Webhooks (Server-to-Server)
- `POST /api/webhooks/xpay` — Signed XPAY webhook receiver (`x-xpay-signature`, ±300s replay protection, deterministic dedupe in `webhook_inbox`)
- `POST /api/webhooks/misticpay?token=<token>` — Signed MisticPay license billing webhook receiver

## Admin Endpoints
- `GET /api/admin/billing` — Admin view of platform license orders & payments (requires `SUPER_ADMIN` / `FINANCE_ADMIN` / `OPERATIONS_ADMIN`)

## Retired Legacy Endpoints (`410 Gone`)
- `GET /api/providers` — Retired (routing & processing are managed centrally)
- `POST /api/providers/stripe/connect` — Retired
