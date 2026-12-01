import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  createPaymentRequestForBooking,
  PaymentRequestError,
} from "./payment-request-service.server.ts";
import { encryptCredential } from "../razorpay/razorpay-crypto.server.ts";
import { memorySupabase } from "./memory-supabase.test-helper.ts";

// Booking payment links are priced from the booked service, read at the
// moment the link is created: never a cached, quoted or model-supplied figure.

let savedKey: string | undefined;
beforeEach(() => {
  savedKey = process.env["RAZORPAY_CREDENTIAL_ENCRYPTION_KEY"];
  process.env["RAZORPAY_CREDENTIAL_ENCRYPTION_KEY"] = randomBytes(32).toString("base64");
});
afterEach(() => {
  if (savedKey === undefined) delete process.env["RAZORPAY_CREDENTIAL_ENCRYPTION_KEY"];
  else process.env["RAZORPAY_CREDENTIAL_ENCRYPTION_KEY"] = savedKey;
});

function service(org: string, biz: string, id: string, price: number | null, extra = {}) {
  return {
    id,
    organization_id: org,
    business_id: biz,
    name: `Service ${id}`,
    price,
    currency: "INR",
    is_active: true,
    ...extra,
  };
}

function booking(id: string, serviceId: string | null, org = "org-1", biz = "biz-1") {
  return {
    id,
    organization_id: org,
    business_id: biz,
    service_id: serviceId,
    status: "PENDING_PAYMENT",
    customer_name: "Priya",
    customer_phone: "+919876543210",
    start_at: "2026-12-10T10:00:00.000Z",
    hold_expires_at: null,
  };
}

function db(services: Record<string, unknown>[], bookings: Record<string, unknown>[]) {
  return memorySupabase({
    tables: {
      services,
      bookings,
      payment_requests: [],
      razorpay_connections: [
        {
          id: "conn-1",
          organization_id: "org-1",
          business_id: "biz-1",
          provider: "razorpay",
          mode: "test",
          auth_type: "api_key",
          key_id: "rzp_test_Abc123",
          encrypted_credentials: encryptCredential(JSON.stringify({ keySecret: "s" })),
          connection_status: "CONNECTED",
          use_for_agents: true,
        },
      ],
    },
    uniques: [
      {
        table: "payment_requests",
        key: (r) => `${String(r["organization_id"])}:${String(r["idempotency_key"])}`,
      },
    ],
  });
}

/** A fake Razorpay that records what each link was created for. */
function razorpay() {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        id: `plink_${bodies.length}`,
        short_url: `https://rzp.io/i/${bodies.length}`,
        status: "created",
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  return { bodies, fetchImpl };
}

const create = (
  m: ReturnType<typeof db>,
  bookingId: string,
  fetchImpl: typeof fetch,
  extra: { amountMinorUnits?: number; currency?: string; organizationId?: string } = {},
) =>
  createPaymentRequestForBooking(m.client, {
    organizationId: extra.organizationId ?? "org-1",
    businessId: "biz-1",
    bookingId,
    fetchImpl,
    ...(extra.amountMinorUnits !== undefined ? { amountMinorUnits: extra.amountMinorUnits } : {}),
    ...(extra.currency !== undefined ? { currency: extra.currency } : {}),
  });

const rejectsWith = (code: string) => (err: unknown) => {
  assert.ok(err instanceof PaymentRequestError, String(err));
  assert.equal(err.code, code);
  return true;
};

describe("booking payment links use the service's current price", () => {
  for (const [rupees, paise] of [
    [500, 50000],
    [800, 80000],
  ] as const) {
    test(`a ₹${rupees} service creates a ₹${rupees} link, recorded with currency and purpose`, async () => {
      const m = db([service("org-1", "biz-1", "svc-1", rupees)], [booking("b-1", "svc-1")]);
      const rp = razorpay();
      const record = await create(m, "b-1", rp.fetchImpl);
      assert.equal(rp.bodies[0]!["amount"], paise);
      assert.equal(rp.bodies[0]!["currency"], "INR");
      assert.match(String(rp.bodies[0]!["description"]), /Service svc-1/);
      assert.equal(record.amountMinorUnits, paise);
      assert.equal(record.paymentLinkUrl, "https://rzp.io/i/1");
      const row = m.tables["payment_requests"]![0]!;
      assert.equal(row["amount_minor_units"], paise);
      assert.equal(row["currency"], "INR");
      assert.equal(row["provider_payment_link_id"], "plink_1");
      assert.match(String(row["description"]), /Service svc-1/);
    });
  }

  test("changing the price from ₹500 to ₹800 makes the next link ₹800 (no caching)", async () => {
    const m = db(
      [service("org-1", "biz-1", "svc-1", 500)],
      [booking("b-1", "svc-1"), booking("b-2", "svc-1")],
    );
    const rp = razorpay();
    await create(m, "b-1", rp.fetchImpl);
    m.tables["services"]![0]!["price"] = 800; // the owner edits the price in the dashboard
    await create(m, "b-2", rp.fetchImpl);
    assert.deepEqual(
      rp.bodies.map((b) => b["amount"]),
      [50000, 80000],
    );
    // A link already sent keeps the price it was created with.
    const again = await create(m, "b-1", rp.fetchImpl);
    assert.equal(again.amountMinorUnits, 50000);
    assert.equal(rp.bodies.length, 2);
  });

  test("an omitted amount (the AI tool's normal call) charges the service price", async () => {
    const m = db([service("org-1", "biz-1", "svc-1", 800)], [booking("b-1", "svc-1")]);
    const rp = razorpay();
    await create(m, "b-1", rp.fetchImpl);
    assert.equal(rp.bodies[0]!["amount"], 80000);
  });

  test("a matching caller amount is accepted", async () => {
    const m = db([service("org-1", "biz-1", "svc-1", 800)], [booking("b-1", "svc-1")]);
    const rp = razorpay();
    await create(m, "b-1", rp.fetchImpl, { amountMinorUnits: 80000, currency: "INR" });
    assert.equal(rp.bodies[0]!["amount"], 80000);
  });
});

describe("invalid or unauthorized amounts are refused before Razorpay is called", () => {
  const cases: [string, Record<string, unknown>[], Record<string, unknown>, object, string][] = [
    [
      "a model/caller figure below the price (₹1 for ₹800)",
      [service("org-1", "biz-1", "svc-1", 800)],
      booking("b-1", "svc-1"),
      { amountMinorUnits: 100 },
      "PRICE_CHANGED",
    ],
    [
      "a stale quote (₹500) after the price became ₹800",
      [service("org-1", "biz-1", "svc-1", 800)],
      booking("b-1", "svc-1"),
      { amountMinorUnits: 50000 },
      "PRICE_CHANGED",
    ],
    [
      "a different currency",
      [service("org-1", "biz-1", "svc-1", 800)],
      booking("b-1", "svc-1"),
      { currency: "USD" },
      "PRICE_CHANGED",
    ],
    ["a booking with no service", [], booking("b-1", null), {}, "INVALID_AMOUNT"],
    [
      "a service with no price",
      [service("org-1", "biz-1", "svc-1", null)],
      booking("b-1", "svc-1"),
      {},
      "INVALID_AMOUNT",
    ],
    [
      "a free service",
      [service("org-1", "biz-1", "svc-1", 0)],
      booking("b-1", "svc-1"),
      {},
      "INVALID_AMOUNT",
    ],
    [
      "an inactive service",
      [service("org-1", "biz-1", "svc-1", 800, { is_active: false })],
      booking("b-1", "svc-1"),
      {},
      "INVALID_AMOUNT",
    ],
  ];
  for (const [name, services, b, extra, code] of cases) {
    test(name, async () => {
      const m = db(services, [b]);
      const rp = razorpay();
      await assert.rejects(create(m, "b-1", rp.fetchImpl, extra), rejectsWith(code));
      assert.equal(rp.bodies.length, 0);
      assert.equal(m.tables["payment_requests"]!.length, 0);
    });
  }
});

describe("one tenant cannot use or change another tenant's pricing", () => {
  test("a booking pointing at another tenant's ₹1 service is refused, not charged ₹1", async () => {
    const m = db(
      [service("org-2", "biz-2", "svc-cheap", 1), service("org-1", "biz-1", "svc-1", 800)],
      [booking("b-1", "svc-cheap")],
    );
    const rp = razorpay();
    await assert.rejects(create(m, "b-1", rp.fetchImpl), rejectsWith("INVALID_AMOUNT"));
    assert.equal(rp.bodies.length, 0);
  });

  test("another tenant's price change never affects this tenant's link", async () => {
    const m = db(
      [service("org-1", "biz-1", "svc-1", 500), service("org-2", "biz-2", "svc-2", 500)],
      [booking("b-1", "svc-1")],
    );
    m.tables["services"]![1]!["price"] = 1;
    const rp = razorpay();
    await create(m, "b-1", rp.fetchImpl);
    assert.equal(rp.bodies[0]!["amount"], 50000);
  });

  test("another tenant cannot create a link for this tenant's booking", async () => {
    const m = db([service("org-1", "biz-1", "svc-1", 500)], [booking("b-1", "svc-1")]);
    const rp = razorpay();
    await assert.rejects(
      create(m, "b-1", rp.fetchImpl, { organizationId: "org-2" }),
      rejectsWith("BOOKING_NOT_FOUND"),
    );
    assert.equal(rp.bodies.length, 0);
  });
});
