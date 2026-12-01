import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { processRazorpayPaymentWebhook } from "./payment-webhook.server.ts";
import { memorySupabase } from "./memory-supabase.test-helper.ts";

/** Mirrors public.reclaim_payment_webhook_event (20261203090000), without the lease clock. */
function reclaim(args: Record<string, unknown>, tables: Record<string, Record<string, unknown>[]>) {
  const row = (tables["payment_webhook_events"] ?? []).find(
    (r) => r["provider"] === args["_provider"] && r["event_id"] === args["_event_id"],
  );
  if (!row) return "missing";
  if (row["processed_at"]) return "processed";
  if (!row["error"]) return "in_progress";
  row["error"] = null;
  return "claimed";
}

function db(requests: Record<string, unknown>[]) {
  return memorySupabase({
    tables: {
      payment_requests: requests,
      razorpay_connections: [
        { id: "conn-oauth", razorpay_account_id: "acc_merchant_A" },
        { id: "conn-key-A" },
        { id: "conn-key-B" },
      ],
      payment_webhook_events: [],
      bookings: [],
      payment_domain_events: [],
    },
    uniques: [
      {
        table: "payment_webhook_events",
        key: (r) => `${String(r["provider"])}|${String(r["event_id"])}`,
      },
    ],
    rpc: { reclaim_payment_webhook_event: reclaim },
  });
}

function request(id: string, connectionId: string, linkId: string) {
  return {
    id,
    organization_id: "org-1",
    business_id: "biz-1",
    booking_id: null,
    razorpay_connection_id: connectionId,
    provider_payment_link_id: linkId,
    amount_minor_units: 50000,
    currency: "INR",
    status: "PENDING",
    provider_payment_id: null,
  };
}

function paid(linkId: string, accountId?: string): string {
  return JSON.stringify({
    event: "payment_link.paid",
    ...(accountId ? { account_id: accountId } : {}),
    payload: {
      payment_link: { entity: { id: linkId, status: "paid", amount_paid: 50000, currency: "INR" } },
      payment: { entity: { id: "pay_1", status: "captured", amount: 50000, currency: "INR" } },
    },
  });
}

describe("customer-payment webhook: retries", () => {
  test("a delivery whose processing failed is processed again on Razorpay's retry", async () => {
    const m = db([request("pr-1", "conn-oauth", "plink_1")]);
    m.failNext("payment_requests", "update", { message: "connection reset" });
    await assert.rejects(
      processRazorpayPaymentWebhook(m.client, { rawBody: paid("plink_1"), eventId: "evt_1" }, {}),
    );
    const ledger = m.tables["payment_webhook_events"]![0]!;
    assert.equal(ledger["processed_at"], null);
    assert.match(String(ledger["error"]), /connection reset/);

    const retry = await processRazorpayPaymentWebhook(
      m.client,
      { rawBody: paid("plink_1"), eventId: "evt_1" },
      {},
    );
    assert.equal(retry.outcome, "captured");
    assert.equal(m.tables["payment_requests"]![0]!["status"], "CAPTURED");

    const again = await processRazorpayPaymentWebhook(
      m.client,
      { rawBody: paid("plink_1"), eventId: "evt_1" },
      {},
    );
    assert.equal(again.outcome, "duplicate");
  });

  test("a delivery still being processed elsewhere is reported in progress, not applied twice", async () => {
    const m = db([request("pr-1", "conn-oauth", "plink_1")]);
    m.tables["payment_webhook_events"]!.push({
      provider: "razorpay_customer_payment",
      event_id: "evt_1",
      processed_at: null,
      error: null,
    });
    const result = await processRazorpayPaymentWebhook(
      m.client,
      { rawBody: paid("plink_1"), eventId: "evt_1" },
      {},
    );
    assert.equal(result.outcome, "in_progress");
    assert.equal(m.tables["payment_requests"]![0]!["status"], "PENDING");
  });
});

describe("customer-payment webhook: tenant scope", () => {
  test("a per-connection webhook can only touch its own connection's requests", async () => {
    const m = db([request("pr-B", "conn-key-B", "plink_B")]);
    // Merchant A signs (with its own secret) an event naming merchant B's link.
    const result = await processRazorpayPaymentWebhook(
      m.client,
      { rawBody: paid("plink_B"), eventId: "evt_1", connectionId: "conn-key-A" },
      {},
    );
    assert.equal(result.outcome, "no_matching_request");
    assert.equal(m.tables["payment_requests"]![0]!["status"], "PENDING");
  });

  test("per-connection ledgers are separate: merchant A cannot pre-empt merchant B's event id", async () => {
    const m = db([request("pr-B", "conn-key-B", "plink_B")]);
    await processRazorpayPaymentWebhook(
      m.client,
      { rawBody: paid("plink_nothing"), eventId: "evt_same", connectionId: "conn-key-A" },
      {},
    );
    const result = await processRazorpayPaymentWebhook(
      m.client,
      { rawBody: paid("plink_B"), eventId: "evt_same", connectionId: "conn-key-B" },
      {},
    );
    assert.equal(result.outcome, "captured");
  });

  test("on the shared OAuth route, an event for another merchant account is refused", async () => {
    const m = db([request("pr-1", "conn-oauth", "plink_1")]);
    const result = await processRazorpayPaymentWebhook(
      m.client,
      { rawBody: paid("plink_1", "acc_someone_else"), eventId: "evt_1" },
      {},
    );
    assert.equal(result.outcome, "account_mismatch");
    assert.equal(m.tables["payment_requests"]![0]!["status"], "PENDING");

    const ok = await processRazorpayPaymentWebhook(
      m.client,
      { rawBody: paid("plink_1", "acc_merchant_A"), eventId: "evt_2" },
      {},
    );
    assert.equal(ok.outcome, "captured");
  });

  test("a standalone link (no booking) is captured with no booking event", async () => {
    const m = db([request("pr-1", "conn-key-A", "plink_1")]);
    const result = await processRazorpayPaymentWebhook(
      m.client,
      { rawBody: paid("plink_1"), eventId: "evt_1", connectionId: "conn-key-A" },
      {},
    );
    assert.equal(result.outcome, "captured");
    assert.equal(result.domainEvent, undefined);
    assert.equal(m.tables["payment_domain_events"]!.length, 0);
    assert.equal(m.tables["payment_requests"]![0]!["status"], "CAPTURED");
  });
});

describe("customer-payment webhook: data minimisation", () => {
  test("an event matching none of our links keeps no payload", async () => {
    const m = db([request("pr-1", "conn-key-A", "plink_1")]);
    const result = await processRazorpayPaymentWebhook(
      m.client,
      { rawBody: paid("plink_merchants_own"), eventId: "evt_1", connectionId: "conn-key-A" },
      {},
    );
    assert.equal(result.outcome, "no_matching_request");
    assert.deepEqual(m.tables["payment_webhook_events"]![0]!["payload"], {});
  });
});

describe("customer-payment webhook: a worker that dies mid-way", () => {
  test("the event is not marked processed until it was fully handled, so a retry after the lease takes it over", async () => {
    const m = db([request("pr-1", "conn-oauth", "plink_1")]);
    // Record the ledger row at the moment the payment itself is updated.
    let ledgerDuringUpdate: Record<string, unknown> | undefined;
    const client = m.client as unknown as { from: (t: string) => Record<string, unknown> };
    const from = client.from.bind(client);
    client.from = (table: string) => {
      const builder = from(table);
      if (table !== "payment_requests") return builder;
      const update = builder["update"] as (v: unknown) => unknown;
      builder["update"] = (v: unknown) => {
        ledgerDuringUpdate = { ...m.tables["payment_webhook_events"]![0]! };
        return update(v);
      };
      return builder;
    };

    const result = await processRazorpayPaymentWebhook(
      m.client,
      { rawBody: paid("plink_1"), eventId: "evt_1" },
      {},
    );
    assert.equal(result.outcome, "captured");
    // Had the worker died here, the row would not say "processed": once the
    // lease ran out, the database's reclaim would hand Razorpay's retry the event.
    assert.equal(ledgerDuringUpdate?.["processed_at"] ?? null, null);
    assert.equal(ledgerDuringUpdate?.["payment_request_id"], "pr-1");
    // Fully handled: now it is processed.
    assert.ok(m.tables["payment_webhook_events"]![0]!["processed_at"]);
  });
});
