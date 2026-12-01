import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { processRazorpayPaymentWebhook, LATE_CAPTURE_NOTE } from "./payment-webhook.server.ts";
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

const CONN = "conn-1";

function request(overrides: Record<string, unknown> = {}) {
  return {
    id: "pr-1",
    organization_id: "org-1",
    business_id: "biz-1",
    booking_id: "booking-1",
    razorpay_connection_id: CONN,
    provider_payment_link_id: "plink_1",
    provider_order_id: null,
    provider_payment_id: null,
    amount_minor_units: 50000,
    currency: "INR",
    status: "PENDING",
    captured_at: null,
    last_error: null,
    metadata: {},
    ...overrides,
  };
}

function db(pr: Record<string, unknown>, bookingStatus = "PENDING_PAYMENT") {
  return memorySupabase({
    tables: {
      payment_requests: [pr],
      bookings: [{ id: "booking-1", status: bookingStatus }],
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
    rpc: { reclaim_payment_webhook_event: reclaim },
  });
}

/** A Razorpay payment_link.paid event, shaped like the real one (link + payment + order). */
function linkPaid(
  opts: { amountPaid?: number | null; currency?: string | null; paymentId?: string } = {},
) {
  const link: Record<string, unknown> = { id: "plink_1", status: "paid", order_id: "order_1" };
  if (opts.amountPaid !== null) link["amount_paid"] = opts.amountPaid ?? 50000;
  if (opts.currency !== null) link["currency"] = opts.currency ?? "INR";
  return JSON.stringify({
    event: "payment_link.paid",
    payload: {
      payment_link: { entity: link },
      payment: {
        entity: { id: opts.paymentId ?? "pay_1", status: "captured", order_id: "order_1" },
      },
      order: { entity: { id: "order_1" } },
    },
  });
}

const run = (m: ReturnType<typeof db>, rawBody: string, eventId: string) =>
  processRazorpayPaymentWebhook(m.client, { rawBody, eventId, connectionId: CONN }, {});

const events = (m: ReturnType<typeof db>) => m.tables["payment_domain_events"]!;
const pr = (m: ReturnType<typeof db>) => m.tables["payment_requests"]![0]!;

describe("C1: a payment that lands after ClickAI closed the request", () => {
  for (const closed of ["EXPIRED", "CANCELLED"]) {
    test(`${closed}: recorded with Razorpay's evidence and flagged; the booking is never confirmed`, async () => {
      const m = db(
        request({ status: closed }),
        closed === "EXPIRED" ? "PAYMENT_EXPIRED" : "CANCELLED",
      );
      const result = await run(m, linkPaid({ paymentId: "pay_late" }), "evt_1");

      assert.equal(result.outcome, "captured_after_close");
      const row = pr(m);
      assert.equal(row["status"], closed, "stays closed: the booking is not re-confirmed");
      assert.equal(row["provider_payment_id"], "pay_late");
      assert.equal(row["provider_order_id"], "order_1");
      assert.notEqual(row["captured_at"], null);
      assert.equal(row["last_error"], LATE_CAPTURE_NOTE);
      const late = (row["metadata"] as Record<string, Record<string, unknown>>)["late_capture"]!;
      assert.equal(late["needs_review"], true);
      assert.equal(late["closed_status"], closed);
      assert.equal(late["amount_minor_units"], 50000);
      assert.deepEqual(
        events(m).map((e) => e["event_type"]),
        ["PAYMENT_CAPTURED_AFTER_EXPIRY"],
      );
      assert.equal(
        m.tables["bookings"]![0]!["status"],
        closed === "EXPIRED" ? "PAYMENT_EXPIRED" : "CANCELLED",
      );
    });
  }

  test("the same late payment delivered again (another event type or id) is recorded once", async () => {
    const m = db(request({ status: "EXPIRED" }), "PAYMENT_EXPIRED");
    await run(m, linkPaid(), "evt_link_paid");
    const again = await run(m, linkPaid(), "evt_payment_captured");
    const sameId = await run(m, linkPaid(), "evt_link_paid");
    assert.equal(again.outcome, "already_captured");
    assert.equal(sameId.outcome, "duplicate");
    assert.equal(events(m).length, 1);
  });

  test("two late deliveries processed at the same time: exactly one records it", async () => {
    const m = db(request({ status: "CANCELLED" }), "CANCELLED");
    const outcomes = await Promise.all([run(m, linkPaid(), "evt_a"), run(m, linkPaid(), "evt_b")]);
    assert.deepEqual(outcomes.map((o) => o.outcome).sort(), [
      "already_captured",
      "captured_after_close",
    ]);
    assert.equal(events(m).length, 1);
  });

  test("a late payment whose amount does not match is not recorded as captured", async () => {
    const m = db(request({ status: "EXPIRED" }), "PAYMENT_EXPIRED");
    const result = await run(m, linkPaid({ amountPaid: 100 }), "evt_1");
    assert.equal(result.outcome, "amount_mismatch");
    assert.equal(pr(m)["captured_at"], null);
    assert.equal(events(m).length, 0);
  });
});

describe("H1: never capture without a verified amount and currency", () => {
  const cases: [string, Parameters<typeof linkPaid>[0], string][] = [
    ["missing amount_paid", { amountPaid: null }, "amount_mismatch"],
    ["wrong amount_paid", { amountPaid: 49999 }, "amount_mismatch"],
    ["missing currency", { currency: null }, "currency_mismatch"],
    ["wrong currency", { currency: "USD" }, "currency_mismatch"],
  ];
  for (const [name, opts, outcome] of cases) {
    test(`${name}: not captured, reason recorded, nothing dispatched`, async () => {
      const m = db(request());
      const result = await run(m, linkPaid(opts), "evt_1");
      assert.equal(result.outcome, outcome);
      assert.equal(pr(m)["status"], "PENDING");
      assert.equal(pr(m)["captured_at"], null);
      assert.equal(events(m).length, 0);
      assert.match(String(m.tables["payment_webhook_events"]![0]!["error"]), /not verified/);
    });
  }

  test("a correct event after a rejected one still captures, once", async () => {
    const m = db(request());
    await run(m, linkPaid({ amountPaid: null }), "evt_bad");
    const ok = await run(m, linkPaid(), "evt_good");
    assert.equal(ok.outcome, "captured");
    assert.equal(pr(m)["status"], "CAPTURED");
    assert.deepEqual(
      events(m).map((e) => e["event_type"]),
      ["PAYMENT_CAPTURED"],
    );
  });
});

describe("H2: the link's Razorpay order is stored and used to match payment events", () => {
  test("a capture stores the payment id and the order id", async () => {
    const m = db(request());
    await run(m, linkPaid({ paymentId: "pay_9" }), "evt_1");
    assert.equal(pr(m)["provider_payment_id"], "pay_9");
    assert.equal(pr(m)["provider_order_id"], "order_1");
  });

  test("payment.failed carrying only the payment's order id reaches its request", async () => {
    const m = db(request({ provider_order_id: "order_1" }));
    const failed = JSON.stringify({
      event: "payment.failed",
      payload: {
        payment: {
          entity: {
            id: "pay_f",
            status: "failed",
            order_id: "order_1",
            amount: 50000,
            currency: "INR",
          },
        },
      },
    });
    const result = await run(m, failed, "evt_f");
    assert.equal(result.outcome, "failed");
    assert.deepEqual(
      events(m).map((e) => e["event_type"]),
      ["PAYMENT_FAILED"],
    );
    assert.equal(pr(m)["status"], "PENDING", "a failed attempt leaves the link payable");
  });

  test("an event for another connection's order never matches", async () => {
    const m = db(request({ provider_order_id: "order_1", razorpay_connection_id: "conn-OTHER" }));
    const failed = JSON.stringify({
      event: "payment.failed",
      payload: { payment: { entity: { id: "pay_f", status: "failed", order_id: "order_1" } } },
    });
    assert.equal((await run(m, failed, "evt_f")).outcome, "no_matching_request");
  });
});
