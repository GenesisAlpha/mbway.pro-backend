# MBWAY.PRO Architecture

## Non-Negotiable Two-Circuit Separation
- **Circuit A (License Acquisition):** Merchant → MBWAY.PRO (`/api/billing/rails`, `/api/billing/checkout`, `/api/billing/orders/:id/declare`) → Independent Financial Verification (`/api/admin/billing/confirm-manual`) → Transactional License Issuance (`licenses` + `merchant_entitlements`).
- **Circuit B (Merchant Payment Processing):** End Customer → Merchant API (`/api/payments` with `x-mbway-api-key`) → MBWAY.PRO `reserve_mbway_payment` (advisory-locked `D0Limited` 200 EUR/day cap) → XPAY S2S (`/api/v1/checkout/session`) → Signed Webhook (`POST /api/webhooks/xpay`) → `webhook_inbox` idempotent reconciliation → Per-license virtual balances (`D0` / `D3`).

MBWAY.PRO never stores merchant Stripe credentials or exposes internal provider names/Store codes to merchants.
