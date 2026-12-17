import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppConfig } from "./config.js";
import { parseCart, isCheckoutId, type CartItem } from "./license-cart.js";
import { getMerchantForUser, getUser, SupabaseError } from "./supabase.js";
import {
  createXpayCheckoutSession,
  normalizeLicenseTier,
  resolveStoreWithLimits,
  verifyAndParseXpayWebhook,
  xpayProcessingEnabled,
} from "./xpay-bridge.js";

type Json = Record<string, any>;
const MISTIC_BASE = "https://api.misticpay.com/api";

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body));
}
function fail(res: ServerResponse, status: number, code: string, message: string): void {
  json(res, status, { error: { code, message } });
}
async function body(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) { const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); size += b.length; if (size > 64_000) throw new SupabaseError("Payload too large",413); chunks.push(b); }
  if (!size) return {};
  let parsed:unknown;
  try { parsed=JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new SupabaseError("Invalid JSON body",400); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SupabaseError("Invalid JSON body",400);
  return parsed as Json;
}
async function rawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) { const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); size += b.length; if (size > 1_000_000) throw new SupabaseError("Payload too large",413); chunks.push(b); }
  return Buffer.concat(chunks);
}
function serviceHeaders(config: AppConfig): HeadersInit {
  if (!config.supabaseUrl || !config.supabaseServiceRoleKey) throw new SupabaseError("Trusted database operations are not configured.",503);
  return { apikey: config.supabaseServiceRoleKey, authorization: `Bearer ${config.supabaseServiceRoleKey}`, "content-type":"application/json", accept:"application/json" };
}
async function db(config: AppConfig, path: string, init: RequestInit = {}): Promise<any> {
  const headers = new Headers(serviceHeaders(config)); new Headers(init.headers).forEach((v,k)=>headers.set(k,v));
  const response = await fetch(`${config.supabaseUrl}/rest/v1/${path}`, { ...init, headers, cache:"no-store" });
  const text = await response.text(); const data = text ? (()=>{try{return JSON.parse(text)}catch{return text}})() : null;
  if (!response.ok) throw new SupabaseError(typeof data?.message==="string" ? data.message : "Database request failed.", response.status);
  return data;
}
async function rpc(config: AppConfig, name: string, args: Json): Promise<any> {
  return db(config, `rpc/${name}`, { method:"POST", body:JSON.stringify(args) });
}
function authToken(req: IncomingMessage): string | null {
  const h=req.headers.authorization; return h?.startsWith("Bearer ") ? h.slice(7).trim() : null;
}

async function requireMerchantOwner(userId:string,merchant:Json,config:AppConfig):Promise<void> {
  const memberships=await db(config,`merchant_members?select=role&merchant_id=eq.${merchant.id}&user_id=eq.${userId}&limit=1`);
  if(memberships?.[0]?.role!=="OWNER") throw new SupabaseError("MERCHANT_OWNER_REQUIRED",403);
}

function sha(value:string):string { return createHash("sha256").update(value).digest("hex"); }
function encryptionKey(config: AppConfig):Buffer {
  const raw=config.credentialsEncryptionKey;
  if (!raw) throw new SupabaseError("Credential encryption is not configured.",503);
  const key=/^[a-f0-9]{64}$/i.test(raw) ? Buffer.from(raw,"hex") : Buffer.from(raw,"base64");
  if(key.length!==32) throw new SupabaseError("Credential encryption key must decode to 32 bytes.",503);
  return key;
}
function encrypt(config:AppConfig, value:string):string {
  const iv=randomBytes(12); const cipher=createCipheriv("aes-256-gcm",encryptionKey(config),iv);
  const ciphertext=Buffer.concat([cipher.update(value,"utf8"),cipher.final()]);
  return `v1:${iv.toString("base64") }:${cipher.getAuthTag().toString("base64")}:${ciphertext.toString("base64")}`;
}
function decrypt(config:AppConfig, value:string):string {
  const [version,iv,tag,data]=value.split(":");
  if(version!=="v1"||!iv||!tag||!data) throw new SupabaseError("Stored credential format is invalid.",500);
  const decipher=createDecipheriv("aes-256-gcm",encryptionKey(config),Buffer.from(iv,"base64"));
  decipher.setAuthTag(Buffer.from(tag,"base64"));
  return Buffer.concat([decipher.update(Buffer.from(data,"base64")),decipher.final()]).toString("utf8");
}
async function mistic(config:AppConfig, path:string, payload:Json):Promise<Json> {
  if(!config.misticPayClientId||!config.misticPayClientSecret) throw new SupabaseError("MisticPay is not configured.",503);
  const authorization=Buffer.from(`${config.misticPayClientId}:${config.misticPayClientSecret}`).toString("base64");
  const response=await fetch(`${config.misticPayApiBase||MISTIC_BASE}${path}`,{
    method:"POST",headers:{authorization:`Basic ${authorization}`,"content-type":"application/json"},
    body:JSON.stringify(payload),cache:"no-store",signal:AbortSignal.timeout(15000)
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok) throw new SupabaseError(typeof data.message==="string"?data.message:"MisticPay request failed.",response.status);
  return data as Json;
}
async function merchantContext(req:IncomingMessage,config:AppConfig) {
  const token=authToken(req); if(!token) throw new SupabaseError("Authentication required.",401);
  const user=await getUser(config,token);
  if(!user.email_confirmed_at) throw new SupabaseError("EMAIL_NOT_VERIFIED",403);
  const merchant=await getMerchantForUser(config,token,user.id);
  if(!merchant) throw new SupabaseError("Merchant profile not found.",404);
  return {token,user,merchant};
}
function minorUnits(amount:number,currency:string):number {
  const zero=["BIF","CLP","DJF","GNF","JPY","KMF","KRW","MGA","PYG","RWF","UGX","VND","VUV","XAF","XOF","XPF"];
  return Math.round(amount*(zero.includes(currency.toUpperCase())?1:100));
}
function licenseEngineV2():boolean { return process.env.MBWAY_LICENSE_ENGINE_V2==="true"; }

const manualRails = ["PIX_BRL","IBAN_EUR","IBAN_GBP","USDT_ERC20","USDT_TRC20","USDT_SOLANA","BTC_BITCOIN"];
async function createCheckoutV2(req:IncomingMessage,res:ServerResponse,config:AppConfig):Promise<void> {
  const {user,merchant}=await merchantContext(req,config);
  await requireMerchantOwner(user.id,merchant as Json,config);
  const input=await body(req);
  if(!isCheckoutId(input.request_id)) return fail(res,400,"INVALID_REQUEST_ID","Identificador UUID v4 obrigatório.");
  if(!manualRails.includes(input.rail)) return fail(res,400,"INVALID_RAIL","Seleciona um meio de pagamento disponível.");
  let cart:CartItem[];
  try { cart=parseCart(input.items??[{tier_code:input.tier_code,quantity:1}]); }
  catch { return fail(res,400,"INVALID_CART","Seleciona entre 1 e 20 licenças válidas."); }
  const checkout=await rpc(config,"create_manual_license_checkout",{
    p_order_id:input.request_id,p_buyer_user_id:user.id,p_merchant_id:merchant.id,p_items:cart,p_rail_id:input.rail
  }) as Json;
  const {created,...data}=checkout;
  json(res,created===true?201:200,{data,idempotent_replay:created!==true});
}
async function listManualRails(req:IncomingMessage,res:ServerResponse,config:AppConfig):Promise<void> {
  await merchantContext(req,config);
  const rows=await db(config,"license_billing_rails?select=id,currency,network,rate_expires_at&enabled=eq.true");
  json(res,200,{data:(rows||[]).filter((r:Json)=>r.currency==="EUR"||Date.parse(r.rate_expires_at)>Date.now())});
}
async function declareManual(req:IncomingMessage,res:ServerResponse,config:AppConfig,orderId:string):Promise<void> {
  const {user,merchant}=await merchantContext(req,config);
  await requireMerchantOwner(user.id,merchant as Json,config);
  const input=await body(req);
  if(!isCheckoutId(orderId)||typeof input.reference!=="string"||input.reference.trim().length<4||input.reference.trim().length>180)
    return fail(res,400,"INVALID_REFERENCE","Indica uma referência válida.");
  const data=await rpc(config,"declare_manual_license_payment",{p_order_id:orderId,p_buyer_user_id:user.id,p_merchant_id:merchant.id,p_reference:input.reference});
  json(res,200,{data});
}
async function confirmManual(req:IncomingMessage,res:ServerResponse,config:AppConfig):Promise<void> {
  const token=authToken(req); if(!token) throw new SupabaseError("Authentication required.",401);
  const user=await getUser(config,token);
  if(!user.email_confirmed_at) throw new SupabaseError("EMAIL_NOT_VERIFIED",403);
  const admins=await db(config,`admin_members?select=role&user_id=eq.${user.id}&limit=1`);
  if(!["SUPER_ADMIN","FINANCE_ADMIN"].includes(admins?.[0]?.role)) throw new SupabaseError("FINANCE_REVIEW_REQUIRED",403);
  const input=await body(req);
  if(!isCheckoutId(input.payment_id)||input.verified_funds!==true||
    typeof input.received_amount!=="string"||!/^\d{1,22}(?:\.\d{1,8})?$/.test(input.received_amount)||
    !["BRL","EUR","GBP","USDT","BTC"].includes(input.currency)||
    typeof input.transaction_reference!=="string"||input.transaction_reference.trim().length<4||input.transaction_reference.length>180||
    typeof input.reason!=="string"||input.reason.trim().length<12||input.reason.length>500)
    return fail(res,400,"INVALID_CONFIRMATION","Confirmação independente, referência, montante exato e motivo obrigatórios.");
  const data=await rpc(config,"confirm_manual_license_payment",{p_payment_id:input.payment_id,p_provider_transaction_id:input.transaction_reference,p_verified_amount:input.received_amount,p_verified_currency:input.currency,p_actor:user.id,p_reason:input.reason});
  json(res,200,{data});
}
function brlMinorUnits(value:unknown):bigint|null {
  if(typeof value!=="number"&&typeof value!=="string") return null;
  const match=/^(\d{1,16})(?:\.(\d{1,2})0*)?$/.exec(String(value));
  if(!match?.[1]) return null;
  return BigInt(match[1])*100n+BigInt((match[2]??"").padEnd(2,"0"));
}
async function verifyMisticPayment(payment:Json,config:AppConfig):Promise<void> {
  const providerId=String(payment.provider_transaction_id||payment.client_transaction_id);
  const checked=await mistic(config,"/transactions/check",{transactionId:providerId});
  const tx=(checked.transaction||checked.data?.transaction||checked.data||{}) as Json;
  if(tx.transactionState!=="COMPLETO"||tx.transactionType!=="DEPOSITO") return;
  const expected=brlMinorUnits(payment.amount);
  const received=brlMinorUnits(tx.value);
  if(expected===null||expected===0n||received!==expected||
    String(payment.currency).toUpperCase()!=="BRL"||
    (tx.currency!=null&&String(tx.currency).toUpperCase()!=="BRL")) {
    throw new SupabaseError("O valor ou a moeda não corresponde à encomenda.",409);
  }
  if(tx.transactionId!=null && ![providerId,String(payment.client_transaction_id)].includes(String(tx.transactionId))) {
    throw new SupabaseError("A referência não corresponde à encomenda.",409);
  }
  await rpc(config,"confirm_platform_payment",{
    p_payment_id:payment.id,p_provider_transaction_id:providerId,p_verified_amount:String(tx.value),
    p_verified_currency:"BRL",p_provider_payload:checked
  });
}
async function misticWebhook(req:IncomingMessage,res:ServerResponse,config:AppConfig,url:URL):Promise<void> {
  const token=url.searchParams.get("token")||"";
  if(token.length<32) return fail(res,401,"WEBHOOK_UNAUTHORIZED","Webhook token inválido.");
  const payload=await body(req); const txId=String(payload.transactionId||"");
  if(!txId) return fail(res,400,"INVALID_WEBHOOK","transactionId ausente.");
  const hash=sha(token);
  const rows=await db(config,`platform_payments?select=*&provider=eq.MISTIC_PAY&webhook_token_hash=eq.${hash}&limit=1`);
  const payment=rows?.[0];
  const storedHash=String(payment?.webhook_token_hash??"");
  if(!payment||!/^[a-f0-9]{64}$/.test(storedHash)||!timingSafeEqual(Buffer.from(hash),Buffer.from(storedHash))||
    ![payment.provider_transaction_id,payment.client_transaction_id].some((id)=>id!=null&&String(id)===txId))
    return fail(res,401,"WEBHOOK_UNAUTHORIZED","Webhook não reconhecido.");
  await db(config,"webhook_inbox",{method:"POST",headers:{"prefer":"resolution=ignore-duplicates"},body:JSON.stringify({source_adapter:"MISTIC_PAY",external_event_id:`${txId}:${String(payload.status||"UNKNOWN")}`,event_type:"TRANSACTION_STATUS",payload,signature_verified:false,processing_status:"RECEIVED"})}).catch(()=>{});
  if(payload.status==="COMPLETO") await verifyMisticPayment(payment,config);
  // Unverified failure notifications never change the financial state.
  json(res,200,{received:true});
}

async function reconcileLicenseOrder(req:IncomingMessage,res:ServerResponse,config:AppConfig,url:URL):Promise<void> {
  const {user,merchant}=await merchantContext(req,config);
  const orderId=url.pathname.split("/").at(-2);
  if(!isCheckoutId(orderId)) return fail(res,400,"INVALID_ORDER_ID","Identificador inválido.");
  const payment=await rpc(config,"claim_license_reconciliation",{p_order_id:orderId,p_buyer_user_id:user.id,p_merchant_id:merchant.id});
  if(payment) await verifyMisticPayment(payment,config);
  // Not a confirmation; the merchant must read the authoritative order state.
  json(res,200,{data:{order_id:orderId,checked:Boolean(payment)}});
}
async function orderDetail(req:IncomingMessage,res:ServerResponse,config:AppConfig,url:URL):Promise<void> {
  const {user,merchant}=await merchantContext(req,config);
  const orderId=url.pathname.split("/").pop()||"";
  if(!/^[0-9a-f-]{36}$/i.test(orderId)) return fail(res,400,"INVALID_ORDER_ID","Identificador de encomenda inválido.");
  const orders=await db(config,`platform_orders?select=id,status,currency,base_currency,base_amount,discount_amount,final_amount_eur,amount_brl,fx_rate,created_at,paid_at&id=eq.${orderId}&buyer_user_id=eq.${user.id}&merchant_id=eq.${merchant.id}&limit=1`);
  const order=orders?.[0]; if(!order) return fail(res,404,"ORDER_NOT_FOUND","Encomenda não encontrada.");
  const [items,payments]=await Promise.all([
    db(config,`platform_order_items?select=id,tier_code,tier_name,quantity,unit_price_eur,discount_eur,final_price_eur&order_id=eq.${orderId}`),
    db(config,`platform_payments?select=id,status,amount,currency,pix_copy_paste,pix_qr_code_base64,pix_qr_code_url,confirmed_at,created_at${licenseEngineV2()?",manual_rail_id,manual_instructions,declared_at":""}&order_id=eq.${orderId}&order=created_at.desc&limit=1`)
  ]);
  json(res,200,{data:{...order,items,payment:payments?.[0]||null}});
}



async function paymentMerchantContext(req:IncomingMessage,config:AppConfig):Promise<{merchant:Json}> {
  const key=String(req.headers["x-mbway-api-key"]||"").trim();
  if(!key) {
    const context=await merchantContext(req,config);
    return {merchant:context.merchant as Json};
  }
  if(!key.startsWith("mbp_live_")) throw new SupabaseError("Invalid merchant API key.",401);
  const digest=sha(key);
  const rows=await db(config,`merchant_api_keys?select=id,merchant_id&key_hash=eq.${digest}&status=eq.ACTIVE&limit=1`);
  const record=rows?.[0]; if(!record) throw new SupabaseError("Invalid merchant API key.",401);
  await db(config,`merchant_api_keys?id=eq.${record.id}`,{method:"PATCH",body:JSON.stringify({last_used_at:new Date().toISOString()})});
  const merchants=await db(config,`merchants?select=id,status,is_demo,tier_code,processing_enabled&id=eq.${record.merchant_id}&limit=1`);
  if(!merchants?.[0]) throw new SupabaseError("Merchant account not found.",404);
  return {merchant:merchants[0] as Json};
}
async function issueLicenseKey(req:IncomingMessage,res:ServerResponse,config:AppConfig):Promise<void> {
  const {user,merchant}=await merchantContext(req,config);
  await requireMerchantOwner(user.id,merchant as Json,config);
  const input=await body(req);
  if(!isCheckoutId(input.license_id)) return fail(res,400,"INVALID_LICENSE","Licença inválida.");
  const key=`mbp_live_${randomBytes(32).toString("base64url")}`;
  const metadata=await rpc(config,"rotate_license_api_key",{
    p_license_id:input.license_id,p_merchant_id:merchant.id,p_actor:user.id,p_key_hash:sha(key),
    p_key_prefix:key.slice(0,20),p_label:String(input.label||"License API key").trim().slice(0,80)
  });
  json(res,201,{data:{...metadata,key},warning:"Guarda a chave agora. A chave anterior desta licença foi revogada."});
}
async function merchantApiKeys(req:IncomingMessage,res:ServerResponse,config:AppConfig):Promise<void> {
  const {user,merchant}=await merchantContext(req,config);
  if(req.method==="POST"||req.method==="DELETE") await requireMerchantOwner(user.id,merchant as Json,config);
  if(req.method==="GET") {
    const rows=await db(config,`merchant_api_keys?select=id,label,key_prefix,status,last_used_at,created_at,revoked_at${licenseEngineV2()?",license_id":""}&merchant_id=eq.${merchant.id}&order=created_at.desc`);
    return json(res,200,{data:rows});
  }
  if(req.method==="POST"&&(merchant.status!=="ACTIVE"||merchant.processing_enabled!==true)) throw new SupabaseError("A licença ativa é necessária para emitir chaves de API.",403);
  if(req.method==="GET") { /* metadata only; secret hashes are never returned */ }
  const input=await body(req); const label=String(input.label||"Production API key").trim().slice(0,80)||"Production API key";
  const key=`mbp_live_${randomBytes(32).toString("base64url")}`;
  const rows=await db(config,"merchant_api_keys",{method:"POST",headers:{"prefer":"return=representation"},body:JSON.stringify({
    merchant_id:merchant.id,label,key_prefix:key.slice(0,20),key_hash:sha(key),created_by:user.id,status:"ACTIVE"
  })});
  const record=Array.isArray(rows)?rows[0]:rows;
  json(res,201,{data:{id:record.id,label,key,key_prefix:record.key_prefix,status:record.status,created_at:record.created_at},
    warning:"Esta chave é apresentada apenas uma vez. Guarda-a num gestor de segredos."});
}
async function revokeMerchantApiKey(req:IncomingMessage,res:ServerResponse,config:AppConfig,url:URL):Promise<void> {
  const {user,merchant}=await merchantContext(req,config); await requireMerchantOwner(user.id,merchant as Json,config); const id=url.pathname.split("/").pop()||"";
  if(!/^[0-9a-f-]{36}$/i.test(id)) return fail(res,400,"INVALID_KEY_ID","Identificador de chave inválido.");
  const rows=await db(config,`merchant_api_keys?id=eq.${id}&merchant_id=eq.${merchant.id}&status=eq.ACTIVE`,{method:"PATCH",headers:{"prefer":"return=representation"},body:JSON.stringify({status:"REVOKED",revoked_at:new Date().toISOString()})});
  if(!rows?.length) return fail(res,404,"API_KEY_NOT_FOUND","Chave não encontrada ou já revogada.");
  json(res,200,{data:{id,status:"REVOKED"}});
}

async function listMerchantPayments(req:IncomingMessage,res:ServerResponse,config:AppConfig):Promise<void> {
  const {merchant}=await merchantContext(req,config);
  const rows=await db(config,`payments?select=id,merchant_reference,amount,currency,status,succeeded_at,created_at,metadata&merchant_id=eq.${merchant.id}&order=created_at.desc&limit=100`);
  json(res,200,{data:rows});
}
async function adminBilling(req:IncomingMessage,res:ServerResponse,config:AppConfig):Promise<void> {
  const token=authToken(req); if(!token) throw new SupabaseError("Authentication required.",401);
  const user=await getUser(config,token);
  const admins=await db(config,`admin_members?select=role&user_id=eq.${user.id}&limit=1`);
  const role=admins?.[0]?.role;
  if(!["SUPER_ADMIN","FINANCE_ADMIN","PROVIDER_ADMIN","OPERATIONS_ADMIN","SUPPORT"].includes(String(role))) throw new SupabaseError("ADMIN_REQUIRED",403);
  const orders=await db(config,"platform_orders?select=id,buyer_user_id,merchant_id,status,currency,final_amount_eur,amount_brl,fx_rate,created_at,paid_at&order=created_at.desc&limit=100");
  const ids=(orders||[]).map((o:Json)=>o.id).filter(Boolean);
  const payments=ids.length?await db(config,`platform_payments?select=id,order_id,status,provider,provider_transaction_id,amount,currency,confirmed_at${licenseEngineV2()?",manual_rail_id,declared_reference,declared_at":""}&order_id=in.(${ids.join(",")})`):[];
  const merchants=ids.length?await db(config,`merchants?select=id,display_name,company_name,email&id=in.(${(orders||[]).map((o:Json)=>o.merchant_id).join(",")})`):[];
  const result=(orders||[]).map((o:Json)=>({...o,merchant:(merchants||[]).find((m:Json)=>m.id===o.merchant_id)||null,
    payment:(payments||[]).find((p:Json)=>p.order_id===o.id)||null}));
  json(res,200,{data:result});
}

async function myOrders(req:IncomingMessage,res:ServerResponse,config:AppConfig,url:URL):Promise<void> {
  const {user,merchant}=await merchantContext(req,config);
  if(url.pathname==="/api/licenses/me") {
    const rows=await db(config,`licenses?select=id,public_code,tier_code,status,is_perpetual,activated_at,expires_at,created_at${licenseEngineV2()?",account_reference,order_id,unit_index":""}&buyer_user_id=eq.${user.id}&merchant_id=eq.${merchant.id}&order=created_at.desc`);
    return json(res,200,{data:rows});
  }
  const rows=await db(config,`platform_orders?select=id,status,currency,base_amount,discount_amount,final_amount_eur,amount_brl,fx_rate,created_at,paid_at,platform_order_items(tier_code,tier_name)&buyer_user_id=eq.${user.id}&merchant_id=eq.${merchant.id}&order=created_at.desc`);
  json(res,200,{data:rows});
}
async function connectStripe(req:IncomingMessage,res:ServerResponse,config:AppConfig):Promise<void> {
  const {user,merchant}=await merchantContext(req,config); await requireMerchantOwner(user.id,merchant as Json,config); const input=await body(req);
  const secret=String(input.secret_key||"").trim(); const publishable=String(input.publishable_key||"").trim();
  const webhookSecret=String(input.webhook_secret||"").trim();
  if(!/^sk_(test|live)_[A-Za-z0-9]+$/.test(secret)) return fail(res,400,"INVALID_STRIPE_KEY","Indica uma Stripe Secret Key válida.");
  const accountResponse=await fetch("https://api.stripe.com/v1/account",{headers:{authorization:`Bearer ${secret}`},cache:"no-store"});
  const account=await accountResponse.json() as Json;
  if(!accountResponse.ok) return fail(res,400,"STRIPE_AUTH_FAILED","A Stripe não aceitou esta Secret Key.");
  const secretCipher=encrypt(config,secret); const webhookCipher=webhookSecret?encrypt(config,webhookSecret):null;
  const existing=await db(config,`provider_connections?select=id&merchant_id=eq.${merchant.id}&provider_type=eq.STRIPE&limit=1`);
  const payload={merchant_id:merchant.id,provider_type:"STRIPE",account_label:String(account.business_profile?.name||account.email||"Stripe account"),
    provider_account_id:account.id||null,secret_ciphertext:secretCipher,encryption_key_version:"v1",publishable_key:publishable||null,
    webhook_secret_ciphertext:webhookCipher,default_currency:"BRL",supported_currencies:["BRL","EUR","USD"],
    payment_methods:["CARD"],capabilities:{charges_enabled:Boolean(account.charges_enabled),payouts_enabled:Boolean(account.payouts_enabled),livemode:Boolean(account.livemode)},
    connection_status:account.charges_enabled?"CONNECTED":"DEGRADED",created_by:user.id,updated_by:user.id};
  let result;
  if(existing?.[0]?.id) result=await db(config,`provider_connections?id=eq.${existing[0].id}`,{method:"PATCH",headers:{"prefer":"return=representation"},body:JSON.stringify(payload)});
  else result=await db(config,"provider_connections",{method:"POST",headers:{"prefer":"return=representation"},body:JSON.stringify(payload)});
  json(res,201,{data:{provider:"STRIPE",account_id:account.id,connection_status:payload.connection_status,
    charges_enabled:Boolean(account.charges_enabled),livemode:Boolean(account.livemode),webhook_secret_configured:Boolean(webhookCipher)}});
}
async function providersList(req:IncomingMessage,res:ServerResponse,config:AppConfig):Promise<void> {
  const {merchant}=await merchantContext(req,config);
  const rows=await db(config,`provider_connections?select=id,provider_type,account_label,provider_account_id,default_currency,supported_currencies,payment_methods,capabilities,connection_status,last_health_check_at,created_at&merchant_id=eq.${merchant.id}&order=created_at.desc`);
  json(res,200,{data:rows});
}
async function createMerchantPayment(req:IncomingMessage,res:ServerResponse,config:AppConfig):Promise<void> {
  const {merchant}=await paymentMerchantContext(req,config); const input=await body(req);
  if(merchant.status!=="ACTIVE"||merchant.processing_enabled!==true) return fail(res,403,"PROCESSING_NOT_ENABLED","A conta ainda não está autorizada a processar pagamentos.");
  const amount=Number(input.amount); const currency=String(input.currency||"BRL").toUpperCase();
  const idempotency=String(input.idempotency_key||"").trim(); const reference=String(input.merchant_reference||"").slice(0,120);
  if(!Number.isFinite(amount)||amount<=0||amount>10000000||! /^[A-Z]{3}$/.test(currency)||idempotency.length<8||idempotency.length>128)
    return fail(res,400,"INVALID_PAYMENT","Valor, moeda ou idempotency_key inválidos.");
  const existing=await db(config,`payments?select=id,status,amount,currency,metadata&idempotency_key=eq.${encodeURIComponent(idempotency)}&merchant_id=eq.${merchant.id}&limit=1`);
  if(existing?.[0]) return json(res,200,{data:existing[0],idempotent_replay:true});
  const connections=await db(config,`provider_connections?select=id,secret_ciphertext,publishable_key,capabilities&merchant_id=eq.${merchant.id}&provider_type=eq.STRIPE&connection_status=eq.CONNECTED&limit=1`);
  const connection=connections?.[0]; if(!connection) return fail(res,409,"NO_ACTIVE_PROVIDER","Configure uma conexão Stripe ativa antes de processar pagamentos.");
  const secret=decrypt(config,connection.secret_ciphertext);
  const paymentRows=await db(config,"payments",{method:"POST",headers:{"prefer":"return=representation"},body:JSON.stringify({
    merchant_id:merchant.id,merchant_reference:reference||null,amount,currency,status:"PROCESSING",customer_data:input.customer||{},
    metadata:input.metadata||{},idempotency_key:idempotency
  })});
  const payment=Array.isArray(paymentRows)?paymentRows[0]:paymentRows;
  const decisionRows=await db(config,"routing_decisions",{method:"POST",headers:{"prefer":"return=representation"},body:JSON.stringify({
    payment_id:payment.id,provider_connection_id:connection.id,strategy:"SINGLE",decision_reason:"MVP single active Stripe connection",
    eligibility_snapshot:{currency,merchant_id:merchant.id}
  })});
  const decision=Array.isArray(decisionRows)?decisionRows[0]:decisionRows;
  const attemptRows=await db(config,"payment_attempts",{method:"POST",headers:{"prefer":"return=representation"},body:JSON.stringify({
    payment_id:payment.id,routing_decision_id:decision.id,status:"PROCESSING"
  })});
  const attempt=Array.isArray(attemptRows)?attemptRows[0]:attemptRows;
  const form=new URLSearchParams(); form.set("amount",String(minorUnits(amount,currency)));form.set("currency",currency.toLowerCase());
  form.set("automatic_payment_methods[enabled]","true");form.set("metadata[mbway_payment_id]",String(payment.id));form.set("metadata[merchant_id]",String(merchant.id));
  if(input.customer?.email) form.set("receipt_email",String(input.customer.email));
  const stripe=await fetch("https://api.stripe.com/v1/payment_intents",{method:"POST",headers:{authorization:`Bearer ${secret}`,"content-type":"application/x-www-form-urlencoded","idempotency-key":idempotency},body:form.toString(),cache:"no-store"});
  const result=await stripe.json() as Json;
  if(!stripe.ok) {
    await db(config,`payments?id=eq.${payment.id}`,{method:"PATCH",body:JSON.stringify({status:"FAILED"})}).catch(()=>{});
    await db(config,`payment_attempts?id=eq.${attempt.id}`,{method:"PATCH",body:JSON.stringify({status:"FAILED",response_summary:{error:result.code||"stripe_error"}})}).catch(()=>{});
    return fail(res,502,"PROVIDER_PAYMENT_FAILED","O provider não conseguiu criar o pagamento.");
  }
  const status=result.status==="succeeded"?"SUCCEEDED":"REQUIRES_ACTION";
  await db(config,`payment_attempts?id=eq.${attempt.id}`,{method:"PATCH",body:JSON.stringify({internal_provider_reference:result.id,status,response_summary:{provider:"STRIPE",status:result.status},completed_at:new Date().toISOString()})});
  await db(config,`payments?id=eq.${payment.id}`,{method:"PATCH",body:JSON.stringify({status,succeeded_at:status==="SUCCEEDED"?new Date().toISOString():null})});
  json(res,201,{data:{payment_id:payment.id,provider:"STRIPE",provider_payment_id:result.id,status,client_secret:result.client_secret,
    amount,currency,merchant_reference:reference||null}});
}
function verifyStripeSignature(raw:Buffer,header:string,secret:string):boolean {
  const parts=header.split(","); const timestamp=parts.find(x=>x.startsWith("t="))?.slice(2);
  const signatures=parts.filter(x=>x.startsWith("v1=")).map(x=>x.slice(3));
  if(!timestamp||!signatures.length||Math.abs(Date.now()/1000-Number(timestamp))>300) return false;
  const expected=createHmac("sha256",secret).update(`${timestamp}.`).update(raw).digest();
  return signatures.some(sig=>{try{const actual=Buffer.from(sig,"hex");return actual.length===expected.length&&timingSafeEqual(actual,expected)}catch{return false}});
}
async function stripeWebhook(req:IncomingMessage,res:ServerResponse,config:AppConfig):Promise<void> {
  const raw=await rawBody(req); const header=String(req.headers["stripe-signature"]||"");
  let event:Json; try{event=JSON.parse(raw.toString("utf8"))}catch{return fail(res,400,"INVALID_WEBHOOK","Invalid JSON.")};
  const object=event?.data?.object||{}; const piId=String(object.id||"");
  if(!piId) return json(res,200,{received:true,ignored:true});
  const attempts=await db(config,`payment_attempts?select=id,payment_id,routing_decision_id&internal_provider_reference=eq.${encodeURIComponent(piId)}&limit=1`);
  const attempt=attempts?.[0]; if(!attempt) return json(res,200,{received:true,unmatched:true});
  const decisions=await db(config,`routing_decisions?select=provider_connection_id&id=eq.${attempt.routing_decision_id}&limit=1`);
  const connectionId=decisions?.[0]?.provider_connection_id;
  const conns=await db(config,`provider_connections?select=webhook_secret_ciphertext&id=eq.${connectionId}&limit=1`);
  const cipher=conns?.[0]?.webhook_secret_ciphertext;
  if(!cipher) return fail(res,503,"WEBHOOK_SECRET_NOT_CONFIGURED","Stripe webhook secret not configured.");
  const secret=decrypt(config,cipher);
  if(!verifyStripeSignature(raw,header,secret)) return fail(res,401,"INVALID_STRIPE_SIGNATURE","Stripe signature invalid.");
  await db(config,"webhook_inbox",{method:"POST",headers:{"prefer":"resolution=ignore-duplicates"},body:JSON.stringify({source_adapter:"STRIPE",external_event_id:String(event.id||piId),event_type:String(event.type||"UNKNOWN"),payload:event,signature_verified:true,processing_status:"RECEIVED"})}).catch(()=>{});
  const succeeded=event.type==="payment_intent.succeeded";
  const failed=["payment_intent.payment_failed","payment_intent.canceled"].includes(String(event.type));
  if(succeeded||failed) {
    const status=succeeded?"SUCCEEDED":"FAILED";
    await db(config,`payments?id=eq.${attempt.payment_id}`,{method:"PATCH",body:JSON.stringify({status,succeeded_at:succeeded?new Date().toISOString():null})});
    await db(config,`payment_attempts?id=eq.${attempt.id}`,{method:"PATCH",body:JSON.stringify({status,completed_at:new Date().toISOString(),response_summary:{stripe_event:event.type,event_id:event.id}})});
  }
  json(res,200,{received:true});
}
async function createXpayBridgedPayment(req: IncomingMessage, res: ServerResponse, config: AppConfig): Promise<void> {
  const apiKey = String(req.headers["x-mbway-api-key"] || "").trim();
  if (!apiKey) return fail(res, 401, "API_KEY_REQUIRED", "Forneça a chave da licença no header x-mbway-api-key.");

  const keys = await db(
    config,
    `merchant_api_keys?select=id,merchant_id,license_id,status&key_hash=eq.${sha(apiKey)}&status=eq.ACTIVE&limit=1`,
  );
  const keyRow = keys?.[0];
  if (!keyRow) return fail(res, 401, "INVALID_API_KEY", "Chave de API inválida ou revogada.");

  // Strict fail-closed: key MUST be bound to an active license owned by this merchant. Never accept client tier fallback.
  if (!keyRow.license_id) {
    return fail(res, 403, "LICENSE_REQUIRED", "Esta chave não está associada a uma licença ativa.");
  }

  const licenses = await db(
    config,
    `licenses?select=id,merchant_id,status,tier_code&id=eq.${keyRow.license_id}&merchant_id=eq.${keyRow.merchant_id}&limit=1`,
  );
  const lic = licenses?.[0];
  if (!lic || lic.status !== "ACTIVE") {
    return fail(res, 403, "LICENSE_INACTIVE", "A licença associada a esta chave não está ativa.");
  }

  const normalizedTier = normalizeLicenseTier(String(lic.tier_code || ""));
  if (!normalizedTier) {
    return fail(res, 403, "LICENSE_TIER_UNSUPPORTED", "Licença sem configuração de processamento autorizada.");
  }

  const input = await body(req);
  const amount = Number(input.amount);
  const currency = String(input.currency || "EUR").trim().toUpperCase();
  const idempotency = String(req.headers["idempotency-key"] || input.idempotency_key || "").trim();
  const reference = String(input.reference || `MBW-${randomUUID().slice(0, 12)}`).trim().slice(0, 80);
  if (!Number.isFinite(amount) || amount <= 0 || !/^[A-Z]{3}$/.test(currency)) {
    return fail(res, 400, "INVALID_AMOUNT", "Indique um montante positivo e uma moeda ISO-4217 válida.");
  }
  if (!idempotency || idempotency.length < 8 || idempotency.length > 120) {
    return fail(res, 400, "IDEMPOTENCY_KEY_REQUIRED", "Indique um header idempotency-key válido.");
  }

  // Concurrency-safe reservation + idempotency replay via PostgreSQL advisory lock RPC
  let reserved: Json;
  try {
    reserved = (await rpc(config, "reserve_mbway_payment", {
      p_merchant_id: keyRow.merchant_id,
      p_license_id: lic.id,
      p_tier_code: normalizedTier,
      p_amount: amount,
      p_currency: currency,
      p_reference: reference,
      p_idempotency_key: idempotency,
      p_daily_limit_eur: 200,
    })) as Json;
  } catch (err) {
    // Fallback if DB still has legacy claim.role check before migration 0016 is applied
    if (!(err instanceof SupabaseError) || !String(err.message).includes("SERVICE_ROLE_REQUIRED")) {
      throw err;
    }
    const existing = await db(
      config,
      `payments?select=*&merchant_id=eq.${keyRow.merchant_id}&idempotency_key=eq.${encodeURIComponent(idempotency)}&limit=1`,
    );
    if (existing?.[0]) {
      reserved = {
        replayed: true,
        payment: existing[0],
        settlement_mode: existing[0].settlement_mode || "D3",
        d0_overflow: Boolean(existing[0].metadata?.d0_overflow),
      };
    } else {
      let todayVolumeEur = 0;
      if (normalizedTier === "D0_LIMITED" && currency === "EUR") {
        const startOfDayUtc = new Date();
        startOfDayUtc.setUTCHours(0, 0, 0, 0);
        const recent = await db(
          config,
          `payments?select=amount&license_id=eq.${lic.id}&currency=eq.EUR&status=in.(PROCESSING,PENDING,REQUIRES_ACTION,SUCCEEDED)&created_at=gte.${encodeURIComponent(startOfDayUtc.toISOString())}`,
        );
        if (Array.isArray(recent)) {
          todayVolumeEur = recent.reduce((acc, row) => acc + Number(row.amount || 0), 0);
        }
      }
      const routePreview = resolveStoreWithLimits(normalizedTier, todayVolumeEur, amount);
      if (!routePreview) {
        return fail(res, 503, "PROCESSING_UNAVAILABLE", "O processamento não está disponível para esta licença neste momento.");
      }
      const inserted = await db(config, "payments", {
        method: "POST",
        headers: { prefer: "return=representation" },
        body: JSON.stringify({
          merchant_id: keyRow.merchant_id,
          license_id: lic.id,
          settlement_mode: routePreview.settlementMode,
          amount,
          currency,
          status: "PROCESSING",
          merchant_reference: reference,
          idempotency_key: idempotency,
          metadata: {
            license_id: lic.id,
            tier_code: normalizedTier,
            settlement_mode: routePreview.settlementMode,
            d0_overflow: routePreview.d0OverflowApplied,
            today_volume_eur_before: todayVolumeEur,
          },
        }),
      });
      reserved = {
        replayed: false,
        payment: Array.isArray(inserted) ? inserted[0] : inserted,
        settlement_mode: routePreview.settlementMode,
        d0_overflow: routePreview.d0OverflowApplied,
        today_volume_eur_before: todayVolumeEur,
      };
    }
  }

  const payment = reserved.payment as Json;
  const settlementMode = (reserved.settlement_mode === "D0" ? "D0" : "D3") as "D0" | "D3";

  if (reserved.replayed === true) {
    return json(res, 200, {
      data: {
        payment_id: payment.id,
        status: payment.status,
        checkout_url: null,
        amount: Number(payment.amount),
        currency: payment.currency,
        merchant_reference: payment.merchant_reference,
        settlement_mode: settlementMode,
      },
      idempotent_replay: true,
    });
  }

  const routed = resolveStoreWithLimits(
    normalizedTier,
    reserved.d0_overflow === true ? 200 : Number(reserved.today_volume_eur_before ?? 0),
    amount,
  );
  if (!routed) {
    await db(config, `payments?id=eq.${payment.id}`, { method: "PATCH", body: JSON.stringify({ status: "FAILED" }) }).catch(() => {});
    return fail(res, 503, "PROCESSING_UNAVAILABLE", "O processamento não está disponível para esta licença neste momento.");
  }

  const amountMinor = Math.round(amount * 100);

  const upstream = await createXpayCheckoutSession(
    {
      apiKey: routed.apiKey,
      storeCode: routed.mapping.storeCode,
      tier: normalizedTier,
      amountMinor,
      currency,
      reference,
      idempotencyKey: idempotency,
      customerEmail: input.customer?.email ? String(input.customer.email) : undefined,
      customerName: input.customer?.name ? String(input.customer.name) : undefined,
      metadata: {
        mbway_payment_id: String(payment.id),
        mbway_merchant_id: String(keyRow.merchant_id),
        mbway_license_id: String(lic.id),
      },
    },
    config,
  );

  // Uncertain outcome (timeout / 5xx): mark PENDING + reconciliation_required, NEVER encourage duplicate charge
  if (upstream.uncertain) {
    await db(config, `payments?id=eq.${payment.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "PENDING", reconciliation_required: true }),
    }).catch(() => {});
    await db(config, "payment_attempts", {
      method: "POST",
      body: JSON.stringify({
        payment_id: payment.id,
        status: "PENDING",
        error_code_internal: upstream.internalErrorCode ?? "UNCERTAIN_OUTCOME",
        response_summary: { reconciliation_required: true },
      }),
    }).catch(() => {});
    return json(res, 202, {
      data: {
        payment_id: payment.id,
        status: "PENDING",
        reconciliation_required: true,
        amount,
        currency,
        merchant_reference: reference,
        settlement_mode: routed.settlementMode,
      },
    });
  }

  if (!upstream.ok || !upstream.sessionId) {
    await db(config, `payments?id=eq.${payment.id}`, { method: "PATCH", body: JSON.stringify({ status: "FAILED" }) }).catch(() => {});
    await db(config, "payment_attempts", {
      method: "POST",
      body: JSON.stringify({
        payment_id: payment.id,
        status: "FAILED",
        error_code_internal: upstream.internalErrorCode ?? "PAYMENT_REJECTED",
        completed_at: new Date().toISOString(),
      }),
    }).catch(() => {});
    return fail(res, 422, "PAYMENT_CREATE_FAILED", "Não foi possível iniciar o pagamento. Verifique os dados e tente novamente.");
  }

  await db(config, `payments?id=eq.${payment.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "REQUIRES_ACTION", external_session_id: upstream.sessionId }),
  }).catch(() => {});

  await db(config, "payment_attempts", {
    method: "POST",
    body: JSON.stringify({
      payment_id: payment.id,
      internal_provider_reference: upstream.sessionId,
      status: "REQUIRES_ACTION",
      response_summary: { checkout_url: upstream.checkoutUrl ?? null, settlement_mode: routed.settlementMode },
    }),
  }).catch(() => {});

  // Never expose internal provider names, Store codes, credentials, or internal errors to merchant
  json(res, 201, {
    data: {
      payment_id: payment.id,
      status: "REQUIRES_ACTION",
      checkout_url: upstream.checkoutUrl ?? null,
      amount,
      currency,
      merchant_reference: reference,
      settlement_mode: routed.settlementMode,
    },
  });
}

async function xpayWebhook(req: IncomingMessage, res: ServerResponse, config: AppConfig): Promise<void> {
  const secret = (config.xpayWebhookSecret ?? process.env.MBWAY_XPAY_WEBHOOK_SECRET ?? "").trim();
  if (!secret) return fail(res, 503, "WEBHOOK_NOT_CONFIGURED", "Webhook indisponível.");

  const raw = await rawBody(req);
  const sig = String(req.headers["x-xpay-signature"] || "");
  const verified = verifyAndParseXpayWebhook(raw, sig, secret);
  if (!verified.valid) {
    return fail(res, 401, "INVALID_WEBHOOK_SIGNATURE", "Assinatura inválida ou expirada.");
  }

  const { payload, deterministicEventId } = verified;

  // Idempotent dedupe via webhook_inbox unique index (source_adapter, external_event_id)
  const existingInbox = await db(
    config,
    `webhook_inbox?select=id,processing_status&source_adapter=eq.XPAY&external_event_id=eq.${encodeURIComponent(deterministicEventId)}&limit=1`,
  );
  if (existingInbox?.[0]?.processing_status === "PROCESSED") {
    return json(res, 200, { received: true, duplicate: true });
  }

  await db(config, "webhook_inbox", {
    method: "POST",
    headers: { prefer: "resolution=ignore-duplicates" },
    body: JSON.stringify({
      source_adapter: "XPAY",
      external_event_id: deterministicEventId,
      event_type: payload.event,
      payload,
      signature_verified: true,
      processing_status: "RECEIVED",
    }),
  }).catch(() => {});

  // Lookup payment strictly by merchant_reference (created by MBWAY)
  const payments = await db(
    config,
    `payments?select=id,amount,currency,status,merchant_reference&merchant_reference=eq.${encodeURIComponent(payload.merchant_reference)}&limit=1`,
  );
  const payment = payments?.[0];
  if (!payment) {
    return json(res, 200, { received: true, unmatched: true });
  }

  // Verify exact minor amount & currency before confirming any state transition
  const expectedMinor = Math.round(Number(payment.amount) * 100);
  if (payload.amount !== expectedMinor || payload.currency !== String(payment.currency).trim().toUpperCase()) {
    await db(config, `payments?id=eq.${payment.id}`, {
      method: "PATCH",
      body: JSON.stringify({ reconciliation_required: true }),
    }).catch(() => {});
    return json(res, 200, { received: true, reconciliation_required: true });
  }

  // Terminal-state guard: never overwrite SUCCEEDED or REFUNDED
  if (["SUCCEEDED", "REFUNDED"].includes(String(payment.status))) {
    await db(
      config,
      `webhook_inbox?source_adapter=eq.XPAY&external_event_id=eq.${encodeURIComponent(deterministicEventId)}`,
      { method: "PATCH", body: JSON.stringify({ processing_status: "PROCESSED" }) },
    ).catch(() => {});
    return json(res, 200, { received: true, duplicate: true });
  }

  const succeeded = payload.status === "succeeded" || payload.event === "payment.succeeded";
  const failed = payload.status === "failed" || payload.event === "payment.failed";
  const cancelled = payload.status === "canceled" || payload.event === "payment.canceled";

  if (succeeded || failed || cancelled) {
    const nextStatus = succeeded ? "SUCCEEDED" : cancelled ? "CANCELLED" : "FAILED";
    await db(config, `payments?id=eq.${payment.id}&status=not.in.(SUCCEEDED,REFUNDED)`, {
      method: "PATCH",
      body: JSON.stringify({
        status: nextStatus,
        reconciliation_required: false,
        succeeded_at: succeeded ? new Date().toISOString() : null,
      }),
    });
    await db(config, `payment_attempts?payment_id=eq.${payment.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        status: nextStatus,
        completed_at: new Date().toISOString(),
        response_summary: { event: payload.event, transaction_id: payload.transaction_id },
      }),
    }).catch(() => {});
    await db(
      config,
      `webhook_inbox?source_adapter=eq.XPAY&external_event_id=eq.${encodeURIComponent(deterministicEventId)}`,
      { method: "PATCH", body: JSON.stringify({ processing_status: "PROCESSED" }) },
    ).catch(() => {});
  }

  json(res, 200, { received: true, matched: true });
}

export async function handleBillingRequest(req:IncomingMessage,res:ServerResponse,config:AppConfig,url:URL):Promise<boolean> {
  const path=url.pathname;
  try {
    if(req.method==="POST"&&path==="/api/billing/checkout"){if(licenseEngineV2()) await createCheckoutV2(req,res,config); else fail(res,503,"LICENSE_ENGINE_NOT_READY","Aquisição de licenças temporariamente indisponível.");return true;}
    if(req.method==="GET"&&path==="/api/billing/rails"){if(licenseEngineV2()) await listManualRails(req,res,config);else json(res,200,{data:[]});return true;}
    if(req.method==="POST"&&path==="/api/admin/billing/confirm-manual"){if(licenseEngineV2()) await confirmManual(req,res,config);else fail(res,503,"LICENSE_ENGINE_NOT_READY","Indisponível.");return true;}
    if(req.method==="POST"&&/^\/api\/billing\/orders\/[a-f0-9-]{36}\/declare$/i.test(path)){if(licenseEngineV2()) await declareManual(req,res,config,path.split("/")[4]!);else fail(res,503,"LICENSE_ENGINE_NOT_READY","Indisponível.");return true;}
    if(req.method==="POST"&&/^\/api\/billing\/orders\/[a-f0-9-]{36}\/reconcile$/i.test(path)){if(!licenseEngineV2()) fail(res,503,"RECONCILIATION_NOT_AVAILABLE","Verificação temporariamente indisponível.");else await reconcileLicenseOrder(req,res,config,url);return true;}
    if(req.method==="GET"&&path==="/api/billing/orders"){await myOrders(req,res,config,url);return true;}
    if(req.method==="GET"&&path.startsWith("/api/billing/orders/")&&(path.split("/").pop()||"").length===36){await orderDetail(req,res,config,url);return true;}
    if(req.method==="GET"&&path==="/api/licenses/me"){await myOrders(req,res,config,url);return true;}
    if(req.method==="GET"&&path==="/api/licenses/balances"){
      const {merchant}=await merchantContext(req,config);
      const rows=await db(config,`license_virtual_balances?merchant_id=eq.${merchant.id}&order=tier_code.asc`);
      json(res,200,{data:rows});
      return true;
    }
    if(req.method==="POST"&&path==="/api/webhooks/misticpay"){await misticWebhook(req,res,config,url);return true;}
    if(req.method==="POST"&&path==="/api/webhooks/xpay"){await xpayWebhook(req,res,config);return true;}
    if(req.method==="POST"&&path==="/api/providers/stripe/connect"){fail(res,410,"PROVIDER_SETUP_RETIRED","A configuração direta de meios de pagamento não está disponível nesta fase.");return true;}
    if(req.method==="GET"&&path==="/api/providers"){fail(res,410,"PROVIDER_SETUP_RETIRED","A configuração direta de meios de pagamento não está disponível nesta fase.");return true;}
    if(req.method==="POST"&&path==="/api/merchant/api-keys"){if(licenseEngineV2()) await issueLicenseKey(req,res,config); else fail(res,503,"LICENSE_KEY_PROVISIONING_PENDING","A emissão de chaves por licença ainda não está disponível.");return true;}
    if(req.method==="GET"&&path==="/api/merchant/api-keys"){await merchantApiKeys(req,res,config);return true;}
    if(req.method==="DELETE"&&path.startsWith("/api/merchant/api-keys/")){await revokeMerchantApiKey(req,res,config,url);return true;}
    if(req.method==="GET"&&path==="/api/payments"){await listMerchantPayments(req,res,config);return true;}
    if(req.method==="POST"&&path==="/api/payments"){if(xpayProcessingEnabled()) await createXpayBridgedPayment(req,res,config); else fail(res,503,"PROCESSING_NOT_AVAILABLE","O processamento de clientes finais ainda não está disponível.");return true;}
    if(req.method==="GET"&&path==="/api/admin/billing"){await adminBilling(req,res,config);return true;}
    if(req.method==="POST"&&path==="/api/webhooks/stripe"){await stripeWebhook(req,res,config);return true;}
    return false;
  } catch(error) {
    const status=error instanceof SupabaseError?error.status:500;
    const code=status===401?"UNAUTHORIZED":status===403?"FORBIDDEN":status===404?"NOT_FOUND":status===503?"SERVICE_UNAVAILABLE":status===400?"INVALID_REQUEST":"INTERNAL_ERROR";
    const message=status>=500&&status!==503?"Não foi possível concluir a operação.":error instanceof Error?error.message:"Unexpected error";
    fail(res,status,code,message); return true;
  }
}
