import { createHmac, timingSafeEqual } from "node:crypto";
import type { AppConfig } from "./config.js";

export type MbwayLicenseTier = "D0_LIMITED" | "D0_UNLIMITED" | "D3_UNLIMITED";
export type SettlementMode = "D0" | "D3";

export interface XpayStoreMapping {
  tier: MbwayLicenseTier;
  storeCode: "D0Limited" | "D0Unlimited" | "D3Unlimited";
  envKeyName: "XPAY_STORE_KEY_D0_LIMITED" | "XPAY_STORE_KEY_D0_UNLIMITED" | "XPAY_STORE_KEY_D3_UNLIMITED";
  dailyLimitEur: number | null;
  defaultSettlement: SettlementMode;
}

export const LICENSE_TO_XPAY_STORE: Record<MbwayLicenseTier, XpayStoreMapping> = {
  D0_LIMITED: {
    tier: "D0_LIMITED",
    storeCode: "D0Limited",
    envKeyName: "XPAY_STORE_KEY_D0_LIMITED",
    dailyLimitEur: 200,
    defaultSettlement: "D0",
  },
  D0_UNLIMITED: {
    tier: "D0_UNLIMITED",
    storeCode: "D0Unlimited",
    envKeyName: "XPAY_STORE_KEY_D0_UNLIMITED",
    dailyLimitEur: null,
    defaultSettlement: "D0",
  },
  D3_UNLIMITED: {
    tier: "D3_UNLIMITED",
    storeCode: "D3Unlimited",
    envKeyName: "XPAY_STORE_KEY_D3_UNLIMITED",
    dailyLimitEur: null,
    defaultSettlement: "D3",
  },
};

export function normalizeLicenseTier(raw: string): MbwayLicenseTier | null {
  const norm = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (norm === "D0LIMITED") return "D0_LIMITED";
  if (norm === "D0UNLIMITED") return "D0_UNLIMITED";
  if (norm === "D3UNLIMITED") return "D3_UNLIMITED";
  return null;
}

export interface RouteSelectionResult {
  mapping: XpayStoreMapping;
  apiKey: string;
  settlementMode: SettlementMode;
  d0OverflowApplied: boolean;
}

/**
 * Resolves the authoritative XPAY Store for an active MBWAY license.
 * Enforces D0Limited daily cap (200 EUR/day): overflow routes to D3Unlimited (settlement D3).
 */
export function resolveStoreWithLimits(
  tier: MbwayLicenseTier,
  todayVolumeEur: number,
  requestedAmountEur: number,
  env: NodeJS.ProcessEnv = process.env,
): RouteSelectionResult | null {
  const baseMapping = LICENSE_TO_XPAY_STORE[tier];
  let targetMapping = baseMapping;
  let settlementMode: SettlementMode = baseMapping.defaultSettlement;
  let d0OverflowApplied = false;

  if (baseMapping.dailyLimitEur !== null && todayVolumeEur + requestedAmountEur > baseMapping.dailyLimitEur) {
    targetMapping = LICENSE_TO_XPAY_STORE.D3_UNLIMITED;
    settlementMode = "D3";
    d0OverflowApplied = true;
  }

  const apiKey = (env[targetMapping.envKeyName] ?? "").trim();
  if (!apiKey) return null;

  return {
    mapping: targetMapping,
    apiKey,
    settlementMode,
    d0OverflowApplied,
  };
}

export function xpayProcessingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.MBWAY_XPAY_PROCESSING_ENABLED ?? "false").trim().toLowerCase() === "true";
}

export interface CreateXpaySessionInput {
  apiKey: string;
  storeCode: string;
  tier: MbwayLicenseTier;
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
  uncertain: boolean;
  status: number;
  sessionId?: string | undefined;
  checkoutUrl?: string | undefined;
  internalErrorCode?: string | undefined;
}

export async function createXpayCheckoutSession(
  input: CreateXpaySessionInput,
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<CreateXpaySessionResult> {
  const baseUrl = (config.xpayApiBaseUrl ?? env.XPAY_API_BASE_URL ?? "https://api.xpay.expert").replace(/\/$/, "");
  try {
    const response = await fetchImpl(`${baseUrl}/api/v1/checkout/session`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": input.apiKey,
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
          mbway_license_tier: input.tier,
          xpay_store_code: input.storeCode,
        },
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });

    const payload = (await response.json().catch(() => ({}))) as Record<string, any>;

    // 5xx or malformed response = uncertain outcome -> reconciliation, NEVER auto-retry
    if (response.status >= 500) {
      return {
        ok: false,
        uncertain: true,
        status: 502,
        internalErrorCode: String(payload?.error?.code ?? `HTTP_${response.status}`),
      };
    }

    if (!response.ok || payload?.success === false) {
      return {
        ok: false,
        uncertain: false,
        status: response.status >= 400 && response.status < 500 ? 422 : 502,
        internalErrorCode: String(payload?.error?.code ?? "UPSTREAM_REJECTED"),
      };
    }

    const data = payload?.data ?? {};
    const sessionId = String(data.sessionId ?? data.id ?? "").trim();
    if (!sessionId) {
      return { ok: false, uncertain: true, status: 502, internalErrorCode: "MISSING_SESSION_ID" };
    }

    return {
      ok: true,
      uncertain: false,
      status: 201,
      sessionId,
      checkoutUrl: typeof data.checkoutUrl === "string" ? data.checkoutUrl : undefined,
    };
  } catch {
    // Network timeout / abort -> uncertain outcome -> persist PENDING + reconciliation_required
    return {
      ok: false,
      uncertain: true,
      status: 504,
      internalErrorCode: "UPSTREAM_TIMEOUT",
    };
  }
}

export interface XpayWebhookPayload {
  event: string;
  transaction_id: string;
  reference: string;
  merchant_reference: string;
  amount: number;
  currency: string;
  status: string;
  method?: string | undefined;
  timestamp: string;
}

export function signXpayWebhookPayload(rawBody: Buffer | string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

/**
 * Verifies XPAY merchant webhook contract emitted by xpay-backend webhook-dispatcher.ts:
 * - Signature header: x-xpay-signature = hex(HMAC-SHA256(rawBody, secret))
 * - Signed JSON body includes ISO timestamp, protecting timestamp cryptographically
 * - Replay window: ±300 seconds
 * - Deterministic event ID: `${transaction_id}:${event}`
 */
export function verifyAndParseXpayWebhook(
  rawBody: Buffer,
  signatureHeader: string,
  secret: string,
  nowMs: number = Date.now(),
): { valid: true; payload: XpayWebhookPayload; deterministicEventId: string } | { valid: false; reason: string } {
  const sig = signatureHeader.trim().replace(/^sha256=/i, "");
  if (!/^[a-f0-9]{64}$/i.test(sig) || !secret) {
    return { valid: false, reason: "INVALID_SIGNATURE_FORMAT" };
  }

  const expectedHex = signXpayWebhookPayload(rawBody, secret);
  const actual = Buffer.from(sig, "hex");
  const expected = Buffer.from(expectedHex, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { valid: false, reason: "SIGNATURE_MISMATCH" };
  }

  let parsed: Record<string, any>;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return { valid: false, reason: "INVALID_JSON" };
  }

  const event = typeof parsed.event === "string" ? parsed.event.trim() : "";
  const transactionId = typeof parsed.transaction_id === "string" ? parsed.transaction_id.trim() : "";
  const merchantReference = typeof parsed.merchant_reference === "string" ? parsed.merchant_reference.trim() : "";
  const reference = typeof parsed.reference === "string" ? parsed.reference.trim() : "";
  const currency = typeof parsed.currency === "string" ? parsed.currency.trim().toUpperCase() : "";
  const status = typeof parsed.status === "string" ? parsed.status.trim().toLowerCase() : "";
  const timestamp = typeof parsed.timestamp === "string" ? parsed.timestamp.trim() : "";
  const amount = typeof parsed.amount === "number" ? parsed.amount : Number.NaN;

  if (!event || !transactionId || !merchantReference || !/^[A-Z]{3}$/.test(currency) || !Number.isInteger(amount) || amount <= 0 || !timestamp) {
    return { valid: false, reason: "INVALID_PAYLOAD_FIELDS" };
  }

  const tsMs = Date.parse(timestamp);
  if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > 300_000) {
    return { valid: false, reason: "TIMESTAMP_OUT_OF_WINDOW" };
  }

  return {
    valid: true,
    payload: {
      event,
      transaction_id: transactionId,
      reference,
      merchant_reference: merchantReference,
      amount,
      currency,
      status,
      method: typeof parsed.method === "string" ? parsed.method : undefined,
      timestamp,
    },
    deterministicEventId: `${transactionId}:${event}`,
  };
}
