import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  completeSarvamConnect,
  connectedSarvam,
  sarvamAccessToken,
  sarvamConnectionStatus,
  startSarvamConnect,
} from "./sarvam-mcp.server.ts";
import { sarvamStore } from "./sarvam-store.test-helper.ts";

/** "Connect Sarvam" end to end against a fake OAuth server: registration, PKCE, storage, refresh. */

const ADMIN = "00000000-0000-0000-0000-0000000000aa";
const OTHER = "00000000-0000-0000-0000-0000000000cc";
const REDIRECT = "https://app.clickai.in/api/public/integrations/sarvam/callback";
const T0 = new Date("2026-12-03T10:00:00Z");
const b64url = (b: Buffer) =>
  b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function oauthServer(opts: { refreshToken?: boolean; rotate?: boolean } = {}) {
  const seen: { url: string; body: string }[] = [];
  let challenge = "";
  let issued = 0;
  const live = new Set<string>();
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = String(init.body ?? "");
    seen.push({ url, body });
    const json = (status: number, v: unknown) =>
      new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    if (url.endsWith("/register")) return json(201, { client_id: "client-1" });
    const form = new URLSearchParams(body);
    if (form.get("client_id") !== "client-1") return json(401, { error: "invalid_client" });
    if (form.get("grant_type") === "authorization_code") {
      const verifier = form.get("code_verifier") ?? "";
      if (b64url(createHash("sha256").update(verifier).digest()) !== challenge)
        return json(400, { error: "invalid_grant" });
    } else if (form.get("grant_type") === "refresh_token") {
      if (!live.has(form.get("refresh_token") ?? "")) return json(400, { error: "invalid_grant" });
      if (opts.rotate) live.delete(form.get("refresh_token")!);
    }
    issued += 1;
    const refresh = opts.refreshToken === false ? undefined : `refresh-${issued}`;
    if (refresh && (issued === 1 || opts.rotate)) live.add(refresh);
    return json(200, {
      access_token: `access-${issued}`,
      expires_in: 3600,
      ...(refresh && (issued === 1 || opts.rotate) ? { refresh_token: refresh } : {}),
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen, setChallenge: (c: string) => (challenge = c) };
}

let prevKey: string | undefined;
beforeEach(() => {
  prevKey = process.env["SARVAM_MCP_TOKEN_KEY"];
  process.env["SARVAM_MCP_TOKEN_KEY"] = Buffer.alloc(32, 9).toString("base64");
});
afterEach(() => {
  if (prevKey === undefined) delete process.env["SARVAM_MCP_TOKEN_KEY"];
  else process.env["SARVAM_MCP_TOKEN_KEY"] = prevKey;
});

async function connect(opts: Parameters<typeof oauthServer>[0] = {}) {
  const store = sarvamStore();
  const server = oauthServer(opts);
  const { authorizeUrl } = await startSarvamConnect(store.client, {
    userId: ADMIN,
    redirectUri: REDIRECT,
    fetchImpl: server.fetchImpl,
    now: T0,
  });
  const u = new URL(authorizeUrl);
  server.setChallenge(u.searchParams.get("code_challenge")!);
  const state = u.searchParams.get("state")!;
  return { store, server, u, state };
}

describe("Connect Sarvam (fake OAuth server)", () => {
  test("registers once, sends PKCE S256, stores only encrypted tokens", async () => {
    const { store, server, u, state } = await connect();
    assert.equal(u.searchParams.get("code_challenge_method"), "S256");
    assert.equal(u.searchParams.get("redirect_uri"), REDIRECT);
    assert.equal(JSON.parse(server.seen[0]!.body).token_endpoint_auth_method, "none");
    const done = await completeSarvamConnect(store.client, {
      userId: ADMIN,
      state,
      code: "code-1",
      fetchImpl: server.fetchImpl,
      now: T0,
    });
    assert.equal(done.connectedBy, ADMIN);
    const saved = JSON.stringify(store.tables);
    assert.doesNotMatch(saved, /access-1|refresh-1/, "no plaintext token stored");
    assert.doesNotMatch(saved, new RegExp(state), "the state is stored hashed");
    const status = await sarvamConnectionStatus(store.client);
    assert.equal(status.connected, true);
    assert.equal(status.canRefresh, true);
    // A second sign-in reuses the registered client.
    await startSarvamConnect(store.client, {
      userId: ADMIN,
      redirectUri: REDIRECT,
      fetchImpl: server.fetchImpl,
      now: T0,
    });
    assert.equal(server.seen.filter((s) => s.url.endsWith("/register")).length, 1);
  });

  test("the state is single use, expires, and belongs to the admin who started", async () => {
    const { store, server, state } = await connect();
    const complete = (userId: string, now = T0) =>
      completeSarvamConnect(store.client, {
        userId,
        state,
        code: "c",
        fetchImpl: server.fetchImpl,
        now,
      });
    await assert.rejects(complete(OTHER), /expired or was already used/);
    await assert.rejects(complete(ADMIN, new Date(T0.getTime() + 11 * 60_000)), /expired/);
    await complete(ADMIN);
    await assert.rejects(complete(ADMIN), /already used/);
  });

  test("the token is reused until 5 minutes before expiry, then refreshed and stored", async () => {
    const { store, server, state } = await connect({ rotate: true });
    await completeSarvamConnect(store.client, {
      userId: ADMIN,
      state,
      code: "c",
      fetchImpl: server.fetchImpl,
      now: T0,
    });
    const at = (min: number) => new Date(T0.getTime() + min * 60_000);
    const token = (min: number) =>
      sarvamAccessToken(store.client, { fetchImpl: server.fetchImpl, now: at(min) });
    assert.equal(await token(30), "access-1");
    assert.equal(await token(56), "access-2", "refreshed near expiry");
    assert.equal(await token(57), "access-2", "the refreshed token was stored");
    assert.equal(await token(56 + 56), "access-3", "the rotated refresh token was stored too");
    const live = await connectedSarvam(store.client, { fetchImpl: server.fetchImpl, now: at(60) });
    assert.equal(live?.actor, ADMIN);
  });

  test("without a refresh token: usable until expiry, then the admin must reconnect", async () => {
    const { store, server, state } = await connect({ refreshToken: false });
    await completeSarvamConnect(store.client, {
      userId: ADMIN,
      state,
      code: "c",
      fetchImpl: server.fetchImpl,
      now: T0,
    });
    assert.equal((await sarvamConnectionStatus(store.client)).canRefresh, false);
    await assert.rejects(
      sarvamAccessToken(store.client, {
        fetchImpl: server.fetchImpl,
        now: new Date(T0.getTime() + 3600_000),
      }),
      /reconnects Sarvam/,
    );
    const none = await connectedSarvam(store.client, {
      fetchImpl: server.fetchImpl,
      now: new Date(T0.getTime() + 3600_000),
    });
    assert.equal(none, null, "the scheduled builder skips instead of failing");
  });

  test("a refused refresh is recorded and asks for a reconnect", async () => {
    const { store, server, state } = await connect();
    await completeSarvamConnect(store.client, {
      userId: ADMIN,
      state,
      code: "c",
      fetchImpl: server.fetchImpl,
      now: T0,
    });
    const broken = (async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
      })) as unknown as typeof fetch;
    await assert.rejects(
      sarvamAccessToken(store.client, {
        fetchImpl: broken,
        now: new Date(T0.getTime() + 3600_000),
      }),
      /could not be renewed/,
    );
    assert.equal((await sarvamConnectionStatus(store.client)).lastError, "refresh_failed");
  });
});
