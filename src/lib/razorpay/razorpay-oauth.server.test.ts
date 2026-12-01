import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  refreshAccessToken,
  revokeToken,
  fetchMerchantDetails,
  RazorpayOAuthError,
} from "./razorpay-oauth.server.ts";
import type { RazorpayConfig } from "./razorpay-config.server.ts";

const CONFIG: RazorpayConfig = {
  mode: "test",
  clientId: "test-client-id",
  clientSecret: "test-client-secret",
  redirectUri: "https://clickai.in/api/public/integrations/razorpay/callback",
  oauthAuthorizeUrl: "https://example-auth.test/authorize",
  oauthTokenUrl: "https://example-auth.test/token",
  oauthRevokeUrl: "https://example-auth.test/revoke",
  oauthScope: "read_write",
  merchantDetailsUrl: undefined,
};

function fakeFetch(response: { status: number; body: unknown }): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
}

describe("buildAuthorizationUrl", () => {
  test("points at the configured authorize endpoint with the right client/redirect/scope/state", () => {
    const url = new URL(buildAuthorizationUrl(CONFIG, "the-state-token"));
    assert.equal(url.origin + url.pathname, "https://example-auth.test/authorize");
    assert.equal(url.searchParams.get("client_id"), "test-client-id");
    assert.equal(url.searchParams.get("redirect_uri"), CONFIG.redirectUri);
    assert.equal(url.searchParams.get("scope"), "read_write");
    assert.equal(url.searchParams.get("state"), "the-state-token");
    assert.equal(url.searchParams.get("response_type"), "code");
  });

  test("never includes the client secret in the URL", () => {
    const url = buildAuthorizationUrl(CONFIG, "s");
    assert.doesNotMatch(url, /test-client-secret/);
  });

  test("uses whatever authorize URL is configured, not a hardcoded one", () => {
    const altConfig: RazorpayConfig = {
      ...CONFIG,
      oauthAuthorizeUrl: "https://other-auth.test/authorize",
    };
    const url = new URL(buildAuthorizationUrl(altConfig, "s"));
    assert.equal(url.origin + url.pathname, "https://other-auth.test/authorize");
  });
});

describe("exchangeAuthorizationCode", () => {
  test("returns the access token, refresh token, and expiry on success", async () => {
    const fetchImpl = fakeFetch({
      status: 200,
      body: { access_token: "access-123", refresh_token: "refresh-456", expires_in: 3600 },
    });
    const result = await exchangeAuthorizationCode(CONFIG, "auth-code", fetchImpl);
    assert.equal(result.accessToken, "access-123");
    assert.equal(result.refreshToken, "refresh-456");
    assert.equal(result.expiresInSeconds, 3600);
  });

  test("reads a connected account id when the token response includes one", async () => {
    const fetchImpl = fakeFetch({
      status: 200,
      body: {
        access_token: "access-123",
        refresh_token: "refresh-456",
        expires_in: 3600,
        razorpay_account_id: "acc_ABC123",
      },
    });
    const result = await exchangeAuthorizationCode(CONFIG, "auth-code", fetchImpl);
    assert.equal(result.accountId, "acc_ABC123");
  });

  test("leaves accountId undefined (never invented) when the response has no recognizable field", async () => {
    const fetchImpl = fakeFetch({
      status: 200,
      body: { access_token: "access-123", expires_in: 3600 },
    });
    const result = await exchangeAuthorizationCode(CONFIG, "auth-code", fetchImpl);
    assert.equal(result.accountId, undefined);
  });

  test("maps invalid_grant to a clear, safe, non-retryable error (expired/reused/revoked code)", async () => {
    const fetchImpl = fakeFetch({
      status: 400,
      body: { error: "invalid_grant", error_description: "Malformed auth code." },
    });
    await assert.rejects(
      () => exchangeAuthorizationCode(CONFIG, "bad-code", fetchImpl),
      (err: unknown) => {
        assert.ok(err instanceof RazorpayOAuthError);
        assert.equal(err.status, 401);
        assert.equal(err.retryable, false);
        return true;
      },
    );
  });

  test("maps a 429 to a retryable rate-limit error", async () => {
    const fetchImpl = fakeFetch({ status: 429, body: { error: "rate_limit" } });
    await assert.rejects(
      () => exchangeAuthorizationCode(CONFIG, "code", fetchImpl),
      (err: unknown) => {
        assert.ok(err instanceof RazorpayOAuthError);
        assert.equal(err.status, 429);
        assert.equal(err.retryable, true);
        return true;
      },
    );
  });

  test("maps a 5xx to a retryable 'temporarily unavailable' error", async () => {
    const fetchImpl = fakeFetch({ status: 503, body: {} });
    await assert.rejects(
      () => exchangeAuthorizationCode(CONFIG, "code", fetchImpl),
      (err: unknown) => {
        assert.ok(err instanceof RazorpayOAuthError);
        assert.equal(err.status, 503);
        assert.equal(err.retryable, true);
        return true;
      },
    );
  });

  test("maps a 401/403 to a non-retryable unauthorized error", async () => {
    const fetchImpl = fakeFetch({ status: 403, body: { error: "access_denied" } });
    await assert.rejects(
      () => exchangeAuthorizationCode(CONFIG, "code", fetchImpl),
      (err: unknown) => {
        assert.ok(err instanceof RazorpayOAuthError);
        assert.equal(err.status, 403);
        assert.equal(err.retryable, false);
        return true;
      },
    );
  });

  test("a network failure never crashes the caller with an unhandled/raw error", async () => {
    const throwingFetch: typeof fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await assert.rejects(
      () => exchangeAuthorizationCode(CONFIG, "code", throwingFetch),
      RazorpayOAuthError,
    );
  });

  test("never includes the client secret in the thrown error message", async () => {
    const fetchImpl = fakeFetch({ status: 400, body: { error: "invalid_request" } });
    try {
      await exchangeAuthorizationCode(CONFIG, "code", fetchImpl);
      assert.fail("expected exchangeAuthorizationCode to throw");
    } catch (err) {
      assert.doesNotMatch((err as Error).message, /test-client-secret/);
    }
  });
});

describe("refreshAccessToken", () => {
  test("returns a fresh access token from a stored refresh token", async () => {
    const fetchImpl = fakeFetch({
      status: 200,
      body: { access_token: "new-access", expires_in: 3600 },
    });
    const result = await refreshAccessToken(CONFIG, "stored-refresh-token", fetchImpl);
    assert.equal(result.accessToken, "new-access");
    assert.equal(result.expiresInSeconds, 3600);
  });

  test("maps a revoked/expired refresh token to invalid_grant handling (needs re-auth)", async () => {
    const fetchImpl = fakeFetch({ status: 400, body: { error: "invalid_grant" } });
    await assert.rejects(
      () => refreshAccessToken(CONFIG, "revoked-token", fetchImpl),
      (err: unknown) => {
        assert.ok(err instanceof RazorpayOAuthError);
        assert.equal(err.status, 401);
        assert.equal(err.retryable, false);
        return true;
      },
    );
  });
});

describe("fetchMerchantDetails", () => {
  test("returns null (no network call) when RAZORPAY_MERCHANT_DETAILS_URL is not configured", async () => {
    let called = false;
    const fetchImpl: typeof fetch = (async () => {
      called = true;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const result = await fetchMerchantDetails(CONFIG, "access-token", fetchImpl);
    assert.equal(result, null);
    assert.equal(called, false);
  });

  test("returns merchant details when a details URL is configured and the response is well-formed", async () => {
    const configured: RazorpayConfig = {
      ...CONFIG,
      merchantDetailsUrl: "https://example-api.test/merchant",
    };
    const fetchImpl = fakeFetch({
      status: 200,
      body: {
        razorpay_account_id: "acc_ABC123",
        business_name: "Example Business",
        email: "business@example.com",
        phone: "+911234567890",
        status: "activated",
      },
    });
    const details = await fetchMerchantDetails(configured, "access-token", fetchImpl);
    assert.deepEqual(details, {
      accountId: "acc_ABC123",
      businessName: "Example Business",
      displayName: undefined,
      email: "business@example.com",
      phone: "+911234567890",
      status: "activated",
    });
  });

  test("throws when the configured endpoint returns 401 (needs re-auth, not a fake success)", async () => {
    const configured: RazorpayConfig = {
      ...CONFIG,
      merchantDetailsUrl: "https://example-api.test/merchant",
    };
    const fetchImpl = fakeFetch({ status: 401, body: {} });
    await assert.rejects(
      () => fetchMerchantDetails(configured, "access-token", fetchImpl),
      (err: unknown) => {
        assert.ok(err instanceof RazorpayOAuthError);
        assert.equal(err.status, 401);
        assert.equal(err.retryable, false);
        return true;
      },
    );
  });

  test("throws (never returns a fabricated result) when the response has no account id", async () => {
    const configured: RazorpayConfig = {
      ...CONFIG,
      merchantDetailsUrl: "https://example-api.test/merchant",
    };
    const fetchImpl = fakeFetch({ status: 200, body: { email: "business@example.com" } });
    await assert.rejects(
      () => fetchMerchantDetails(configured, "access-token", fetchImpl),
      RazorpayOAuthError,
    );
  });
});

/** Records every request: the exact URL, method, headers and JSON body. */
function recordingFetch(response: { status: number; body: unknown }) {
  const requests: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: unknown;
  }[] = [];
  const fetchImpl = (async (input: unknown, init: RequestInit) => {
    requests.push({
      url: String(input),
      method: String(init.method),
      headers: init.headers as Record<string, string>,
      body: JSON.parse(String(init.body)),
    });
    return new Response(JSON.stringify(response.body), { status: response.status });
  }) as unknown as typeof fetch;
  return { requests, fetchImpl };
}

const TOKEN_RESPONSE = {
  public_token: "rzp_test_oauth_XXXXXXXX",
  token_type: "Bearer",
  expires_in: 7862400,
  access_token: "access-abc",
  refresh_token: "refresh-def",
  razorpay_account_id: "acc_Dhk2qDbmu6FwZH",
};

describe("exact OAuth requests (razorpay.com/docs/partners/.../integrate-oauth)", () => {
  test("the code exchange is one JSON POST with the documented fields, including the mode", async () => {
    for (const mode of ["test", "live"] as const) {
      const { requests, fetchImpl } = recordingFetch({ status: 200, body: TOKEN_RESPONSE });
      const tokens = await exchangeAuthorizationCode({ ...CONFIG, mode }, "the-code", fetchImpl);
      assert.deepEqual(requests, [
        {
          url: "https://example-auth.test/token",
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: {
            client_id: "test-client-id",
            client_secret: "test-client-secret",
            grant_type: "authorization_code",
            redirect_uri: "https://clickai.in/api/public/integrations/razorpay/callback",
            code: "the-code",
            mode,
          },
        },
      ]);
      assert.deepEqual(tokens, {
        accessToken: "access-abc",
        refreshToken: "refresh-def",
        expiresInSeconds: 7862400,
        accountId: "acc_Dhk2qDbmu6FwZH",
      });
    }
  });

  test("the refresh is a JSON POST with exactly the documented fields (no mode, no redirect)", async () => {
    const { requests, fetchImpl } = recordingFetch({ status: 200, body: TOKEN_RESPONSE });
    const tokens = await refreshAccessToken(CONFIG, "old-refresh", fetchImpl);
    assert.deepEqual(requests[0]!.body, {
      client_id: "test-client-id",
      client_secret: "test-client-secret",
      grant_type: "refresh_token",
      refresh_token: "old-refresh",
    });
    assert.equal(requests[0]!.headers["Content-Type"], "application/json");
    assert.equal(tokens.refreshToken, "refresh-def", "the rotated refresh token is returned");
  });

  test("revoke is a JSON POST to the revoke endpoint with the token and its type", async () => {
    const { requests, fetchImpl } = recordingFetch({
      status: 200,
      body: { message: "Token Revoked" },
    });
    await revokeToken(CONFIG, "refresh-def", "refresh_token", fetchImpl);
    assert.deepEqual(requests, [
      {
        url: "https://example-auth.test/revoke",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: {
          client_id: "test-client-id",
          client_secret: "test-client-secret",
          token_type_hint: "refresh_token",
          token: "refresh-def",
        },
      },
    ]);
  });

  test("revoke failures surface as RazorpayOAuthError without the secret or the token", async () => {
    const { fetchImpl } = recordingFetch({
      status: 400,
      body: { error: { code: "BAD_REQUEST_ERROR", description: "token is invalid" } },
    });
    await assert.rejects(
      revokeToken(CONFIG, "secret-token-value", "access_token", fetchImpl),
      (err) => {
        assert.ok(err instanceof RazorpayOAuthError);
        assert.match(err.message, /token is invalid/);
        assert.doesNotMatch(err.message, /secret-token-value|test-client-secret/);
        return true;
      },
    );
    const down = (async () => {
      throw new TypeError("network");
    }) as unknown as typeof fetch;
    await assert.rejects(revokeToken(CONFIG, "t", "access_token", down), (err) => {
      assert.ok(err instanceof RazorpayOAuthError);
      assert.equal(err.retryable, true);
      return true;
    });
  });

  test("Razorpay's API-style error body ({ error: { description } }) is read, not dropped", async () => {
    const { fetchImpl } = recordingFetch({
      status: 400,
      body: { error: { code: "BAD_REQUEST_ERROR", description: "redirect_uri mismatch" } },
    });
    await assert.rejects(
      exchangeAuthorizationCode(CONFIG, "c", fetchImpl),
      /redirect_uri mismatch/,
    );
  });
});
