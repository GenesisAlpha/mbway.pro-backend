import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { test } from "node:test";
import { handleBillingRequest } from "./billing.js";
import type { AppConfig } from "./config.js";

const config: AppConfig = {
  port: 4000,
  allowedOrigin: "https://example.test",
  supabaseUrl: "https://database.example.test",
  supabasePublishableKey: "fixture",
  supabaseServiceRoleKey: "fixture",
  misticPayApiBase: "https://payments.example.test",
  misticPayClientId: "fixture",
  misticPayClientSecret: "fixture",
};
const token = "synthetic-test-token-not-a-credential";

for (const scenario of [
  { notice: "COMPLETO", value: "60.00", currency: "BRL", reference: "fixture-payment", status: 200, verified: 1, confirmed: 1 },
  { notice: "COMPLETO", value: "59.99", currency: "BRL", reference: "fixture-payment", status: 409, verified: 1, confirmed: 0 },
  { notice: "COMPLETO", value: "60.00", currency: "EUR", reference: "fixture-payment", status: 409, verified: 1, confirmed: 0 },
  { notice: "COMPLETO", value: "60.00", currency: "BRL", reference: "different-payment", status: 409, verified: 1, confirmed: 0 },
  { notice: "FALHA", value: "60.00", currency: "BRL", reference: "fixture-payment", status: 200, verified: 0, confirmed: 0 },
]) {
  test(`financial verification: ${scenario.notice} ${scenario.value} ${scenario.currency} ${scenario.reference}`, async (context) => {
    let verified = 0;
    let confirmed = 0;
    context.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === "/rest/v1/platform_payments") {
        assert.equal(init?.method, undefined, "unverified notices must not update payment state");
        return Response.json([{
          id: "fixture-id",
          webhook_token_hash: createHash("sha256").update(token).digest("hex"),
          provider_transaction_id: "fixture-payment",
          client_transaction_id: "fixture-order",
          amount: "60.00",
          currency: "BRL",
        }]);
      }
      if (url.pathname === "/transactions/check") {
        ++verified;
        return Response.json({ transaction: {
          transactionState: "COMPLETO", transactionType: "DEPOSITO",
          transactionId: scenario.reference, value: scenario.value, currency: scenario.currency,
        } });
      }
      if (url.pathname === "/rest/v1/webhook_inbox") return Response.json(null);
      assert.equal(url.pathname, "/rest/v1/rpc/confirm_platform_payment");
      ++confirmed;
      const args = JSON.parse(String(init?.body));
      assert.equal(args.p_verified_amount, "60.00");
      assert.equal(args.p_verified_currency, "BRL");
      return Response.json({ status: "confirmed" });
    });

    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({
      transactionId: "fixture-payment", status: scenario.notice,
    }))]), { method: "POST" }) as unknown as IncomingMessage;
    let status;
    const res = {
      writeHead(value: number) { status = value; return this; },
      end() {},
    } as unknown as ServerResponse;
    const url = new URL("/api/webhooks/misticpay", "https://example.test");
    url.searchParams.set("token", token);

    assert.equal(await handleBillingRequest(req, res, config, url), true);
    assert.equal(status, scenario.status);
    assert.equal(verified, scenario.verified);
    assert.equal(confirmed, scenario.confirmed);
  });
}
