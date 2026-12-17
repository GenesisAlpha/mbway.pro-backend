-- Migration 0014: MBWAY.PRO License Engine V2, Concurrency-Safe D0 Limited Cap,
-- Audited Internal License Grants & Per-License Virtual Balances (D0 / D3 separation).
-- Additive & idempotent; preserves 0001..0013 and all existing records.

-- 1. Multi-license support on platform_order_items & licenses
ALTER TABLE public.platform_order_items
  DROP CONSTRAINT IF EXISTS platform_order_items_order_id_key,
  DROP CONSTRAINT IF EXISTS platform_order_items_quantity_check;

ALTER TABLE public.platform_order_items
  ADD CONSTRAINT platform_order_items_quantity_check CHECK (quantity >= 1 AND quantity <= 20);

ALTER TABLE public.licenses
  DROP CONSTRAINT IF EXISTS licenses_order_id_key,
  DROP CONSTRAINT IF EXISTS licenses_order_item_id_key;

ALTER TABLE public.licenses
  ADD COLUMN IF NOT EXISTS account_reference text,
  ADD COLUMN IF NOT EXISTS unit_index integer NOT NULL DEFAULT 1;

CREATE UNIQUE INDEX IF NOT EXISTS licenses_order_item_unit_uidx
  ON public.licenses(order_item_id, unit_index);

CREATE UNIQUE INDEX IF NOT EXISTS licenses_account_reference_uidx
  ON public.licenses(account_reference)
  WHERE account_reference IS NOT NULL;

UPDATE public.licenses
SET account_reference = 'VA-' || substr(replace(id::text, '-', ''), 1, 12)
WHERE account_reference IS NULL;

-- 2. Idempotent multi-license checkout RPC (License Engine V2)
CREATE OR REPLACE FUNCTION public.create_license_checkout(
  p_order_id uuid,
  p_buyer_user_id uuid,
  p_merchant_id uuid,
  p_items jsonb,
  p_fx_rate numeric,
  p_webhook_token_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_existing public.platform_orders%rowtype;
  v_existing_pay public.platform_payments%rowtype;
  v_item jsonb;
  v_tier_code text;
  v_qty integer;
  v_unit_eur numeric(14,2);
  v_tier_name text;
  v_terms text;
  v_cfg jsonb;
  v_total_eur numeric(14,2) := 0;
  v_total_brl numeric(18,2);
  v_client_ref text;
  v_payment_id uuid;
BEGIN
  IF coalesce(current_setting('request.jwt.claim.role', true), '') <> 'service_role' THEN
    RAISE EXCEPTION 'SERVICE_ROLE_REQUIRED' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_existing
  FROM public.platform_orders
  WHERE id = p_order_id AND buyer_user_id = p_buyer_user_id AND merchant_id = p_merchant_id;

  IF FOUND THEN
    SELECT * INTO v_existing_pay
    FROM public.platform_payments
    WHERE order_id = v_existing.id
    ORDER BY created_at DESC LIMIT 1;

    RETURN jsonb_build_object(
      'created', false,
      'order_id', v_existing.id,
      'payment_id', v_existing_pay.id,
      'status', v_existing.status,
      'payment_status', v_existing_pay.status,
      'amount_eur', v_existing.final_amount_eur,
      'amount_brl', v_existing.amount_brl,
      'fx_rate', v_existing.fx_rate,
      'client_reference', v_existing_pay.client_transaction_id,
      'pix', jsonb_build_object(
        'copy_paste', v_existing_pay.pix_copy_paste,
        'qr_code_base64', v_existing_pay.pix_qr_code_base64,
        'qr_code_url', v_existing_pay.pix_qr_code_url
      )
    );
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) < 1 THEN
    RAISE EXCEPTION 'INVALID_CART' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_tier_code := upper(trim(coalesce(v_item->>'tier_code', '')));
    v_qty := coalesce((v_item->>'quantity')::integer, 0);
    IF v_qty < 1 OR v_qty > 20 THEN
      RAISE EXCEPTION 'INVALID_QUANTITY' USING ERRCODE = '22023';
    END IF;
    SELECT reservation_price_eur INTO v_unit_eur
    FROM public.tiers WHERE code = v_tier_code AND is_active = true;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PLAN_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    v_total_eur := v_total_eur + (v_unit_eur * v_qty);
  END LOOP;

  v_total_brl := round(v_total_eur * p_fx_rate, 2);
  v_client_ref := 'MBP-' || p_order_id::text;

  INSERT INTO public.platform_orders (
    id, buyer_user_id, merchant_id, status, currency, base_currency,
    base_amount, discount_amount, final_amount_eur, fx_rate, fx_source, fx_quoted_at,
    amount_brl, description
  ) VALUES (
    p_order_id, p_buyer_user_id, p_merchant_id, 'PENDING_PAYMENT', 'BRL', 'EUR',
    v_total_eur, 0, v_total_eur, p_fx_rate, 'open.er-api.com', now(),
    v_total_brl, 'MBWAY.PRO License Bundle'
  );

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_tier_code := upper(trim(coalesce(v_item->>'tier_code', '')));
    v_qty := (v_item->>'quantity')::integer;
    SELECT name, reservation_price_eur, terms_version, commercial_config
      INTO v_tier_name, v_unit_eur, v_terms, v_cfg
    FROM public.tiers WHERE code = v_tier_code;

    INSERT INTO public.platform_order_items (
      order_id, tier_code, tier_name, quantity, unit_price_eur,
      discount_eur, final_price_eur, terms_version, commercial_config_snapshot
    ) VALUES (
      p_order_id, v_tier_code, v_tier_name, v_qty, v_unit_eur,
      0, v_unit_eur * v_qty, v_terms, coalesce(v_cfg, '{}'::jsonb)
    );
  END LOOP;

  INSERT INTO public.platform_payments (
    order_id, provider, status, client_transaction_id, amount, currency, webhook_token_hash
  ) VALUES (
    p_order_id, 'MISTIC_PAY', 'VERIFYING', v_client_ref, v_total_brl, 'BRL', p_webhook_token_hash
  ) RETURNING id INTO v_payment_id;

  RETURN jsonb_build_object(
    'created', true,
    'order_id', p_order_id,
    'payment_id', v_payment_id,
    'status', 'PENDING_PAYMENT',
    'amount_eur', v_total_eur,
    'amount_brl', v_total_brl,
    'fx_rate', p_fx_rate,
    'client_reference', v_client_ref
  );
END;
$$;
REVOKE ALL ON FUNCTION public.create_license_checkout(uuid,uuid,uuid,jsonb,numeric,text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_license_checkout(uuid,uuid,uuid,jsonb,numeric,text) TO service_role;

-- 3. Claim license reconciliation RPC
CREATE OR REPLACE FUNCTION public.claim_license_reconciliation(
  p_order_id uuid,
  p_buyer_user_id uuid,
  p_merchant_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_pay public.platform_payments%rowtype;
BEGIN
  IF coalesce(current_setting('request.jwt.claim.role', true), '') <> 'service_role' THEN
    RAISE EXCEPTION 'SERVICE_ROLE_REQUIRED' USING ERRCODE = '42501';
  END IF;

  SELECT p.* INTO v_pay
  FROM public.platform_payments p
  JOIN public.platform_orders o ON o.id = p.order_id
  WHERE o.id = p_order_id
    AND o.buyer_user_id = p_buyer_user_id
    AND o.merchant_id = p_merchant_id
    AND o.status = 'PENDING_PAYMENT'
    AND p.status IN ('PENDING', 'VERIFYING')
  ORDER BY p.created_at DESC
  LIMIT 1
  FOR UPDATE OF p SKIP LOCKED;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN to_jsonb(v_pay);
END;
$$;
REVOKE ALL ON FUNCTION public.claim_license_reconciliation(uuid,uuid,uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_license_reconciliation(uuid,uuid,uuid) TO service_role;

-- 4. Rotate / issue license-scoped API key (1 active key per license)
CREATE OR REPLACE FUNCTION public.rotate_license_api_key(
  p_license_id uuid,
  p_merchant_id uuid,
  p_actor uuid,
  p_key_hash text,
  p_key_prefix text,
  p_label text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_lic public.licenses%rowtype;
  v_key public.merchant_api_keys%rowtype;
BEGIN
  IF coalesce(current_setting('request.jwt.claim.role', true), '') <> 'service_role' THEN
    RAISE EXCEPTION 'SERVICE_ROLE_REQUIRED' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_lic
  FROM public.licenses
  WHERE id = p_license_id AND merchant_id = p_merchant_id AND status = 'ACTIVE'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'LICENSE_NOT_ACTIVE' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.merchant_api_keys
  SET status = 'REVOKED', revoked_at = now()
  WHERE license_id = p_license_id AND merchant_id = p_merchant_id AND status = 'ACTIVE';

  INSERT INTO public.merchant_api_keys (
    merchant_id, license_id, label, key_prefix, key_hash, created_by, status
  ) VALUES (
    p_merchant_id, p_license_id, coalesce(nullif(trim(p_label), ''), 'License API key'),
    p_key_prefix, p_key_hash, p_actor, 'ACTIVE'
  ) RETURNING * INTO v_key;

  RETURN jsonb_build_object(
    'id', v_key.id,
    'license_id', v_key.license_id,
    'tier_code', v_lic.tier_code,
    'account_reference', v_lic.account_reference,
    'label', v_key.label,
    'key_prefix', v_key.key_prefix,
    'status', v_key.status,
    'created_at', v_key.created_at
  );
END;
$$;
REVOKE ALL ON FUNCTION public.rotate_license_api_key(uuid,uuid,uuid,text,text,text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rotate_license_api_key(uuid,uuid,uuid,text,text,text) TO service_role;

-- 5. Concurrency-safe payment reservation with advisory lock for D0_LIMITED 200 EUR/day cap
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
SECURITY DEFINER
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
  IF coalesce(current_setting('request.jwt.claim.role', true), '') <> 'service_role' THEN
    RAISE EXCEPTION 'SERVICE_ROLE_REQUIRED' USING ERRCODE = '42501';
  END IF;

  -- Serialize concurrent requests per license so D0_LIMITED cap cannot be raced
  PERFORM pg_advisory_xact_lock(hashtext(p_license_id::text));

  -- Idempotency replay check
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

-- 6. Audited internal admin license grant RPC (never fabricates external payment)
CREATE OR REPLACE FUNCTION public.grant_internal_merchant_license(
  p_merchant_id uuid,
  p_buyer_user_id uuid,
  p_tier_code text,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tier public.tiers%rowtype;
  v_order_id uuid := gen_random_uuid();
  v_item_id uuid := gen_random_uuid();
  v_lic public.licenses%rowtype;
BEGIN
  IF coalesce(current_setting('request.jwt.claim.role', true), '') <> 'service_role' THEN
    RAISE EXCEPTION 'SERVICE_ROLE_REQUIRED' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_tier FROM public.tiers WHERE code = upper(trim(p_tier_code)) AND is_active = true;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PLAN_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  -- Check if active license for this merchant+tier already exists
  SELECT * INTO v_lic
  FROM public.licenses
  WHERE merchant_id = p_merchant_id AND tier_code = v_tier.code AND status = 'ACTIVE'
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object('created', false, 'license_id', v_lic.id, 'public_code', v_lic.public_code, 'account_reference', v_lic.account_reference, 'tier_code', v_lic.tier_code);
  END IF;

  INSERT INTO public.platform_orders (
    id, buyer_user_id, merchant_id, status, currency, base_currency,
    base_amount, discount_amount, final_amount_eur, fx_rate, fx_source, fx_quoted_at,
    amount_brl, description, paid_at
  ) VALUES (
    v_order_id, p_buyer_user_id, p_merchant_id, 'PAID', 'EUR', 'EUR',
    v_tier.reservation_price_eur, v_tier.reservation_price_eur - 0.01, 0.01, 1.0, 'INTERNAL_ADMIN_GRANT', now(),
    0.01, 'Audited internal license grant: ' || v_tier.name, now()
  );

  INSERT INTO public.platform_order_items (
    id, order_id, tier_code, tier_name, quantity, unit_price_eur,
    discount_eur, final_price_eur, terms_version, commercial_config_snapshot
  ) VALUES (
    v_item_id, v_order_id, v_tier.code, v_tier.name, 1, v_tier.reservation_price_eur,
    v_tier.reservation_price_eur - 0.01, 0.01, v_tier.terms_version, coalesce(v_tier.commercial_config, '{}'::jsonb)
  );

  INSERT INTO public.licenses (
    public_code, account_reference, order_id, order_item_id, buyer_user_id,
    merchant_id, tier_code, status, is_perpetual, activated_at, unit_index
  ) VALUES (
    'MBP-LIC-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)),
    'VA-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)),
    v_order_id, v_item_id, p_buyer_user_id,
    p_merchant_id, v_tier.code, 'ACTIVE', true, now(), 1
  ) RETURNING * INTO v_lic;

  INSERT INTO public.merchant_entitlements (
    license_id, merchant_id, tier_code, processing_enabled, entitlements
  ) VALUES (
    v_lic.id, p_merchant_id, v_tier.code, true, coalesce(v_tier.commercial_config, '{}'::jsonb)
  ) ON CONFLICT (license_id) DO UPDATE SET processing_enabled = true;

  UPDATE public.merchants
  SET status = 'ACTIVE', is_demo = false, processing_enabled = true, tier_code = v_tier.code, updated_at = now()
  WHERE id = p_merchant_id;

  INSERT INTO public.admin_audit_logs (
    actor_user_id, action, target_type, target_id, after_state, reason
  ) VALUES (
    NULL, 'INTERNAL_LICENSE_GRANTED', 'LICENSE', v_lic.id::text,
    jsonb_build_object('merchant_id', p_merchant_id, 'tier_code', v_tier.code, 'public_code', v_lic.public_code, 'account_reference', v_lic.account_reference),
    coalesce(nullif(trim(p_reason), ''), 'EXEC-003 audited internal grant')
  );

  RETURN jsonb_build_object('created', true, 'license_id', v_lic.id, 'public_code', v_lic.public_code, 'account_reference', v_lic.account_reference, 'tier_code', v_lic.tier_code);
END;
$$;
REVOKE ALL ON FUNCTION public.grant_internal_merchant_license(uuid,uuid,text,text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.grant_internal_merchant_license(uuid,uuid,text,text) TO service_role;

-- 7. Per-license virtual balances view (D0 vs D3 settlement separation)
CREATE OR REPLACE VIEW public.license_virtual_balances AS
SELECT
  l.id AS license_id,
  l.merchant_id,
  l.public_code,
  l.account_reference,
  l.tier_code,
  l.status AS license_status,
  coalesce(sum(CASE WHEN p.status = 'SUCCEEDED' AND p.settlement_mode = 'D0' THEN p.amount ELSE 0 END), 0)::numeric(14,2) AS settled_d0_eur,
  coalesce(sum(CASE WHEN p.status = 'SUCCEEDED' AND p.settlement_mode = 'D3' THEN p.amount ELSE 0 END), 0)::numeric(14,2) AS settled_d3_eur,
  coalesce(sum(CASE WHEN p.status IN ('PROCESSING', 'PENDING', 'REQUIRES_ACTION') THEN p.amount ELSE 0 END), 0)::numeric(14,2) AS pending_eur,
  coalesce(sum(CASE WHEN p.status = 'SUCCEEDED' THEN p.amount ELSE 0 END), 0)::numeric(14,2) AS total_succeeded_eur,
  count(p.id)::integer AS payment_count
FROM public.licenses l
LEFT JOIN public.payments p ON p.license_id = l.id AND upper(p.currency) = 'EUR'
GROUP BY l.id, l.merchant_id, l.public_code, l.account_reference, l.tier_code, l.status;

REVOKE ALL ON public.license_virtual_balances FROM public, anon, authenticated;
GRANT SELECT ON public.license_virtual_balances TO service_role;
