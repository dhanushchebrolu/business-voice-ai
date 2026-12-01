import { createFileRoute } from "@tanstack/react-router";
import { callbackRedirectLocation } from "@/lib/razorpay/razorpay-oauth-handoff";

/**
 * Razorpay OAuth callback: the browser lands here from Razorpay's consent
 * screen. It is public and carries no ClickAI session, so it cannot tell who
 * is completing the connection. It therefore does NOT redeem the state or
 * exchange the code (doing that here let anyone who approved someone else's
 * authorization link connect their Razorpay account to that person's
 * workspace). It only forwards the code and state, in the URL fragment, to
 * /app/integrations. There the signed-in page calls completeRazorpayConnection
 * (razorpay.functions.ts), which accepts the state only for the user it was
 * issued to. See razorpay-oauth-handoff.ts.
 *
 * GET /api/public/integrations/razorpay/callback?code=…&state=…  (or ?error=…)
 */
export const Route = createFileRoute("/api/public/integrations/razorpay/callback")({
  server: {
    handlers: {
      GET: ({ request }) =>
        new Response(null, {
          status: 302,
          headers: {
            Location: callbackRedirectLocation(new URL(request.url).searchParams),
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        }),
    },
  },
});
