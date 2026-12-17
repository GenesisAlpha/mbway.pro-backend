# MBWAY.PRO Deployment Guide

- **Host:** AtlasDesk-AWS (`18.227.179.255`)
- **Reverse Proxy:** `gwd-caddy` (`https://api.mbway.pro` → `mbway-api:8086` over `gwd_gwd-net`)
- **Container:** `mbway-api` on networks `mbway_net` and `gwd_gwd-net`, bound strictly to `127.0.0.1:8086`.
- **Deploy Script:** `/opt/mbway/redeploy-mbway.sh` (loads `/opt/mbway/.env` with `chmod 600`).

## Required Environment Variables (Names Only)
- `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
- `MBWAY_CREDENTIALS_ENCRYPTION_KEY` (32-byte hex/base64)
- `MBWAY_APP_ORIGIN` (`https://mbway.pro,https://www.mbway.pro`)
- `MBWAY_PUBLIC_API_URL` (`https://api.mbway.pro`)
- `MBWAY_LICENSE_ENGINE_V2` (`true`)
- `MBWAY_XPAY_PROCESSING_ENABLED` (`false` until financial go-live)
- `XPAY_API_BASE_URL` (`https://api.xpay.expert`)
- `XPAY_STORE_KEY_D0_LIMITED`, `XPAY_STORE_KEY_D0_UNLIMITED`, `XPAY_STORE_KEY_D3_UNLIMITED`
- `MBWAY_XPAY_WEBHOOK_SECRET`
