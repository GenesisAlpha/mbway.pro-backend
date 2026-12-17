# MBWAY.PRO ↔ XPAY S2S Integration

- **Upstream Base URL:** `https://api.xpay.expert`
- **Stores Mapped:**
  - `D0_LIMITED` → `D0Limited` (200 EUR/day UTC cap enforced via `pg_advisory_xact_lock`; excess overflows to `D3Unlimited` with `settlement_mode = 'D3'`)
  - `D0_UNLIMITED` → `D0Unlimited` (`settlement_mode = 'D0'`)
  - `D3_UNLIMITED` → `D3Unlimited` (`settlement_mode = 'D3'`)
- **Webhook:** `POST https://api.mbway.pro/api/webhooks/xpay` registered on all 3 XPAY Stores, verified via `x-xpay-signature` (HMAC-SHA256 over raw body, ±300s replay window) and deduplicated in `public.webhook_inbox`.
- **Resilience:** Timeouts or HTTP 5xx from XPAY mark payment `PENDING` + `reconciliation_required = true` (HTTP `202`), never retrying unknown financial outcomes.
