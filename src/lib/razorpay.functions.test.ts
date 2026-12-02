import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Source-scan coverage for the Razorpay dashboard server functions — same
 * convention as google-calendar.functions.test.ts for createServerFn
 * modules (no live Supabase/auth harness in this environment).
 */

const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "razorpay.functions.ts"),
  "utf8",
);
// Actual code only — strips the file's own doc comments, which legitimately
// discuss (in prose) the column this file must never select/return.
const code = src.replace(/\/\*\*[\s\S]*?\*\//g, "");

describe("authentication and tenant derivation", () => {
  test("every exported server function is gated by requireSupabaseAuth", () => {
    const matches = src.match(/\.middleware\(\[requireSupabaseAuth\]\)/g) ?? [];
    assert.equal(
      matches.length,
      10,
      "listRazorpayConnections, getRazorpayIntegrationStatus, startRazorpayConnection, completeRazorpayConnection, reconnectRazorpayConnection, verifyRazorpayConnection, disconnectRazorpayConnection, listOrgBusinessesForRazorpay, connectRazorpayWithApiKey, setRazorpayAgentConnection",
    );
  });

  test("organizationId always comes from organization_members via resolveOrgId, never from client input", () => {
    assert.match(src, /await resolveOrgId\(context\)/);
    assert.doesNotMatch(src, /organizationId:\s*(data|input)\./);
  });

  test("no input schema accepts an organizationId or businessId-as-tenant-identity field beyond the one intentional businessId selector input", () => {
    assert.doesNotMatch(src, /organizationId:\s*z\./);
  });

  test("business ownership is explicitly re-validated before starting a connection", () => {
    assert.match(src, /assertBusinessOwnership\(/);
    assert.match(src, /business\.organization_id !== organizationId/);
  });

  test("connection ownership is explicitly re-validated before reconnect/verify/disconnect", () => {
    assert.match(src, /connection\.organization_id !== organizationId/);
  });
});

describe("credential handling", () => {
  test("never returns encrypted_credentials, an access token, a refresh token, or a client/key secret to the caller", () => {
    for (const forbidden of [
      "encrypted_credentials",
      "accessToken",
      "refreshToken",
      "access_token",
      "refresh_token",
      "clientSecret",
      "client_secret",
    ]) {
      assert.equal(code.includes(forbidden), false, `must not reference/return ${forbidden}`);
    }
  });

  test("uses server-generated OAuth state, never trusts a client-supplied one", () => {
    assert.match(src, /createOAuthState\(/);
  });

  test("start and reconnect both build the authorization URL through one shared helper and the razorpay-oauth module", () => {
    assert.equal(src.match(/buildAuthorizationUrl\(/g)?.length, 1);
    assert.equal(code.match(/return beginOAuth\(supabaseAdmin, \{/g)?.length, 2);
  });

  test("the OAuth mode is explicit, carried in ClickAI's own state, and live start needs confirmation", () => {
    assert.match(code, /mode: z\.enum\(\["test", "live"\]\),/);
    assert.match(code, /provider: `razorpay_\$\{mode\}`/);
    assert.match(code, /data\.mode === "live" && data\.confirmLive !== true/);
    // Reconnect re-authorizes in the connection's own stored mode, never one from the request.
    assert.match(code, /mode: connection\.mode as "test" \| "live"/);
  });
});

describe("mutations use the privileged client because RLS has no authenticated write policy for this table", () => {
  test("start/reconnect/verify/disconnect all go through supabaseAdmin", () => {
    const mutationFns = [
      "startRazorpayConnection",
      "reconnectRazorpayConnection",
      "verifyRazorpayConnection",
      "disconnectRazorpayConnection",
    ];
    for (const fn of mutationFns) {
      const start = src.indexOf(`export const ${fn}`);
      const end = src.indexOf("export const", start + 10);
      const block = src.slice(start, end === -1 ? undefined : end);
      assert.match(
        block,
        /await import\("@\/integrations\/supabase\/client\.server"\)/,
        `${fn} must use supabaseAdmin`,
      );
    }
  });
});

describe("scope separation from Phase 4 payment-transaction concerns", () => {
  test("this file contains no payment-transaction operations (Phase 4 scope, not Phase 3)", () => {
    for (const forbidden of [
      "createPaymentRequest",
      "createPaymentLink",
      "createPaymentQr",
      "refundPayment",
      "getPayment",
    ]) {
      assert.equal(code.includes(forbidden), false, `must not implement ${forbidden} in Phase 3`);
    }
  });
});

describe("API-key connections and the agent connection", () => {
  const block = (fn: string) => {
    const start = code.indexOf(`export const ${fn}`);
    const end = code.indexOf("export const", start + 10);
    return code.slice(start, end === -1 ? undefined : end);
  };

  test("the Key Secret is accepted as input but only the connection id is returned", () => {
    const connect = block("connectRazorpayWithApiKey");
    assert.match(connect, /return \{ connectionId \};/);
    assert.equal(code.match(/keySecret/g)?.length, 1, "only in the input schema");
  });

  test("storing keys and choosing the agent connection are owner/admin actions on the caller's own business", () => {
    for (const fn of ["connectRazorpayWithApiKey", "setRazorpayAgentConnection"]) {
      assert.match(block(fn), /await resolveAdminOrgId\(context\)/, fn);
      assert.match(
        block(fn),
        /assertBusinessOwnership\(supabaseAdmin, organizationId, data\.businessId\)/,
        fn,
      );
    }
    assert.match(code, /membership\.role !== "owner" && membership\.role !== "admin"/);
  });

  test("mode is an explicit test|live choice; the live agent connection needs confirmation", () => {
    assert.match(code, /const modeSchema = z\.enum\(\["test", "live"\]\);/);
    assert.match(
      block("setRazorpayAgentConnection"),
      /connection\.mode === "live" && data\.confirmLive !== true/,
    );
  });
});

describe("review fixes", () => {
  test("disconnect (deletes credentials, revokes at Razorpay) is owner/admin only", () => {
    const start = code.indexOf("export const disconnectRazorpayConnection");
    const end = code.indexOf("export const", start + 10);
    assert.match(code.slice(start, end), /await resolveAdminOrgId\(context\)/);
  });
});
