import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  completeRazorpayOAuth,
  disconnectRazorpayConnection,
  getValidRazorpayAccessToken,
  RazorpayConnectionError,
} from "./razorpay-connection.server.ts";
import { encryptCredential, decryptCredential } from "./razorpay-crypto.server.ts";
import { processRazorpayPaymentWebhook } from "../payments/payment-webhook.server.ts";
import { memorySupabase } from "../payments/memory-supabase.test-helper.ts";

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

type Req = { url: string; body: Record<string, unknown> };

/** A fake auth.razorpay.com: answers by grant/endpoint, optionally after a delay. */
function razorpayAuth(handler: (req: Req) => { status: number; body: unknown; delayMs?: number }) {
  const requests: Req[] = [];
  const fetchImpl = (async (input: unknown, init: RequestInit) => {
    const req = {
      url: String(input),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    };
    requests.push(req);
    const res = handler(req);
    if (res.delayMs) await new Promise((r) => setTimeout(r, res.delayMs));
    return new Response(JSON.stringify(res.body), { status: res.status });
  }) as unknown as typeof fetch;
  return { requests, fetchImpl };
}

const creds = (accessToken: string, refreshToken: string) =>
  encryptCredential(JSON.stringify({ accessToken, refreshToken }));

function oauthRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "conn-1",
    organization_id: "org-1",
    business_id: "biz-1",
    provider: "razorpay",
    mode: "live",
    auth_type: "oauth",
    connection_status: "CONNECTED",
    razorpay_account_id: "acc_A",
    use_for_agents: true,
    encrypted_credentials: creds("old-access", "refresh-1"),
    token_expires_at: new Date(Date.now() - 1000).toISOString(),
    ...overrides,
  };
}

const stored = (row: Record<string, unknown>) =>
  JSON.parse(decryptCredential(String(row["encrypted_credentials"]))) as Record<string, string>;

describe("completeRazorpayOAuth per mode", () => {
  test("a test connection uses the development client, sends mode=test and is stored as test", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [oauthRow({ mode: "live" })] } });
    const rp = razorpayAuth(() => ({
      status: 200,
      body: {
        access_token: "a",
        refresh_token: "r",
        expires_in: 7862400,
        razorpay_account_id: "acc_A",
      },
    }));
    await completeRazorpayOAuth(
      m.client,
      { organizationId: "org-1", businessId: "biz-1", mode: "test", code: "c" },
      rp.fetchImpl,
    );
    assert.equal(rp.requests[0]!.body["client_id"], "dev-client-id");
    assert.equal(rp.requests[0]!.body["mode"], "test");
    const rows = m.tables["razorpay_connections"]!;
    assert.equal(rows.length, 2, "the live connection is untouched");
    const testRow = rows.find((r) => r["mode"] === "test")!;
    assert.equal(testRow["auth_type"], "oauth");
    assert.equal(testRow["razorpay_account_id"], "acc_A");
    assert.equal(rows.find((r) => r["mode"] === "live")!["id"], "conn-1");
  });

  test("a token response without razorpay_account_id stores nothing", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [] } });
    const rp = razorpayAuth(() => ({
      status: 200,
      body: { access_token: "a", refresh_token: "r", expires_in: 3600 },
    }));
    await assert.rejects(
      completeRazorpayOAuth(
        m.client,
        { organizationId: "org-1", businessId: "biz-1", mode: "live", code: "c" },
        rp.fetchImpl,
      ),
      (err) => err instanceof RazorpayConnectionError && err.code === "OAUTH_FAILED",
    );
    assert.equal(m.tables["razorpay_connections"]!.length, 0);
  });

  test("a mode without its client configured is refused before any request", async () => {
    delete process.env["RAZORPAY_TEST_CLIENT_ID"];
    const m = memorySupabase({ tables: { razorpay_connections: [] } });
    const rp = razorpayAuth(() => ({ status: 500, body: {} }));
    await assert.rejects(
      completeRazorpayOAuth(
        m.client,
        { organizationId: "org-1", businessId: "biz-1", mode: "test", code: "c" },
        rp.fetchImpl,
      ),
      (err) => err instanceof RazorpayConnectionError && err.code === "NOT_CONFIGURED",
    );
    assert.equal(rp.requests.length, 0);
  });
});

describe("token refresh under concurrency (Razorpay rotates the refresh token)", () => {
  test("two workers refreshing at once: one rotates, the other uses its token; the connection stays healthy", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [oauthRow()] } });
    let refreshes = 0;
    const rp = razorpayAuth((req) => {
      refreshes++;
      assert.equal(req.body["refresh_token"], "refresh-1");
      // The first refresh wins; the second, with the now-dead refresh-1, fails later.
      return refreshes === 1
        ? {
            status: 200,
            body: { access_token: "access-2", refresh_token: "refresh-2", expires_in: 7862400 },
          }
        : { status: 400, body: { error: "invalid_grant" }, delayMs: 30 };
    });
    const [a, b] = await Promise.all([
      getValidRazorpayAccessToken(m.client, "conn-1", rp.fetchImpl),
      getValidRazorpayAccessToken(m.client, "conn-1", rp.fetchImpl),
    ]);
    assert.deepEqual([a, b], ["access-2", "access-2"]);
    const row = m.tables["razorpay_connections"]![0]!;
    assert.equal(row["connection_status"], "CONNECTED");
    assert.deepEqual(stored(row), { accessToken: "access-2", refreshToken: "refresh-2" });
  });

  test("a refresh that finishes after another worker stored a newer pair never overwrites it", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [oauthRow()] } });
    const rp = razorpayAuth(() => {
      // While this worker waits on Razorpay, another stores its own fresh pair.
      Object.assign(m.tables["razorpay_connections"]![0]!, {
        encrypted_credentials: creds("access-other", "refresh-other"),
        token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
      return {
        status: 200,
        body: { access_token: "access-mine", refresh_token: "refresh-mine", expires_in: 3600 },
      };
    });
    const token = await getValidRazorpayAccessToken(m.client, "conn-1", rp.fetchImpl);
    assert.equal(token, "access-mine");
    assert.deepEqual(stored(m.tables["razorpay_connections"]![0]!), {
      accessToken: "access-other",
      refreshToken: "refresh-other",
    });
  });

  test("a genuinely revoked refresh token marks REAUTH_REQUIRED, and the connection then yields no token", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [oauthRow()] } });
    const rp = razorpayAuth(() => ({ status: 400, body: { error: "invalid_grant" } }));
    await assert.rejects(
      getValidRazorpayAccessToken(m.client, "conn-1", rp.fetchImpl),
      (err) => err instanceof RazorpayConnectionError && err.code === "REAUTH_REQUIRED",
    );
    assert.equal(m.tables["razorpay_connections"]![0]!["connection_status"], "REAUTH_REQUIRED");
    const calls = rp.requests.length;
    await assert.rejects(getValidRazorpayAccessToken(m.client, "conn-1", rp.fetchImpl));
    assert.equal(rp.requests.length, calls, "no further Razorpay call");
  });

  test("a live connection refreshes with the production client, a test one with the development client", async () => {
    for (const mode of ["live", "test"] as const) {
      const m = memorySupabase({ tables: { razorpay_connections: [oauthRow({ mode })] } });
      const rp = razorpayAuth(() => ({
        status: 200,
        body: { access_token: "x", refresh_token: "y", expires_in: 3600 },
      }));
      await getValidRazorpayAccessToken(m.client, "conn-1", rp.fetchImpl);
      assert.equal(
        rp.requests[0]!.body["client_id"],
        mode === "live" ? "prod-client-id" : "dev-client-id",
      );
    }
  });
});

describe("disconnect revokes at Razorpay", () => {
  test("revokes the refresh token, then the access token, with the connection's own client, then clears credentials", async () => {
    const m = memorySupabase({
      tables: { razorpay_connections: [oauthRow({ mode: "test", token_expires_at: null })] },
    });
    const rp = razorpayAuth(() => ({ status: 200, body: { message: "Token Revoked" } }));
    const result = await disconnectRazorpayConnection(
      m.client,
      { organizationId: "org-1", connectionId: "conn-1" },
      rp.fetchImpl,
    );
    assert.deepEqual(result, { revoked: true });
    assert.deepEqual(
      rp.requests.map((r) => [
        r.url,
        r.body["client_id"],
        r.body["token_type_hint"],
        r.body["token"],
      ]),
      [
        ["https://auth.razorpay.com/revoke", "dev-client-id", "refresh_token", "refresh-1"],
        ["https://auth.razorpay.com/revoke", "dev-client-id", "access_token", "old-access"],
      ],
    );
    const row = m.tables["razorpay_connections"]![0]!;
    assert.equal(row["connection_status"], "DISCONNECTED");
    assert.equal(row["encrypted_credentials"], null);
    assert.equal(row["use_for_agents"], false);
    assert.equal(row["last_error"], null);
  });

  test("a failed revoke still disconnects, and says so", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [oauthRow()] } });
    const rp = razorpayAuth(() => ({ status: 503, body: {} }));
    const result = await disconnectRazorpayConnection(
      m.client,
      { organizationId: "org-1", connectionId: "conn-1" },
      rp.fetchImpl,
    );
    assert.deepEqual(result, { revoked: false });
    const row = m.tables["razorpay_connections"]![0]!;
    assert.equal(row["connection_status"], "DISCONNECTED");
    assert.equal(row["encrypted_credentials"], null);
    assert.match(String(row["last_error"]), /revoking access at Razorpay failed/);
  });

  test("an API-key connection makes no revoke call", async () => {
    const m = memorySupabase({
      tables: {
        razorpay_connections: [
          oauthRow({ auth_type: "api_key", key_id: "rzp_live_Abc", encrypted_credentials: "x" }),
        ],
      },
    });
    const rp = razorpayAuth(() => ({ status: 200, body: {} }));
    await disconnectRazorpayConnection(
      m.client,
      { organizationId: "org-1", connectionId: "conn-1" },
      rp.fetchImpl,
    );
    assert.equal(rp.requests.length, 0);
  });
});

describe("account.app.authorization_revoked", () => {
  function db() {
    return memorySupabase({
      tables: {
        razorpay_connections: [
          oauthRow({ id: "live-A" }),
          oauthRow({ id: "test-A", mode: "test", use_for_agents: false }),
          oauthRow({ id: "live-B", razorpay_account_id: "acc_B", business_id: "biz-2" }),
        ],
        payment_webhook_events: [],
      },
      uniques: [
        {
          table: "payment_webhook_events",
          key: (r) => `${String(r["provider"])}|${String(r["event_id"])}`,
        },
      ],
    });
  }
  const revoked = (accountId: string) =>
    JSON.stringify({
      event: "account.app.authorization_revoked",
      account_id: accountId,
      contains: [],
      created_at: 1567674599,
    });

  test("on the shared route, every OAuth connection of that account needs re-authorization, tokens deleted", async () => {
    const m = db();
    const result = await processRazorpayPaymentWebhook(
      m.client,
      { rawBody: revoked("acc_A"), eventId: "evt_1" },
      {},
    );
    assert.equal(result.outcome, "authorization_revoked");
    const byId = Object.fromEntries(m.tables["razorpay_connections"]!.map((r) => [r["id"], r]));
    for (const id of ["live-A", "test-A"]) {
      assert.equal(byId[id]!["connection_status"], "REAUTH_REQUIRED", id);
      assert.equal(byId[id]!["encrypted_credentials"], null, id);
      assert.equal(byId[id]!["use_for_agents"], false, id);
    }
    assert.equal(
      byId["live-B"]!["connection_status"],
      "CONNECTED",
      "another merchant is untouched",
    );
    assert.notEqual(m.tables["payment_webhook_events"]![0]!["processed_at"], null);
  });

  test("on a per-merchant (API-key) route it changes nothing", async () => {
    const m = db();
    const result = await processRazorpayPaymentWebhook(
      m.client,
      { rawBody: revoked("acc_A"), eventId: "evt_1", connectionId: "live-B" },
      {},
    );
    assert.equal(result.outcome, "ignored");
    assert.ok(
      m.tables["razorpay_connections"]!.every((r) => r["connection_status"] === "CONNECTED"),
    );
  });
});

describe("review fixes", () => {
  test("re-authorizing the same account keeps the AI-agent choice; another account resets it", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [oauthRow()] } });
    const answer = (accountId: string) =>
      razorpayAuth(() => ({
        status: 200,
        body: {
          access_token: "a",
          refresh_token: "r",
          expires_in: 3600,
          razorpay_account_id: accountId,
        },
      })).fetchImpl;
    const connect = (accountId: string) =>
      completeRazorpayOAuth(
        m.client,
        { organizationId: "org-1", businessId: "biz-1", mode: "live", code: "c" },
        answer(accountId),
      );
    await connect("acc_A");
    assert.equal(m.tables["razorpay_connections"]![0]!["use_for_agents"], true);
    await connect("acc_OTHER");
    assert.equal(m.tables["razorpay_connections"]![0]!["use_for_agents"], false);
    assert.equal(m.tables["razorpay_connections"]![0]!["razorpay_account_id"], "acc_OTHER");
    assert.equal(m.tables["razorpay_connections"]!.length, 1, "replaced, not duplicated");
  });

  test("a refresh that lands after a concurrent worker marked REAUTH_REQUIRED restores CONNECTED", async () => {
    const m = memorySupabase({ tables: { razorpay_connections: [oauthRow()] } });
    const rp = razorpayAuth(() => {
      // Meanwhile another worker, whose refresh with the same token failed,
      // marked the connection REAUTH_REQUIRED (credentials unchanged).
      m.tables["razorpay_connections"]![0]!["connection_status"] = "REAUTH_REQUIRED";
      return {
        status: 200,
        body: { access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 },
      };
    });
    assert.equal(await getValidRazorpayAccessToken(m.client, "conn-1", rp.fetchImpl), "access-2");
    const row = m.tables["razorpay_connections"]![0]!;
    assert.equal(row["connection_status"], "CONNECTED");
    assert.deepEqual(stored(row), { accessToken: "access-2", refreshToken: "refresh-2" });
  });
});
