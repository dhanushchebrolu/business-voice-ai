import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

/**
 * Customer-facing Razorpay merchant connection management (Phase 3 scope:
 * connect/verify/disconnect/reconnect only — no payment-transaction
 * functions here, those are Phase 4). Every function here derives
 * organizationId exclusively from the authenticated user's own
 * organization_members row (never from client input — there is no
 * organizationId field in any input schema below), matching the same
 * pattern google-calendar.functions.ts and whatsapp-onboarding.functions.ts
 * already established.
 *
 * startRazorpayConnection/reconnectRazorpayConnection/verifyRazorpayConnection/
 * disconnectRazorpayConnection use supabaseAdmin (dynamically imported
 * inside each handler) because they need to write to razorpay_connections,
 * which has no authenticated-write RLS policy at all — every mutation is
 * server-only, with tenant ownership re-validated in code.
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

/** Like resolveOrgId, for actions that store credentials or change how agents collect money: owners and admins only. */
async function resolveAdminOrgId(context: { supabase: unknown; userId: string }): Promise<string> {
  const supabase = context.supabase as import("@supabase/supabase-js").SupabaseClient<
    import("@/integrations/supabase/types").Database
  >;
  const { data: membership } = await supabase
    .from("organization_members")
    .select("organization_id, role")
    .eq("user_id", context.userId)
    .limit(1)
    .maybeSingle();
  if (!membership) throw new Error("No workspace found for your account.");
  if (membership.role !== "owner" && membership.role !== "admin") {
    throw new Error("Only a workspace owner or admin can change Razorpay settings.");
  }
  return membership.organization_id;
}

async function assertBusinessOwnership(
  supabaseAdmin: import("@supabase/supabase-js").SupabaseClient<
    import("@/integrations/supabase/types").Database
  >,
  organizationId: string,
  businessId: string,
): Promise<void> {
  const { data: business, error } = await supabaseAdmin
    .from("businesses")
    .select("id, organization_id")
    .eq("id", businessId)
    .maybeSingle();
  if (error) throw error;
  if (!business || business.organization_id !== organizationId) {
    throw new Error("That business does not belong to your workspace.");
  }
}

/**
 * Read path: RLS-scoped (context.supabase), not supabaseAdmin — the
 * razorpay_connections SELECT policy (is_org_member(organization_id))
 * already does the tenant isolation this needs, and the column-level GRANT
 * already excludes encrypted_credentials, so nothing here needs
 * service-role access.
 */
export const listRazorpayConnections = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const organizationId = await resolveOrgId(context);
    const { data, error } = await context.supabase
      .from("razorpay_connections")
      .select(
        "id, business_id, mode, auth_type, key_id, use_for_agents, connection_status, merchant_status, razorpay_account_id, business_name, display_name, email, phone, connected_at, last_verified_at, disconnected_at, last_error, updated_at",
      )
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false });
    if (error) throw error;
    return data;
  });

/**
 * Which modes this deployment can connect through Razorpay OAuth (each needs
 * its own client), and whether live payment links are switched on. Booleans
 * only, never which variables or their values. API-key connections need no
 * deployment setup.
 */
export const getRazorpayIntegrationStatus = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async () => {
    const { validateRazorpayEnv } = await import("@/lib/razorpay/razorpay-config.server");
    const { liveLinksEnabled } = await import("@/lib/payments/payment-request-service.server");
    return {
      oauthModes: {
        test: validateRazorpayEnv("test").allPresent,
        live: validateRazorpayEnv("live").allPresent,
      },
      liveLinksEnabled: liveLinksEnabled(),
    };
  });

/**
 * A fresh OAuth state for one mode and the Razorpay authorize URL. The mode
 * travels in the state's provider ("razorpay_test" / "razorpay_live"), so
 * the callback learns it from ClickAI's own record, never from the browser.
 */
async function beginOAuth(
  supabaseAdmin: import("@supabase/supabase-js").SupabaseClient<
    import("@/integrations/supabase/types").Database
  >,
  input: { organizationId: string; businessId: string; userId: string; mode: "test" | "live" },
) {
  const { organizationId, businessId, userId, mode } = input;
  const { resolveRazorpayConfig } = await import("@/lib/razorpay/razorpay-config.server");
  const config = resolveRazorpayConfig(mode);
  if (!config) {
    throw new Error(`Razorpay ${mode} sign-in is not available on this deployment yet.`);
  }
  const { createOAuthState } = await import("@/lib/google-calendar/oauth-state.server");
  const state = await createOAuthState(supabaseAdmin, {
    provider: `razorpay_${mode}`,
    organizationId,
    businessId,
    userId,
    redirectTo: "/app/integrations",
  });
  const { buildAuthorizationUrl } = await import("@/lib/razorpay/razorpay-oauth.server");
  return { authorizationUrl: buildAuthorizationUrl(config, state) };
}

const startInputSchema = z.object({
  businessId: z.string().uuid(),
  mode: z.enum(["test", "live"]),
  confirmLive: z.boolean().optional(),
});

/** Begins a Razorpay OAuth connection of one mode for a business. Live needs explicit confirmation. */
export const startRazorpayConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => startInputSchema.parse(input))
  .handler(async ({ data, context }) => {
    const organizationId = await resolveAdminOrgId(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await assertBusinessOwnership(supabaseAdmin, organizationId, data.businessId);
    if (data.mode === "live" && data.confirmLive !== true) {
      throw new Error("Confirm that this connects your live Razorpay account.");
    }
    return beginOAuth(supabaseAdmin, {
      organizationId,
      businessId: data.businessId,
      userId: context.userId,
      mode: data.mode,
    });
  });

const connectionIdInputSchema = z.object({ connectionId: z.string().uuid() });

/** Re-authorizes an existing OAuth connection, in that connection's own mode. */
const completeInputSchema = z.object({
  code: z.string().min(1).max(2048),
  state: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9_-]+$/),
});

/**
 * Second half of Razorpay OAuth. The public callback only passes the code and
 * state to the app; this authenticated call completes the connection, and only
 * for the signed-in user the state was issued to (completeRazorpayOAuthForUser).
 * The workspace and business come from ClickAI's own state record, never from
 * the browser.
 */
export const completeRazorpayConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => completeInputSchema.parse(input))
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { completeRazorpayOAuthForUser, RazorpayConnectionError } =
      await import("@/lib/razorpay/razorpay-connection.server");
    try {
      const { connectionId, mode } = await completeRazorpayOAuthForUser(supabaseAdmin, {
        userId: context.userId,
        state: data.state,
        code: data.code,
      });
      return { connectionId, mode };
    } catch (err) {
      if (err instanceof RazorpayConnectionError) throw new Error(err.message);
      console.error("razorpay_oauth:complete_failed", err instanceof Error ? err.message : err);
      throw new Error("Couldn't connect Razorpay. Please try again.");
    }
  });

export const reconnectRazorpayConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { connectionId: unknown }) => connectionIdInputSchema.parse(input))
  .handler(async ({ data, context }) => {
    const organizationId = await resolveAdminOrgId(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: connection, error } = await supabaseAdmin
      .from("razorpay_connections")
      .select("id, organization_id, business_id, mode")
      .eq("id", data.connectionId)
      .maybeSingle();
    if (error) throw error;
    if (!connection || connection.organization_id !== organizationId) {
      throw new Error("That connection does not belong to your workspace.");
    }
    return beginOAuth(supabaseAdmin, {
      organizationId,
      businessId: connection.business_id,
      userId: context.userId,
      mode: connection.mode as "test" | "live",
    });
  });

/** Actually verifies the connection is currently usable (a real Razorpay call), not just that a row exists. */
export const verifyRazorpayConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { connectionId: unknown }) => connectionIdInputSchema.parse(input))
  .handler(async ({ data, context }) => {
    const organizationId = await resolveOrgId(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { verifyRazorpayConnection: verifyConnection } =
      await import("@/lib/razorpay/razorpay-connection.server");
    return verifyConnection(supabaseAdmin, { organizationId, connectionId: data.connectionId });
  });

export const disconnectRazorpayConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { connectionId: unknown }) => connectionIdInputSchema.parse(input))
  .handler(async ({ data, context }) => {
    // Disconnecting deletes the credentials and revokes access at Razorpay.
    const organizationId = await resolveAdminOrgId(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { disconnectRazorpayConnection: disconnect } =
      await import("@/lib/razorpay/razorpay-connection.server");
    await disconnect(supabaseAdmin, { organizationId, connectionId: data.connectionId });
    return { ok: true };
  });

/** Businesses the caller's organization owns — powers the "connect for which business" selector, same pattern as listOrgBusinessesForCalendar/listOrgBusinessesForWhatsApp. */
export const listOrgBusinessesForRazorpay = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const organizationId = await resolveOrgId(context);
    const { data, error } = await context.supabase
      .from("businesses")
      .select("id, name")
      .eq("organization_id", organizationId)
      .order("created_at");
    if (error) throw error;
    return data ?? [];
  });

const modeSchema = z.enum(["test", "live"]);

const apiKeyInputSchema = z.object({
  businessId: z.string().uuid(),
  mode: modeSchema,
  keyId: z.string().trim().min(1).max(100),
  keySecret: z.string().trim().min(1).max(200),
  // Matches RAZORPAY_MIN_WEBHOOK_SECRET_LENGTH (checked again server-side).
  webhookSecret: z.string().trim().min(24).max(200),
});

/**
 * Connects a business's own Razorpay account with its Key ID and Key Secret,
 * for exactly one mode. The key must belong to that mode and work (checked
 * with one read-only Razorpay call) before anything is stored, encrypted.
 * Returns only the connection id: the secrets never travel back.
 */
export const connectRazorpayWithApiKey = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => apiKeyInputSchema.parse(input))
  .handler(async ({ data, context }) => {
    const organizationId = await resolveAdminOrgId(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await assertBusinessOwnership(supabaseAdmin, organizationId, data.businessId);
    const { connectRazorpayApiKey } = await import("@/lib/razorpay/razorpay-connection.server");
    const { connectionId } = await connectRazorpayApiKey(supabaseAdmin, {
      organizationId,
      ...data,
    });
    return { connectionId };
  });

const agentConnectionSchema = z.object({
  businessId: z.string().uuid(),
  /** null: AI agents may not create payment links for this business. */
  connectionId: z.string().uuid().nullable(),
  confirmLive: z.boolean().optional(),
});

/**
 * Chooses which of a business's Razorpay connections (test or live) its AI
 * agents create payment links on, or none. Choosing the live connection
 * needs explicit confirmation; live links additionally stay impossible while
 * the deployment's RAZORPAY_LIVE_PAYMENT_LINKS_ENABLED switch is off.
 */
export const setRazorpayAgentConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => agentConnectionSchema.parse(input))
  .handler(async ({ data, context }) => {
    const organizationId = await resolveAdminOrgId(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await assertBusinessOwnership(supabaseAdmin, organizationId, data.businessId);

    if (data.connectionId) {
      const { data: connection, error } = await supabaseAdmin
        .from("razorpay_connections")
        .select("id, organization_id, business_id, mode, connection_status")
        .eq("id", data.connectionId)
        .maybeSingle();
      if (error) throw error;
      if (
        !connection ||
        connection.organization_id !== organizationId ||
        connection.business_id !== data.businessId
      ) {
        throw new Error("That connection does not belong to this business.");
      }
      if (connection.connection_status !== "CONNECTED") {
        throw new Error("Connect this Razorpay account before using it for AI agents.");
      }
      if (connection.mode === "live" && data.confirmLive !== true) {
        throw new Error("Confirm that AI agents may send real (live) payment links.");
      }
    }

    // Unset first: the database allows one agent connection per business.
    const { error: clearError } = await supabaseAdmin
      .from("razorpay_connections")
      .update({ use_for_agents: false })
      .eq("organization_id", organizationId)
      .eq("business_id", data.businessId);
    if (clearError) throw clearError;
    if (data.connectionId) {
      const { error: setError } = await supabaseAdmin
        .from("razorpay_connections")
        .update({ use_for_agents: true })
        .eq("id", data.connectionId)
        .eq("organization_id", organizationId);
      if (setError) throw setError;
    }
    return { ok: true };
  });
