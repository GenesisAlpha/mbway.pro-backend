# MBWAY.PRO API — Isolated Container Deployment Runbook (AtlasDesk-AWS)

Status: **PREPARED (P1 gate pending — not yet deployed to production)**  
Scope: Migrate `api.mbway.pro` from serverless Vercel functions to an isolated, persistent Docker container on AtlasDesk-AWS while preserving `xpay-api`, all AtlasHub services, public domain contracts, CORS/cookies, and license-only release boundaries.

## 1. Isolation & Safety Guarantees

- **Dedicated container & Compose project**: `mbway-pro` / `mbway-api` (non-root UID `10001`, read-only root filesystem, `no-new-privileges:true`, `256m` memory limit, `0.50` CPU limit).
- **Dedicated network & loopback port**:
  - Private bridge network: `mbway-internal`.
  - Loopback bind: `127.0.0.1:8086:4000` (avoids `xpay-api` `:8084`, `xpay-api-staging` `:8085`, AtlasClub `:1348/:3010/:4000`, and staging PostgreSQL `:15432`).
  - Controlled ingress attachment: `MBWAY_INGRESS_NETWORK` (external reverse-proxy network) only for `api.mbway.pro` TLS termination.
- **No AtlasHub / XPAY mutation**: Do NOT stop, rebuild, or alter any AtlasHub, `gwd-*`, `atlasclub-*`, `atlasbot*`, or `xpay-api` container or database.
- **No secrets in Git**: Runtime secrets live exclusively in `/etc/mbway/api.env` (`chmod 600`, owned by the deployment user).
- **License-only boundary preserved**:
  - `MBWAY_LICENSE_ENGINE_V2` defaults to `false` until the Supabase migration reconciliation gate passes.
  - Merchant provider setup (`/api/providers*`) returns `410 PROVIDER_SETUP_RETIRED`.
  - End-customer payment processing (`POST /api/payments`) returns `503 PROCESSING_NOT_AVAILABLE`.
  - XPAY Store keys remain server-side only and are not activated in this license-only release.

## 2. Required `/etc/mbway/api.env` Variables (Names Only)

- `SUPABASE_URL` (dedicated MBWAY Supabase project)
- `SUPABASE_PUBLISHABLE_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `MBWAY_APP_ORIGIN=https://app.mbway.pro`
- `MBWAY_PUBLIC_API_URL=https://api.mbway.pro`
- `MISTIC_PAY_CLIENT_ID`
- `MISTIC_PAY_CLIENT_SECRET`
- `MBWAY_CREDENTIALS_ENCRYPTION_KEY` (32-byte hex or base64)
- `MBWAY_LICENSE_ENGINE_V2=false` (enable `true` only after Gate 3 below)

## 3. Pre-Cutover Release Gates

1. **Capacity & Preflight**: Confirm available RAM/CPU/disk headroom on AtlasDesk-AWS and verify `127.0.0.1:8086` is free.
2. **Migration Reconciliation (Blocking for V2)**:
   - Reconcile live MBWAY Supabase schema against `supabase/migrations/0001..0012`.
   - Note confirmed clean-install drift in `0005_public_pricing_catalog.sql`, `0006_reservation_admin_workflows.sql`, and `0010_secure_public_catalog_and_internal_functions.sql` referencing `pricing_campaigns` columns that differ from `0003_operations_promotions_services.sql`.
   - Validate `supabase/phase1/license-engine.candidate.sql` on an isolated copy of the live schema + verified backup/restore before enabling `MBWAY_LICENSE_ENGINE_V2=true`.
   - Reconcile `mbway.pro-frontend` Phase 1 UI (`feat/final-release-finance-integration`) with `main` (`DESIGN-003` + PRs #7–#11) before enabling `MBWAY_LICENSE_ENGINE_V2=true`.
3. **Immutable Build & Smoke Verification**:
   - Validate Compose config: `docker compose -f infra/vps/docker-compose.yml config --quiet`
   - Build & start container: `docker compose -f infra/vps/docker-compose.yml up -d --build`
   - Verify local health before touching DNS or Caddy:
     - `curl -sf http://127.0.0.1:8086/health/live` -> `200 {"status":"ok","service":"mbway-pro-api",...}`
     - `curl -sf http://127.0.0.1:8086/health/ready` -> `200 {"status":"ready",...}`
     - `curl -sf http://127.0.0.1:8086/api/plans` -> `200` public catalog
     - Verify `GET /api/me` without Bearer returns `401`, `GET /api/providers` returns `410`, `POST /api/payments` returns `503`.
4. **Controlled Ingress & DNS Cutover**:
   - Append the sanitized `api.mbway.pro` block from `infra/vps/Caddyfile.mbway` to the active reverse proxy config, validate syntax, and reload gracefully (no container restart of unrelated services).
   - Point `api.mbway.pro` DNS to the host (low TTL) and verify TLS, CORS (`Origin: https://app.mbway.pro`), MisticPay webhook reachability, and frontend proxy (`MBWAY_BACKEND_URL=https://api.mbway.pro`).
   - Confirm `xpay-api` (`https://api.xpay.expert/api/health`) and AtlasHub services remain healthy.

## 4. Rollback Procedure

- **Traffic rollback**: Revert `api.mbway.pro` DNS back to Vercel serverless deployment (or revert the `api.mbway.pro` block in Caddy and reload).
- **Container rollback**: Stop only the `mbway-pro` Compose project (`docker compose -f infra/vps/docker-compose.yml down`) or roll back to the previous immutable image digest.
- **Database rollback**: Never revert applied financial migrations blindly; disable `MBWAY_LICENSE_ENGINE_V2=false` and preserve in-flight orders for reconciliation.
