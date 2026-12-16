import { createHmac, timingSafeEqual } from "node:crypto";
import type { AppConfig } from "./config.js";

export type MbwayLicenseTier = "D0_LIMITED" | "D0_UNLIMITED" | "D3_UNLIMITED";

export interface XpayStoreMapping {
  tier: MbwayLicenseTier;
  storeCode: "D0Limited" | "D0Unlimited" | "D3Unlimited";
  envKeyName: "XPAY_STORE_KEY_D0_LIMITED" | "XPAY_STORE_KEY_D0_UNLIMITED" | "XPAY_STORE_KEY_D3_UNLIMITED";
  dailyLimitEur: number | null;
}

export const LICENSE_TO_XPAY_STORE: Record<MbwayLicenseTier, XpayStoreMapping> = {
  D0_LIMITED: {
    tier: "D0_LIMITED",
    storeCode: "D0Limited",
    envKeyName: "XPAY_STORE_KEY_D0_LIMITED",
    dailyLimitEur: 200,
  },
  D0_UNLIMITED: {
    tier: "D0_UNLIMITED",
    storeCode: "D0Unlimited",
    envKeyName: "XPAY_STORE_KEY_D0_UNLIMITED",
    dailyLimitEur: null,
  },
  D3_UNLIMITED: {
    tier: "D3_UNLIMITED",
    storeCode: "D3Unlimited",
    envKeyName: "XPAY_STORE_KEY_D3_UNLIMITED",
    dailyLimitEur: null,
  },
};

export function normalizeLicenseTier(raw: string): MbwayLicenseTier | null {
  const norm = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (norm === "D0LIMITED") return "D0_LIMITED";
  if (norm === "D0UNLIMITED") return "D0_UNLIMITED";
  if (norm === "D3UNLIMITED") return "D3_UNLIMITED";
  return null;
}

export function resolveXpayStoreForTier(
  rawTier: string,
  env: NodeJS.ProcessEnv = process.env,
): { mapping: XpayStoreMapping; apiKey: string } | null {
  const tier = normalizeLicenseTier(rawTier);
  if (!tier) return null;
  const mapping = LICENSE_TO_XPAY_STORE[tier];
  const apiKey = (env[mapping.envKeyName] ?? "").trim();
  if (!apiKey) return null;
  return { mapping, apiKey };
}

export function xpayProcessingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.MBWAY_XPAY_PROCESSING_ENABLED ?? "false").trim().toLowerCase() === "true";
}

export interface CreateXpaySessionInput {
  tier: string;
  amountMinor: number;
  currency: string;
  reference: string;
  idempotencyKey: string;
  customerEmail?: string | undefined;
  customerName?: string | undefined;
  metadata?: Record<string, string> | undefined;
}

export interface CreateXpaySessionResult {
  ok: boolean;
  status: number;
  storeCode?: string;
  sessionId?: string;
  checkoutUrl?: string;
  errorCode?: string;
  errorMessage?: string;
}

export async function createXpayCheckoutSession(
  input: CreateXpaySessionInput,
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<CreateXpaySessionResult> {
  const resolved = resolveXpayStoreForTier(input.tier, env);
  if (!resolved) {
    return {
      ok: false,
      status: 503,
      errorCode: "XPAY_STORE_NOT_CONFIGURED",
      errorMessage: "A Store XPAY correspondente a esta licença não está configurada.",
    };
  }

  const baseUrl = (config.xpayApiBaseUrl ?? env.XPAY_API_BASE_URL ?? "https://api.xpay.expert").replace(/\/$/, "");
  const response = await fetchImpl(`${baseUrl}/api/v1/checkout/session`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": resolved.apiKey,
      "idempotency-key": input.idempotencyKey,
    },
    body: JSON.stringify({
      amount: input.amountMinor,
      currency: input.currency.toUpperCase(),
      reference: input.reference,
      customerEmail: input.customerEmail,
      customerName: input.customerName,
      metadata: {
        ...(input.metadata ?? {}),
        mbway_license_tier: resolved.mapping.tier,
        xpay_store_code: resolved.mapping.storeCode,
      },
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });

  const payload = (await response.json().catch(() => ({}))) as Record<string, any>;
  if (!response.ok || payload?.success === false) {
    return {
      ok: false,
      status: response.status >= 400 ? response.status : 502,
      storeCode: resolved.mapping.storeCode,
      errorCode: payload?.error?.code ?? "XPAY_UPSTREAM_ERROR",
      errorMessage: payload?.error?.message ?? "XPAY não conseguiu criar a sessão de pagamento.",
    };
  }

  const data = payload?.data ?? {};
  return {
    ok: true,
    status: 201,
    storeCode: resolved.mapping.storeCode,
    sessionId: String(data.sessionId ?? data.id ?? ""),
    checkoutUrl: typeof data.checkoutUrl === "string" ? data.checkoutUrl : undefined,
  };
}

export function signXpayWebhookPayload(rawBody: Buffer | string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

export function verifyXpayWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string,
  secret: string,
  timestampHeader?: string,
  nowMs: number = Date.now(),
): boolean {
  const sig = signatureHeader.trim().replace(/^sha256=/i, "");
  if (!/^[a-f0-9]{64}$/i.test(sig) || !secret) return false;

  if (timestampHeader) {
    const ts = Number(timestampHeader);
    if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > 300) {
      return false;
    }
  }

  const expectedHex = signXpayWebhookPayload(rawBody, secret);
  const actual = Buffer.from(sig, "hex");
  const expected = Buffer.from(expectedHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
