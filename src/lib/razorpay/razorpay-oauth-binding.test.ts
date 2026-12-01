import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  completeRazorpayOAuthForUser,
  RazorpayConnectionError,
} from "./razorpay-connection.server.ts";
import { createOAuthState } from "../google-calendar/oauth-state.server.ts";
import { callbackRedirectLocation, readOAuthHandoff } from "./razorpay-oauth-handoff.ts";
import { memorySupabase } from "../payments/memory-supabase.test-helper.ts";

// M1 (PR #6 review): the Razorpay OAuth callback used to redeem the state and
// exchange the code for whoever's browser arrived there. An attacker could
// start "Connect Razorpay" in their own workspace, send the authorization
// link to a merchant, and, once the merchant approved it, own a connection
// to the merchant's Razorpay account. Completion now only works for the
// signed-in user the state was issued to.

const ENV: Record<string, string> = {
  RAZORPAY_CLIENT_ID: "prod-client-id",
  RAZORPAY_CLIENT_SECRET: "prod-client-secret",
  RAZORPAY_TEST_CLIENT_ID: "dev-client-id",
  RAZORPAY_TEST_CLIENT_SECRET: "dev-client-secret",
  RAZORPAY_REDIRECT_URI: "https://clickai.example/api/public/integrations/razorpay/callback",
};
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of [...Object.keys(ENV), "RAZORPAY_CREDENTIAL_ENCRYPTION_KEY"])
    saved[k] = process.env[k];
  Object.assign(process.env, ENV);
  process.env["RAZORPAY_CREDENTIAL_ENCRYPTION_KEY"] = randomBytes(32).toString("base64");
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const ATTACKER = { user: "user-attacker", org: "org-attacker", biz: "biz-attacker" };
const MERCHANT = { user: "user-merchant", org: "org-merchant", biz: "biz-merchant" };

function db() {
  return memorySupabase({
    tables: {
      oauth_states: [],
      razorpay_connections: [],
      organization_members: [
        { user_id: ATTACKER.user, organization_id: ATTACKER.org, role: "owner" },
        { user_id: MERCHANT.user, organization_id: MERCHANT.org, role: "owner" },
      ],
      businesses: [
        { id: ATTACKER.biz, organization_id: ATTACKER.org },
        { id: MERCHANT.biz, organization_id: MERCHANT.org },
      ],
    },
  });
}

/** A fake auth.razorpay.com: every code is exchanged for the merchant's account. */
function razorpay() {
  const exchanges: string[] = [];
  const fetchImpl = (async (_url: unknown, init: RequestInit) => {
    exchanges.push(String((JSON.parse(String(init.body)) as Record<string, unknown>)["code"]));
    return new Response(
      JSON.stringify({
        access_token: "merchant-access",
        refresh_token: "merchant-refresh",
        expires_in: 7862400,
        razorpay_account_id: "acc_merchant",
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  return { exchanges, fetchImpl };
}

const start = (m: ReturnType<typeof db>, who: typeof ATTACKER, mode: "test" | "live" = "test") =>
  createOAuthState(m.client, {
    provider: `razorpay_${mode}`,
    organizationId: who.org,
    businessId: who.biz,
    userId: who.user,
    redirectTo: "/app/integrations",
  });

const refusedWith = (code: string) => (err: unknown) => {
  assert.ok(err instanceof RazorpayConnectionError, String(err));
  assert.equal(err.code, code);
  return true;
};

describe("M1 exploit: connecting someone else's Razorpay account to your workspace", () => {
  test("the merchant completing the attacker's authorization is refused; nothing is exchanged or stored", async () => {
    const m = db();
    const rp = razorpay();
    const attackerState = await start(m, ATTACKER);
    // The merchant approved the attacker's link: Razorpay sends the merchant's
    // browser (signed in to ClickAI as the merchant) back with a valid code.
    await assert.rejects(
      completeRazorpayOAuthForUser(
        m.client,
        { userId: MERCHANT.user, state: attackerState, code: "merchant-code" },
        rp.fetchImpl,
      ),
      refusedWith("INVALID_STATE"),
    );
    assert.equal(rp.exchanges.length, 0, "the merchant's code is never exchanged");
    assert.equal(m.tables["razorpay_connections"]!.length, 0);
    // The attacker's state is left unredeemed, and it is useless without the code.
    assert.equal(m.tables["oauth_states"]![0]!["consumed_at"] ?? null, null);
  });

  test("a merchant who is not signed in to ClickAI at all cannot complete it either", async () => {
    const m = db();
    const rp = razorpay();
    const attackerState = await start(m, ATTACKER);
    await assert.rejects(
      completeRazorpayOAuthForUser(
        m.client,
        { userId: "", state: attackerState, code: "merchant-code" },
        rp.fetchImpl,
      ),
      refusedWith("INVALID_STATE"),
    );
    assert.equal(rp.exchanges.length, 0);
  });

  test("the callback itself redeems nothing: it only forwards to the signed-in app page", () => {
    const location = callbackRedirectLocation(
      new URLSearchParams({ code: "merchant-code", state: "abc_DEF-123" }),
    );
    assert.equal(location.split("#")[0], "/app/integrations");
    assert.ok(!location.split("#")[0]!.includes("code"), "the code never travels in the query");
    assert.deepEqual(readOAuthHandoff(location.slice(location.indexOf("#"))), {
      kind: "complete",
      code: "merchant-code",
      state: "abc_DEF-123",
    });
  });
});

describe("legitimate OAuth still works", () => {
  for (const mode of ["test", "live"] as const) {
    test(`the owner who started a ${mode} connection completes it in their own workspace`, async () => {
      const m = db();
      const rp = razorpay();
      const state = await start(m, MERCHANT, mode);
      const result = await completeRazorpayOAuthForUser(
        m.client,
        { userId: MERCHANT.user, state, code: "merchant-code" },
        rp.fetchImpl,
      );
      assert.equal(result.mode, mode);
      assert.deepEqual(rp.exchanges, ["merchant-code"]);
      const row = m.tables["razorpay_connections"]![0]!;
      assert.equal(row["organization_id"], MERCHANT.org);
      assert.equal(row["business_id"], MERCHANT.biz);
      assert.equal(row["mode"], mode);
      assert.equal(row["razorpay_account_id"], "acc_merchant");
      assert.ok(m.tables["oauth_states"]![0]!["consumed_at"]);
    });
  }
});

describe("state is single-use, short-lived and must be ClickAI's own", () => {
  test("replayed: a second completion with the same state is refused", async () => {
    const m = db();
    const rp = razorpay();
    const state = await start(m, MERCHANT);
    await completeRazorpayOAuthForUser(
      m.client,
      { userId: MERCHANT.user, state, code: "c1" },
      rp.fetchImpl,
    );
    await assert.rejects(
      completeRazorpayOAuthForUser(
        m.client,
        { userId: MERCHANT.user, state, code: "c2" },
        rp.fetchImpl,
      ),
      refusedWith("INVALID_STATE"),
    );
    assert.deepEqual(rp.exchanges, ["c1"]);
  });

  test("expired, missing, made-up and other-provider states are refused before any exchange", async () => {
    const m = db();
    const rp = razorpay();
    const expired = await start(m, MERCHANT);
    m.tables["oauth_states"]![0]!["expires_at"] = new Date(Date.now() - 1000).toISOString();
    const google = await createOAuthState(m.client, {
      provider: "google_calendar",
      organizationId: MERCHANT.org,
      businessId: MERCHANT.biz,
      userId: MERCHANT.user,
    });
    for (const state of [expired, "", "made-up-state", google]) {
      await assert.rejects(
        completeRazorpayOAuthForUser(
          m.client,
          { userId: MERCHANT.user, state, code: "c" },
          rp.fetchImpl,
        ),
        refusedWith("INVALID_STATE"),
        state,
      );
    }
    assert.equal(rp.exchanges.length, 0);
  });

  test("a user no longer owner/admin of the workspace when completing is refused", async () => {
    const m = db();
    const rp = razorpay();
    const state = await start(m, MERCHANT);
    m.tables["organization_members"]![1]!["role"] = "viewer";
    await assert.rejects(
      completeRazorpayOAuthForUser(
        m.client,
        { userId: MERCHANT.user, state, code: "c" },
        rp.fetchImpl,
      ),
      refusedWith("FORBIDDEN"),
    );
    assert.equal(rp.exchanges.length, 0);
  });

  test("a business that no longer belongs to the workspace is refused", async () => {
    const m = db();
    const rp = razorpay();
    const state = await start(m, MERCHANT);
    m.tables["businesses"]![1]!["organization_id"] = ATTACKER.org;
    await assert.rejects(
      completeRazorpayOAuthForUser(
        m.client,
        { userId: MERCHANT.user, state, code: "c" },
        rp.fetchImpl,
      ),
      refusedWith("INVALID_STATE"),
    );
    assert.equal(rp.exchanges.length, 0);
  });
});

describe("callback hand-off parsing", () => {
  test("denied consent and malformed input become errors, never a completion", () => {
    const go = (q: Record<string, string>) =>
      readOAuthHandoff(callbackRedirectLocation(new URLSearchParams(q)).replace(/^[^#]*/, ""));
    assert.deepEqual(go({ error: "access_denied", state: "s" }), {
      kind: "error",
      reason: "denied",
    });
    assert.deepEqual(go({ error: "server_error" }), { kind: "error", reason: "razorpay_error" });
    assert.deepEqual(go({ state: "s" }), { kind: "error", reason: "invalid_request" });
    assert.deepEqual(go({ code: "c" }), { kind: "error", reason: "invalid_request" });
    assert.deepEqual(go({ code: "c", state: "bad state<script>" }), {
      kind: "error",
      reason: "invalid_request",
    });
    assert.deepEqual(go({ code: "x".repeat(2049), state: "s" }), {
      kind: "error",
      reason: "invalid_request",
    });
    assert.equal(readOAuthHandoff(""), null);
    assert.equal(readOAuthHandoff("#section-2"), null);
  });
});
