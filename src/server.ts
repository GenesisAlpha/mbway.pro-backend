import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { hasSupabaseConfig, loadConfig, type AppConfig } from "./config.js";
import { callRpc, getMerchantForUser, getPublicCatalog, getUser, signIn, signUp, SupabaseError } from "./supabase.js";
import { handleBillingRequest } from "./billing.js";

const MAX_BODY_BYTES = 16 * 1024;

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new SupabaseError("Request body is too large.", 413);
    chunks.push(buffer);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new SupabaseError("Request body must be valid JSON.", 400); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SupabaseError("Request body must be a JSON object.", 400);
  }
  return parsed as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, key: string, max = 200): string {
  const value = body[key];
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function bearerToken(request: IncomingMessage): string | null {
  const value = request.headers.authorization;
  if (!value?.startsWith("Bearer ")) return null;
  const token = value.slice(7).trim();
  return token.length > 20 ? token : null;
}

function parseAllowedOrigins(raw: string): Set<string> {
  return new Set(
    raw
      .split(",")
      .map((item) => item.trim().replace(/\/$/, ""))
      .filter(Boolean),
  );
}

function applyCors(request: IncomingMessage, response: ServerResponse, config: AppConfig): boolean {
  const origin = request.headers.origin?.trim().replace(/\/$/, "");
  const allowedOrigins = parseAllowedOrigins(config.allowedOrigin);
  const matched = Boolean(origin && allowedOrigins.has(origin));
  if (origin && matched) {
    response.setHeader("access-control-allow-origin", origin);
    response.setHeader("vary", "Origin");
    response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    response.setHeader("access-control-allow-headers", "authorization, content-type, x-mbway-api-key, idempotency-key");
    response.setHeader("access-control-max-age", "600");
  }
  return matched;
}

function safeAuthError(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof SupabaseError) {
    if (error.message.includes("ADMIN_REQUIRED")) return { status: 403, code: "FORBIDDEN", message: "Não tens permissões para esta operação." };
    if (error.message.includes("EMAIL_NOT_VERIFIED")) return { status: 403, code: "EMAIL_NOT_VERIFIED", message: "Confirma o teu email antes de criar uma reserva." };
    if (error.status === 400 || error.status === 422) {
      return { status: 400, code: "INVALID_REQUEST", message: error.message };
    }
    if (error.status === 401 || error.status === 403) {
      return { status: 401, code: "AUTHENTICATION_FAILED", message: "Email ou palavra-passe inválidos, ou email ainda não confirmado." };
    }
    if (error.status === 429) {
      return { status: 429, code: "RATE_LIMITED", message: "Demasiadas tentativas. Aguarde e tente novamente." };
    }
    if (error.status === 503) {
      return { status: 503, code: "SERVICE_UNAVAILABLE", message: "Serviço temporariamente indisponível." };
    }
    if (error.status === 413) {
      return { status: 413, code: "PAYLOAD_TOO_LARGE", message: error.message };
    }
  }
  return { status: 500, code: "INTERNAL_ERROR", message: "Ocorreu um erro interno. Tente novamente." };
}

export async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  config: AppConfig = loadConfig(),
): Promise<void> {
  const originAllowed = applyCors(request, response, config);
  if (request.method === "OPTIONS") {
    if (!request.headers.origin || originAllowed) {
      response.writeHead(204);
      response.end();
    } else {
      sendJson(response, 403, { error: { code: "ORIGIN_NOT_ALLOWED", message: "Origin not allowed." } });
    }
    return;
  }

  const url = new URL(request.url ?? "/", "http://localhost");
  if (await handleBillingRequest(request, response, config, url)) return;
  if (request.method === "GET" && url.pathname === "/health/live") {
    sendJson(response, 200, { status: "ok", service: "mbway-pro-api", timestamp: new Date().toISOString() });
    return;
  }

  if (request.method === "GET" && url.pathname === "/health/ready") {
    try {
      if (!hasSupabaseConfig(config)) throw new SupabaseError("Supabase is not configured.", 503);
      const plans = await getPublicCatalog(config);
      sendJson(response, 200, {
        status: "ready",
        service: "mbway-pro-api",
        dependencies: { supabase: "connected" },
        public_catalog_items: plans.length,
      });
    } catch {
      sendJson(response, 503, {
        status: "not_ready",
        service: "mbway-pro-api",
        dependencies: { supabase: "unavailable" },
      });
    }
    return;
  }


  try {
    if (request.method === "GET" && url.pathname === "/api/plans") {
      if (!hasSupabaseConfig(config)) throw new SupabaseError("Pricing service is not configured.", 503);
      const plans = await getPublicCatalog(config);
      sendJson(response, 200, { data: { plans } });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/auth/signup") {
      if (!hasSupabaseConfig(config)) throw new SupabaseError("Authentication service is not configured.", 503);
      const body = await readBody(request);
      const email = stringField(body, "email", 254).toLowerCase();
      const password = typeof body.password === "string" ? body.password : "";
      const displayName = stringField(body, "display_name", 120);
      const companyName = stringField(body, "company_name", 160);
      const businessType = stringField(body, "business_type", 100);
      const monthlyVolume = stringField(body, "monthly_volume_band", 80);
      const whatsapp = stringField(body, "whatsapp", 40);
      const telegram = stringField(body, "telegram", 80);
      const phone = stringField(body, "phone", 40);
      const countries = Array.isArray(body.operating_countries)
        ? body.operating_countries.filter((item): item is string => typeof item === "string").slice(0, 20)
        : [];

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new SupabaseError("Indique um endereço de email válido.", 400);
      if (password.length < 10 || password.length > 128) throw new SupabaseError("A palavra-passe deve ter entre 10 e 128 caracteres.", 400);
      if (displayName.length < 2) throw new SupabaseError("Indique o seu nome.", 400);
      if (!whatsapp && !telegram) throw new SupabaseError("Indique um contacto WhatsApp ou Telegram.", 400);

      const result = await signUp(config, {
        email,
        password,
        metadata: {
          display_name: displayName,
          company_name: companyName,
          business_type: businessType,
          monthly_volume_band: monthlyVolume,
          whatsapp,
          telegram,
          phone,
          operating_countries: countries,
        },
      });
      sendJson(response, 201, {
        data: {
          user: result.user ? { id: result.user.id, email: result.user.email } : null,
          session: result.session ? {
            access_token: result.session.access_token,
            refresh_token: result.session.refresh_token,
            expires_at: result.session.expires_at,
            token_type: result.session.token_type,
          } : null,
          confirmation_required: !result.session,
          next_step: result.session ? "DEMO_DASHBOARD" : "CONFIRM_EMAIL",
        },
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/auth/login") {
      if (!hasSupabaseConfig(config)) throw new SupabaseError("Authentication service is not configured.", 503);
      const body = await readBody(request);
      const email = stringField(body, "email", 254).toLowerCase();
      const password = typeof body.password === "string" ? body.password : "";
      if (!email || !password) throw new SupabaseError("Email e palavra-passe são obrigatórios.", 400);
      const session = await signIn(config, email, password);
      sendJson(response, 200, {
        data: {
          access_token: session.access_token,
          refresh_token: session.refresh_token,
          expires_at: session.expires_at,
          token_type: session.token_type,
          user: { id: session.user.id, email: session.user.email },
        },
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/reservations") {
      const token = bearerToken(request);
      if (!token) throw new SupabaseError("Authentication required.", 401);
      const user = await getUser(config, token);
      if (!user.email_confirmed_at) throw new SupabaseError("EMAIL_NOT_VERIFIED", 403);
      const body = await readBody(request);
      const tierCode = stringField(body, "tier_code", 40);
      const quantity = Number(body.quantity ?? 1);
      if (!/^[A-Z0-9_]{3,40}$/.test(tierCode) || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) throw new SupabaseError("Indique um plano e uma quantidade válidos.", 400);
      const data = await callRpc(config, token, "create_merchant_reservation", { p_tier_code: tierCode, p_quantity: quantity });
      sendJson(response, 201, { data }); return;
    }
    if (request.method === "POST" && url.pathname === "/api/reservations/bank-details") {
      const token = bearerToken(request);
      if (!token) throw new SupabaseError("Authentication required.", 401);
      await getUser(config, token);
      const body = await readBody(request);
      const reservationId = stringField(body, "reservation_id", 50);
      if (!/^[0-9a-f-]{36}$/i.test(reservationId)) throw new SupabaseError("Indica uma reserva válida.", 400);
      const data = await callRpc(config, token, "get_reservation_bank_details", { p_reservation_id: reservationId });
      sendJson(response, 200, { data }); return;
    }
    if (request.method === "GET" && url.pathname === "/api/admin/reservations") {
      const token = bearerToken(request);
      if (!token) throw new SupabaseError("Authentication required.", 401);
      await getUser(config, token);
      const data = await callRpc(config, token, "admin_list_reservations", { p_status: url.searchParams.get("status") || null });
      sendJson(response, 200, { data }); return;
    }
    if (request.method === "POST" && url.pathname === "/api/admin/reservations/paid") {
      const token = bearerToken(request);
      if (!token) throw new SupabaseError("Authentication required.", 401);
      await getUser(config, token);
      const body = await readBody(request);
      const reservationId = stringField(body, "reservation_id", 50);
      const amount = Number(body.received_amount);
      const currency = stringField(body, "received_currency", 3).toUpperCase();
      const method = stringField(body, "method", 10).toUpperCase();
      const reason = stringField(body, "reason", 1000);
      if (!/^[0-9a-f-]{36}$/i.test(reservationId) || !Number.isFinite(amount) || amount <= 0 || reason.length < 8) throw new SupabaseError("Dados de confirmação incompletos.", 400);
      const data = await callRpc(config, token, "admin_mark_reservation_paid", { p_reservation_id: reservationId, p_received_amount: amount, p_received_currency: currency, p_method: method, p_reason: reason });
      sendJson(response, 200, { data }); return;
    }
    if (request.method === "POST" && url.pathname === "/api/admin/merchants/activate") {
      const token = bearerToken(request);
      if (!token) throw new SupabaseError("Authentication required.", 401);
      await getUser(config, token);
      const body = await readBody(request);
      const merchantId = stringField(body, "merchant_id", 50);
      const reason = stringField(body, "reason", 1000);
      if (!/^[0-9a-f-]{36}$/i.test(merchantId) || reason.length < 8) throw new SupabaseError("Indica o comerciante e a justificação da ativação.", 400);
      const data = await callRpc(config, token, "admin_activate_merchant", { p_merchant_id: merchantId, p_reason: reason });
      sendJson(response, 200, { data }); return;
    }
    if (request.method === "GET" && url.pathname === "/api/me") {
      if (!hasSupabaseConfig(config)) throw new SupabaseError("Authentication service is not configured.", 503);
      const token = bearerToken(request);
      if (!token) throw new SupabaseError("Authentication required.", 401);
      const user = await getUser(config, token);
      const merchant = await getMerchantForUser(config, token, user.id);
      if (!merchant) {
        sendJson(response, 404, { error: { code: "MERCHANT_NOT_FOUND", message: "Perfil de comerciante não encontrado." } });
        return;
      }
      sendJson(response, 200, {
        data: {
          user: { id: user.id, email: user.email, email_confirmed: Boolean(user.email_confirmed_at) },
          merchant,
          access: merchant.is_demo === true ? "DEMO" : merchant.status,
        },
      });
      return;
    }

    sendJson(response, 404, { error: { code: "NOT_FOUND", message: "The requested resource was not found." } });
  } catch (error) {
    const safe = safeAuthError(error);
    sendJson(response, safe.status, { error: { code: safe.code, message: safe.message } });
  }
}

export function startServer(): void {
  const config = loadConfig();
  const server = createServer((request, response) => {
    void handleRequest(request, response, config);
  });
  server.listen(config.port, "0.0.0.0", () => {
    process.stdout.write(`MBWAY.PRO API listening on port ${config.port}\n`);
  });
}
