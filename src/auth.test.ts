import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import type { AppConfig } from "./config.js";
import { handleRequest } from "./server.js";

const config: AppConfig = {
  port: 4000,
  supabaseUrl: "https://example.supabase.co",
  supabasePublishableKey: "sb_publishable_test",
  allowedOrigin: "http://localhost:3000",
};

async function withServer(run: (baseUrl: string) => Promise<void>, serverConfig: AppConfig = config): Promise<void> {
  const server = createServer((request, response) => {
    void handleRequest(request, response, serverConfig);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.close();
    await once(server, "close");
  }
}

test("GET /health/live returns service liveness", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/health/live`);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(response.status, 200);
    assert.equal(body.status, "ok");
    assert.equal(body.service, "mbway-pro-api");
  });
});

test("GET /api/me requires a bearer token", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/me`);
    const body = await response.json() as { error?: { code?: string } };
    assert.equal(response.status, 401);
    assert.equal(body.error?.code, "AUTHENTICATION_FAILED");
  });
});

test("signup rejects requests without a WhatsApp or Telegram contact", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "merchant@example.com",
        password: "a-very-long-password",
        display_name: "Test Merchant",
      }),
    });
    const body = await response.json() as { error?: { code?: string; message?: string } };
    assert.equal(response.status, 400);
    assert.equal(body.error?.code, "INVALID_REQUEST");
    assert.match(body.error?.message ?? "", /WhatsApp ou Telegram/);
  });
});

test("CORS only allows the configured frontend origin", async () => {
  await withServer(async (baseUrl) => {
    const allowed = await fetch(`${baseUrl}/health/live`, {
      headers: { origin: "http://localhost:3000" },
    });
    assert.equal(allowed.headers.get("access-control-allow-origin"), "http://localhost:3000");

    const denied = await fetch(`${baseUrl}/health/live`, {
      headers: { origin: "https://unexpected.example" },
    });
    assert.equal(denied.headers.get("access-control-allow-origin"), null);
  });
});

test("CORS supports explicit comma-separated origin allowlist", async () => {
  const multiConfig: AppConfig = {
    port: 4000,
    supabaseUrl: "https://example.supabase.co",
    supabasePublishableKey: "sb_publishable_test",
    allowedOrigin: "https://mbway.pro, https://www.mbway.pro",
  };
  await withServer(async (baseUrl) => {
    const apex = await fetch(`${baseUrl}/health/live`, { headers: { origin: "https://mbway.pro" } });
    assert.equal(apex.headers.get("access-control-allow-origin"), "https://mbway.pro");

    const www = await fetch(`${baseUrl}/health/live`, { headers: { origin: "https://www.mbway.pro" } });
    assert.equal(www.headers.get("access-control-allow-origin"), "https://www.mbway.pro");

    const evil = await fetch(`${baseUrl}/health/live`, { headers: { origin: "https://evil.example" } });
    assert.equal(evil.headers.get("access-control-allow-origin"), null);
  }, multiConfig);
});

test("unknown routes return a generic 404", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/unknown`);
    const body = await response.json() as { error?: { code?: string } };
    assert.equal(response.status, 404);
    assert.equal(body.error?.code, "NOT_FOUND");
  });
});

test("GET /health/ready reports missing Supabase configuration without exposing details", async () => {
  const unconfigured: AppConfig = {
    port: 4000,
    supabaseUrl: null,
    supabasePublishableKey: null,
    allowedOrigin: "http://localhost:3000",
  };
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/health/ready`);
    const body = await response.json() as { status?: string; dependencies?: { supabase?: string } };
    assert.equal(response.status, 503);
    assert.equal(body.status, "not_ready");
    assert.equal(body.dependencies?.supabase, "unavailable");
  }, unconfigured);
});
