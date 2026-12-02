/**
 * Razorpay OAuth hand-off between the public callback and the signed-in app.
 *
 * The callback is a plain browser redirect from Razorpay: it carries no
 * ClickAI session, so it cannot know who is completing the connection. It
 * therefore never redeems the state or exchanges the code. It forwards both
 * to /app/integrations in the URL FRAGMENT (never sent to any server, never
 * in a Referer), where the signed-in page strips them from the address bar
 * and calls completeRazorpayConnection, which only accepts a state issued to
 * that same user. Pure (no I/O), shared by the route and the page.
 */

const STATE_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const MAX_CODE_LENGTH = 2048;
export const RAZORPAY_OAUTH_RETURN_PATH = "/app/integrations";

export type RazorpayOAuthHandoff =
  | { kind: "complete"; code: string; state: string }
  | { kind: "error"; reason: "denied" | "razorpay_error" | "invalid_request" };

/** Where the callback sends the browser: the integrations page with a fragment, nothing else. */
export function callbackRedirectLocation(searchParams: URLSearchParams): string {
  const code = searchParams.get("code") ?? "";
  const state = searchParams.get("state") ?? "";
  const error = searchParams.get("error");
  const fragment = new URLSearchParams();
  if (error) {
    fragment.set("razorpay_error", error === "access_denied" ? "denied" : "razorpay_error");
  } else if (code && code.length <= MAX_CODE_LENGTH && STATE_PATTERN.test(state)) {
    fragment.set("razorpay_code", code);
    fragment.set("razorpay_state", state);
  } else {
    fragment.set("razorpay_error", "invalid_request");
  }
  return `${RAZORPAY_OAUTH_RETURN_PATH}#${fragment.toString()}`;
}

/** Reads the fragment the callback left on the integrations page; null when there is none. */
export function readOAuthHandoff(hash: string): RazorpayOAuthHandoff | null {
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const error = params.get("razorpay_error");
  if (error !== null) {
    return {
      kind: "error",
      reason: error === "denied" || error === "razorpay_error" ? error : "invalid_request",
    };
  }
  const code = params.get("razorpay_code");
  const state = params.get("razorpay_state");
  if (code === null && state === null) return null;
  if (!code || code.length > MAX_CODE_LENGTH || !state || !STATE_PATTERN.test(state)) {
    return { kind: "error", reason: "invalid_request" };
  }
  return { kind: "complete", code, state };
}
