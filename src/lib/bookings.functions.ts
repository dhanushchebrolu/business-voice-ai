import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { CalendarProvider } from "@/lib/calendar/calendar-provider";

/**
 * Dashboard-facing booking management (spec section 42's "basic booking
 * interface"). Deliberately separate from calendar-tools.server.ts, which
 * gates the AI agent's own use of the same booking-service.server.ts core
 * behind that agent's configured tool permissions — a staff member acting
 * from their own dashboard is authorizing themselves as the business
 * owner, not exercising a permission granted to their AI agent, so this
 * file checks organization/business ownership directly instead of an
 * agent's capabilities JSONB.
 */

async function resolveOrgId(context: { supabase: unknown; userId: string }): Promise<string> {
  const supabase = context.supabase as import("@supabase/supabase-js").SupabaseClient<
    import("@/integrations/supabase/types").Database
  >;
  const { data: membership } = await supabase
    .from("organization_members")
    .select("organization_id")
    .eq("user_id", context.userId)
    .limit(1)
    .maybeSingle();
  if (!membership) throw new Error("No workspace found for your account.");
  return membership.organization_id;
}

/** RLS-scoped read — the bookings SELECT policy (is_org_member(organization_id)) already does the tenant isolation this needs. */
export const listBookings = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const organizationId = await resolveOrgId(context);
    const { data, error } = await context.supabase
      .from("bookings")
      .select(
        "id, business_id, status, start_at, end_at, timezone, customer_name, customer_phone, source, google_event_id, created_at",
      )
      .eq("organization_id", organizationId)
      .order("start_at", { ascending: true });
    if (error) throw error;
    return data ?? [];
  });

const createInputSchema = z.object({
  businessId: z.string().uuid(),
  customerName: z.string().min(1),
  customerPhone: z.string().min(1).optional(),
  customerEmail: z.string().email().optional(),
  serviceId: z.string().uuid().optional().nullable(),
  startIso: z.string().datetime(),
  endIso: z.string().datetime(),
  notes: z.string().optional(),
});

export const createBookingManual = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => createInputSchema.parse(input))
  .handler(async ({ data, context }) => {
    const organizationId = await resolveOrgId(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: business, error: businessError } = await supabaseAdmin
      .from("businesses")
      .select("id, organization_id, name, timezone, country")
      .eq("id", data.businessId)
      .maybeSingle();
    if (businessError) throw businessError;
    if (!business || business.organization_id !== organizationId) {
      throw new Error("That business does not belong to your workspace.");
    }

    // Google Calendar is optional (same pattern as calendar-tools.server.ts's
    // resolveCalendarContext) — no connection, or one that isn't
    // CONNECTED/fully configured, is a normal, non-error state: the booking
    // is still created and confirmed directly against ClickAI's own
    // database, just with no mirrored external calendar event.
    const { data: connection, error: connectionError } = await supabaseAdmin
      .from("google_calendar_connections")
      .select("id, calendar_id, status")
      .eq("organization_id", organizationId)
      .eq("business_id", data.businessId)
      .eq("provider", "google")
      .maybeSingle();
    if (connectionError) throw connectionError;
    const hasUsableConnection = Boolean(
      connection && connection.status === "CONNECTED" && connection.calendar_id,
    );

    let provider: CalendarProvider | null = null;
    let calendarId: string | null = null;
    if (hasUsableConnection) {
      const { getCalendarProviderForConnection } =
        await import("@/lib/google-calendar/google-calendar-connection.server");
      const providerInfo = await getCalendarProviderForConnection(supabaseAdmin, connection!.id);
      provider = providerInfo.provider;
      calendarId = providerInfo.calendarId;
    }

    const { createBooking } = await import("@/lib/calendar/booking-service.server");
    const booking = await createBooking(supabaseAdmin, provider, {
      organizationId,
      businessId: data.businessId,
      calendarConnectionId: hasUsableConnection ? connection!.id : null,
      calendarId,
      serviceId: data.serviceId ?? null,
      customerName: data.customerName,
      customerPhone: data.customerPhone,
      customerEmail: data.customerEmail,
      startIso: data.startIso,
      endIso: data.endIso,
      timezone: business.timezone,
      source: "manual",
      notes: data.notes,
      businessName: business.name,
      phoneCountry: business.country,
    });
    return booking;
  });

const rescheduleInputSchema = z.object({
  bookingId: z.string().uuid(),
  newStartIso: z.string().datetime(),
  newEndIso: z.string().datetime(),
});

export const rescheduleBookingManual = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => rescheduleInputSchema.parse(input))
  .handler(async ({ data, context }) => {
    const organizationId = await resolveOrgId(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: booking, error } = await supabaseAdmin
      .from("bookings")
      .select("id, organization_id, calendar_connection_id")
      .eq("id", data.bookingId)
      .maybeSingle();
    if (error) throw error;
    if (!booking || booking.organization_id !== organizationId) {
      throw new Error("Booking not found.");
    }

    // Google Calendar is optional (same pattern as createBookingManual
    // above) — a booking with no connected calendar (or one since removed)
    // is still reschedulable; rescheduleBooking() itself confirms directly
    // against the database and simply skips the external event update.
    let provider: CalendarProvider | null = null;
    let calendarId: string | null = null;
    if (booking.calendar_connection_id) {
      const { data: connection, error: connectionError } = await supabaseAdmin
        .from("google_calendar_connections")
        .select("calendar_id")
        .eq("id", booking.calendar_connection_id)
        .maybeSingle();
      if (connectionError) throw connectionError;
      if (connection?.calendar_id) {
        const { getCalendarProviderForConnection } =
          await import("@/lib/google-calendar/google-calendar-connection.server");
        const providerInfo = await getCalendarProviderForConnection(
          supabaseAdmin,
          booking.calendar_connection_id,
        );
        provider = providerInfo.provider;
        calendarId = providerInfo.calendarId;
      }
    }

    const { rescheduleBooking } = await import("@/lib/calendar/booking-service.server");
    return rescheduleBooking(supabaseAdmin, provider, {
      organizationId,
      bookingId: data.bookingId,
      calendarId,
      newStartIso: data.newStartIso,
      newEndIso: data.newEndIso,
    });
  });

const cancelInputSchema = z.object({
  bookingId: z.string().uuid(),
  reason: z.string().optional(),
});

export const cancelBookingManual = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => cancelInputSchema.parse(input))
  .handler(async ({ data, context }) => {
    const organizationId = await resolveOrgId(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: booking, error } = await supabaseAdmin
      .from("bookings")
      .select("id, organization_id, calendar_connection_id")
      .eq("id", data.bookingId)
      .maybeSingle();
    if (error) throw error;
    if (!booking || booking.organization_id !== organizationId) {
      throw new Error("Booking not found.");
    }

    let calendarId = "";
    if (booking.calendar_connection_id) {
      const { data: connection, error: connectionError } = await supabaseAdmin
        .from("google_calendar_connections")
        .select("calendar_id")
        .eq("id", booking.calendar_connection_id)
        .maybeSingle();
      if (connectionError) throw connectionError;
      calendarId = connection?.calendar_id ?? "";
    }

    const { cancelBooking } = await import("@/lib/calendar/booking-service.server");

    if (!calendarId || !booking.calendar_connection_id) {
      // No connected calendar (or it's since been removed) — nothing to
      // delete provider-side, but still goes through cancel_booking_atomic
      // (not a direct UPDATE) so this path gets the same row lock and
      // idempotent/notes-preserving behavior as cancelBooking() below —
      // a concurrent reschedule_booking_atomic on this exact booking must
      // be serialized against this cancellation regardless of whether a
      // calendar happens to be connected.
      const { data: cancelled, error: cancelError } = await supabaseAdmin.rpc(
        "cancel_booking_atomic",
        {
          p_organization_id: organizationId,
          p_booking_id: data.bookingId,
          p_reason: data.reason ?? null,
        },
      );
      if (cancelError) throw cancelError;
      // Close its payment link at Razorpay too (best effort, never throws).
      const { cancelProviderLinksForCancelledBooking } =
        await import("@/lib/payments/payment-expiration.server");
      await cancelProviderLinksForCancelledBooking(supabaseAdmin, {
        organizationId,
        bookingId: data.bookingId,
      });
      return cancelled;
    }

    const { getCalendarProviderForConnection } =
      await import("@/lib/google-calendar/google-calendar-connection.server");
    const { provider } = await getCalendarProviderForConnection(
      supabaseAdmin,
      booking.calendar_connection_id,
    );
    return cancelBooking(supabaseAdmin, provider, {
      organizationId,
      bookingId: data.bookingId,
      calendarId,
      reason: data.reason,
    });
  });
