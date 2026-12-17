-- Manual fixed-destination licence billing. All new rails start disabled.
-- Existing platform_payment_instructions and previously issued orders are untouched.
ALTER TABLE public.platform_orders ALTER COLUMN amount_brl DROP NOT NULL;
ALTER TABLE public.platform_orders ALTER COLUMN currency TYPE varchar(8);
ALTER TABLE public.platform_payments ALTER COLUMN currency TYPE varchar(8);
ALTER TABLE public.platform_payments ALTER COLUMN amount TYPE numeric(30,8);
CREATE TABLE public.license_billing_rails (
  id text PRIMARY KEY CHECK(id IN ('PIX_BRL','IBAN_EUR','IBAN_GBP','USDT_ERC20','USDT_TRC20','USDT_SOLANA','BTC_BITCOIN')),
  currency varchar(8) NOT NULL,
  network text,
  decimals integer NOT NULL CHECK(decimals BETWEEN 2 AND 8),
  destination jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(destination)='object'),
  enabled boolean NOT NULL DEFAULT false,
  verified_at timestamptz,
  verified_by uuid REFERENCES auth.users(id),
  eur_rate numeric(24,12),
  rate_expires_at timestamptz,
  CHECK(NOT enabled OR (verified_at IS NOT NULL AND verified_by IS NOT NULL AND destination <> '{}'::jsonb
    AND eur_rate > 0 AND (currency='EUR' OR rate_expires_at IS NOT NULL))),
  CHECK(currency <> 'EUR' OR eur_rate IS NULL OR eur_rate=1)
);
ALTER TABLE public.license_billing_rails ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.license_billing_rails FROM public,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.license_billing_rails TO service_role;
INSERT INTO public.license_billing_rails(id,currency,network,decimals,eur_rate) VALUES
 ('PIX_BRL','BRL',NULL,2,NULL),('IBAN_EUR','EUR',NULL,2,1),('IBAN_GBP','GBP',NULL,2,NULL),
 ('USDT_ERC20','USDT','Ethereum',6,NULL),('USDT_TRC20','USDT','TRON',6,NULL),
 ('USDT_SOLANA','USDT','Solana',6,NULL),('BTC_BITCOIN','BTC','Bitcoin',8,NULL);
ALTER TABLE public.platform_payments ADD COLUMN manual_rail_id text REFERENCES public.license_billing_rails(id),
  ADD COLUMN manual_instructions jsonb,
  ADD COLUMN declared_reference text,
  ADD COLUMN declared_at timestamptz,
  ADD COLUMN reviewed_by uuid REFERENCES auth.users(id),
  ADD COLUMN review_reason text;
-- A manual checkout freezes the authorized destination, price and rate. The buyer cannot set any of these.
CREATE FUNCTION public.create_manual_license_checkout(
 p_order_id uuid,p_buyer_user_id uuid,p_merchant_id uuid,p_items jsonb,p_rail_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE v_order public.platform_orders%rowtype; v_payment public.platform_payments%rowtype;
 v_rail public.license_billing_rails%rowtype; v_cart jsonb; v_existing jsonb; v_count int;
 v_snapshot jsonb; v_base numeric; v_final numeric; v_amount numeric;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.merchant_members WHERE merchant_id=p_merchant_id AND user_id=p_buyer_user_id AND role='OWNER')
  OR EXISTS(SELECT 1 FROM public.merchants WHERE id=p_merchant_id AND status IN ('SUSPENDED','REJECTED')) THEN
  RAISE EXCEPTION 'MERCHANT_OWNER_REQUIRED' USING ERRCODE='42501';
 END IF;
 IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR p_order_id IS NULL THEN
  RAISE EXCEPTION 'INVALID_CART' USING ERRCODE='22023';
 END IF;
 IF jsonb_array_length(p_items) NOT BETWEEN 1 AND 20 OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_items) j
  WHERE jsonb_typeof(j)<>'object' OR coalesce(j->>'tier_code','') !~ '^[A-Z0-9_]{3,40}$'
   OR coalesce(j->>'quantity','') !~ '^([1-9]|1[0-9]|20)$') THEN
  RAISE EXCEPTION 'INVALID_CART' USING ERRCODE='22023';
 END IF;
 SELECT sum(q)::int,jsonb_agg(jsonb_build_object('tier_code',code,'quantity',q) ORDER BY code)
 INTO v_count,v_cart FROM (SELECT j->>'tier_code' code,sum((j->>'quantity')::int)::int q FROM jsonb_array_elements(p_items) j GROUP BY 1) x;
 IF v_count NOT BETWEEN 1 AND 20 THEN RAISE EXCEPTION 'INVALID_CART' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_order_id::text,0));
 SELECT * INTO v_order FROM public.platform_orders WHERE id=p_order_id;
 IF FOUND THEN
  IF v_order.buyer_user_id<>p_buyer_user_id OR v_order.merchant_id<>p_merchant_id THEN RAISE EXCEPTION 'ORDER_NOT_FOUND' USING ERRCODE='42501'; END IF;
  SELECT jsonb_agg(jsonb_build_object('tier_code',tier_code,'quantity',quantity) ORDER BY tier_code) INTO v_existing
    FROM public.platform_order_items WHERE order_id=p_order_id;
  SELECT * INTO STRICT v_payment FROM public.platform_payments WHERE order_id=p_order_id;
  IF v_cart IS DISTINCT FROM v_existing OR v_payment.manual_rail_id IS DISTINCT FROM p_rail_id THEN
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE='22023';
  END IF;
  RETURN jsonb_build_object('created',false,'order_id',v_order.id,'payment_id',v_payment.id,'status',v_order.status,
    'payment_status',v_payment.status,'amount_eur',v_order.final_amount_eur,'amount',v_payment.amount::text,
    'currency',v_payment.currency,'rail',v_payment.manual_rail_id,'instructions',v_payment.manual_instructions,
    'declared_at',v_payment.declared_at);
 END IF;
 SELECT * INTO v_rail FROM public.license_billing_rails WHERE id=p_rail_id AND enabled
   AND (currency='EUR' OR rate_expires_at>now()) FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'RAIL_NOT_AVAILABLE' USING ERRCODE='22023'; END IF;
 SELECT jsonb_agg(jsonb_build_object('code',p.code,'name',p.name,'qty',(j->>'quantity')::int,
  'original',p.original_price_eur,'final',p.current_price_eur,'terms',t.terms_version,'config',t.commercial_config)),
  sum(p.original_price_eur*(j->>'quantity')::int),sum(p.current_price_eur*(j->>'quantity')::int)
 INTO v_snapshot,v_base,v_final FROM jsonb_array_elements(v_cart) j
 JOIN public.public_catalog p ON p.code=j->>'tier_code' JOIN public.tiers t ON t.code=p.code
 WHERE t.is_active AND p.current_price_eur>0 AND p.original_price_eur>=p.current_price_eur;
 IF v_snapshot IS NULL OR jsonb_array_length(v_snapshot)<>jsonb_array_length(v_cart) THEN RAISE EXCEPTION 'PLAN_NOT_AVAILABLE' USING ERRCODE='22023'; END IF;
 v_amount:=round(v_final*v_rail.eur_rate,v_rail.decimals);
 IF v_amount IS NULL OR v_amount<=0 THEN RAISE EXCEPTION 'INVALID_AMOUNT' USING ERRCODE='22023'; END IF;
 INSERT INTO public.platform_orders(id,buyer_user_id,merchant_id,status,currency,base_currency,base_amount,discount_amount,final_amount_eur,fx_rate,fx_source,fx_quoted_at,amount_brl,description)
 VALUES(p_order_id,p_buyer_user_id,p_merchant_id,'PENDING_PAYMENT',v_rail.currency,'EUR',v_base,v_base-v_final,v_final,
 v_rail.eur_rate,'MANUAL_APPROVED_QUOTE',now(),CASE WHEN v_rail.currency='BRL' THEN v_amount ELSE NULL END,'MBWAY.PRO manual license order');
 INSERT INTO public.platform_order_items(order_id,tier_code,tier_name,quantity,unit_price_eur,discount_eur,final_price_eur,terms_version,commercial_config_snapshot)
 SELECT p_order_id,j->>'code',j->>'name',(j->>'qty')::int,(j->>'original')::numeric,
 (j->>'original')::numeric-(j->>'final')::numeric,(j->>'final')::numeric,j->>'terms',coalesce(j->'config','{}'::jsonb)
 FROM jsonb_array_elements(v_snapshot) j;
 INSERT INTO public.platform_payments(order_id,provider,status,client_transaction_id,amount,currency,manual_rail_id,manual_instructions)
 VALUES(p_order_id,'MANUAL','PENDING','MBP-'||p_order_id::text,v_amount,v_rail.currency,v_rail.id,
   v_rail.destination||jsonb_build_object('network',v_rail.network,'reference','MBP-'||p_order_id::text)) RETURNING * INTO v_payment;
 RETURN jsonb_build_object('created',true,'order_id',p_order_id,'payment_id',v_payment.id,'status','PENDING_PAYMENT',
  'payment_status','PENDING','amount_eur',v_final,'amount',v_amount::text,'currency',v_payment.currency,
  'rail',v_rail.id,'instructions',v_payment.manual_instructions);
END; $$;
REVOKE ALL ON FUNCTION public.create_manual_license_checkout(uuid,uuid,uuid,jsonb,text) FROM public,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_manual_license_checkout(uuid,uuid,uuid,jsonb,text) TO service_role;

CREATE FUNCTION public.declare_manual_license_payment(p_order_id uuid,p_buyer_user_id uuid,p_merchant_id uuid,p_reference text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE v_payment public.platform_payments%rowtype;
BEGIN
 IF length(btrim(coalesce(p_reference,''))) NOT BETWEEN 4 AND 180 THEN RAISE EXCEPTION 'INVALID_REFERENCE' USING ERRCODE='22023'; END IF;
 UPDATE public.platform_payments p SET declared_reference=btrim(p_reference),declared_at=now(),updated_at=now()
 FROM public.platform_orders o WHERE p.order_id=o.id AND o.id=p_order_id AND o.merchant_id=p_merchant_id AND o.buyer_user_id=p_buyer_user_id
  AND o.status='PENDING_PAYMENT' AND p.provider='MANUAL' AND p.status='PENDING' AND p.declared_at IS NULL RETURNING p.* INTO v_payment;
 IF NOT FOUND THEN RAISE EXCEPTION 'ORDER_NOT_PAYABLE_OR_ALREADY_DECLARED' USING ERRCODE='22023'; END IF;
 RETURN jsonb_build_object('order_id',p_order_id,'status','PENDING_REVIEW');
END; $$;
REVOKE ALL ON FUNCTION public.declare_manual_license_payment(uuid,uuid,uuid,text) FROM public,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.declare_manual_license_payment(uuid,uuid,uuid,text) TO service_role;

-- Finance admin attests independent funds verification; payer declaration alone never activates.
create or replace function public.confirm_manual_license_payment(
  p_payment_id uuid,p_provider_transaction_id text,p_verified_amount numeric,p_verified_currency text,
  p_actor uuid,p_reason text
) returns jsonb language plpgsql security invoker set search_path=public,pg_temp
as $$
declare
  v_payment public.platform_payments%rowtype;
  v_order public.platform_orders%rowtype;
  v_ids jsonb;
  v_total integer;
begin
  IF NOT EXISTS(SELECT 1 FROM public.admin_members WHERE user_id=p_actor AND role IN ('SUPER_ADMIN','FINANCE_ADMIN'))
    OR length(btrim(coalesce(p_reason,'')))<12 THEN RAISE EXCEPTION 'FINANCE_REVIEW_REQUIRED' USING ERRCODE='42501'; END IF;
  p_provider_transaction_id:=lower(btrim(p_provider_transaction_id));
  select * into strict v_payment from public.platform_payments where id=p_payment_id for update;
  select * into strict v_order from public.platform_orders where id=v_payment.order_id for update;
  if v_payment.provider <> 'MANUAL' OR v_payment.declared_at IS NULL or p_provider_transaction_id is null or btrim(p_provider_transaction_id)=''
     or (v_payment.provider_transaction_id is not null and v_payment.provider_transaction_id<>p_provider_transaction_id)
     or upper(coalesce(p_verified_currency,''))<>v_payment.currency::text
     or p_verified_amount is distinct from v_payment.amount
     or v_payment.currency::text<>v_order.currency::text then
    raise exception 'VERIFIED_PAYMENT_MISMATCH' using errcode='22023';
  end if;
  if v_payment.status='CONFIRMED' and v_order.status='PAID' then
    select coalesce(jsonb_agg(id order by id),'[]'::jsonb) into v_ids from public.licenses where order_id=v_order.id;
    return jsonb_build_object('status','already_confirmed','order_id',v_order.id,'license_ids',v_ids);
  end if;
  if v_order.status<>'PENDING_PAYMENT' or v_payment.status not in ('PENDING','VERIFYING','FAILED') then
    raise exception 'ORDER_NOT_PAYABLE' using errcode='22023';
  end if;
  select coalesce(sum(quantity),0)::integer into v_total from public.platform_order_items where order_id=v_order.id;
  if v_total not between 1 and 20 then raise exception 'ORDER_ITEMS_INVALID' using errcode='22023'; end if;
  if exists(select 1 from public.platform_order_items where order_id=v_order.id and
    (unit_price_eur<=0 or final_price_eur<=0 or discount_eur<0 or unit_price_eur-discount_eur<>final_price_eur))
    or (select sum(final_price_eur*quantity) from public.platform_order_items where order_id=v_order.id) is distinct from v_order.final_amount_eur then
    raise exception 'ORDER_TOTAL_MISMATCH' using errcode='22023';
  end if;
  insert into public.licenses(public_code,order_id,order_item_id,buyer_user_id,merchant_id,tier_code,status,is_perpetual,activated_at,unit_index)
    select 'MBP-LIC-'||upper(replace(gen_random_uuid()::text,'-','')),v_order.id,i.id,
      v_order.buyer_user_id,v_order.merchant_id,i.tier_code,'ACTIVE',true,now(),u.n
    from public.platform_order_items i cross join lateral generate_series(1,i.quantity) u(n)
    where i.order_id=v_order.id;
  insert into public.merchant_entitlements(license_id,merchant_id,tier_code,processing_enabled,entitlements)
    select l.id,l.merchant_id,l.tier_code,false,i.commercial_config_snapshot
      from public.licenses l join public.platform_order_items i on i.id=l.order_item_id where l.order_id=v_order.id;
  update public.platform_payments set status='CONFIRMED',provider_transaction_id=p_provider_transaction_id,
    reviewed_by=p_actor,review_reason=p_reason,confirmed_at=now(),updated_at=now() where id=v_payment.id;
  update public.platform_orders set status='PAID',paid_at=now(),updated_at=now() where id=v_order.id;
  update public.merchants set status=case when status::text in ('SUSPENDED','REJECTED') then status else 'ACTIVE' end,is_demo=false,updated_at=now()
    where id=v_order.merchant_id;
  select jsonb_agg(id order by id) into v_ids from public.licenses where order_id=v_order.id;
  insert into public.admin_audit_logs(actor_user_id,action,target_type,target_id,after_state,reason)
    values(p_actor,'MANUAL_PAYMENT_CONFIRMED','PLATFORM_ORDER',v_order.id::text,
      jsonb_build_object('payment_id',v_payment.id,'license_ids',v_ids,'merchant_id',v_order.merchant_id),
      p_reason);
  return jsonb_build_object('status','confirmed','order_id',v_order.id,'license_ids',v_ids);
end;
$$;
revoke all on function public.confirm_manual_license_payment(uuid,text,numeric,text,uuid,text) from public,anon,authenticated;
grant execute on function public.confirm_manual_license_payment(uuid,text,numeric,text,uuid,text) to service_role;

