-- Migration 0016: Align reserve_mbway_payment with Supabase service_role execution
-- Removes brittle request.jwt.claim.role check while keeping strict REVOKE/GRANT to service_role only.

CREATE OR REPLACE FUNCTION public.reserve_mbway_payment(
  p_merchant_id uuid,
  p_license_id uuid,
  p_tier_code text,
  p_amount numeric,
  p_currency text,
  p_reference text,
  p_idempotency_key text,
  p_daily_limit_eur numeric DEFAULT 200
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_existing public.payments%rowtype;
  v_today_eur numeric := 0;
  v_settlement_mode text;
  v_overflow boolean := false;
  v_store_code text;
  v_payment public.payments%rowtype;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(p_license_id::text));

  SELECT * INTO v_existing
  FROM public.payments
  WHERE merchant_id = p_merchant_id AND idempotency_key = p_idempotency_key
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'replayed', true,
      'payment', to_jsonb(v_existing),
      'settlement_mode', coalesce(v_existing.settlement_mode, 'D3'),
      'd0_overflow', coalesce((v_existing.metadata->>'d0_overflow')::boolean, false)
    );
  END IF;

  IF p_tier_code = 'D0_LIMITED' THEN
    SELECT coalesce(sum(amount), 0) INTO v_today_eur
    FROM public.payments
    WHERE license_id = p_license_id
      AND upper(currency) = 'EUR'
      AND status IN ('PROCESSING', 'PENDING', 'REQUIRES_ACTION', 'SUCCEEDED')
      AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';

    IF upper(p_currency) = 'EUR' AND (v_today_eur + p_amount) > p_daily_limit_eur THEN
      v_settlement_mode := 'D3';
      v_store_code := 'D3Unlimited';
      v_overflow := true;
    ELSE
      v_settlement_mode := 'D0';
      v_store_code := 'D0Limited';
    END IF;
  ELSIF p_tier_code = 'D0_UNLIMITED' THEN
    v_settlement_mode := 'D0';
    v_store_code := 'D0Unlimited';
  ELSE
    v_settlement_mode := 'D3';
    v_store_code := 'D3Unlimited';
  END IF;

  INSERT INTO public.payments (
    merchant_id, license_id, settlement_mode, amount, currency,
    status, merchant_reference, idempotency_key, metadata
  ) VALUES (
    p_merchant_id, p_license_id, v_settlement_mode, p_amount, upper(p_currency),
    'PROCESSING', p_reference, p_idempotency_key,
    jsonb_build_object(
      'license_id', p_license_id,
      'tier_code', p_tier_code,
      'settlement_mode', v_settlement_mode,
      'd0_overflow', v_overflow,
      'today_volume_eur_before', v_today_eur
    )
  ) RETURNING * INTO v_payment;

  RETURN jsonb_build_object(
    'replayed', false,
    'payment', to_jsonb(v_payment),
    'settlement_mode', v_settlement_mode,
    'store_code', v_store_code,
    'd0_overflow', v_overflow,
    'today_volume_eur_before', v_today_eur
  );
END;
$$;
REVOKE ALL ON FUNCTION public.reserve_mbway_payment(uuid,uuid,text,numeric,text,text,text,numeric) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_mbway_payment(uuid,uuid,text,numeric,text,text,text,numeric) TO service_role;
