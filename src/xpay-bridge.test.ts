import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "./config.js";
import {
  createXpayCheckoutSession,
  normalizeLicenseTier,
  resolveXpayStoreForTier,
  signXpayWebhookPayload,
  verifyXpayWebhookSignature,
  xpayProcessingEnabled,
} from "./xpay-bridge.js";

test("MBWAY license tiers map strictly to XPAY Stores D0Limited, D0Unlimited, D3Unlimited", () => {
  assert.equal(normalizeLicenseTier("D0Limited"), "D0_LIMITED");
  assert.equal(normalizeLicenseTier("D0_UNLIMITED"), "D0_UNLIMITED");
  assert.equal(normalizeLicenseTier("d3-unlimited"), "D3_UNLIMITED");
  assert.equal(normalizeLicenseTier("UNKNOWN_TIER"), null);

  const env = {
    XPAY_STORE_KEY_D0_LIMITED: "xp_test_d0_limited_key",
    XPAY_STORE_KEY_D0_UNLIMITED: "xp_test_d0_unlimited_key",
    XPAY_STORE_KEY_D3_UNLIMITED: "xp_test_d3_unlimited_key",
  };
  const d0l = resolveXpayStoreForTier("D0_LIMITED", env);
  assert.equal(d0l?.mapping.storeCode, "D0Limited");
  assert.equal(d0l?.mapping.dailyLimitEur, 200);

  const d0u = resolveXpayStoreForTier("D0Unlimited", env);
  assert.equal(d0u?.mapping.storeCode, "D0Unlimited");
  assert.equal(d0u?.mapping.dailyLimitEur, null);

  const d3u = resolveXpayStoreForTier("D3Unlimited", env);
  assert.equal(d3u?.mapping.storeCode, "D3Unlimited");
  assert.equal(resolveXpayStoreForTier("D0_LIMITED", {}), null);
});

test("MBWAY → XPAY S2S client creates checkout session using mapped Store key (zero real charges)", async () => {
  let seenUrl = "";
  let seenApiKey = "";
  let seenIdem = "";
  let seenBody: Record<string, any> = {};

  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seenUrl = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string | undefined>;
    seenApiKey = headers["x-api-key"] ?? "";
    seenIdem = headers["idempotency-key"] ?? "";
    seenBody = JSON.parse(String(init?.body));
    return new Response(
      JSON.stringify({
        success: true,
        data: { sessionId: "sess_xpay_test_123", checkoutUrl: "https://checkout.xpay.expert/pay/sess_xpay_test_123" },
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const result = await createXpayCheckoutSession(
    {
      tier: "D3_UNLIMITED",
      amountMinor: 2500,
      currency: "eur",
      reference: "MBW-ORDER-001",
      idempotencyKey: "idem-123",
      customerEmail: "buyer@example.test",
    },
    loadConfig({ XPAY_API_BASE_URL: "https://staging-api.xpay.expert" }),
    { XPAY_STORE_KEY_D3_UNLIMITED: "xp_test_d3_key" },
    fakeFetch,
  );

  assert.equal(result.ok, true);
  assert.equal(result.storeCode, "D3Unlimited");
  assert.equal(result.sessionId, "sess_xpay_test_123");
  assert.equal(seenUrl, "https://staging-api.xpay.expert/api/v1/checkout/session");
  assert.equal(seenApiKey, "xp_test_d3_key");
  assert.equal(seenIdem, "idem-123");
  assert.equal(seenBody.amount, 2500);
  assert.equal(seenBody.currency, "EUR");
  assert.equal(seenBody.metadata.xpay_store_code, "D3Unlimited");
});

test("XPAY → MBWAY webhook HMAC-SHA256 verification enforces signature and replay window", () => {
  const secret = "test-webhook-signing-secret";
  const raw = Buffer.from(JSON.stringify({ event: "payment.succeeded", sessionId: "sess_1" }));
  const sig = signXpayWebhookPayload(raw, secret);
  const nowSec = Math.floor(Date.now() / 1000);

  assert.equal(verifyXpayWebhookSignature(raw, sig, secret, String(nowSec)), true);
  assert.equal(verifyXpayWebhookSignature(raw, `sha256=${sig}`, secret, String(nowSec)), true);
  assert.equal(verifyXpayWebhookSignature(raw, "0".repeat(64), secret, String(nowSec)), false);
  assert.equal(verifyXpayWebhookSignature(raw, sig, secret, String(nowSec - 600)), false);
  assert.equal(xpayProcessingEnabled({}), false);
  assert.equal(xpayProcessingEnabled({ MBWAY_XPAY_PROCESSING_ENABLED: "true" }), true);
});
