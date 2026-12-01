import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { processRazorpayPaymentWebhook, minimizeWebhookPayload } from "./payment-webhook.server.ts";
import { memorySupabase } from "./memory-supabase.test-helper.ts";

const CONN = "conn-1";

function request(overrides: Record<string, unknown> = {}) {
  return {
    id: "pr-1",
    organization_id: "org-1",
    business_id: "biz-1",
    booking_id: "booking-1",
    razorpay_connection_id: CONN,
    provider_payment_link_id: "plink_1",
    provider_order_id: "order_1",
    provider_payment_id: "pay_1",
    amount_minor_units: 50000,
    currency: "INR",
    status: "CAPTURED",
    captured_at: "2026-12-01T08:00:00.000Z",
    last_error: null,
    metadata: {},
    ...overrides,
  };
}

function db(pr: Record<string, unknown>) {
  return memorySupabase({
    tables: {
      payment_requests: [pr],
      bookings: [{ id: "booking-1", status: "CONFIRMED" }],
      payment_webhook_events: [],
      payment_domain_events: [],
      razorpay_connections: [{ id: CONN }],
    },
    uniques: [
      {
        table: "payment_webhook_events",
        key: (r) => `${String(r["provider"])}|${String(r["event_id"])}`,
      },
    ],
    rpc: { reclaim_payment_webhook_event: () => "processed" },
  });
}

/** A Razorpay refund.* event: refund entity plus the payment's running totals. */
function refundEvent(
  event: string,
  opts: {
    amountRefunded: number;
    refundStatus?: string;
    paymentStatus?: string;
    currency?: string;
  },
) {
  return JSON.stringify({
    event,
    payload: {
      refund: {
        entity: {
          id: `rfnd_${opts.amountRefunded}`,
          payment_id: "pay_1",
          amount: opts.amountRefunded,
          currency: opts.currency ?? "INR",
          status: opts.refundStatus ?? "processed",
        },
      },
      payment: {
        entity: {
          id: "pay_1",
          // Partial refund: the payment stays "captured". Must never capture anything.
          status: opts.paymentStatus ?? "captured",
          amount: 50000,
          currency: opts.currency ?? "INR",
          order_id: "order_1",
          amount_refunded: opts.amountRefunded,
          refund_status: opts.amountRefunded >= 50000 ? "full" : "partial",
          email: "payer@example.com",
          contact: "+919999999999",
        },
      },
    },
  });
}

const run = (m: ReturnType<typeof db>, rawBody: string, eventId: string) =>
  processRazorpayPaymentWebhook(m.client, { rawBody, eventId, connectionId: CONN }, {});
const pr = (m: ReturnType<typeof db>) => m.tables["payment_requests"]![0]!;
const refund = (m: ReturnType<typeof db>) =>
  (pr(m)["metadata"] as Record<string, Record<string, unknown>>)["refund"]!;

describe("M1: refunds are recorded, never change status, never capture", () => {
  test("partial then full refund: running total, note, status stays CAPTURED, no domain event", async () => {
    const m = db(request());
    const a = await run(m, refundEvent("refund.processed", { amountRefunded: 20000 }), "evt_r1");
    assert.equal(a.outcome, "refund_recorded");
    assert.equal(pr(m)["status"], "CAPTURED");
    assert.equal(refund(m)["amount_refunded_minor_units"], 20000);
    assert.equal(refund(m)["refund_status"], "partial");
    assert.match(String(pr(m)["last_error"]), /Refunded INR 200\.00 of INR 500\.00.*partial/);

    await run(
      m,
      refundEvent("refund.processed", { amountRefunded: 50000, paymentStatus: "refunded" }),
      "evt_r2",
    );
    assert.equal(pr(m)["status"], "CAPTURED");
    assert.equal(refund(m)["amount_refunded_minor_units"], 50000);
    assert.equal(refund(m)["refund_status"], "full");
    assert.match(String(pr(m)["last_error"]), /full refund/);
    assert.equal(m.tables["payment_domain_events"]!.length, 0);
  });

  test("an older event arriving late never shrinks the refunded total", async () => {
    const m = db(request());
    await run(m, refundEvent("refund.processed", { amountRefunded: 50000 }), "evt_new");
    await run(m, refundEvent("refund.created", { amountRefunded: 20000 }), "evt_old");
    assert.equal(refund(m)["amount_refunded_minor_units"], 50000);
    assert.equal(refund(m)["refund_status"], "full");
  });

  test("a refund event on a still-open request does not capture it", async () => {
    const m = db(request({ status: "PENDING", captured_at: null }));
    const r = await run(m, refundEvent("refund.processed", { amountRefunded: 20000 }), "evt_r");
    assert.equal(r.outcome, "refund_recorded");
    assert.equal(pr(m)["status"], "PENDING");
    assert.equal(pr(m)["captured_at"], null);
  });

  test("refund.failed with nothing refunded leaves a note to check Razorpay", async () => {
    const m = db(request());
    await run(
      m,
      refundEvent("refund.failed", { amountRefunded: 0, refundStatus: "failed" }),
      "evt_f",
    );
    assert.match(String(pr(m)["last_error"]), /refund failed/i);
    assert.equal(refund(m)["last_refund_status"], "failed");
    assert.equal(refund(m)["refund_status"], null);
  });

  test("a refund in another currency is not recorded", async () => {
    const m = db(request());
    const r = await run(
      m,
      refundEvent("refund.processed", { amountRefunded: 20000, currency: "USD" }),
      "evt_usd",
    );
    assert.equal(r.outcome, "currency_mismatch");
    assert.equal((pr(m)["metadata"] as Record<string, unknown>)["refund"], undefined);
  });
});

describe("webhook ledger keeps no payer details", () => {
  test("stored payload has ids, statuses and amounts only", async () => {
    const m = db(request());
    await run(m, refundEvent("refund.processed", { amountRefunded: 20000 }), "evt_p");
    const stored = JSON.stringify(m.tables["payment_webhook_events"]![0]!["payload"]);
    assert.doesNotMatch(stored, /payer@example\.com|9999999999/);
    assert.match(stored, /"event":"refund.processed"/);
    assert.match(stored, /"amount_refunded":20000/);
    assert.match(stored, /"id":"pay_1"/);
  });

  test("minimizeWebhookPayload drops nested objects, notes and contact fields; tolerates junk", () => {
    const out = minimizeWebhookPayload({
      event: "payment_link.paid",
      account_id: "acc_1",
      payload: {
        payment_link: {
          entity: {
            id: "plink_1",
            status: "paid",
            amount_paid: 100,
            customer: { email: "a@b.c", contact: "+91" },
            notes: { x: "y" },
          },
        },
        payment: { entity: { id: "pay_1", vpa: "x@upi", card: { last4: "1111" }, email: "a@b.c" } },
        junk: "not-an-entity",
      },
    });
    assert.deepEqual(out, {
      event: "payment_link.paid",
      account_id: "acc_1",
      payload: {
        payment_link: { entity: { id: "plink_1", status: "paid", amount_paid: 100 } },
        payment: { entity: { id: "pay_1" } },
      },
    });
    for (const junk of [null, 5, "x", [1, 2]]) assert.deepEqual(minimizeWebhookPayload(junk), {});
  });
});
