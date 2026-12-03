import type { SupabaseClient } from "@supabase/supabase-js";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { Database } from "@/integrations/supabase/types";

/**
 * ClickAI's own connection to Sarvam's Voice Agents MCP server, so the backend (not an AI
 * operator session) can build a customer's agent. Sarvam has no REST API for agents, tools
 * or secrets; this MCP server is the only programmatic surface (checked 2026-12-03).
 *
 * Auth (read from https://mcp.sarvam.ai/.well-known/oauth-authorization-server/voice-agents,
 * 2026-12-03): OAuth 2.1, dynamic client registration, public client (no client secret),
 * PKCE S256, grant types authorization_code + refresh_token. A platform admin signs in once
 * from the admin screen; the tokens are stored AES-256-GCM encrypted (SARVAM_MCP_TOKEN_KEY)
 * in sarvam_mcp_connections and refreshed here. Whether Sarvam actually issues a refresh
 * token is only known after the first real sign-in: without one, the connection lasts one
 * access token (about 24 h) and the admin screen asks to reconnect.
 *
 * Nothing returned by this module enters an AI model's context: it runs in the Worker.
 */

type Admin = SupabaseClient<Database>;

export const SARVAM_MCP_URL = "https://mcp.sarvam.ai/voice-agents";
const AUTHORIZE_URL = `${SARVAM_MCP_URL}/authorize`;
const TOKEN_URL = `${SARVAM_MCP_URL}/token`;
const REGISTER_URL = `${SARVAM_MCP_URL}/register`;
const STATE_TTL_MS = 10 * 60_000;
/** Refresh this long before the access token's expiry. */
const REFRESH_MARGIN_MS = 5 * 60_000;

// Structurally a ProviderError (status, outcomeUnknown) for the ensure/retry classification.
export class SarvamMcpError extends Error {
  status: number | undefined;
  outcomeUnknown: boolean | undefined;
  code: string | undefined;
  constructor(message: string, status?: number, outcomeUnknown?: boolean, code?: string) {
    super(message);
    this.status = status;
    this.outcomeUnknown = outcomeUnknown;
    this.code = code;
  }
}

/** One Sarvam MCP tool call; returns the tool's parsed JSON answer. Throws SarvamMcpError. */
export interface SarvamMcp {
  call(tool: string, args: Record<string, unknown>): Promise<unknown>;
}

/** Sarvam's tool error codes as HTTP-like statuses, so ensure/retry logic can classify them. */
const STATUS_BY_CODE: Record<string, number> = {
  unauthorized: 401,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  invalid: 400,
  validation_error: 400,
};

/** The JSON a tool answered with; an isError answer becomes a SarvamMcpError. */
export function parseToolResult(result: unknown): unknown {
  const r = result as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: { type?: string; text?: string }[];
  };
  const text = (r?.content ?? [])
    .filter((c) => c?.type === "text")
    .map((c) => c.text ?? "")
    .join("");
  const json = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  if (r?.isError) {
    // e.g. 'Error executing tool x: {"ok": false, "error": {"code": "forbidden", ...}}'
    const body = json(text.slice(Math.max(0, text.indexOf("{")))) as
      { error?: { code?: string; detail?: string; retryable?: boolean } } | undefined;
    const code = body?.error?.code ?? "error";
    throw new SarvamMcpError(
      (body?.error?.detail ?? text ?? "Sarvam refused the request").slice(0, 500),
      STATUS_BY_CODE[code] ?? (body?.error?.retryable ? 503 : 400),
      false,
      code,
    );
  }
  return r?.structuredContent ?? json(text) ?? text;
}

/** The JSON-RPC answer for `id` in a JSON or SSE (text/event-stream) response body. */
export function parseRpcBody(contentType: string, body: string, id: number): unknown {
  if (!contentType.includes("text/event-stream")) return JSON.parse(body);
  for (const block of body.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    const msg = JSON.parse(data) as { id?: unknown };
    if (msg.id === id) return msg;
  }
  throw new SarvamMcpError("Sarvam MCP stream ended without an answer", undefined, true);
}

/** Streamable HTTP MCP client (2025-03-26): initialize once, then tools/call. */
export function sarvamMcpClient(opts: {
  accessToken: string;
  fetchImpl?: typeof fetch;
  url?: string;
  timeoutMs?: number;
}): SarvamMcp {
  const doFetch = opts.fetchImpl ?? fetch;
  const url = opts.url ?? SARVAM_MCP_URL;
  let session: string | null = null;
  let ready: Promise<void> | null = null;
  let nextId = 1;

  async function rpc(method: string, params: unknown, notify = false): Promise<unknown> {
    const id = nextId++;
    let res: Response;
    try {
      res = await doFetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opts.accessToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(session ? { "mcp-session-id": session } : {}),
        },
        body: JSON.stringify(
          notify ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params },
        ),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      });
    } catch (e) {
      // Sent, answer lost: the write may have happened.
      throw new SarvamMcpError(`Sarvam MCP unreachable: ${(e as Error).message}`, undefined, true);
    }
    session = res.headers.get("mcp-session-id") ?? session;
    if (res.status === 401 || res.status === 403)
      throw new SarvamMcpError(
        "Sarvam sign-in expired or not permitted",
        res.status,
        false,
        "unauthorized",
      );
    if (notify) return null;
    const body = await res.text();
    if (!res.ok)
      throw new SarvamMcpError(`Sarvam MCP HTTP ${res.status}`, res.status, res.status >= 500);
    const msg = parseRpcBody(res.headers.get("content-type") ?? "", body, id) as {
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    if (msg.error) throw new SarvamMcpError(`Sarvam MCP: ${msg.error.message ?? "error"}`, 400);
    return msg.result;
  }

  return {
    async call(tool, args) {
      ready ??= (async () => {
        await rpc("initialize", {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "clickai-provisioning", version: "1.0.0" },
        });
        await rpc("notifications/initialized", {}, true);
      })().catch((e) => {
        ready = null;
        throw e;
      });
      await ready;
      return parseToolResult(await rpc("tools/call", { name: tool, arguments: args }));
    },
  };
}

// ---------------------------------------------------------------- token storage

const VERSION_TAG = "sarvam_mcp.v1";

function tokenKey(): Buffer {
  const key = Buffer.from(process.env["SARVAM_MCP_TOKEN_KEY"] ?? "", "base64");
  if (key.length !== 32)
    throw new SarvamMcpError(
      "SARVAM_MCP_TOKEN_KEY is not configured (32 random bytes, base64: openssl rand -base64 32).",
      undefined,
      false,
      "not_configured",
    );
  return key;
}

export function encryptTokens(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", tokenKey(), iv);
  const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [
    VERSION_TAG,
    iv.toString("base64"),
    c.getAuthTag().toString("base64"),
    data.toString("base64"),
  ].join(".");
}

export function decryptTokens(stored: string): string {
  const parts = stored.startsWith(`${VERSION_TAG}.`)
    ? stored.slice(VERSION_TAG.length + 1).split(".")
    : [];
  if (parts.length !== 3) throw new SarvamMcpError("Stored Sarvam connection is unreadable", 401);
  try {
    const d = createDecipheriv("aes-256-gcm", tokenKey(), Buffer.from(parts[0]!, "base64"), {
      authTagLength: 16,
    });
    d.setAuthTag(Buffer.from(parts[1]!, "base64"));
    return Buffer.concat([d.update(Buffer.from(parts[2]!, "base64")), d.final()]).toString("utf8");
  } catch {
    throw new SarvamMcpError("Stored Sarvam connection is unreadable", 401);
  }
}

interface TokenSet {
  access_token: string;
  refresh_token?: string | null;
  expires_in?: number;
}

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
const b64url = (b: Buffer) =>
  b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// The two tables are not in the generated types until the migration is applied and types regenerated.
/** The two tables ship with migration 20261211090000 (docs/release-20261211-sarvam-agent-builder.md); until it is applied: */
export const STORE_NOT_INSTALLED =
  "The Sarvam connection store is not installed yet (migration 20261211090000_sarvam_mcp_connection, pending owner approval).";
const notInstalled = (e: { code?: string } | null) => e?.code === "PGRST205" || e?.code === "42P01";
const storeError = (e: { code?: string; message?: string }) =>
  notInstalled(e) ? new SarvamMcpError(STORE_NOT_INSTALLED, 401, false, "not_installed") : e;
const conn = (admin: Admin) => (admin as unknown as SupabaseClient).from("sarvam_mcp_connections");
const states = (admin: Admin) =>
  (admin as unknown as SupabaseClient).from("sarvam_mcp_oauth_states");

async function postForm(url: string, form: Record<string, string>, fetchImpl: typeof fetch) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json().catch(() => ({}))) as TokenSet & { error?: string };
  if (!res.ok || !body.access_token)
    throw new SarvamMcpError(`Sarvam sign-in failed (${body.error ?? res.status})`, 401);
  return body;
}

/**
 * Step 1 of "Connect Sarvam": registers ClickAI as an OAuth client once (or reuses it) and
 * returns the URL the admin's browser opens. State and PKCE verifier stay server-side.
 */
export async function startSarvamConnect(
  admin: Admin,
  input: { userId: string; redirectUri: string; fetchImpl?: typeof fetch; now?: Date },
): Promise<{ authorizeUrl: string }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? new Date();
  const { data: row, error } = await conn(admin)
    .select("client_id, redirect_uri")
    .eq("id", "default")
    .maybeSingle();
  if (error) throw storeError(error);
  let clientId = row?.redirect_uri === input.redirectUri ? (row.client_id as string) : null;
  if (!clientId) {
    const res = await fetchImpl(REGISTER_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: "ClickAI provisioning",
        redirect_uris: [input.redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const reg = (await res.json().catch(() => ({}))) as { client_id?: string };
    if (!res.ok || !reg.client_id)
      throw new SarvamMcpError(
        `Sarvam refused the client registration (HTTP ${res.status})`,
        res.status,
      );
    clientId = reg.client_id;
    const { error: upErr } = await conn(admin).upsert({
      id: "default",
      client_id: clientId,
      redirect_uri: input.redirectUri,
      encrypted_tokens: null,
      access_expires_at: null,
      updated_at: now.toISOString(),
    });
    if (upErr) throw upErr;
  }
  const state = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(48));
  const { error: stErr } = await states(admin).insert({
    state_hash: sha256(state),
    code_verifier: verifier,
    created_by: input.userId,
    expires_at: new Date(now.getTime() + STATE_TTL_MS).toISOString(),
  });
  if (stErr) throw stErr;
  const u = new URL(AUTHORIZE_URL);
  u.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: input.redirectUri,
    state,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    resource: SARVAM_MCP_URL,
  }).toString();
  return { authorizeUrl: u.toString() };
}

/**
 * Step 2, called by the signed-in admin page the callback forwarded to: the state is
 * single-use, 10 minutes, and only for the admin who started the sign-in. Stores the
 * tokens encrypted.
 */
export async function completeSarvamConnect(
  admin: Admin,
  input: { userId: string; state: string; code: string; fetchImpl?: typeof fetch; now?: Date },
): Promise<{ connectedBy: string }> {
  const now = input.now ?? new Date();
  const { data: consumed, error } = await states(admin)
    .update({ consumed_at: now.toISOString() })
    .eq("state_hash", sha256(input.state))
    .eq("created_by", input.userId)
    .is("consumed_at", null)
    .gt("expires_at", now.toISOString())
    .select("code_verifier, created_by");
  if (error) throw storeError(error);
  const st = consumed?.[0] as { code_verifier: string; created_by: string } | undefined;
  if (!st)
    throw new SarvamMcpError(
      "The sign-in link expired or was already used",
      400,
      false,
      "invalid_state",
    );
  const { data: row, error: rowErr } = await conn(admin)
    .select("client_id, redirect_uri")
    .eq("id", "default")
    .maybeSingle();
  if (rowErr) throw storeError(rowErr);
  if (!row)
    throw new SarvamMcpError("Start the Sarvam connection again", 400, false, "invalid_state");
  const tokens = await postForm(
    TOKEN_URL,
    {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: row.redirect_uri as string,
      client_id: row.client_id as string,
      code_verifier: st.code_verifier,
      resource: SARVAM_MCP_URL,
    },
    input.fetchImpl ?? fetch,
  );
  await saveTokens(admin, tokens, null, now, st.created_by);
  return { connectedBy: st.created_by };
}

async function saveTokens(
  admin: Admin,
  t: TokenSet,
  previousRefresh: string | null,
  now: Date,
  by?: string,
) {
  const expiresAt = new Date(now.getTime() + (t.expires_in ?? 86_400) * 1000).toISOString();
  const { error } = await conn(admin)
    .update({
      encrypted_tokens: encryptTokens(
        JSON.stringify({
          access_token: t.access_token,
          refresh_token: t.refresh_token ?? previousRefresh,
        }),
      ),
      access_expires_at: expiresAt,
      updated_at: now.toISOString(),
      last_error: null,
      ...(by ? { connected_by: by, connected_at: now.toISOString() } : {}),
    })
    .eq("id", "default");
  if (error) throw storeError(error);
}

export interface SarvamConnectionStatus {
  connected: boolean;
  expiresAt: string | null;
  canRefresh: boolean;
  connectedAt: string | null;
  lastError: string | null;
}

/** What the admin screen shows. Never returns a token. */
export async function sarvamConnectionStatus(admin: Admin): Promise<SarvamConnectionStatus> {
  const { data, error } = await conn(admin)
    .select("encrypted_tokens, access_expires_at, connected_at, last_error")
    .eq("id", "default")
    .maybeSingle();
  if (notInstalled(error))
    return {
      connected: false,
      expiresAt: null,
      canRefresh: false,
      connectedAt: null,
      lastError: STORE_NOT_INSTALLED,
    };
  if (error) throw storeError(error);
  let canRefresh = false;
  if (data?.encrypted_tokens) {
    try {
      canRefresh = Boolean(
        (JSON.parse(decryptTokens(data.encrypted_tokens as string)) as TokenSet).refresh_token,
      );
    } catch {
      canRefresh = false;
    }
  }
  const live =
    Boolean(data?.encrypted_tokens) &&
    (canRefresh || new Date(data!.access_expires_at as string) > new Date());
  return {
    connected: live,
    expiresAt: (data?.access_expires_at as string | null) ?? null,
    canRefresh,
    connectedAt: (data?.connected_at as string | null) ?? null,
    lastError: (data?.last_error as string | null) ?? null,
  };
}

/**
 * A live access token: the stored one, or a refreshed one when it is about to expire.
 * Throws SarvamMcpError 401 when an admin has to connect (again).
 */
export async function sarvamAccessToken(
  admin: Admin,
  opts: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<string> {
  const now = opts.now ?? new Date();
  const { data, error } = await conn(admin)
    .select("client_id, encrypted_tokens, access_expires_at")
    .eq("id", "default")
    .maybeSingle();
  if (error) throw storeError(error);
  if (!data?.encrypted_tokens)
    throw new SarvamMcpError(
      "Sarvam is not connected: an admin connects it on the Provisioning page",
      401,
      false,
      "not_connected",
    );
  const t = JSON.parse(decryptTokens(data.encrypted_tokens as string)) as TokenSet;
  if (new Date(data.access_expires_at as string).getTime() - REFRESH_MARGIN_MS > now.getTime())
    return t.access_token;
  if (!t.refresh_token)
    throw new SarvamMcpError(
      "The Sarvam sign-in expired: an admin reconnects Sarvam on the Provisioning page",
      401,
      false,
      "expired",
    );
  try {
    const fresh = await postForm(
      TOKEN_URL,
      {
        grant_type: "refresh_token",
        refresh_token: t.refresh_token,
        client_id: data.client_id as string,
        resource: SARVAM_MCP_URL,
      },
      opts.fetchImpl ?? fetch,
    );
    await saveTokens(admin, fresh, t.refresh_token, now);
    return fresh.access_token;
  } catch (e) {
    await conn(admin)
      .update({ last_error: "refresh_failed", updated_at: now.toISOString() })
      .eq("id", "default");
    throw new SarvamMcpError(
      `The Sarvam sign-in could not be renewed: ${(e as Error).message}`,
      401,
      false,
      "expired",
    );
  }
}

/** Forgets the stored tokens (the OAuth client registration is kept). */
export async function disconnectSarvam(admin: Admin, now = new Date()): Promise<void> {
  const { error } = await conn(admin)
    .update({ encrypted_tokens: null, access_expires_at: null, updated_at: now.toISOString() })
    .eq("id", "default");
  if (error) throw storeError(error);
}

/** Where the public OAuth callback sends the browser: code and state in the fragment only. */
export function sarvamCallbackLocation(params: URLSearchParams): string {
  const code = params.get("code");
  const state = params.get("state");
  if (!code || !state) return "/admin/provisioning#sarvam=denied";
  return `/admin/provisioning#sarvam_code=${encodeURIComponent(code)}&sarvam_state=${encodeURIComponent(state)}`;
}

/**
 * For unattended work (the scheduled agent builder): a client on the stored connection, acting
 * for the platform admin who connected Sarvam (their rights are re-checked on every bridge
 * step). Null when Sarvam is not connected or the store is not installed.
 */
export async function connectedSarvam(
  admin: Admin,
  opts: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<{ mcp: SarvamMcp; actor: string } | null> {
  const { data, error } = await conn(admin)
    .select("connected_by")
    .eq("id", "default")
    .maybeSingle();
  if (notInstalled(error) || !data?.connected_by) return null;
  if (error) throw error;
  try {
    const accessToken = await sarvamAccessToken(admin, opts);
    return {
      mcp: sarvamMcpClient({
        accessToken,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      }),
      actor: data.connected_by as string,
    };
  } catch (e) {
    if (e instanceof SarvamMcpError && e.status === 401) return null;
    throw e;
  }
}
