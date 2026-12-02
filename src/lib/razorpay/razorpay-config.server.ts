/**
 * Server-side Razorpay OAuth (Technology Partner) configuration, per mode.
 * Read from process.env at call time; presence is reported, values never.
 *
 * Razorpay gives every Partner Application two OAuth clients
 * (razorpay.com/docs/partners/technology-partners/onboard-businesses/integrate-oauth/integration-steps):
 *   - development client: test and live, localhost redirect URIs allowed. ClickAI
 *     uses it for TEST connections only: RAZORPAY_TEST_CLIENT_ID / _SECRET.
 *   - production client: live only, HTTPS redirect URIs. LIVE connections:
 *     RAZORPAY_CLIENT_ID / RAZORPAY_CLIENT_SECRET.
 * So test and live never share a client credential. The token request also
 * sends `mode` (razorpay-oauth.server.ts), which is what makes Razorpay issue
 * a test or a live token.
 *
 * RAZORPAY_REDIRECT_URI is the registered callback
 * (/api/public/integrations/razorpay/callback); RAZORPAY_TEST_REDIRECT_URI
 * optionally overrides it for the development client (e.g. localhost).
 *
 * Endpoints and scope default to Razorpay's documented values; the
 * RAZORPAY_OAUTH_* variables only override them.
 * RAZORPAY_MERCHANT_DETAILS_URL stays optional: Razorpay documents no
 * merchant-profile endpoint for OAuth; the account id comes from the token
 * response (razorpay_account_id).
 */

export type RazorpayMode = "test" | "live";

export const RAZORPAY_OAUTH_DEFAULTS = {
  authorizeUrl: "https://auth.razorpay.com/authorize",
  tokenUrl: "https://auth.razorpay.com/token",
  revokeUrl: "https://auth.razorpay.com/revoke",
  /** read_write: read and create on all API resources, needed to create Payment Links. */
  scope: "read_write",
} as const;

export interface RazorpayConfig {
  mode: RazorpayMode;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  oauthAuthorizeUrl: string;
  oauthTokenUrl: string;
  oauthRevokeUrl: string;
  oauthScope: string;
  /** Optional, see the module doc comment. */
  merchantDetailsUrl: string | undefined;
}

export interface RazorpayConfigValidation {
  allPresent: boolean;
  /** Names of exactly what's missing — never the values themselves. */
  missing: string[];
}

function clientEnvNames(mode: RazorpayMode) {
  return mode === "test"
    ? { id: "RAZORPAY_TEST_CLIENT_ID", secret: "RAZORPAY_TEST_CLIENT_SECRET" }
    : { id: "RAZORPAY_CLIENT_ID", secret: "RAZORPAY_CLIENT_SECRET" };
}

function redirectUri(mode: RazorpayMode): string | undefined {
  return (
    (mode === "test" ? process.env["RAZORPAY_TEST_REDIRECT_URI"] : undefined) ||
    process.env["RAZORPAY_REDIRECT_URI"] ||
    undefined
  );
}

export function validateRazorpayEnv(mode: RazorpayMode): RazorpayConfigValidation {
  const names = clientEnvNames(mode);
  const missing: string[] = [];
  if (!process.env[names.id]) missing.push(names.id);
  if (!process.env[names.secret]) missing.push(names.secret);
  if (!redirectUri(mode)) missing.push("RAZORPAY_REDIRECT_URI");
  return { allPresent: missing.length === 0, missing };
}

/**
 * The OAuth configuration for one mode, or null (never throws) when that
 * mode's client is not configured: the app boots and the card simply offers
 * no OAuth button for that mode.
 */
export function resolveRazorpayConfig(mode: RazorpayMode): RazorpayConfig | null {
  if (!validateRazorpayEnv(mode).allPresent) return null;
  const names = clientEnvNames(mode);
  return {
    mode,
    clientId: process.env[names.id]!,
    clientSecret: process.env[names.secret]!,
    redirectUri: redirectUri(mode)!,
    oauthAuthorizeUrl:
      process.env["RAZORPAY_OAUTH_AUTHORIZE_URL"] || RAZORPAY_OAUTH_DEFAULTS.authorizeUrl,
    oauthTokenUrl: process.env["RAZORPAY_OAUTH_TOKEN_URL"] || RAZORPAY_OAUTH_DEFAULTS.tokenUrl,
    oauthRevokeUrl: process.env["RAZORPAY_OAUTH_REVOKE_URL"] || RAZORPAY_OAUTH_DEFAULTS.revokeUrl,
    oauthScope: process.env["RAZORPAY_OAUTH_SCOPE"] || RAZORPAY_OAUTH_DEFAULTS.scope,
    merchantDetailsUrl: process.env["RAZORPAY_MERCHANT_DETAILS_URL"] || undefined,
  };
}
