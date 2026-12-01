import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  createPaymentLink,
  getPaymentLinkStatus,
  mapProviderPaymentLinkStatus,
  RazorpayPaymentsApiError,
  basicApiAuth,
  bearerApiAuth,
  verifyApiAccess,
  cancelPaymentLink,
} from "./razorpay-payments.server.ts";

const ENV_VARS = ["RAZORPAY_PAYMENTS_API_BASE_URL"] as const;
const originalValues: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_VARS) {
    originalValues[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_VARS) {
    if (originalValues[key] === undefined) delete process.env[key];
    else process.env[key] = originalValues[key];
  }
});

function fakeFetch(
  response: { status: number; body: unknown },
  captureRequest?: (input: unknown, init: unknown) => void,
): typeof fetch {
  return (async (input: unknown, init: unknown) => {
    captureRequest?.(input, init);
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

const BASE_INPUT = {
  amountMinorUnits: 50000,
  currency: "INR",
  description: "Appointment deposit",
  customerName: "Priya Sharma",
  customerPhone: "+919876543210",
  customerEmail: undefined,
  referenceId: "booking-abc-123",
  notes: { booking_id: "booking-abc-123" },
};

describe("mapProviderPaymentLinkStatus", () => {
  test("maps every documented Razorpay Payment Link status to this integration's own PaymentStatus", () => {
    assert.equal(mapProviderPaymentLinkStatus("paid"), "CAPTURED");
    assert.equal(mapProviderPaymentLinkStatus("expired"), "EXPIRED");
    assert.equal(mapProviderPaymentLinkStatus("cancelled"), "CANCELLED");
    assert.equal(mapProviderPaymentLinkStatus("created"), "PENDING");
    assert.equal(mapProviderPaymentLinkStatus("partially_paid"), "PENDING");
  });

  test("an unrecognized status maps to PENDING rather than throwing (never silently treated as failure)", () => {
    assert.equal(mapProviderPaymentLinkStatus("some_future_unknown_status"), "PENDING");
  });
});

describe("createPaymentLink", () => {
  test("sends amount/currency/description/reference_id/notes and returns the link on success", async () => {
    let capturedInit: RequestInit | undefined;
    const fetchImpl = fakeFetch(
      {
        status: 200,
        body: {
          id: "plink_abc",
          short_url: "https://rzp.io/i/abc",
          status: "created",
          order_id: "order_abc",
        },
      },
      (_input, init) => {
        capturedInit = init as RequestInit;
      },
    );
    const result = await createPaymentLink(
      bearerApiAuth("access-token-xyz"),
      BASE_INPUT,
      fetchImpl,
    );
    assert.deepEqual(result, {
      providerPaymentLinkId: "plink_abc",
      paymentLinkUrl: "https://rzp.io/i/abc",
      rawStatus: "created",
      orderId: "order_abc",
    });
    const body = JSON.parse(String(capturedInit!.body));
    assert.equal(body.amount, 50000);
    assert.equal(body.currency, "INR");
    assert.equal(body.reference_id, "booking-abc-123");
    assert.equal(body.notes.booking_id, "booking-abc-123");
    assert.equal(body.customer.name, "Priya Sharma");
    assert.equal(body.customer.contact, "+919876543210");
    assert.equal("expire_by" in body, false, "no expire_by unless asked: Razorpay's default");
  });

  test("sends expire_by (unix seconds) when given; an empty order_id reads as none", async () => {
    let body: Record<string, unknown> | undefined;
    const fetchImpl = fakeFetch(
      {
        status: 200,
        body: {
          id: "plink_abc",
          short_url: "https://rzp.io/i/abc",
          status: "created",
          order_id: "",
        },
      },
      (_input, init) => {
        body = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
      },
    );
    const result = await createPaymentLink(
      bearerApiAuth("t"),
      { ...BASE_INPUT, expireBy: 1796200000 },
      fetchImpl,
    );
    assert.equal(body!["expire_by"], 1796200000);
    assert.equal(result.orderId, undefined);
  });

  test("sends the access token as a Bearer header, never Basic auth (this is the OAuth-connected path, not platform billing)", async () => {
    let capturedInit: RequestInit | undefined;
    const fetchImpl = fakeFetch(
      {
        status: 200,
        body: { id: "plink_abc", short_url: "https://rzp.io/i/abc", status: "created" },
      },
      (_input, init) => {
        capturedInit = init as RequestInit;
      },
    );
    await createPaymentLink(bearerApiAuth("access-token-xyz"), BASE_INPUT, fetchImpl);
    const headers = capturedInit!.headers as Record<string, string>;
    assert.equal(headers["Authorization"], "Bearer access-token-xyz");
    assert.doesNotMatch(headers["Authorization"]!, /Basic/);
  });

  test("an OAuth call sends only the Bearer token: no undocumented account header", async () => {
    let capturedInit: RequestInit | undefined;
    const fetchImpl = fakeFetch(
      {
        status: 200,
        body: { id: "plink_abc", short_url: "https://rzp.io/i/abc", status: "created" },
      },
      (_input, init) => {
        capturedInit = init as RequestInit;
      },
    );
    await createPaymentLink(bearerApiAuth("access-token-xyz"), BASE_INPUT, fetchImpl);
    assert.deepEqual(capturedInit!.headers, {
      Authorization: "Bearer access-token-xyz",
      "Content-Type": "application/json",
    });
  });

  test("respects RAZORPAY_PAYMENTS_API_BASE_URL override, defaulting to the already-verified-in-repo api.razorpay.com/v1", async () => {
    let capturedUrl: string | undefined;
    const fetchImpl = fakeFetch(
      {
        status: 200,
        body: { id: "plink_abc", short_url: "https://rzp.io/i/abc", status: "created" },
      },
      (input) => {
        capturedUrl = String(input);
      },
    );
    await createPaymentLink(bearerApiAuth("access-token-xyz"), BASE_INPUT, fetchImpl);
    assert.equal(capturedUrl, "https://api.razorpay.com/v1/payment_links");

    process.env["RAZORPAY_PAYMENTS_API_BASE_URL"] = "https://sandbox.example-razorpay.test/v1";
    await createPaymentLink(bearerApiAuth("access-token-xyz"), BASE_INPUT, fetchImpl);
    assert.equal(capturedUrl, "https://sandbox.example-razorpay.test/v1/payment_links");
  });

  test("maps a 401 to a non-retryable unauthorized error", async () => {
    const fetchImpl = fakeFetch({ status: 401, body: { error: { description: "invalid token" } } });
    await assert.rejects(
      () => createPaymentLink(bearerApiAuth("bad-token"), BASE_INPUT, fetchImpl),
      (err: unknown) => {
        assert.ok(err instanceof RazorpayPaymentsApiError);
        assert.equal(err.status, 401);
        assert.equal(err.retryable, false);
        return true;
      },
    );
  });

  test("maps a 429 to a retryable rate-limit error", async () => {
    const fetchImpl = fakeFetch({ status: 429, body: {} });
    await assert.rejects(
      () => createPaymentLink(bearerApiAuth("access-token-xyz"), BASE_INPUT, fetchImpl),
      (err: unknown) => {
        assert.ok(err instanceof RazorpayPaymentsApiError);
        assert.equal(err.status, 429);
        assert.equal(err.retryable, true);
        return true;
      },
    );
  });

  test("maps a 5xx to a retryable temporarily-unavailable error", async () => {
    const fetchImpl = fakeFetch({ status: 503, body: {} });
    await assert.rejects(
      () => createPaymentLink(bearerApiAuth("access-token-xyz"), BASE_INPUT, fetchImpl),
      (err: unknown) => {
        assert.ok(err instanceof RazorpayPaymentsApiError);
        assert.equal(err.retryable, true);
        return true;
      },
    );
  });

  test("throws (never fabricates a link) when the response is missing required fields", async () => {
    const fetchImpl = fakeFetch({ status: 200, body: { status: "created" } });
    await assert.rejects(
      () => createPaymentLink(bearerApiAuth("access-token-xyz"), BASE_INPUT, fetchImpl),
      RazorpayPaymentsApiError,
    );
  });

  test("a network failure never crashes the caller with a raw/unhandled error", async () => {
    const throwingFetch: typeof fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await assert.rejects(
      () => createPaymentLink(bearerApiAuth("access-token-xyz"), BASE_INPUT, throwingFetch),
      RazorpayPaymentsApiError,
    );
  });

  test("never includes the access token in a thrown error message", async () => {
    const fetchImpl = fakeFetch({ status: 400, body: { error: { description: "bad request" } } });
    try {
      await createPaymentLink(
        bearerApiAuth("super-secret-access-token-should-not-leak"),
        BASE_INPUT,
        fetchImpl,
      );
      assert.fail("expected createPaymentLink to throw");
    } catch (err) {
      assert.doesNotMatch((err as Error).message, /super-secret-access-token-should-not-leak/);
    }
  });
});

describe("getPaymentLinkStatus", () => {
  test("returns the mapped status and amount paid on success", async () => {
    const fetchImpl = fakeFetch({
      status: 200,
      // The shape Razorpay returned for the Part A test link once paid.
      body: {
        id: "plink_abc",
        status: "paid",
        amount: 50000,
        amount_paid: 50000,
        currency: "INR",
        order_id: "order_abc",
        payments: [
          { payment_id: "pay_failed", status: "failed", amount: 50000 },
          { payment_id: "pay_ok", status: "captured", amount: 50000, method: "card" },
        ],
      },
    });
    const result = await getPaymentLinkStatus(
      bearerApiAuth("access-token-xyz"),
      "plink_abc",
      fetchImpl,
    );
    assert.deepEqual(result, {
      status: "CAPTURED",
      rawStatus: "paid",
      amountPaidMinorUnits: 50000,
      currency: "INR",
      orderId: "order_abc",
      paymentId: "pay_ok",
    });
  });

  test("is a GET request against /payment_links/{id}, never mutating provider state", async () => {
    let capturedMethod: string | undefined;
    let capturedUrl: string | undefined;
    const fetchImpl = fakeFetch(
      { status: 200, body: { id: "plink_abc", status: "created" } },
      (input, init) => {
        capturedUrl = String(input);
        capturedMethod = (init as RequestInit).method;
      },
    );
    await getPaymentLinkStatus(bearerApiAuth("access-token-xyz"), "plink_abc", fetchImpl);
    assert.equal(capturedMethod, "GET");
    assert.equal(capturedUrl, "https://api.razorpay.com/v1/payment_links/plink_abc");
  });

  test("throws when the response is missing a status field", async () => {
    const fetchImpl = fakeFetch({ status: 200, body: { id: "plink_abc" } });
    await assert.rejects(
      () => getPaymentLinkStatus(bearerApiAuth("access-token-xyz"), "plink_abc", fetchImpl),
      RazorpayPaymentsApiError,
    );
  });
});

describe("API-key auth and Razorpay's own notifications", () => {
  test("API-key connections authenticate with Basic key id:secret and no account header", () => {
    const auth = basicApiAuth("rzp_test_Abc123", "s3cret");
    assert.deepEqual(auth.headers, {
      Authorization: `Basic ${Buffer.from("rzp_test_Abc123:s3cret").toString("base64")}`,
    });
  });

  test("Razorpay is never asked to SMS or email the customer, even with a phone and email", async () => {
    let body: Record<string, unknown> | undefined;
    const fetchImpl = fakeFetch(
      {
        status: 200,
        body: { id: "plink_abc", short_url: "https://rzp.io/i/abc", status: "created" },
      },
      (_input, init) => {
        body = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
      },
    );
    await createPaymentLink(
      basicApiAuth("rzp_test_Abc123", "s3cret"),
      { ...BASE_INPUT, customerEmail: "priya@example.com" },
      fetchImpl,
    );
    assert.deepEqual(body!["notify"], { sms: false, email: false });
  });

  test("verifyApiAccess is one read-only GET; a 401 is a RazorpayPaymentsApiError", async () => {
    const seen: { url: string; method: string | undefined }[] = [];
    const ok = fakeFetch({ status: 200, body: { items: [] } }, (input, init) => {
      seen.push({ url: String(input), method: (init as RequestInit).method });
    });
    await verifyApiAccess(basicApiAuth("rzp_test_Abc123", "s3cret"), ok);
    assert.deepEqual(seen, [
      { url: "https://api.razorpay.com/v1/payments?count=1", method: "GET" },
    ]);
    await assert.rejects(
      verifyApiAccess(basicApiAuth("rzp_test_Abc123", "bad"), fakeFetch({ status: 401, body: {} })),
      (err: unknown) => err instanceof RazorpayPaymentsApiError && err.status === 401,
    );
  });
});

describe("cancelPaymentLink", () => {
  test("POSTs to /payment_links/{id}/cancel; Razorpay refusing (e.g. already paid) is an error, not a success", async () => {
    const seen: { url: string; method: string | undefined }[] = [];
    const ok = fakeFetch(
      { status: 200, body: { id: "plink_abc", status: "cancelled" } },
      (input, init) => {
        seen.push({ url: String(input), method: (init as RequestInit).method });
      },
    );
    assert.equal(await cancelPaymentLink(bearerApiAuth("t"), "plink_abc", ok), "cancelled");
    assert.deepEqual(seen, [
      { url: "https://api.razorpay.com/v1/payment_links/plink_abc/cancel", method: "POST" },
    ]);
    await assert.rejects(
      cancelPaymentLink(
        bearerApiAuth("t"),
        "plink_abc",
        fakeFetch({
          status: 400,
          body: { error: { description: "payment link is already paid" } },
        }),
      ),
      RazorpayPaymentsApiError,
    );
  });
});
