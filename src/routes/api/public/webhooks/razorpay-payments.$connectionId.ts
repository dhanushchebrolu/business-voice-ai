import { createFileRoute } from "@tanstack/react-router";

/**
 * Razorpay customer-payment webhook for ONE API-key connection. A merchant
 * who connected with their own Key ID/Secret configures this exact URL in
 * their own Razorpay dashboard, with a webhook secret only they and ClickAI
 * know. So, unlike the shared OAuth route (razorpay-payments.ts):
 *   - the signature is checked with THIS connection's own secret;
 *   - processing is scoped to this connection's own payment requests, and to
 *     its own idempotency namespace, so one merchant can never move (or
 *     pre-empt) another merchant's payment.
 * An unknown connection, or one without a webhook secret, gets the same 404
 * as a malformed id: the route reveals nothing about which ids exist.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const Route = createFileRoute("/api/public/webhooks/razorpay-payments/$connectionId")({
  server: {
    handlers: {
      POST: async ({ request, params }) => {
        const connectionId = params.connectionId;
        if (!UUID.test(connectionId)) return new Response("Not found", { status: 404 });

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { getConnectionWebhookSecret } =
          await import("@/lib/razorpay/razorpay-connection.server");
        const { processRazorpayPaymentWebhook, PaymentWebhookError } =
          await import("@/lib/payments/payment-webhook.server");
        const { verifySignature } = await import("@/lib/razorpay.server");

        const secret = await getConnectionWebhookSecret(supabaseAdmin, connectionId);
        if (!secret) return new Response("Not found", { status: 404 });

        const raw = await request.text();
        const signature = request.headers.get("x-razorpay-signature") ?? "";
        if (!signature || !verifySignature(raw, signature, secret)) {
          return new Response("Invalid signature", { status: 401 });
        }

        const eventId = request.headers.get("x-razorpay-event-id") ?? "";
        if (!eventId) return new Response("Missing event id", { status: 400 });

        const { handlePaymentCapturedForCalendar } =
          await import("@/lib/payments/payment-calendar-consumer.server");
        const { handlePaymentEventForWhatsApp } =
          await import("@/lib/payments/payment-whatsapp-consumer.server");
        const { handlePaymentEventForVoice } =
          await import("@/lib/payments/payment-voice-consumer.server");

        try {
          const result = await processRazorpayPaymentWebhook(
            supabaseAdmin,
            { rawBody: raw, eventId, connectionId },
            {
              calendar: handlePaymentCapturedForCalendar,
              whatsapp: handlePaymentEventForWhatsApp,
              voice: handlePaymentEventForVoice,
            },
          );
          // Another worker holds this delivery: make Razorpay retry later.
          if (result.outcome === "in_progress") return new Response("Busy", { status: 503 });
          return new Response(JSON.stringify({ outcome: result.outcome }), {
            headers: { "content-type": "application/json" },
          });
        } catch (err) {
          if (err instanceof PaymentWebhookError) {
            return new Response(err.message, { status: err.status });
          }
          console.error(
            "razorpay_payments:connection_webhook_failed",
            err instanceof Error ? err.message : err,
          );
          return new Response("Processing error", { status: 500 });
        }
      },
    },
  },
});
