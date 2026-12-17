# MBWAY.PRO Operations Runbook

- **Health Probes:**
  - `GET https://api.mbway.pro/health/live` → `200`
  - `GET https://api.mbway.pro/health/ready` → `200` (verifies Supabase & `public_catalog_items`)
- **Logs:** `docker logs --tail 200 mbway-api`
- **Restart / Redeploy:** `bash /opt/mbway/redeploy-mbway.sh`
- **Hermes Monitoring Scope:** Monitor `/health/ready`, HTTP 5xx, Supabase connectivity, XPAY timeouts (`reconciliation_required=true`), pending `PAYMENT_SUBMITTED` / `declared_at` orders, and container restart loops. Hermes has **no** autonomous authority to confirm payments, move funds, or modify `license_billing_rails`.
