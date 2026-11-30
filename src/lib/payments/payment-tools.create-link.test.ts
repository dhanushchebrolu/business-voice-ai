import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { create_payment_link } from "./payment-tools.server.ts";
import { encryptCredential } from "../razorpay/razorpay-crypto.server.ts";
import { memorySupabase } from "./memory-supabase.test-helper.ts";

const ENV = ["RAZORPAY_CREDENTIAL_ENCRYPTION_KEY", "RAZORPAY_LIVE_PAYMENT_LINKS_ENABLED"] as const;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV) saved[k] = process.env[k];
  process.env["RAZORPAY_CREDENTIAL_ENCRYPTION_KEY"] = randomBytes(32).toString("base64");
  delete process.env["RAZORPAY_LIVE_PAYMENT_LINKS_ENABLED"];
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function db(opts: { permitted?: boolean; agentMode?: "test" | "live" | null } = {}) {
  const connection = (mode: "test" | "live") => ({
    id: `conn-${mode}`,
    organization_id: "org-1",
    business_id: "biz-1",
    mode,
    auth_type: "api_key",
    key_id: `rzp_${mode}_Abc123`,
    encrypted_credentials: encryptCredential(JSON.stringify({ keySecret: "s" })),
    connection_status: "CONNECTED",
    use_for_agents: opts.agentMode === mode,
  });
  return memorySupabase({
    tables: {
      agent_configs: [
        {
          business_id: "biz-1",
          organization_id: "org-1",
          capabilities: { payment_request: opts.permitted ?? true },
        },
      ],
      razorpay_connections: [connection("test"), connection("live")],
      payment_requests: [],
    },
  });
}

function razorpay() {
  const calls: Record<string, unknown>[] = [];
  const fetchImpl = (async (_input: unknown, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({ id: "plink_1", short_url: "https://rzp.io/i/1", status: "created" }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const INPUT = {
  organizationId: "org-1",
  businessId: "biz-1",
  amountMinorUnits: 20000,
  description: "Consultation fee",
  customerContact: "+919876543210",
  idempotencyKey: "call-1:fee",
};

describe("create_payment_link (agent tool, not yet registered)", () => {
  test("creates a standalone link in the agent connection's mode and returns it without sending", async () => {
    const m = db({ agentMode: "test" });
    const rp = razorpay();
    const result = await create_payment_link(m.client, INPUT, rp.fetchImpl);
    assert.deepEqual(result, {
      success: true,
      data: {
        paymentRequestId: m.tables["payment_requests"]![0]!["id"],
        mode: "test",
        status: "PENDING",
        paymentLinkUrl: "https://rzp.io/i/1",
      },
    });
    const row = m.tables["payment_requests"]![0]!;
    assert.equal(row["source"], "agent");
    assert.equal(row["booking_id"], null);
    assert.equal(row["razorpay_connection_id"], "conn-test");
    assert.deepEqual(rp.calls[0]!["notify"], { sms: false, email: false });
    // Nothing else was written: no WhatsApp message, no notification row.
    assert.deepEqual(Object.keys(m.tables).sort(), [
      "agent_configs",
      "payment_requests",
      "razorpay_connections",
    ]);
  });

  test("a retried call with the same intent returns the same link", async () => {
    const m = db({ agentMode: "test" });
    const rp = razorpay();
    const first = await create_payment_link(m.client, INPUT, rp.fetchImpl);
    const second = await create_payment_link(m.client, INPUT, rp.fetchImpl);
    assert.ok(first.success && second.success);
    assert.equal(second.data.paymentRequestId, first.data.paymentRequestId);
    assert.equal(rp.calls.length, 1);
  });

  test("refused without the payment_request capability, or with no agent connection chosen", async () => {
    const rp = razorpay();
    const denied = await create_payment_link(
      db({ permitted: false, agentMode: "test" }).client,
      INPUT,
      rp.fetchImpl,
    );
    assert.deepEqual(denied.success ? null : denied.error.code, "TOOL_NOT_PERMITTED");
    const none = await create_payment_link(db({ agentMode: null }).client, INPUT, rp.fetchImpl);
    assert.deepEqual(none.success ? null : none.error.code, "MERCHANT_NOT_CONNECTED");
    assert.equal(rp.calls.length, 0);
  });

  test("a live agent connection is refused while live links are switched off", async () => {
    const rp = razorpay();
    const result = await create_payment_link(db({ agentMode: "live" }).client, INPUT, rp.fetchImpl);
    assert.deepEqual(result.success ? null : result.error.code, "LIVE_DISABLED");
    assert.equal(rp.calls.length, 0);
  });
});
