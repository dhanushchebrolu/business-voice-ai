import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/** Source-scan coverage for the dashboard payment-link server functions (no auth harness here, as for razorpay.functions.test.ts). */
const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "payment-links.functions.ts"),
  "utf8",
);
const code = src.replace(/\/\*\*[\s\S]*?\*\//g, "");

describe("payment-link server functions", () => {
  test("both are authenticated, and the organization comes only from the user's membership", () => {
    assert.equal(code.match(/\.middleware\(\[requireSupabaseAuth\]\)/g)?.length, 2);
    assert.doesNotMatch(code, /organizationId:\s*z\./);
    assert.doesNotMatch(code, /organizationId:\s*(data|input)\./);
  });

  test("creating a link requires owner/admin and re-checks the business belongs to the workspace", () => {
    assert.match(code, /role !== "owner" && role !== "admin"/);
    assert.match(code, /business\.organization_id !== organizationId/);
  });

  test("mode is a required test|live choice with no default, and live needs confirmLive passed through", () => {
    assert.match(code, /mode: z\.enum\(\["test", "live"\]\),/);
    assert.doesNotMatch(code, /\.default\(/);
    assert.match(code, /confirmLive: data\.confirmLive/);
  });

  test("every link is created through createPaymentLinkRequest as source manual, with a per-submission key", () => {
    assert.match(code, /createPaymentLinkRequest\(supabaseAdmin/);
    assert.match(code, /source: "manual"/);
    assert.match(code, /idempotencyKey: z\.string\(\)\.uuid\(\)/);
  });

  test("the status read never writes payment state and is limited to the caller's workspace", () => {
    assert.match(code, /pr\.organization_id !== organizationId/);
    assert.doesNotMatch(code, /\.update\(|\.insert\(|\.upsert\(/);
  });

  test("nothing secret is selected or returned", () => {
    assert.doesNotMatch(
      code,
      /encrypted_credentials|encrypted_webhook_secret|keySecret|access_token/,
    );
  });
});
