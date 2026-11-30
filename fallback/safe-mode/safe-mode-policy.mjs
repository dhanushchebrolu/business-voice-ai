/**
 * S1 safe mode (docs/production-deployment-runbook.md, step 15): the release's own build behind
 * an allowlist. Everything not listed here is refused before any application code runs, scheduled
 * jobs never run, Durable Objects refuse, and outbound requests reach only this project's
 * database and Google Calendar (bookings). The application code is still in the bundle, so the
 * allowlist and the egress guard are the protection.
 */

export const APPROVED_TOOLS = [
  "get_business_info",
  "check_availability",
  "book_appointment",
  "request_callback",
  "record_call_outcome",
];
const TELEPHONY = "/api/public/webhooks/telephony";
/** The only requests that reach the application: POST, exact path. */
export const APPROVED_PATHS = Object.freeze([
  "/api/public/sarvam/agent/context",
  ...APPROVED_TOOLS.map((tool) => `/api/public/sarvam/agent/tools/${tool}`),
  TELEPHONY, // with exactly one provider parameter, "sarvam"
  "/api/public/webhooks/razorpay",
]);

export function isApproved(request) {
  if (request.method !== "POST" || request.headers.has("upgrade")) return false;
  const url = new URL(request.url);
  if (!APPROVED_PATHS.includes(url.pathname)) return false;
  if (url.pathname !== TELEPHONY) return true;
  const provider = url.searchParams.getAll("provider");
  return provider.length === 1 && provider[0] === "sarvam";
}

export const refusal = () =>
  new Response("ClickAI is in safe mode. This is unavailable.", {
    status: 503,
    headers: { "retry-after": "120", "cache-control": "no-store", "x-clickai-mode": "safe" },
  });

const CALENDAR_HOSTS = ["oauth2.googleapis.com", "www.googleapis.com"];

/**
 * HTTPS to the database and Google Calendar only. Until the database address is known, nothing.
 * Redirects are not followed, so an allowed host cannot send a request elsewhere.
 */
export function createEgressGuard(realFetch) {
  let database = null;
  return {
    setDatabase(url) {
      try {
        database = new URL(url).host;
      } catch {
        database = null;
      }
    },
    async fetch(input, init) {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const allowed =
        url.protocol === "https:" &&
        database !== null &&
        (url.host === database || CALENDAR_HOSTS.includes(url.host));
      if (!allowed) throw new TypeError(`safe mode: outbound request to ${url.host} refused`);
      return realFetch(input, { ...init, redirect: "manual" });
    },
  };
}

export function createSafeWorker(app, guard) {
  return {
    async fetch(request, env, ctx) {
      if (!isApproved(request)) return refusal();
      guard.setDatabase(env?.SUPABASE_URL);
      return app.fetch(request, env, ctx);
    },
    // The cron trigger belongs to the Worker, not to a version: it still fires, and does nothing.
    scheduled() {
      console.info("safe_mode:scheduled_skipped");
    },
  };
}

export class RefusingDurableObject {
  fetch() {
    return refusal();
  }
  alarm() {}
}
