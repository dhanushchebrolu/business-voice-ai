import { createFileRoute } from "@tanstack/react-router";
import { sarvamCallbackLocation } from "@/lib/sarvam-mcp.server";

/**
 * Sarvam MCP OAuth callback. Public and session-less, so it redeems nothing: it forwards
 * code and state in the URL FRAGMENT (never sent to a server or a Referer) to the admin
 * Provisioning page, where the signed-in admin's completeSarvamConnection accepts the state
 * only for the admin who started the sign-in (same pattern as Razorpay's callback).
 *
 * GET /api/public/integrations/sarvam/callback?code=…&state=…  (or ?error=…)
 */
export const Route = createFileRoute("/api/public/integrations/sarvam/callback")({
  server: {
    handlers: {
      GET: ({ request }) =>
        new Response(null, {
          status: 302,
          headers: {
            Location: sarvamCallbackLocation(new URL(request.url).searchParams),
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        }),
    },
  },
});
