import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  createPaymentRequestForBooking,
  createPaymentLinkRequest,
  PaymentRequestError,
  type CreatePaymentLinkRequestInput,
} from "./payment-request-service.server.ts";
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

function connection(mode: "test" | "live", overrides: Record<string, unknown> = {}) {
  return {
    id: `conn-${mode}`,
    organization_id: "org-1",
    business_id: "biz-1",
    provider: "razorpay",
    mode,
    auth_type: "api_key",
    key_id: `rzp_${mode}_Abc123`,
    encrypted_credentials: encryptCredential(JSON.stringify({ keySecret: `${mode}-secret` })),
    connection_status: "CONNECTED",
    use_for_agents: false,
    ...overrides,
  };
}

const BOOKING = {
  id: "booking-1",
  organization_id: "org-1",
  business_id: "biz-1",
  service_id: "svc-1",
  status: "PENDING_PAYMENT",
  customer_name: "Priya Sharma",
  customer_phone: "+919876543210",
  start_at: "2026-12-01T10:00:00.000Z",
};

function db(
  connections: Record<string, unknown>[],
  extra: Record<string, Record<string, unknown>[]> = {},
) {
  return memorySupabase({
    tables: {
      razorpay_connections: connections,
      bookings: [{ ...BOOKING }],
      // ₹500: the amount every booking test below expects (50000 paise).
      services: [
        {
          id: "svc-1",
          organization_id: "org-1",
          business_id: "biz-1",
          name: "Consultation",
          price: 500,
          currency: "INR",
          is_active: true,
        },
      ],
      payment_requests: [],
      ...extra,
    },
    uniques: [
      {
        table: "payment_requests",
        key: (r) => `${String(r["organization_id"])}:${String(r["idempotency_key"])}`,
      },
    ],
  });
}

/** A fake Razorpay: records each call, answers a created link. */
function razorpay(onCall?: () => void) {
  const calls: { url: string; auth: string; body: Record<string, unknown> | undefined }[] = [];
  const fetchImpl = (async (input: unknown, init: RequestInit) => {
    onCall?.();
    calls.push({
      url: String(input),
      auth: (init.headers as Record<string, string>)["Authorization"] ?? "",
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
    });
    return new Response(
      JSON.stringify({
        id: `plink_${calls.length}`,
        short_url: `https://rzp.io/i/${calls.length}`,
        status: "created",
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const basic = (mode: string) =>
  `Basic ${Buffer.from(`rzp_${mode}_Abc123:${mode}-secret`).toString("base64")}`;

function manual(
  overrides: Partial<CreatePaymentLinkRequestInput> = {},
): CreatePaymentLinkRequestInput {
  return {
    organizationId: "org-1",
    businessId: "biz-1",
    mode: "test",
    source: "manual",
    amountMinorUnits: 50000,
    description: "Consultation",
    idempotencyKey: "manual-1",
    ...overrides,
  };
}

const rejectsWith = (code: string) => (err: unknown) => {
  assert.ok(err instanceof PaymentRequestError, String(err));
  assert.equal(err.code, code);
  return true;
};

describe("createPaymentLinkRequest: mode isolation", () => {
  test("a test link is created with the TEST connection's own keys and stored as test", async () => {
    const m = db([connection("test"), connection("live")]);
    const rp = razorpay();
    const result = await createPaymentLinkRequest(m.client, manual({ fetchImpl: rp.fetchImpl }));
    assert.equal(result.mode, "test");
    assert.equal(rp.calls.length, 1);
    assert.equal(rp.calls[0]!.auth, basic("test"));
    const row = m.tables["payment_requests"]![0]!;
    assert.equal(row["mode"], "test");
    assert.equal(row["razorpay_connection_id"], "conn-test");
    assert.equal(row["booking_id"], null);
    assert.equal(row["status"], "PENDING");
  });

  test("a test link is refused when the business has only a live connection: no fallback", async () => {
    const m = db([connection("live")]);
    const rp = razorpay();
    await assert.rejects(
      createPaymentLinkRequest(m.client, manual({ fetchImpl: rp.fetchImpl })),
      rejectsWith("MERCHANT_NOT_CONNECTED"),
    );
    assert.equal(rp.calls.length, 0);
  });

  test("a missing or unknown mode is refused, never defaulted", async () => {
    const m = db([connection("live")]);
    await assert.rejects(
      createPaymentLinkRequest(m.client, manual({ mode: undefined as never })),
      rejectsWith("MODE_REQUIRED"),
    );
    await assert.rejects(
      createPaymentLinkRequest(m.client, manual({ mode: "LIVE" as never })),
      rejectsWith("MODE_REQUIRED"),
    );
  });

  test("another tenant's connection is never used", async () => {
    const m = db([connection("test", { organization_id: "org-OTHER" })]);
    await assert.rejects(
      createPaymentLinkRequest(m.client, manual()),
      rejectsWith("MERCHANT_NOT_CONNECTED"),
    );
  });
});

describe("createPaymentLinkRequest: live safeguards", () => {
  test("live links are refused while the deployment switch is off, even when confirmed", async () => {
    const m = db([connection("live")]);
    const rp = razorpay();
    await assert.rejects(
      createPaymentLinkRequest(
        m.client,
        manual({ mode: "live", confirmLive: true, fetchImpl: rp.fetchImpl }),
      ),
      rejectsWith("LIVE_DISABLED"),
    );
    assert.equal(rp.calls.length, 0);
  });

  test("with the switch on, a dashboard live link still needs explicit confirmation", async () => {
    process.env["RAZORPAY_LIVE_PAYMENT_LINKS_ENABLED"] = "true";
    const m = db([connection("live")]);
    const rp = razorpay();
    await assert.rejects(
      createPaymentLinkRequest(m.client, manual({ mode: "live", fetchImpl: rp.fetchImpl })),
      rejectsWith("LIVE_NOT_CONFIRMED"),
    );
    assert.equal(rp.calls.length, 0);
    const ok = await createPaymentLinkRequest(
      m.client,
      manual({ mode: "live", confirmLive: true, fetchImpl: rp.fetchImpl }),
    );
    assert.equal(ok.mode, "live");
    assert.equal(rp.calls[0]!.auth, basic("live"));
  });
});

describe("createPaymentLinkRequest: input and idempotency", () => {
  test("amounts under ₹1 or fractional paise are refused", async () => {
    const m = db([connection("test")]);
    for (const amountMinorUnits of [0, 99, 100.5, -500]) {
      await assert.rejects(
        createPaymentLinkRequest(m.client, manual({ amountMinorUnits })),
        rejectsWith("INVALID_AMOUNT"),
      );
    }
  });

  test("the same key returns the first link; Razorpay is called once; reference_id fits Razorpay's 40 chars", async () => {
    const m = db([connection("test")]);
    const rp = razorpay();
    const first = await createPaymentLinkRequest(m.client, manual({ fetchImpl: rp.fetchImpl }));
    const second = await createPaymentLinkRequest(m.client, manual({ fetchImpl: rp.fetchImpl }));
    assert.equal(second.id, first.id);
    assert.equal(rp.calls.length, 1);
    const ref = rp.calls[0]!.body!["reference_id"] as string;
    assert.match(ref, /^[0-9a-f]{40}$/);
    assert.deepEqual(rp.calls[0]!.body!["notify"], { sms: false, email: false });
  });

  test("reusing a key for the other mode is a conflict, not a silent return", async () => {
    process.env["RAZORPAY_LIVE_PAYMENT_LINKS_ENABLED"] = "true";
    const m = db([connection("test"), connection("live")]);
    const rp = razorpay();
    await createPaymentLinkRequest(m.client, manual({ fetchImpl: rp.fetchImpl }));
    await assert.rejects(
      createPaymentLinkRequest(
        m.client,
        manual({ mode: "live", confirmLive: true, fetchImpl: rp.fetchImpl }),
      ),
      rejectsWith("IDEMPOTENCY_CONFLICT"),
    );
  });

  test("a concurrent create with the same key returns the winner's row", async () => {
    const m = db([connection("test")]);
    const winner = {
      id: "pr-winner",
      organization_id: "org-1",
      business_id: "biz-1",
      idempotency_key: "manual-1",
      mode: "test",
      booking_id: null,
      status: "PENDING",
      amount_minor_units: 50000,
      currency: "INR",
      payment_link_url: "https://rzp.io/i/w",
    };
    // The other request inserts while ours is talking to Razorpay.
    const rp = razorpay(() => m.tables["payment_requests"]!.push({ ...winner }));
    const result = await createPaymentLinkRequest(m.client, manual({ fetchImpl: rp.fetchImpl }));
    assert.equal(result.id, "pr-winner");
    assert.equal(m.tables["payment_requests"]!.length, 1);
  });
});

describe("createPaymentRequestForBooking (AI booking flow)", () => {
  test("uses the business's agent connection mode and links the booking", async () => {
    const m = db([connection("test", { use_for_agents: true }), connection("live")]);
    const rp = razorpay();
    const result = await createPaymentRequestForBooking(m.client, {
      organizationId: "org-1",
      businessId: "biz-1",
      bookingId: "booking-1",
      amountMinorUnits: 50000,
      fetchImpl: rp.fetchImpl,
    });
    assert.equal(result.mode, "test");
    assert.equal(result.bookingId, "booking-1");
    assert.equal(rp.calls[0]!.auth, basic("test"));
    assert.equal(m.tables["payment_requests"]![0]!["source"], "booking");
  });

  test("no connection chosen for agents: refused, never falls back to live", async () => {
    const m = db([connection("live")]);
    const rp = razorpay();
    await assert.rejects(
      createPaymentRequestForBooking(m.client, {
        organizationId: "org-1",
        businessId: "biz-1",
        bookingId: "booking-1",
        amountMinorUnits: 50000,
        fetchImpl: rp.fetchImpl,
      }),
      rejectsWith("MERCHANT_NOT_CONNECTED"),
    );
    assert.equal(rp.calls.length, 0);
  });

  test("a live agent connection still needs the deployment switch", async () => {
    const m = db([connection("live", { use_for_agents: true })]);
    await assert.rejects(
      createPaymentRequestForBooking(m.client, {
        organizationId: "org-1",
        businessId: "biz-1",
        bookingId: "booking-1",
        amountMinorUnits: 50000,
      }),
      rejectsWith("LIVE_DISABLED"),
    );
  });

  test("an existing active request for the booking is returned without calling Razorpay", async () => {
    const m = db([connection("test", { use_for_agents: true })], {
      payment_requests: [
        {
          id: "pr-existing",
          booking_id: "booking-1",
          mode: "test",
          status: "PENDING",
          amount_minor_units: 50000,
          currency: "INR",
          payment_link_url: "https://rzp.io/i/e",
        },
      ],
    });
    const rp = razorpay();
    const result = await createPaymentRequestForBooking(m.client, {
      organizationId: "org-1",
      businessId: "biz-1",
      bookingId: "booking-1",
      amountMinorUnits: 50000,
      fetchImpl: rp.fetchImpl,
    });
    assert.equal(result.id, "pr-existing");
    assert.equal(rp.calls.length, 0);
  });

  test("another tenant's booking, or one not awaiting payment, is refused", async () => {
    const other = db([connection("test", { use_for_agents: true })], {
      bookings: [{ ...BOOKING, organization_id: "org-OTHER" }],
    });
    await assert.rejects(
      createPaymentRequestForBooking(other.client, {
        organizationId: "org-1",
        businessId: "biz-1",
        bookingId: "booking-1",
        amountMinorUnits: 50000,
      }),
      rejectsWith("BOOKING_NOT_FOUND"),
    );
    const confirmed = db([connection("test", { use_for_agents: true })], {
      bookings: [{ ...BOOKING, status: "CONFIRMED" }],
    });
    await assert.rejects(
      createPaymentRequestForBooking(confirmed.client, {
        organizationId: "org-1",
        businessId: "biz-1",
        bookingId: "booking-1",
        amountMinorUnits: 50000,
      }),
      rejectsWith("INVALID_BOOKING_STATE"),
    );
  });
});

describe("booking links stop accepting payment when the hold ends (C1) and keep the order id (H2)", () => {
  test("expire_by is the hold's expiry; expires_at and provider_order_id are stored", async () => {
    const hold = new Date(Date.now() + 30 * 60_000);
    const m = db([connection("test", { use_for_agents: true })], {
      bookings: [{ ...BOOKING, hold_expires_at: hold.toISOString() }],
    });
    let body: Record<string, unknown> | undefined;
    const fetchImpl = (async (_input: unknown, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "plink_h",
          short_url: "https://rzp.io/i/h",
          status: "created",
          order_id: "order_h",
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    await createPaymentRequestForBooking(m.client, {
      organizationId: "org-1",
      businessId: "biz-1",
      bookingId: "booking-1",
      amountMinorUnits: 50000,
      fetchImpl,
    });
    assert.equal(body!["expire_by"], Math.ceil(hold.getTime() / 1000));
    const row = m.tables["payment_requests"]![0]!;
    assert.equal(row["expires_at"], hold.toISOString());
    assert.equal(row["provider_order_id"], "order_h");
  });

  test("dashboard links (no hold) keep Razorpay's default expiry", async () => {
    const m = db([connection("test")]);
    const rp = razorpay();
    await createPaymentLinkRequest(m.client, manual({ fetchImpl: rp.fetchImpl }));
    assert.equal("expire_by" in rp.calls[0]!.body!, false);
    assert.equal(m.tables["payment_requests"]![0]!["expires_at"], null);
  });
});
