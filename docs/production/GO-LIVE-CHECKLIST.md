# MBWAY.PRO Go-Live Checklist

## Technical Go-Live — PASS
- [x] `mbway-api:exec002-f2499d7` deployed & healthy on AtlasDesk-AWS (`127.0.0.1:8086`)
- [x] `MBWAY_LICENSE_ENGINE_V2=true` active
- [x] `/api/billing/rails`, `/declare`, `/confirm-manual` registered and auth-enforced
- [x] Migrations `0014` & `0015` verified on `petbrfswseaszfsrtzgz`
- [x] XPAY Store keys & webhook (`D0Limited`, `D0Unlimited`, `D3Unlimited`) installed privately
- [x] 27/27 unit tests + 16/16 live API/security checks PASS
- [x] Rollback tag `mbway-api:rollback-pre-f2499d7` & `.env` backup ready

## Financial & Frontend Go-Live — BLOCKED (Human Action Required)
- [ ] Confirm beneficial ownership & resolve `IBAN_EUR` (`Micaela Gomes De Jesus` vs `MGJ Expert LTD`) and `IBAN_GBP` beneficiary
- [ ] Set `verified_at`, `verified_by`, `eur_rate`, `rate_expires_at`, and `enabled = true` on approved rails in `license_billing_rails`
- [ ] Promote candidate frontend (`release/manual-license-billing` / `https://mbway-pro-frontend-jshi4qsgj-orbia7.vercel.app`) to `mbway.pro` on Vercel (`orbia7`)
- [ ] Execute authorized small-value real payment test, confirm via `/api/admin/billing/confirm-manual`, verify license activation, then set `MBWAY_XPAY_PROCESSING_ENABLED=true`
