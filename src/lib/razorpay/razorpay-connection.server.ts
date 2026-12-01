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
  revokeToken,
  fetchMerchantDetails,
  RazorpayOAuthError,
  type RazorpayMerchantDetails,
} from "./razorpay-oauth.server.ts";
import { resolveRazorpayConfig, type RazorpayMode } from "./razorpay-config.server.ts";
import { consumeOAuthState, OAuthStateError } from "../google-calendar/oauth-state.server.ts";
import {
  basicApiAuth,
  bearerApiAuth,
  verifyApiAccess,
  RazorpayPaymentsApiError,
  type RazorpayApiAuth,
} from "./razorpay-payments.server.ts";

type Client = SupabaseClient<Database>;

export type { RazorpayMode };

export class RazorpayConnectionError extends Error {
  code:
    | "NOT_CONFIGURED"
    | "NOT_FOUND"
    | "REAUTH_REQUIRED"
    | "OAUTH_FAILED"
    | "INVALID_CREDENTIALS"
    | "MODE_MISMATCH"
    | "INVALID_STATE"
    | "FORBIDDEN"
    | "ERROR"
    | "UNKNOWN";
  constructor(message: string, code: RazorpayConnectionError["code"]) {
    super(message);
    this.code = code;
  }
}

/** encrypted_credentials of an auth_type='oauth' row. */
interface StoredCredentials {
  accessToken: string;
  refreshToken?: string | undefined;
}

/** encrypted_credentials of an auth_type='api_key' row. The key id itself is stored in plain text (key_id): it is not a secret. */
interface StoredApiKeyCredentials {
  keySecret: string;
}

const TOKEN_EXPIRY_SAFETY_MARGIN_MS = 60_000;

function notConfigured(mode: RazorpayMode): RazorpayConnectionError {
  return new RazorpayConnectionError(
    `Razorpay ${mode} OAuth is not configured on this deployment.`,
    "NOT_CONFIGURED",
  );
}

/**
 * Completes a Razorpay OAuth flow for ONE mode: exchange the code (the
 * token request carries that mode, so Razorpay issues a test or a live
 * token), require the merchant's razorpay_account_id (the connection's
 * identity), encrypt and upsert the business's connection of that mode as
 * CONNECTED. The other mode's connection is never touched. Upserting on
 * (organization, business, provider, mode) also makes a retried callback safe.
 */
/**
 * Finishes a Razorpay OAuth connection for the SIGNED-IN user who started it.
 * The callback URL is reachable by anyone, so it only hands the code and
 * state to the app; this runs from an authenticated server function. The
 * state is redeemed only if it was issued to this same user (one atomic
 * update), and that user must still be an owner or admin of the state's
 * workspace, which must still own the business. Only then is the code
 * exchanged. So a merchant lured into approving someone else's authorization
 * link cannot connect their account to that person's workspace: their
 * browser is not signed in as the person who started it.
 */
export async function completeRazorpayOAuthForUser(
  supabaseAdmin: Client,
  input: { userId: string; state: string; code: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ connectionId: string; mode: RazorpayMode }> {
  const refused = () =>
    new RazorpayConnectionError(
      "This Razorpay sign-in is invalid, expired, already used, or was started by another user. Start the connection again from Integrations.",
      "INVALID_STATE",
    );
  if (!input.userId || !input.state || !input.code) throw refused();

  let mode: RazorpayMode | null = null;
  let context: Awaited<ReturnType<typeof consumeOAuthState>> | null = null;
  for (const m of ["test", "live"] as const) {
    try {
      context = await consumeOAuthState(supabaseAdmin, `razorpay_${m}`, input.state, {
        userId: input.userId,
      });
      mode = m;
      break;
    } catch (err) {
      if (!(err instanceof OAuthStateError)) throw err;
    }
  }
  if (!context || !mode || !context.businessId) throw refused();

  const { data: membership, error: membershipError } = await supabaseAdmin
    .from("organization_members")
    .select("role")
    .eq("user_id", input.userId)
    .eq("organization_id", context.organizationId)
    .maybeSingle();
  if (membershipError) throw membershipError;
  if (membership?.role !== "owner" && membership?.role !== "admin") {
    throw new RazorpayConnectionError(
      "Only a workspace owner or admin can connect Razorpay.",
      "FORBIDDEN",
    );
  }
  const { data: business, error: businessError } = await supabaseAdmin
    .from("businesses")
    .select("organization_id")
    .eq("id", context.businessId)
    .maybeSingle();
  if (businessError) throw businessError;
  if (business?.organization_id !== context.organizationId) throw refused();

  const { connectionId } = await completeRazorpayOAuth(
    supabaseAdmin,
    {
      organizationId: context.organizationId,
      businessId: context.businessId,
      mode,
      code: input.code,
    },
    fetchImpl,
  );
  return { connectionId, mode };
}

export async function completeRazorpayOAuth(
  supabaseAdmin: Client,
  input: { organizationId: string; businessId: string; mode: RazorpayMode; code: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ connectionId: string }> {
  const config = resolveRazorpayConfig(input.mode);
  if (!config) throw notConfigured(input.mode);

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
    // Optional lookup (normally unconfigured): the token response already
    // identifies the account.
    merchant = null;
  }

  const accountId = tokens.accountId ?? merchant?.accountId;
  if (!accountId) {
    // Without the account id ClickAI cannot tell which merchant this is,
    // so nothing is stored.
    throw new RazorpayConnectionError(
      "Razorpay did not say which account was connected. Please try again.",
      "OAUTH_FAILED",
    );
  }

  const previous = await readModeConnection(supabaseAdmin, input);
  const encrypted = encryptCredential(
    JSON.stringify({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    } satisfies StoredCredentials),
  );
  const tokenExpiresAt = new Date(Date.now() + tokens.expiresInSeconds * 1000).toISOString();
  const now = new Date().toISOString();

  const { data, error } = await supabaseAdmin
    .from("razorpay_connections")
    .upsert(
      {
        organization_id: input.organizationId,
        business_id: input.businessId,
        provider: "razorpay",
        mode: input.mode,
        auth_type: "oauth",
        key_id: null,
        encrypted_webhook_secret: null,
        // Re-authorizing the same account keeps the AI-agent choice; any other
        // account (or a switch from API keys) must be chosen for agents again.
        use_for_agents:
          previous?.auth_type === "oauth" && previous.razorpay_account_id === accountId
            ? previous.use_for_agents
            : false,
        connection_status: "CONNECTED",
        merchant_status: merchant?.status ?? null,
        razorpay_account_id: accountId,
        business_name: merchant?.businessName ?? null,
        display_name: merchant?.displayName ?? null,
        email: merchant?.email ?? null,
        phone: merchant?.phone ?? null,
        encrypted_credentials: encrypted,
        token_expires_at: tokenExpiresAt,
        scopes: [config.oauthScope],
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
 * Disconnects ClickAI's access. For an OAuth connection the refresh and
 * access tokens are first revoked at Razorpay (POST /revoke), best effort:
 * a failed revoke (Razorpay down, token already revoked, OAuth no longer
 * configured) is recorded in last_error but never blocks the disconnect,
 * because clearing the stored credentials already stops ClickAI from using
 * them. Non-sensitive history (account id, names, connected_at) is kept.
 */
export async function disconnectRazorpayConnection(
  supabaseAdmin: Client,
  input: { organizationId: string; connectionId: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ revoked: boolean }> {
  const { data: existing, error: readError } = await supabaseAdmin
    .from("razorpay_connections")
    .select("id, organization_id, auth_type, mode, encrypted_credentials")
    .eq("id", input.connectionId)
    .maybeSingle();
  if (readError) throw readError;
  if (!existing || existing.organization_id !== input.organizationId) {
    throw new RazorpayConnectionError(
      "That connection does not belong to your workspace.",
      "NOT_FOUND",
    );
  }

  let revoked = false;
  let revokeError: string | null = null;
  if (existing.auth_type === "oauth" && existing.encrypted_credentials) {
    const config = resolveRazorpayConfig(existing.mode as RazorpayMode);
    try {
      if (!config) throw notConfigured(existing.mode as RazorpayMode);
      const stored = JSON.parse(
        decryptCredential(existing.encrypted_credentials),
      ) as StoredCredentials;
      // The refresh token first: it is the one that could mint new access.
      if (stored.refreshToken) {
        await revokeToken(config, stored.refreshToken, "refresh_token", fetchImpl);
      }
      await revokeToken(config, stored.accessToken, "access_token", fetchImpl);
      revoked = true;
    } catch (err) {
      revokeError = `Disconnected, but revoking access at Razorpay failed: ${
        err instanceof Error ? err.message : "unknown error"
      }`;
    }
  }

  const { error } = await supabaseAdmin
    .from("razorpay_connections")
    .update({
      connection_status: "DISCONNECTED",
      encrypted_credentials: null,
      token_expires_at: null,
      use_for_agents: false,
      disconnected_at: new Date().toISOString(),
      last_error: revokeError,
    })
    .eq("id", input.connectionId);
  if (error) throw error;
  return { revoked };
}

/**
 * Marks every OAuth connection of a Razorpay account as needing
 * re-authorization, with its tokens deleted, after Razorpay reported
 * (account.app.authorization_revoked) that the merchant revoked ClickAI's
 * access. Applies to both modes: the event does not say which. Returns how
 * many connections changed.
 */
export async function markRazorpayAuthorizationRevoked(
  supabaseAdmin: Client,
  razorpayAccountId: string,
): Promise<number> {
  const { data, error } = await supabaseAdmin
    .from("razorpay_connections")
    .update({
      connection_status: "REAUTH_REQUIRED",
      encrypted_credentials: null,
      token_expires_at: null,
      use_for_agents: false,
      last_error: "Access was revoked in Razorpay. Reconnect to continue.",
    })
    .eq("razorpay_account_id", razorpayAccountId)
    .eq("auth_type", "oauth")
    .neq("connection_status", "DISCONNECTED")
    .select("id");
  if (error) throw error;
  return data?.length ?? 0;
}

/** The business's existing connection of this mode, if any: what a new connect replaces. */
async function readModeConnection(
  supabaseAdmin: Client,
  input: { organizationId: string; businessId: string; mode: RazorpayMode },
) {
  const { data, error } = await supabaseAdmin
    .from("razorpay_connections")
    .select("auth_type, key_id, razorpay_account_id, use_for_agents")
    .eq("organization_id", input.organizationId)
    .eq("business_id", input.businessId)
    .eq("provider", "razorpay")
    .eq("mode", input.mode)
    .maybeSingle();
  if (error) throw error;
  return data;
}

const REREAD_ATTEMPTS = 3;
const REREAD_DELAY_MS = 200;

type CredentialRow = {
  encrypted_credentials: string | null;
  token_expires_at: string | null;
  connection_status: string;
};

async function readCredentialRow(
  supabaseAdmin: Client,
  connectionId: string,
): Promise<CredentialRow | null> {
  const { data, error } = await supabaseAdmin
    .from("razorpay_connections")
    .select("encrypted_credentials, token_expires_at, connection_status")
    .eq("id", connectionId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

function validToken(row: CredentialRow | null): string | null {
  if (!row?.encrypted_credentials || row.connection_status !== "CONNECTED") return null;
  const expiresAt = row.token_expires_at ? new Date(row.token_expires_at).getTime() : 0;
  if (expiresAt - TOKEN_EXPIRY_SAFETY_MARGIN_MS <= Date.now()) return null;
  return (JSON.parse(decryptCredential(row.encrypted_credentials)) as StoredCredentials)
    .accessToken;
}

/**
 * A currently valid access token for an OAuth connection: the stored one
 * while it has more than a minute left, otherwise a refreshed one.
 *
 * Razorpay rotates the refresh token on every refresh and the old one stops
 * working at once, so two workers refreshing together must not break the
 * connection:
 *   - the new pair is written only if the stored credentials are still the
 *     ones this worker refreshed from (compare-and-swap on the ciphertext);
 *   - a worker whose refresh fails with invalid_grant re-reads the row: if
 *     another worker has meanwhile stored a fresh pair, that token is used;
 *     only if the row still holds the exact credentials that failed is the
 *     connection marked REAUTH_REQUIRED (again compare-and-swap).
 * A REAUTH_REQUIRED/DISCONNECTED connection never yields a token.
 */
async function getValidAccessToken(
  supabaseAdmin: Client,
  connectionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const { data: connection, error } = await supabaseAdmin
    .from("razorpay_connections")
    .select("id, auth_type, mode, connection_status, encrypted_credentials, token_expires_at")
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
  const original = connection.encrypted_credentials;
  if (!original) {
    throw new RazorpayConnectionError("No Razorpay credentials are stored.", "REAUTH_REQUIRED");
  }

  const cached = validToken(connection);
  if (cached) return cached;

  const stored = JSON.parse(decryptCredential(original)) as StoredCredentials;
  const markReauth = async (message: string) => {
    // Only over the exact credentials that failed: never over a fresh pair.
    await supabaseAdmin
      .from("razorpay_connections")
      .update({ connection_status: "REAUTH_REQUIRED", last_error: message })
      .eq("id", connectionId)
      .eq("encrypted_credentials", original);
  };

  if (!stored.refreshToken) {
    await markReauth("Access token expired and no refresh token is available.");
    throw new RazorpayConnectionError(
      "This Razorpay connection has expired. Please reconnect.",
      "REAUTH_REQUIRED",
    );
  }

  const mode = connection.mode as RazorpayMode;
  const config = resolveRazorpayConfig(mode);
  if (!config) throw notConfigured(mode);

  let tokens;
  try {
    tokens = await refreshAccessToken(config, stored.refreshToken, fetchImpl);
  } catch (err) {
    if (err instanceof RazorpayOAuthError && err.status === 401) {
      // Possibly another worker refreshed first and rotated our refresh
      // token away: give its write a moment to land, then use its token.
      for (let attempt = 0; attempt < REREAD_ATTEMPTS; attempt++) {
        const row = await readCredentialRow(supabaseAdmin, connectionId);
        if (row?.encrypted_credentials !== original) {
          const fresh = validToken(row);
          if (fresh) return fresh;
          break;
        }
        if (attempt < REREAD_ATTEMPTS - 1) {
          await new Promise((r) => setTimeout(r, REREAD_DELAY_MS));
        }
      }
      await markReauth(err.message);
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

  const { error: swapError } = await supabaseAdmin
    .from("razorpay_connections")
    .update({
      encrypted_credentials: encryptCredential(
        JSON.stringify({
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken ?? stored.refreshToken,
        } satisfies StoredCredentials),
      ),
      token_expires_at: new Date(Date.now() + tokens.expiresInSeconds * 1000).toISOString(),
      // A concurrent worker may have marked REAUTH_REQUIRED from the same
      // credentials before this refresh landed; they are valid again now.
      connection_status: "CONNECTED",
      last_error: null,
    })
    .eq("id", connectionId)
    .eq("encrypted_credentials", original);
  if (swapError) throw swapError;
  // shortcut: when another worker stored its pair first, ours is not written
  // and our access token serves this one call. Razorpay documents that the
  // first refresh invalidates the shared refresh token, so both succeeding
  // should not happen; if it is seen, add a refresh lease column.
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
    .select("id, organization_id, connection_status, auth_type, mode")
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

  const config = resolveRazorpayConfig(existing.mode as RazorpayMode);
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

/** Shortest webhook secret accepted (ClickAI generates 32 characters). Same limit in RazorpayCard. */
export const RAZORPAY_MIN_WEBHOOK_SECRET_LENGTH = 24;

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
  if (webhookSecret.length < RAZORPAY_MIN_WEBHOOK_SECRET_LENGTH) {
    throw new RazorpayConnectionError(
      `The webhook secret must be at least ${RAZORPAY_MIN_WEBHOOK_SECRET_LENGTH} characters. Use the one ClickAI generated.`,
      "INVALID_CREDENTIALS",
    );
  }

  try {
    await verifyApiAccess(basicApiAuth(keyId, keySecret), fetchImpl);
  } catch (err) {
    throw connectionErrorFromApi(err);
  }

  const now = new Date().toISOString();
  const previous = await readModeConnection(supabaseAdmin, input);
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
        // Same key id: same account, keep the AI-agent choice. A different key
        // (or a switch from OAuth) must be chosen for agents again, and no
        // identity of a previous connection is carried over.
        use_for_agents:
          previous?.auth_type === "api_key" && previous.key_id === keyId
            ? previous.use_for_agents
            : false,
        razorpay_account_id: null,
        merchant_status: null,
        business_name: null,
        display_name: null,
        email: null,
        phone: null,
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
  const accessToken = await getValidAccessToken(supabaseAdmin, row.id, fetchImpl);
  return bearerApiAuth(accessToken);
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
