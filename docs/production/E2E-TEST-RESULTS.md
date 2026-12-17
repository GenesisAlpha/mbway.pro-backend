# MBWAY.PRO E2E & Security Test Results (`f2499d7`)

- **Unit & Integration Suite (`npm test`):** `27 / 27 PASS` (`tsc -p tsconfig.json` clean)
- **Live Production Probes (`https://api.mbway.pro`):**
  - `GET /health/live` → `200`
  - `GET /health/ready` → `200` (`supabase: connected`, `public_catalog_items: 3`)
  - `GET /api/public/catalog` → `200`
  - `GET /api/billing/rails` (unauthenticated) → `401 UNAUTHORIZED`
  - `GET /api/billing/rails` (authenticated merchant) → `200` (`{"data":[]}`, all 7 rails disabled)
  - `GET /api/me`, `/api/billing/orders`, `/api/licenses/me` (authenticated) → `200`
  - `GET /api/admin/billing` (merchant JWT) → `403 FORBIDDEN`
  - `POST /api/admin/billing/confirm-manual` (unauth / merchant JWT) → `401` / `403`
  - `GET /api/providers` (retired legacy) → `410 GONE`
  - `POST /api/billing/checkout` (disabled rail `IBAN_EUR`) → `400 INVALID_RAIL` (fail-closed)
  - `POST /api/payments` (`MBWAY_XPAY_PROCESSING_ENABLED=false`) → `503 PROCESSING_NOT_AVAILABLE`
  - `POST /api/webhooks/xpay` (invalid signature) → `401 INVALID_WEBHOOK_SIGNATURE`
  - `POST /api/webhooks/misticpay?token=short` → `401 WEBHOOK_UNAUTHORIZED`
  - CORS preflight (`https://mbway.pro`, `https://www.mbway.pro`) → `access-control-allow-origin: https://mbway.pro`; unlisted preview origin → `403`
  - Destination format/checksums & QR payload generation across all 7 rails → `7 / 7 PASS`
