import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  validateRazorpayEnv,
  resolveRazorpayConfig,
  RAZORPAY_OAUTH_DEFAULTS,
} from "./razorpay-config.server.ts";

const VARS = [
  "RAZORPAY_CLIENT_ID",
  "RAZORPAY_CLIENT_SECRET",
  "RAZORPAY_TEST_CLIENT_ID",
  "RAZORPAY_TEST_CLIENT_SECRET",
  "RAZORPAY_REDIRECT_URI",
  "RAZORPAY_TEST_REDIRECT_URI",
  "RAZORPAY_OAUTH_AUTHORIZE_URL",
  "RAZORPAY_OAUTH_TOKEN_URL",
  "RAZORPAY_OAUTH_REVOKE_URL",
  "RAZORPAY_OAUTH_SCOPE",
  "RAZORPAY_MERCHANT_DETAILS_URL",
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of VARS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function setLive() {
  process.env["RAZORPAY_CLIENT_ID"] = "prod-client-id";
  process.env["RAZORPAY_CLIENT_SECRET"] = "prod-client-secret";
  process.env["RAZORPAY_REDIRECT_URI"] =
    "https://clickai.example/api/public/integrations/razorpay/callback";
}
function setTest() {
  process.env["RAZORPAY_TEST_CLIENT_ID"] = "dev-client-id";
  process.env["RAZORPAY_TEST_CLIENT_SECRET"] = "dev-client-secret";
  process.env["RAZORPAY_REDIRECT_URI"] =
    "https://clickai.example/api/public/integrations/razorpay/callback";
}

describe("validateRazorpayEnv", () => {
  test("names exactly the missing variables of each mode, never values", () => {
    assert.deepEqual(validateRazorpayEnv("live"), {
      allPresent: false,
      missing: ["RAZORPAY_CLIENT_ID", "RAZORPAY_CLIENT_SECRET", "RAZORPAY_REDIRECT_URI"],
    });
    assert.deepEqual(validateRazorpayEnv("test").missing, [
      "RAZORPAY_TEST_CLIENT_ID",
      "RAZORPAY_TEST_CLIENT_SECRET",
      "RAZORPAY_REDIRECT_URI",
    ]);
    setLive();
    assert.deepEqual(validateRazorpayEnv("live"), { allPresent: true, missing: [] });
    assert.equal(JSON.stringify(validateRazorpayEnv("live")).includes("prod-client"), false);
  });

  test("configuring live never makes test available, and the reverse", () => {
    setLive();
    assert.equal(validateRazorpayEnv("test").allPresent, false);
    for (const k of VARS) delete process.env[k];
    setTest();
    assert.equal(validateRazorpayEnv("live").allPresent, false);
  });
});

describe("resolveRazorpayConfig", () => {
  test("null (never throws) for a mode without its client", () => {
    assert.equal(resolveRazorpayConfig("live"), null);
    setTest();
    assert.equal(resolveRazorpayConfig("live"), null);
  });

  test("live uses the production client, test the development client; endpoints default to Razorpay's documented ones", () => {
    setLive();
    setTest();
    assert.deepEqual(resolveRazorpayConfig("live"), {
      mode: "live",
      clientId: "prod-client-id",
      clientSecret: "prod-client-secret",
      redirectUri: "https://clickai.example/api/public/integrations/razorpay/callback",
      oauthAuthorizeUrl: "https://auth.razorpay.com/authorize",
      oauthTokenUrl: "https://auth.razorpay.com/token",
      oauthRevokeUrl: "https://auth.razorpay.com/revoke",
      oauthScope: "read_write",
      merchantDetailsUrl: undefined,
    });
    const testConfig = resolveRazorpayConfig("test")!;
    assert.equal(testConfig.mode, "test");
    assert.equal(testConfig.clientId, "dev-client-id");
    assert.equal(testConfig.clientSecret, "dev-client-secret");
    assert.equal(RAZORPAY_OAUTH_DEFAULTS.scope, "read_write");
  });

  test("the test redirect override applies to test only; endpoint overrides apply to both", () => {
    setLive();
    setTest();
    process.env["RAZORPAY_TEST_REDIRECT_URI"] =
      "http://localhost:8088/api/public/integrations/razorpay/callback";
    process.env["RAZORPAY_OAUTH_TOKEN_URL"] = "https://auth.example.test/token";
    assert.equal(
      resolveRazorpayConfig("test")!.redirectUri,
      "http://localhost:8088/api/public/integrations/razorpay/callback",
    );
    assert.equal(
      resolveRazorpayConfig("live")!.redirectUri,
      "https://clickai.example/api/public/integrations/razorpay/callback",
    );
    assert.equal(resolveRazorpayConfig("live")!.oauthTokenUrl, "https://auth.example.test/token");
  });
});
