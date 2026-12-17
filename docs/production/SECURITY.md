# MBWAY.PRO Security Controls

- **RLS & Least Privilege:** `license_billing_rails`, `platform_orders`, `platform_order_items`, `platform_payments`, `licenses`, `merchant_entitlements`, and `license_virtual_balances` revoke all access from `anon`/`authenticated`; mutations go through `service_role` RPCs.
- **CORS Allowlist:** Explicit `MBWAY_APP_ORIGIN=https://mbway.pro,https://www.mbway.pro` (unlisted origins rejected with `403`).
- **Admin Isolation:** `SUPER_ADMIN` / `FINANCE_ADMIN` verified on `admin_members` with `email_confirmed_at`; merchants receive `403`.
- **Key Scoping:** `POST /api/payments` requires an active `mbp_live_*` key bound to an active `license_id` owned by the merchant (`403 LICENSE_REQUIRED` otherwise; zero client tier fallback).
- **Secrets:** Never committed to Git or exposed in frontend bundles. Stored in `/opt/mbway/.env` (`chmod 600`).
