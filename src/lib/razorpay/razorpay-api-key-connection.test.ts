import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  connectRazorpayApiKey,
  disconnectRazorpayConnection,
  getConnectionWebhookSecret,
  getRazorpayApiAuth,
  keyIdMode,
  verifyRazorpayConnection,
  RazorpayConnectionError,
  type ConnectRazorpayApiKeyInput,
} from "./razorpay-connection.server.ts";
import { decryptCredential } from "./razorpay-crypto.server.ts";
import { memorySupabase } from "../payments/memory-supabase.test-helper.ts";

const KEY = "RAZORPAY_CREDENTIAL_ENCRYPTION_KEY";
let saved: string | undefined;
beforeEach(() => {
  saved = process.env[KEY];
  process.env[KEY] = randomBytes(32).toString("base64");
});
afterEach(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
});

function razorpay(status = 200) {
  const calls: { url: string; auth: string }[] = [];
  const fetchImpl = (async (input: unknown, init: RequestInit) => {
    calls.push({
      url: String(input),
      auth: (init.headers as Record<string, string>)["Authorization"] ?? "",
    });
    return new Response(JSON.stringify(status === 200 ? { items: [] } : { error: {} }), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const input = (
  overrides: Partial<ConnectRazorpayApiKeyInput> = {},
): ConnectRazorpayApiKeyInput => ({
  organizationId: "org-1",
  businessId: "biz-1",
  mode: "test",
  keyId: "rzp_test_Abc123",
  keySecret: "test-key-secret",
  webhookSecret: "test-webhook-secret-0123456789",
  ...overrides,
});

const code = (expected: string) => (err: unknown) => {
  assert.ok(err instanceof RazorpayConnectionError, String(err));
  assert.equal(err.code, expected);
  return true;
};

describe("keyIdMode", () => {
  test("reads the mode from the key id prefix only", () => {
    assert.equal(keyIdMode("rzp_test_Abc123"), "test");
    assert.equal(keyIdMode("rzp_live_Abc123"), "live");
    for (const bad of ["rzp_test_", "rzp_prod_Abc", "rzp_live_Abc 1", "pk_test_x", ""]) {
      assert.equal(keyIdMode(bad), null, bad);
    }
  });
});

describe("connectRazorpayApiKey", () => {
  test("a live key is refused for the test connection (and vice versa) before calling Razorpay", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [] } });
    const rp = razorpay();
    await assert.rejects(
      connectRazorpayApiKey(m.client, input({ keyId: "rzp_live_Abc123" }), rp.fetchImpl),
      code("MODE_MISMATCH"),
    );
    await assert.rejects(
      connectRazorpayApiKey(m.client, input({ mode: "live" }), rp.fetchImpl),
      code("MODE_MISMATCH"),
    );
    await assert.rejects(
      connectRazorpayApiKey(m.client, input({ keyId: "not-a-key" }), rp.fetchImpl),
      code("INVALID_CREDENTIALS"),
    );
    await assert.rejects(
      connectRazorpayApiKey(m.client, input({ webhookSecret: "  " }), rp.fetchImpl),
      code("INVALID_CREDENTIALS"),
    );
    // 23 characters: one short of the minimum.
    await assert.rejects(
      connectRazorpayApiKey(m.client, input({ webhookSecret: "a".repeat(23) }), rp.fetchImpl),
      code("INVALID_CREDENTIALS"),
    );
    assert.equal(rp.calls.length, 0);
    assert.equal(m.tables["razorpay_connections"]!.length, 0);
  });

  test("keys Razorpay rejects are never stored", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [] } });
    await assert.rejects(
      connectRazorpayApiKey(m.client, input(), razorpay(401).fetchImpl),
      code("INVALID_CREDENTIALS"),
    );
    assert.equal(m.tables["razorpay_connections"]!.length, 0);
  });

  test("working keys are verified with one read-only call and stored encrypted", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [] } });
    const rp = razorpay();
    const { connectionId } = await connectRazorpayApiKey(m.client, input(), rp.fetchImpl);
    assert.deepEqual(
      rp.calls.map((c) => c.url),
      ["https://api.razorpay.com/v1/payments?count=1"],
    );
    const row = m.tables["razorpay_connections"]![0]!;
    assert.equal(row["id"], connectionId);
    assert.equal(row["mode"], "test");
    assert.equal(row["auth_type"], "api_key");
    assert.equal(row["key_id"], "rzp_test_Abc123");
    assert.equal(row["connection_status"], "CONNECTED");
    const stored = JSON.stringify(row);
    assert.doesNotMatch(stored, /test-key-secret|test-webhook-secret-0123456789/);
    assert.deepEqual(JSON.parse(decryptCredential(String(row["encrypted_credentials"]))), {
      keySecret: "test-key-secret",
    });
    assert.equal(
      await getConnectionWebhookSecret(m.client, connectionId),
      "test-webhook-secret-0123456789",
    );
  });

  test("test and live connections live side by side; reconnecting one never touches the other", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [] } });
    const rp = razorpay();
    const test1 = await connectRazorpayApiKey(m.client, input(), rp.fetchImpl);
    const live = await connectRazorpayApiKey(
      m.client,
      input({
        mode: "live",
        keyId: "rzp_live_Xyz789",
        keySecret: "live-secret",
        webhookSecret: "live-webhook-secret-0123456789",
      }),
      rp.fetchImpl,
    );
    const test2 = await connectRazorpayApiKey(
      m.client,
      input({ keyId: "rzp_test_New456", keySecret: "new-secret" }),
      rp.fetchImpl,
    );
    assert.equal(test2.connectionId, test1.connectionId);
    assert.notEqual(live.connectionId, test1.connectionId);
    const rows = m.tables["razorpay_connections"]!;
    assert.equal(rows.length, 2);
    assert.equal(rows.find((r) => r["mode"] === "live")!["key_id"], "rzp_live_Xyz789");
    assert.equal(
      await getConnectionWebhookSecret(m.client, live.connectionId),
      "live-webhook-secret-0123456789",
    );
  });
});

describe("getRazorpayApiAuth", () => {
  async function connected() {
    const m = memorySupabase({ tables: { razorpay_connections: [] } });
    const { connectionId } = await connectRazorpayApiKey(m.client, input(), razorpay().fetchImpl);
    return { m, connectionId };
  }
  const ask = (connectionId: string, over: Record<string, string> = {}) => ({
    connectionId,
    organizationId: "org-1",
    businessId: "biz-1",
    mode: "test" as "test" | "live",
    ...over,
  });

  test("returns Basic auth for the right tenant and mode", async () => {
    const { m, connectionId } = await connected();
    const auth = await getRazorpayApiAuth(m.client, ask(connectionId));
    assert.equal(
      auth.headers["Authorization"],
      `Basic ${Buffer.from("rzp_test_Abc123:test-key-secret").toString("base64")}`,
    );
  });

  test("refuses the other mode, another tenant, and a disconnected connection", async () => {
    const { m, connectionId } = await connected();
    await assert.rejects(
      getRazorpayApiAuth(m.client, ask(connectionId, { mode: "live" })),
      code("MODE_MISMATCH"),
    );
    await assert.rejects(
      getRazorpayApiAuth(m.client, ask(connectionId, { organizationId: "org-OTHER" })),
      code("NOT_FOUND"),
    );
    await assert.rejects(
      getRazorpayApiAuth(m.client, ask(connectionId, { businessId: "biz-OTHER" })),
      code("NOT_FOUND"),
    );
    m.tables["razorpay_connections"]![0]!["use_for_agents"] = true;
    await disconnectRazorpayConnection(m.client, { organizationId: "org-1", connectionId });
    const row = m.tables["razorpay_connections"]![0]!;
    assert.equal(row["encrypted_credentials"], null);
    assert.equal(row["use_for_agents"], false);
    await assert.rejects(getRazorpayApiAuth(m.client, ask(connectionId)), code("REAUTH_REQUIRED"));
  });
});

describe("verifyRazorpayConnection (API key)", () => {
  test("revoked keys move the connection to REAUTH_REQUIRED", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [] } });
    const { connectionId } = await connectRazorpayApiKey(m.client, input(), razorpay().fetchImpl);
    const result = await verifyRazorpayConnection(
      m.client,
      { organizationId: "org-1", connectionId },
      razorpay(401).fetchImpl,
    );
    assert.deepEqual(result, { status: "REAUTH_REQUIRED" });
    assert.equal(m.tables["razorpay_connections"]![0]!["connection_status"], "REAUTH_REQUIRED");
    const healthy = await verifyRazorpayConnection(
      m.client,
      { organizationId: "org-1", connectionId },
      razorpay(200).fetchImpl,
    );
    assert.deepEqual(healthy, { status: "CONNECTED" });
  });
});

describe("replacing a connection never inherits another account's approval or identity", () => {
  test("same key id keeps the AI-agent choice; a different key, or a switch from OAuth, resets it and clears identity", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [] } });
    const rp = razorpay();
    await connectRazorpayApiKey(m.client, input(), rp.fetchImpl);
    const row = () => m.tables["razorpay_connections"]![0]!;
    row()["use_for_agents"] = true;

    await connectRazorpayApiKey(m.client, input({ keySecret: "rotated-secret" }), rp.fetchImpl);
    assert.equal(row()["use_for_agents"], true, "same key id: same account");

    await connectRazorpayApiKey(m.client, input({ keyId: "rzp_test_Other999" }), rp.fetchImpl);
    assert.equal(row()["use_for_agents"], false, "different key: must be chosen again");

    Object.assign(row(), {
      auth_type: "oauth",
      key_id: null,
      razorpay_account_id: "acc_old",
      business_name: "Old Merchant",
      use_for_agents: true,
    });
    await connectRazorpayApiKey(m.client, input(), rp.fetchImpl);
    assert.equal(row()["use_for_agents"], false);
    assert.equal(row()["razorpay_account_id"], null, "no stale OAuth identity");
    assert.equal(row()["business_name"], null);
  });
});
