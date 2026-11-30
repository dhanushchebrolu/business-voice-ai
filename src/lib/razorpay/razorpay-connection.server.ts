/**
 * Orchestrates the Razorpay merchant CONNECTION lifecycle: completing
 * OAuth, verifying connection health, disconnecting, and minting a valid
 * access token for an existing connection (decrypt stored credential ->
 * refresh if needed -> return a ready-to-use access token). This is the
 * one place that touches both the encrypted-credential storage and the
 * OAuth/provider mechanics — every other module (razorpay.functions.ts,
 * and eventually any Phase 4 payment-transaction code) goes through this,
 * never decrypts a credential itself. Mirrors
 * google-calendar-connection.server.ts's structure closely.
 *
 * Like whatsapp-onboarding.server.ts, callers own authentication and
 * tenant derivation (organizationId/businessId are trusted parameters
 * here, already validated by the caller against the authenticated
 * session) — this file's own job is orchestration, not auth.
 *
 * Status lifecycle (razorpay_connections.connection_status):
 *   DISCONNECTED -> CONNECTING (not persisted as a distinct step; OAuth
 *     completes atomically, matching google-calendar-connection.server.ts's
 *     own precedent) -> CONNECTED (credentials stored + usable) ->
 *     REAUTH_REQUIRED (refresh failed with invalid_grant / a 401, or no
 *     refresh token is available and the access token has expired) ->
 *     ERROR (any other persistent verification failure, e.g. Razorpay
 *     unavailable). DISCONNECTED again after an explicit disconnect.
 *
 * Scope note: this file implements CONNECTION management only —
 * connect/verify/disconnect/token-refresh. It deliberately has no
 * createPaymentRequest/createPaymentLink/refund/etc. — those belong to
 * Phase 4's payment-transaction system and are out of scope here.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { encryptCredential, decryptCredential } from "./razorpay-crypto.server.ts";
import {
  exchangeAuthorizationCode,
  refreshAccessToken,
  fetchMerchantDetails,
  RazorpayOAuthError,
  type RazorpayMerchantDetails,
} from "./razorpay-oauth.server.ts";
import { resolveRazorpayConfig } from "./razorpay-config.server.ts";
import {
  basicApiAuth,
  bearerApiAuth,
  verifyApiAccess,
  RazorpayPaymentsApiError,
  type RazorpayApiAuth,
} from "./razorpay-payments.server.ts";

type Client = SupabaseClient<Database>;

export type RazorpayMode = "test" | "live";

export class RazorpayConnectionError extends Error {
  code:
    | "NOT_CONFIGURED"
    | "NOT_FOUND"
    | "REAUTH_REQUIRED"
    | "OAUTH_FAILED"
    | "INVALID_CREDENTIALS"
    | "MODE_MISMATCH"
    | "ERROR"
    | "UNKNOWN";
  constructor(message: string, code: RazorpayConnectionError["code"]) {
    super(message);
    this.code = code;
  }
}

/**
 * Credentials as actually returned by Razorpay's token endpoint, whose
 * exact shape this session could not independently verify. refreshToken
 * is optional (spec: "if the flow provides refresh tokens") — when
 * absent, getValidAccessToken() below falls back to reusing the stored
 * access token until it expires, then requires reconnect (there is
 * nothing to refresh from).
 */
interface StoredCredentials {
  accessToken: string;
  refreshToken?: string | undefined;
}

/** encrypted_credentials of an auth_type='api_key' row. The key id itself is stored in plain text (key_id): it is not a secret. */
interface StoredApiKeyCredentials {
  keySecret: string;
}

const TOKEN_EXPIRY_SAFETY_MARGIN_MS = 60_000;

/**
 * Completes a Razorpay OAuth flow: exchange the authorization code,
 * optionally fetch merchant details (if RAZORPAY_MERCHANT_DETAILS_URL is
 * configured), encrypt and upsert the connection row as CONNECTED. Used
 * for BOTH an initial connect and a reconnect — the unique
 * (organization_id, business_id, provider) constraint means a reconnect
 * upserts onto the same row rather than creating a duplicate, which also
 * makes a retried/duplicate callback safe (spec: idempotent OAuth
 * callback processing).
 */
export async function completeRazorpayOAuth(
  supabaseAdmin: Client,
  input: { organizationId: string; businessId: string; code: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ connectionId: string }> {
  const config = resolveRazorpayConfig();
  if (!config) {
    throw new RazorpayConnectionError(
      "Razorpay is not configured on this deployment.",
      "NOT_CONFIGURED",
    );
  }

  let tokens;
  try {
    tokens = await exchangeAuthorizationCode(config, input.code, fetchImpl);
  } catch (err) {
    throw new RazorpayConnectionError(
      err instanceof RazorpayOAuthError
        ? err.message
        : "Failed to complete Razorpay authorization.",
      "OAUTH_FAILED",
    );
  }

  let merchant: RazorpayMerchantDetails | null = null;
  try {
    merchant = await fetchMerchantDetails(config, tokens.accessToken, fetchImpl);
  } catch {
    // Non-fatal: the connection is still real and usable even if the
    // optional merchant-details lookup fails or is unconfigured. Display
    // fields simply stay unset until the next successful verification.
    merchant = null;
  }

  const encrypted = encryptCredential(
    JSON.stringify({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    } satisfies StoredCredentials),
  );
  const tokenExpiresAt = new Date(Date.now() + tokens.expiresInSeconds * 1000).toISOString();
  const now = new Date().toISOString();
  const accountId = merchant?.accountId ?? tokens.accountId ?? null;

  const { data, error } = await supabaseAdmin
    .from("razorpay_connections")
    .upsert(
      {
        organization_id: input.organizationId,
        business_id: input.businessId,
        provider: "razorpay",
        // The token request sends Razorpay no `mode`, and Razorpay then issues
        // a LIVE token, so that is what this row truthfully is. Choosing test
        // or live for OAuth is P4 work (see docs/razorpay-integration-plan.md).
        mode: "live",
        auth_type: "oauth",
        key_id: null,
        connection_status: "CONNECTED",
        merchant_status: merchant?.status ?? null,
        razorpay_account_id: accountId,
        business_name: merchant?.businessName ?? null,
        display_name: merchant?.displayName ?? null,
        email: merchant?.email ?? null,
        phone: merchant?.phone ?? null,
        encrypted_credentials: encrypted,
        token_expires_at: tokenExpiresAt,
        connected_at: now,
        last_verified_at: now,
        disconnected_at: null,
        last_error: null,
      },
      { onConflict: "organization_id,business_id,provider,mode" },
    )
    .select("id")
    .single();
  if (error || !data) {
    throw new RazorpayConnectionError(
      `Failed to store the Razorpay connection: ${error?.message ?? "unknown error"}`,
      "UNKNOWN",
    );
  }
  return { connectionId: data.id };
}

/**
 * Disconnects ClickAI's access. Razorpay's exact token-revocation endpoint
 * (if one exists for this OAuth flow) could not be confirmed in this
 * session — see razorpay-config.server.ts's module doc comment — so this
 * does not attempt to call one; it removes the locally-held credentials
 * and marks the connection DISCONNECTED, which is sufficient to stop
 * ClickAI from using them regardless of server-side revocation support.
 * Non-sensitive historical metadata (business_name/display_name/
 * razorpay_account_id/connected_at) is preserved rather than cleared, per
 * spec section 34 ("preserve non-sensitive historical metadata").
 */
export async function disconnectRazorpayConnection(
  supabaseAdmin: Client,
  input: { organizationId: string; connectionId: string },
): Promise<void> {
  const { data: existing, error: readError } = await supabaseAdmin
    .from("razorpay_connections")
    .select("id, organization_id")
    .eq("id", input.connectionId)
    .maybeSingle();
  if (readError) throw readError;
  if (!existing || existing.organization_id !== input.organizationId) {
    throw new RazorpayConnectionError(
      "That connection does not belong to your workspace.",
      "NOT_FOUND",
    );
  }

  const { error } = await supabaseAdmin
    .from("razorpay_connections")
    .update({
      connection_status: "DISCONNECTED",
      encrypted_credentials: null,
      token_expires_at: null,
      use_for_agents: false,
      disconnected_at: new Date().toISOString(),
      last_error: null,
    })
    .eq("id", input.connectionId);
  if (error) throw error;
}

/**
 * Mints a currently-valid access token for a connection: reads the row,
 * decrypts stored credentials. If the cached access token is still valid
 * (with a safety margin), reuses it without a network call. Otherwise, if
 * a refresh token is available, refreshes it. On invalid_grant/401 (or no
 * refresh token and an expired access token), marks the connection
 * REAUTH_REQUIRED and throws — callers must never silently proceed as if
 * the connection were healthy.
 */
async function getValidAccessToken(
  supabaseAdmin: Client,
  connectionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const { data: connection, error } = await supabaseAdmin
    .from("razorpay_connections")
    .select("id, auth_type, connection_status, encrypted_credentials, token_expires_at")
    .eq("id", connectionId)
    .maybeSingle();
  if (error) throw error;
  if (!connection) {
    throw new RazorpayConnectionError("Razorpay connection not found.", "NOT_FOUND");
  }
  if (connection.auth_type === "api_key") {
    throw new RazorpayConnectionError(
      "This Razorpay connection uses API keys, not an access token.",
      "ERROR",
    );
  }
  if (connection.connection_status === "DISCONNECTED") {
    throw new RazorpayConnectionError(
      "This business's Razorpay account needs to be connected.",
      "REAUTH_REQUIRED",
    );
  }
  if (connection.connection_status === "REAUTH_REQUIRED") {
    throw new RazorpayConnectionError(
      "This business's Razorpay connection needs to be re-authorized.",
      "REAUTH_REQUIRED",
    );
  }
  if (!connection.encrypted_credentials) {
    throw new RazorpayConnectionError("No Razorpay credentials are stored.", "REAUTH_REQUIRED");
  }

  const stored = JSON.parse(
    decryptCredential(connection.encrypted_credentials),
  ) as StoredCredentials;

  const expiresAt = connection.token_expires_at
    ? new Date(connection.token_expires_at).getTime()
    : 0;
  const stillValid = expiresAt - TOKEN_EXPIRY_SAFETY_MARGIN_MS > Date.now();
  if (stillValid) {
    return stored.accessToken;
  }

  if (!stored.refreshToken) {
    await supabaseAdmin
      .from("razorpay_connections")
      .update({
        connection_status: "REAUTH_REQUIRED",
        last_error: "Access token expired and no refresh token is available.",
      })
      .eq("id", connectionId);
    throw new RazorpayConnectionError(
      "This Razorpay connection has expired. Please reconnect.",
      "REAUTH_REQUIRED",
    );
  }

  const config = resolveRazorpayConfig();
  if (!config) {
    throw new RazorpayConnectionError(
      "Razorpay is not configured on this deployment.",
      "NOT_CONFIGURED",
    );
  }

  let tokens;
  try {
    tokens = await refreshAccessToken(config, stored.refreshToken, fetchImpl);
  } catch (err) {
    if (err instanceof RazorpayOAuthError && err.status === 401) {
      await supabaseAdmin
        .from("razorpay_connections")
        .update({ connection_status: "REAUTH_REQUIRED", last_error: err.message })
        .eq("id", connectionId);
      throw new RazorpayConnectionError(
        "Razorpay access has expired or been revoked. Please reconnect.",
        "REAUTH_REQUIRED",
      );
    }
    await supabaseAdmin
      .from("razorpay_connections")
      .update({
        last_error:
          err instanceof Error ? err.message : "Unknown error refreshing Razorpay access.",
      })
      .eq("id", connectionId);
    throw new RazorpayConnectionError(
      "Unable to verify your Razorpay connection. Please try again.",
      "ERROR",
    );
  }

  const nextCredentials = encryptCredential(
    JSON.stringify({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? stored.refreshToken,
    } satisfies StoredCredentials),
  );

  await supabaseAdmin
    .from("razorpay_connections")
    .update({
      encrypted_credentials: nextCredentials,
      token_expires_at: new Date(Date.now() + tokens.expiresInSeconds * 1000).toISOString(),
      last_error: null,
    })
    .eq("id", connectionId);

  return tokens.accessToken;
}

/** Exposed for razorpay.functions.ts's getRazorpayValidAccessToken server function. Never expose the returned token to the browser. */
export { getValidAccessToken as getValidRazorpayAccessToken };

export type RazorpayConnectionHealthStatus =
  "CONNECTED" | "REAUTH_REQUIRED" | "ERROR" | "DISCONNECTED";

/**
 * ACTUALLY verifies a connection is usable — not just that a row exists.
 * Attempts to obtain a valid access token (refreshing if necessary) and,
 * when a merchant-details endpoint is configured, re-fetches merchant
 * info too. Persists the resulting connection_status so the UI reflects
 * reality on next read.
 */
export async function verifyRazorpayConnection(
  supabaseAdmin: Client,
  input: { organizationId: string; connectionId: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: RazorpayConnectionHealthStatus }> {
  const { data: existing, error: readError } = await supabaseAdmin
    .from("razorpay_connections")
    .select("id, organization_id, connection_status, auth_type")
    .eq("id", input.connectionId)
    .maybeSingle();
  if (readError) throw readError;
  if (!existing || existing.organization_id !== input.organizationId) {
    throw new RazorpayConnectionError(
      "That connection does not belong to your workspace.",
      "NOT_FOUND",
    );
  }
  if (existing.connection_status === "DISCONNECTED") {
    return { status: "DISCONNECTED" };
  }
  if (existing.auth_type === "api_key") {
    return verifyApiKeyConnection(supabaseAdmin, input.connectionId, fetchImpl);
  }

  let accessToken: string;
  try {
    accessToken = await getValidAccessToken(supabaseAdmin, input.connectionId, fetchImpl);
  } catch (err) {
    if (err instanceof RazorpayConnectionError && err.code === "REAUTH_REQUIRED") {
      return { status: "REAUTH_REQUIRED" };
    }
    await supabaseAdmin
      .from("razorpay_connections")
      .update({
        connection_status: "ERROR",
        last_error: err instanceof Error ? err.message : "Unknown verification error.",
      })
      .eq("id", input.connectionId);
    return { status: "ERROR" };
  }

  const config = resolveRazorpayConfig();
  let merchant: RazorpayMerchantDetails | null = null;
  if (config) {
    try {
      merchant = await fetchMerchantDetails(config, accessToken, fetchImpl);
    } catch (err) {
      if (err instanceof RazorpayOAuthError && err.status === 401) {
        await supabaseAdmin
          .from("razorpay_connections")
          .update({ connection_status: "REAUTH_REQUIRED", last_error: err.message })
          .eq("id", input.connectionId);
        return { status: "REAUTH_REQUIRED" };
      }
      // A merchant-details lookup failure that isn't a 401 doesn't
      // invalidate an otherwise-successful token refresh above — the
      // connection is still CONNECTED, just without freshened display
      // fields this round.
      merchant = null;
    }
  }

  await supabaseAdmin
    .from("razorpay_connections")
    .update({
      connection_status: "CONNECTED",
      last_verified_at: new Date().toISOString(),
      last_error: null,
      ...(merchant
        ? {
            merchant_status: merchant.status ?? null,
            business_name: merchant.businessName ?? null,
            display_name: merchant.displayName ?? null,
            email: merchant.email ?? null,
            phone: merchant.phone ?? null,
          }
        : {}),
    })
    .eq("id", input.connectionId);

  return { status: "CONNECTED" };
}

const KEY_ID_PATTERN = /^rzp_(test|live)_[A-Za-z0-9]+$/;

/** The mode a Razorpay Key ID belongs to, from its prefix; null for anything that is not a key id. */
export function keyIdMode(keyId: string): RazorpayMode | null {
  const match = KEY_ID_PATTERN.exec(keyId);
  return match ? (match[1] as RazorpayMode) : null;
}

function connectionErrorFromApi(err: unknown): RazorpayConnectionError {
  if (err instanceof RazorpayPaymentsApiError && (err.status === 401 || err.status === 403)) {
    return new RazorpayConnectionError(
      "Razorpay rejected this Key ID and Key Secret.",
      "INVALID_CREDENTIALS",
    );
  }
  return new RazorpayConnectionError(
    err instanceof Error ? err.message : "Could not reach Razorpay. Please retry.",
    "ERROR",
  );
}

export interface ConnectRazorpayApiKeyInput {
  organizationId: string;
  businessId: string;
  mode: RazorpayMode;
  keyId: string;
  keySecret: string;
  /** The secret the merchant set on the webhook in their own Razorpay dashboard. */
  webhookSecret: string;
}

/**
 * Connects (or replaces) a business's API-key connection for ONE mode. The key
 * must belong to that mode (by prefix; the database enforces the same rule)
 * and must work: one read-only Razorpay call proves it before anything is
 * stored. The other mode's connection is never touched.
 */
export async function connectRazorpayApiKey(
  supabaseAdmin: Client,
  input: ConnectRazorpayApiKeyInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{ connectionId: string }> {
  const keyId = input.keyId.trim();
  const keySecret = input.keySecret.trim();
  const webhookSecret = input.webhookSecret.trim();
  const keyMode = keyIdMode(keyId);
  if (!keyMode) {
    throw new RazorpayConnectionError(
      "That does not look like a Razorpay Key ID (rzp_test_... or rzp_live_...).",
      "INVALID_CREDENTIALS",
    );
  }
  if (keyMode !== input.mode) {
    throw new RazorpayConnectionError(
      `That is a ${keyMode} key; this is the ${input.mode} connection.`,
      "MODE_MISMATCH",
    );
  }
  if (!keySecret || !webhookSecret) {
    throw new RazorpayConnectionError(
      "The Key Secret and the webhook secret are both required.",
      "INVALID_CREDENTIALS",
    );
  }

  try {
    await verifyApiAccess(basicApiAuth(keyId, keySecret), fetchImpl);
  } catch (err) {
    throw connectionErrorFromApi(err);
  }

  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from("razorpay_connections")
    .upsert(
      {
        organization_id: input.organizationId,
        business_id: input.businessId,
        provider: "razorpay",
        mode: input.mode,
        auth_type: "api_key",
        key_id: keyId,
        encrypted_credentials: encryptCredential(
          JSON.stringify({ keySecret } satisfies StoredApiKeyCredentials),
        ),
        encrypted_webhook_secret: encryptCredential(webhookSecret),
        token_expires_at: null,
        scopes: [],
        connection_status: "CONNECTED",
        connected_at: now,
        last_verified_at: now,
        disconnected_at: null,
        last_error: null,
      },
      { onConflict: "organization_id,business_id,provider,mode" },
    )
    .select("id")
    .single();
  if (error || !data) {
    throw new RazorpayConnectionError(
      `Failed to store the Razorpay connection: ${error?.message ?? "unknown error"}`,
      "UNKNOWN",
    );
  }
  return { connectionId: data.id };
}

async function verifyApiKeyConnection(
  supabaseAdmin: Client,
  connectionId: string,
  fetchImpl: typeof fetch,
): Promise<{ status: RazorpayConnectionHealthStatus }> {
  const { data: row, error } = await supabaseAdmin
    .from("razorpay_connections")
    .select("key_id, encrypted_credentials")
    .eq("id", connectionId)
    .maybeSingle();
  if (error) throw error;
  if (!row?.key_id || !row.encrypted_credentials) return { status: "REAUTH_REQUIRED" };
  const { keySecret } = JSON.parse(
    decryptCredential(row.encrypted_credentials),
  ) as StoredApiKeyCredentials;
  try {
    await verifyApiAccess(basicApiAuth(row.key_id, keySecret), fetchImpl);
  } catch (err) {
    const mapped = connectionErrorFromApi(err);
    const status = mapped.code === "INVALID_CREDENTIALS" ? "REAUTH_REQUIRED" : "ERROR";
    await supabaseAdmin
      .from("razorpay_connections")
      .update({ connection_status: status, last_error: mapped.message })
      .eq("id", connectionId);
    return { status };
  }
  await supabaseAdmin
    .from("razorpay_connections")
    .update({
      connection_status: "CONNECTED",
      last_verified_at: new Date().toISOString(),
      last_error: null,
    })
    .eq("id", connectionId);
  return { status: "CONNECTED" };
}

/**
 * The ONLY way to get credentials for a Razorpay API call. Checks the
 * connection belongs to this organization and business, is of the mode the
 * caller explicitly asked for, and is CONNECTED, then returns Basic auth
 * (API key) or a valid Bearer token (OAuth). A test connection can therefore
 * never be used for a live operation, or the reverse.
 */
export async function getRazorpayApiAuth(
  supabaseAdmin: Client,
  input: { connectionId: string; organizationId: string; businessId: string; mode: RazorpayMode },
  fetchImpl: typeof fetch = fetch,
): Promise<RazorpayApiAuth> {
  const { data: row, error } = await supabaseAdmin
    .from("razorpay_connections")
    .select(
      "id, organization_id, business_id, mode, auth_type, key_id, connection_status, encrypted_credentials, razorpay_account_id",
    )
    .eq("id", input.connectionId)
    .maybeSingle();
  if (error) throw error;
  if (
    !row ||
    row.organization_id !== input.organizationId ||
    row.business_id !== input.businessId
  ) {
    throw new RazorpayConnectionError("Razorpay connection not found.", "NOT_FOUND");
  }
  if (row.mode !== input.mode) {
    throw new RazorpayConnectionError(
      `This is the ${row.mode} Razorpay connection, not the ${input.mode} one.`,
      "MODE_MISMATCH",
    );
  }
  if (row.connection_status !== "CONNECTED" || !row.encrypted_credentials) {
    throw new RazorpayConnectionError(
      "This business's Razorpay account needs to be connected.",
      "REAUTH_REQUIRED",
    );
  }
  if (row.auth_type === "api_key") {
    if (!row.key_id || keyIdMode(row.key_id) !== input.mode) {
      throw new RazorpayConnectionError("Stored key does not match this mode.", "MODE_MISMATCH");
    }
    const { keySecret } = JSON.parse(
      decryptCredential(row.encrypted_credentials),
    ) as StoredApiKeyCredentials;
    return basicApiAuth(row.key_id, keySecret);
  }
  if (!row.razorpay_account_id) {
    throw new RazorpayConnectionError(
      "This connection has no Razorpay account id on record yet.",
      "NOT_FOUND",
    );
  }
  const accessToken = await getValidAccessToken(supabaseAdmin, row.id, fetchImpl);
  return bearerApiAuth(accessToken, row.razorpay_account_id);
}

/** Decrypted webhook secret of an API-key connection, or null when it has none. Server-only. */
export async function getConnectionWebhookSecret(
  supabaseAdmin: Client,
  connectionId: string,
): Promise<string | null> {
  const { data, error } = await supabaseAdmin
    .from("razorpay_connections")
    .select("auth_type, encrypted_webhook_secret")
    .eq("id", connectionId)
    .maybeSingle();
  if (error) throw error;
  if (!data || data.auth_type !== "api_key" || !data.encrypted_webhook_secret) return null;
  return decryptCredential(data.encrypted_webhook_secret);
}
