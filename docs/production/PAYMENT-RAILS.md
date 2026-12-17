# MBWAY.PRO Manual Payment Rails (`0015_manual_license_billing_rails.sql`)

Table `public.license_billing_rails` registers 7 fixed rails (all `enabled = false` by default):
- `PIX_BRL` (`BRL`, EVP key, format validated)
- `IBAN_EUR` (`EUR`, EE IBAN checksum valid — **beneficiary mismatch pending finance resolution**: `Micaela Gomes De Jesus` vs legacy `MGJ Expert LTD`)
- `IBAN_GBP` (`GBP`, GB IBAN checksum valid — **personal beneficiary pending finance approval**)
- `USDT_ERC20` (`USDT`, Ethereum, 6 decimals, 0x40-hex format valid)
- `USDT_TRC20` (`USDT`, TRON, 6 decimals, Base58Check + `0x41` prefix valid)
- `USDT_SOLANA` (`USDT`, Solana, 6 decimals, 32-byte Base58 valid)
- `BTC_BITCOIN` (`BTC`, Bitcoin, 8 decimals, Bech32 valid)

DB constraint prevents enabling any rail without `verified_at`, `verified_by`, non-empty `destination`, `eur_rate > 0`, and `rate_expires_at` (for non-EUR). Buyer declaration (`POST /api/billing/orders/:id/declare`) never activates a license; only `SUPER_ADMIN` / `FINANCE_ADMIN` calling `POST /api/admin/billing/confirm-manual` with `verified_funds: true` and `reason >= 12 chars` can confirm payment and issue licenses.
