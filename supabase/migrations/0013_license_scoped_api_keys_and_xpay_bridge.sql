-- Additive, idempotent migration for license-scoped API keys and XPAY S2S bridge (EXEC-002)
-- Preserves all 12 existing migrations and existing records.

ALTER TABLE public.merchant_api_keys
  ADD COLUMN IF NOT EXISTS license_id uuid REFERENCES public.licenses(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS merchant_api_keys_license_idx
  ON public.merchant_api_keys(license_id, status);

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS license_id uuid REFERENCES public.licenses(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS settlement_mode text CHECK (settlement_mode IN ('D0', 'D3')),
  ADD COLUMN IF NOT EXISTS external_session_id text,
  ADD COLUMN IF NOT EXISTS reconciliation_required boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS payments_license_created_idx
  ON public.payments(license_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS payments_merchant_external_session_uidx
  ON public.payments(merchant_id, external_session_id)
  WHERE external_session_id IS NOT NULL;

-- XPAY-bridged payment attempts do not use legacy merchant provider_connections
ALTER TABLE public.payment_attempts
  ALTER COLUMN routing_decision_id DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS webhook_inbox_adapter_event_uidx
  ON public.webhook_inbox(source_adapter, external_event_id)
  WHERE external_event_id IS NOT NULL;
