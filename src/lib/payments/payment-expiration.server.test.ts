import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  expirePendingPayments,
  cancelProviderLinksForCancelledBooking,
} from "./payment-expiration.server.ts";
import { providerExpiryForHold } from "./payment-request-service.server.ts";
import { encryptCredential } from "../razorpay/razorpay-crypto.server.ts";
import { memorySupabase } from "./memory-supabase.test-helper.ts";
import type { PaymentDomainEventRow } from "./payment-events.server.ts";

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

const PAST = new Date(Date.now() - 60_000).toISOString();
const FUTURE = new Date(Date.now() + 3_600_000).toISOString();

function connection(mode: "test" | "live" = "test", overrides: Record<string, unknown> = {}) {
  return {
    id: `conn-${mode}`,
    organization_id: "org-1",
    business_id: "biz-1",
    mode,
    auth_type: "api_key",
    key_id: `rzp_${mode}_Abc123`,
    encrypted_credentials: encryptCredential(JSON.stringify({ keySecret: `${mode}-secret` })),
    connection_status: "CONNECTED",
    ...overrides,
  };
}

function booking(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    organization_id: "org-1",
    business_id: "biz-1",
    status: "PENDING_PAYMENT",
    hold_expires_at: PAST,
    ...overrides,
  };
}

function request(id: string, bookingId: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    organization_id: "org-1",
    business_id: "biz-1",
    booking_id: bookingId,
    razorpay_connection_id: "conn-test",
    mode: "test",
    provider_payment_link_id: `plink_${id}`,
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

function db(tables: Record<string, Record<string, unknown>[]>) {
  return memorySupabase({
    tables: { razorpay_connections: [connection()], payment_domain_events: [], ...tables },
  });
}

type LinkState = { status: string; amount_paid?: number; currency?: string; payments?: unknown[] };

/** A fake Razorpay: link reads answer from `links`; cancel succeeds unless refused. */
function razorpay(
  links: Record<string, LinkState | "down">,
  opts: { refuseCancel?: boolean; onCancel?: (id: string) => void } = {},
) {
  const calls: { method: string; url: string; auth: string }[] = [];
  const fetchImpl = (async (input: unknown, init: RequestInit) => {
    const url = String(input);
    calls.push({
      method: String(init.method),
      url,
      auth: (init.headers as Record<string, string>)["Authorization"] ?? "",
    });
    const id = /payment_links\/([^/]+)/.exec(url)?.[1] ?? "";
    const state = links[id];
    if (state === "down" || state === undefined) {
      return new Response("{}", { status: 503 });
    }
    if (url.endsWith("/cancel")) {
      if (opts.refuseCancel) {
        opts.onCancel?.(id);
        return new Response(JSON.stringify({ error: { description: "cannot cancel" } }), {
          status: 400,
        });
      }
      state.status = "cancelled";
      return new Response(JSON.stringify({ id, status: "cancelled" }), { status: 200 });
    }
    return new Response(JSON.stringify({ id, order_id: `order_${id}`, ...state }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function consumers() {
  const seen: string[] = [];
  return {
    seen,
    consumers: {
      calendar: async (_db: unknown, event: PaymentDomainEventRow) => {
        seen.push(`${event.event_type}:${event.payment_request_id}`);
      },
    },
  };
}

const paidLink = (amount = 50000, currency = "INR"): LinkState => ({
  status: "paid",
  amount_paid: amount,
  currency,
  payments: [{ payment_id: "pay_1", status: "captured", amount }],
});

describe("expirePendingPayments: reconciles with Razorpay before expiring (H3)", () => {
  test("no candidates: nothing happens, Razorpay is not called", async () => {
    const m = db({ bookings: [booking("b1", { hold_expires_at: FUTURE })], payment_requests: [] });
    const rp = razorpay({});
    const result = await expirePendingPayments(m.client, {}, rp.fetchImpl);
    assert.equal(result.candidatesFound, 0);
    assert.equal(rp.calls.length, 0);
  });

  test("still unpaid: the link is cancelled at Razorpay, then the booking and request expire", async () => {
    const m = db({ bookings: [booking("b1")], payment_requests: [request("pr1", "b1")] });
    const rp = razorpay({ plink_pr1: { status: "created", amount_paid: 0, currency: "INR" } });
    const c = consumers();
    const result = await expirePendingPayments(m.client, c.consumers, rp.fetchImpl);

    assert.deepEqual(
      rp.calls.map((x) => `${x.method} ${x.url.replace("https://api.razorpay.com/v1", "")}`),
      ["GET /payment_links/plink_pr1", "POST /payment_links/plink_pr1/cancel"],
    );
    assert.equal(m.tables["bookings"]![0]!["status"], "PAYMENT_EXPIRED");
    assert.equal(m.tables["payment_requests"]![0]!["status"], "EXPIRED");
    assert.deepEqual(c.seen, ["PAYMENT_EXPIRED:pr1"]);
    assert.equal(result.linksCancelled, 1);
    assert.equal(result.bookingsExpired, 1);
  });

  test("Razorpay says paid (webhook lost): captured through the verified path, booking NOT expired", async () => {
    const m = db({ bookings: [booking("b1")], payment_requests: [request("pr1", "b1")] });
    const rp = razorpay({ plink_pr1: paidLink() });
    const c = consumers();
    const result = await expirePendingPayments(m.client, c.consumers, rp.fetchImpl);

    const pr = m.tables["payment_requests"]![0]!;
    assert.equal(pr["status"], "CAPTURED");
    assert.equal(pr["provider_payment_id"], "pay_1");
    assert.equal(pr["provider_order_id"], "order_plink_pr1");
    assert.equal(
      m.tables["bookings"]![0]!["status"],
      "PENDING_PAYMENT",
      "left for the capture to confirm",
    );
    assert.deepEqual(c.seen, ["PAYMENT_CAPTURED:pr1"]);
    assert.equal(result.reconciledPaid, 1);
    assert.equal(result.bookingsExpired, 0);
    assert.ok(!rp.calls.some((x) => x.url.endsWith("/cancel")), "a paid link is never cancelled");
  });

  test("paid at Razorpay but the amount does not match: not captured, not expired, flagged", async () => {
    const m = db({ bookings: [booking("b1")], payment_requests: [request("pr1", "b1")] });
    const rp = razorpay({ plink_pr1: paidLink(100) });
    const result = await expirePendingPayments(m.client, {}, rp.fetchImpl);
    const pr = m.tables["payment_requests"]![0]!;
    assert.equal(pr["status"], "PENDING");
    assert.match(String(pr["last_error"]), /Amount not verified/);
    assert.equal(m.tables["bookings"]![0]!["status"], "PENDING_PAYMENT");
    assert.equal(result.skippedUnverified, 1);
  });

  for (const [name, link] of [
    ["Razorpay unreachable", "down"],
    ["an unexpected Razorpay status", { status: "mystery" }],
  ] as const) {
    test(`${name}: never treated as unpaid; booking stays held, no cancel, reason recorded`, async () => {
      const m = db({ bookings: [booking("b1")], payment_requests: [request("pr1", "b1")] });
      const rp = razorpay({ plink_pr1: link as LinkState | "down" });
      const result = await expirePendingPayments(m.client, {}, rp.fetchImpl);
      assert.equal(m.tables["bookings"]![0]!["status"], "PENDING_PAYMENT");
      assert.equal(m.tables["payment_requests"]![0]!["status"], "PENDING");
      assert.ok(!rp.calls.some((x) => x.url.endsWith("/cancel")));
      assert.equal(result.skippedUnverified, 1);
      if (link === "down") {
        assert.match(String(m.tables["payment_requests"]![0]!["last_error"]), /Not expired yet/);
      }
    });
  }

  test("credentials unusable (connection needs re-authorization): skipped, never expired blind", async () => {
    const m = db({
      bookings: [booking("b1")],
      payment_requests: [request("pr1", "b1")],
      razorpay_connections: [connection("test", { connection_status: "REAUTH_REQUIRED" })],
    });
    const rp = razorpay({ plink_pr1: { status: "created" } });
    const result = await expirePendingPayments(m.client, {}, rp.fetchImpl);
    assert.equal(rp.calls.length, 0);
    assert.equal(result.skippedUnverified, 1);
    assert.equal(m.tables["bookings"]![0]!["status"], "PENDING_PAYMENT");
  });

  test("cancel refused because it was paid a moment ago: re-read, captured, not expired", async () => {
    const m = db({ bookings: [booking("b1")], payment_requests: [request("pr1", "b1")] });
    const links: Record<string, LinkState> = { plink_pr1: { status: "created", currency: "INR" } };
    const rp = razorpay(links, {
      refuseCancel: true,
      onCancel: (id) => Object.assign(links[id]!, paidLink()),
    });
    const c = consumers();
    const result = await expirePendingPayments(m.client, c.consumers, rp.fetchImpl);
    assert.equal(m.tables["payment_requests"]![0]!["status"], "CAPTURED");
    assert.equal(m.tables["bookings"]![0]!["status"], "PENDING_PAYMENT");
    assert.deepEqual(c.seen, ["PAYMENT_CAPTURED:pr1"]);
    assert.equal(result.reconciledPaid, 1);
  });

  test("cancel refused but still unpaid: expired here (a later payment is a flagged late capture)", async () => {
    const m = db({ bookings: [booking("b1")], payment_requests: [request("pr1", "b1")] });
    const rp = razorpay({ plink_pr1: { status: "created" } }, { refuseCancel: true });
    const result = await expirePendingPayments(m.client, {}, rp.fetchImpl);
    assert.equal(m.tables["payment_requests"]![0]!["status"], "EXPIRED");
    assert.equal(result.linksCancelled, 0);
    assert.equal(result.bookingsExpired, 1);
  });

  test("already expired at Razorpay: expired here without a cancel call", async () => {
    const m = db({ bookings: [booking("b1")], payment_requests: [request("pr1", "b1")] });
    const rp = razorpay({ plink_pr1: { status: "expired" } });
    await expirePendingPayments(m.client, {}, rp.fetchImpl);
    assert.equal(m.tables["payment_requests"]![0]!["status"], "EXPIRED");
    assert.ok(!rp.calls.some((x) => x.url.endsWith("/cancel")));
  });

  test("a booking whose payment is already CAPTURED is never expired (its capture confirms it)", async () => {
    const m = db({
      bookings: [booking("b1")],
      payment_requests: [request("pr1", "b1", { status: "CAPTURED" })],
    });
    const rp = razorpay({});
    const result = await expirePendingPayments(m.client, {}, rp.fetchImpl);
    assert.equal(m.tables["bookings"]![0]!["status"], "PENDING_PAYMENT");
    assert.equal(result.skippedCaptured, 1);
    assert.equal(rp.calls.length, 0);
  });

  test("a request that never reached Razorpay (no link) expires without any call", async () => {
    const m = db({
      bookings: [booking("b1")],
      payment_requests: [
        request("pr1", "b1", { provider_payment_link_id: null, status: "CREATED" }),
      ],
    });
    const rp = razorpay({});
    await expirePendingPayments(m.client, {}, rp.fetchImpl);
    assert.equal(m.tables["payment_requests"]![0]!["status"], "EXPIRED");
    assert.equal(rp.calls.length, 0);
  });

  test("bookings are independent: one unverifiable booking does not block another", async () => {
    const m = db({
      bookings: [booking("b1"), booking("b2")],
      payment_requests: [request("pr1", "b1"), request("pr2", "b2")],
    });
    const rp = razorpay({ plink_pr1: "down", plink_pr2: { status: "created" } });
    const result = await expirePendingPayments(m.client, {}, rp.fetchImpl);
    const status = Object.fromEntries(m.tables["bookings"]!.map((b) => [b["id"], b["status"]]));
    assert.deepEqual(status, { b1: "PENDING_PAYMENT", b2: "PAYMENT_EXPIRED" });
    assert.equal(result.skippedUnverified, 1);
    assert.equal(result.bookingsExpired, 1);
  });

  test("idempotent: a second run after expiry does nothing and calls Razorpay no more", async () => {
    const m = db({ bookings: [booking("b1")], payment_requests: [request("pr1", "b1")] });
    const rp = razorpay({ plink_pr1: { status: "created" } });
    await expirePendingPayments(m.client, {}, rp.fetchImpl);
    const callsAfterFirst = rp.calls.length;
    const second = await expirePendingPayments(m.client, {}, rp.fetchImpl);
    assert.equal(second.candidatesFound, 0);
    assert.equal(rp.calls.length, callsAfterFirst);
    assert.equal(m.tables["payment_domain_events"]!.length, 1);
  });

  test("uses the request's own connection and mode: a live request reads with the live key", async () => {
    const m = db({
      bookings: [booking("b1")],
      payment_requests: [
        request("pr1", "b1", { mode: "live", razorpay_connection_id: "conn-live" }),
      ],
      razorpay_connections: [connection("test"), connection("live")],
    });
    const rp = razorpay({ plink_pr1: { status: "created" } });
    await expirePendingPayments(m.client, {}, rp.fetchImpl);
    const live = `Basic ${Buffer.from("rzp_live_Abc123:live-secret").toString("base64")}`;
    assert.ok(rp.calls.length > 0 && rp.calls.every((x) => x.auth === live));
  });
});

describe("cancelProviderLinksForCancelledBooking (C1)", () => {
  test("cancels the booking's closed, never-paid links at Razorpay; leaves paid and other bookings alone", async () => {
    const m = db({
      payment_requests: [
        request("pr1", "b1", { status: "CANCELLED" }),
        request("pr2", "b1", { status: "CANCELLED", captured_at: PAST }),
        request("pr3", "b2", { status: "CANCELLED" }),
        request("pr4", "b1", { status: "CANCELLED", organization_id: "org-OTHER" }),
      ],
    });
    const rp = razorpay({
      plink_pr1: { status: "created" },
      plink_pr2: { status: "paid" },
      plink_pr3: { status: "created" },
      plink_pr4: { status: "created" },
    });
    const outcome = await cancelProviderLinksForCancelledBooking(
      m.client,
      { organizationId: "org-1", bookingId: "b1" },
      rp.fetchImpl,
    );
    assert.deepEqual(outcome, { cancelled: 1, failed: 0 });
    assert.deepEqual(
      rp.calls.map((x) => `${x.method} ${x.url.replace("https://api.razorpay.com/v1", "")}`),
      ["POST /payment_links/plink_pr1/cancel"],
    );
  });

  test("Razorpay down: never throws, reports the failure", async () => {
    const m = db({ payment_requests: [request("pr1", "b1", { status: "CANCELLED" })] });
    const outcome = await cancelProviderLinksForCancelledBooking(
      m.client,
      { organizationId: "org-1", bookingId: "b1" },
      razorpay({ plink_pr1: "down" }).fetchImpl,
    );
    assert.deepEqual(outcome, { cancelled: 0, failed: 1 });
  });

  test("a broken database lookup never throws either", async () => {
    const broken = {
      from() {
        throw new Error("db down");
      },
    } as never;
    const outcome = await cancelProviderLinksForCancelledBooking(broken, {
      organizationId: "org-1",
      bookingId: "b1",
    });
    assert.deepEqual(outcome, { cancelled: 0, failed: 0 });
  });
});

describe("providerExpiryForHold (C1)", () => {
  const now = Date.parse("2026-12-01T10:00:00Z");
  test("the link expires with the hold, but never sooner than Razorpay's 15-minute minimum", () => {
    assert.equal(
      providerExpiryForHold("2026-12-01T11:00:00Z", now)!.toISOString(),
      "2026-12-01T11:00:00.000Z",
    );
    assert.equal(
      providerExpiryForHold("2026-12-01T10:05:00Z", now)!.toISOString(),
      "2026-12-01T10:16:00.000Z",
    );
    assert.equal(providerExpiryForHold(null, now), undefined);
    assert.equal(providerExpiryForHold("not a date", now), undefined);
  });
});
