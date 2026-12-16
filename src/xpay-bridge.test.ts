import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "./config.js";
import {
  createXpayCheckoutSession,
  normalizeLicenseTier,
  resolveStoreWithLimits,
  signXpayWebhookPayload,
  verifyAndParseXpayWebhook,
  xpayProcessingEnabled,
} from "./xpay-bridge.js";

test("D0Limited enforces 200 EUR/day limit and overflows excess to D3Unlimited (settlement D3)", () => {
  const env = {
    XPAY_STORE_KEY_D0_LIMITED: "xp_test_d0_limited_key",
    XPAY_STORE_KEY_D0_UNLIMITED: "xp_test_d0_unlimited_key",
    XPAY_STORE_KEY_D3_UNLIMITED: "xp_test_d3_unlimited_key",
  };
  assert.equal(normalizeLicenseTier("D0Limited"), "D0_LIMITED");
  assert.equal(normalizeLicenseTier("UNKNOWN_TIER"), null);

  // Within 200 EUR daily limit -> stays D0Limited (D0)
  const within = resolveStoreWithLimits("D0_LIMITED", 150, 50, env);
  assert.equal(within?.mapping.storeCode, "D0Limited");
  assert.equal(within?.settlementMode, "D0");
  assert.equal(within?.d0OverflowApplied, false);

  // Exceeds 200 EUR daily limit -> routes to D3Unlimited (D3)
  const overflow = resolveStoreWithLimits("D0_LIMITED", 180, 30, env);
  assert.equal(overflow?.mapping.storeCode, "D3Unlimited");
  assert.equal(overflow?.settlementMode, "D3");
  assert.equal(overflow?.d0OverflowApplied, true);

  // Missing Store key fails closed
  assert.equal(resolveStoreWithLimits("D0_LIMITED", 0, 50, {}), null);
});

test("MBWAY → XPAY S2S client treats timeouts/5xx as uncertain (reconciliation, never retry)", async () => {
  const timeoutFetch = (async () => {
    throw new Error("ETIMEDOUT");
  }) as unknown as typeof fetch;

  const resTimeout = await createXpayCheckoutSession(
    {
      apiKey: "xp_test_key",
      storeCode: "D3Unlimited",
      tier: "D3_UNLIMITED",
      amountMinor: 2500,
      currency: "EUR",
      reference: "MBW-TIMEOUT-1",
      idempotencyKey: "idem-timeout-1",
    },
    loadConfig({ XPAY_API_BASE_URL: "https://staging-api.xpay.expert" }),
    {},
    timeoutFetch,
  );
  assert.equal(resTimeout.ok, false);
  assert.equal(resTimeout.uncertain, true);

  const okFetch = (async () =>
    new Response(
      JSON.stringify({
        success: true,
        data: { sessionId: "sess_xpay_123", checkoutUrl: "https://checkout.xpay.expert/pay/sess_xpay_123" },
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  const resOk = await createXpayCheckoutSession(
    {
      apiKey: "xp_test_key",
      storeCode: "D3Unlimited",
      tier: "D3_UNLIMITED",
      amountMinor: 2500,
      currency: "EUR",
      reference: "MBW-OK-1",
      idempotencyKey: "idem-ok-1",
    },
    loadConfig({ XPAY_API_BASE_URL: "https://staging-api.xpay.expert" }),
    {},
    okFetch,
  );
  assert.equal(resOk.ok, true);
  assert.equal(resOk.uncertain, false);
  assert.equal(resOk.sessionId, "sess_xpay_123");
});

test("XPAY → MBWAY webhook aligns with xpay-backend dispatcher payload, signed timestamp & deterministic eventId", () => {
  const secret = "test-webhook-signing-secret";
  const nowIso = new Date().toISOString();
  const payloadObj = {
    event: "payment.succeeded",
    transaction_id: "tx_abc123",
    reference: "pi_123",
    merchant_reference: "MBW-ORD-001",
    amount: 2500,
    currency: "EUR",
    status: "succeeded",
    method: "card",
    timestamp: nowIso,
  };
  const raw = Buffer.from(JSON.stringify(payloadObj));
  const sig = signXpayWebhookPayload(raw, secret);

  const ok = verifyAndParseXpayWebhook(raw, sig, secret);
  assert.equal(ok.valid, true);
  if (ok.valid) {
    assert.equal(ok.deterministicEventId, "tx_abc123:payment.succeeded");
    assert.equal(ok.payload.amount, 2500);
    assert.equal(ok.payload.merchant_reference, "MBW-ORD-001");
  }

  // Tampered timestamp breaks signature
  const tampered = Buffer.from(JSON.stringify({ ...payloadObj, timestamp: new Date(Date.now() - 1000).toISOString() }));
  assert.equal(verifyAndParseXpayWebhook(tampered, sig, secret).valid, false);

  // Expired timestamp rejected even with valid signature
  const oldRaw = Buffer.from(JSON.stringify({ ...payloadObj, timestamp: new Date(Date.now() - 600_000).toISOString() }));
  const oldSig = signXpayWebhookPayload(oldRaw, secret);
  const expired = verifyAndParseXpayWebhook(oldRaw, oldSig, secret);
  assert.equal(expired.valid, false);

  assert.equal(xpayProcessingEnabled({}), false);
});
