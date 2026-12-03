import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { assertPlatformAdmin, writeAudit } from "@/lib/platform-admin.server";

/**
 * Platform-admin controls for the server-side agent builder (sarvam-agent-builder.server.ts):
 * connect ClickAI to Sarvam (OAuth, sarvam-mcp.server.ts), see the connection, and build one
 * customer's agent. No function here returns a Sarvam token or a customer credential.
 */

/**
 * Sarvam registers an https redirect only on loopback or when it allow-lists that exact URL
 * (`invalid_redirect_uri` for https://clickai.in, 2026-12-03). Until it allow-lists ours, the
 * sign-in returns to a loopback address that loads nothing: the admin pastes that address back
 * and the server redeems the one-time code with its own PKCE verifier (RFC 8252 native flow).
 */
export const SARVAM_LOOPBACK_CALLBACK = "http://127.0.0.1:47291/clickai-sarvam-callback";
const callbackUrl = () => {
  if (process.env["SARVAM_OAUTH_CALLBACK_ALLOWLISTED"] !== "true") return SARVAM_LOOPBACK_CALLBACK;
  const base = process.env["TELEPHONY_WEBHOOK_BASE_URL"]?.replace(/\/+$/, "");
  if (!base) throw new Error("TELEPHONY_WEBHOOK_BASE_URL is not set.");
  return `${base}/api/public/integrations/sarvam/callback`;
};

export const getSarvamConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertPlatformAdmin(context.supabase, context.userId, "agents.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { sarvamConnectionStatus } = await import("@/lib/sarvam-mcp.server");
    return sarvamConnectionStatus(supabaseAdmin);
  });

export const startSarvamConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertPlatformAdmin(context.supabase, context.userId, "agents.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { startSarvamConnect } = await import("@/lib/sarvam-mcp.server");
    const redirectUri = callbackUrl();
    const { authorizeUrl } = await startSarvamConnect(supabaseAdmin, {
      userId: context.userId,
      redirectUri,
    });
    return { authorizeUrl, pasteBack: redirectUri === SARVAM_LOOPBACK_CALLBACK };
  });

export const completeSarvamConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { code: string; state: string }) => {
    if (
      typeof input?.code !== "string" ||
      !input.code ||
      typeof input?.state !== "string" ||
      !input.state
    )
      throw new Error("code and state are required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "agents.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { completeSarvamConnect } = await import("@/lib/sarvam-mcp.server");
    await completeSarvamConnect(supabaseAdmin, { userId: context.userId, ...data });
    await writeAudit(admin, {
      action: "SARVAM_MCP_CONNECTED",
      entityType: "sarvam_mcp_connection",
      newValue: { connected: true },
      reason: "Connect Sarvam for the agent builder",
    });
    return { connected: true };
  });

export const disconnectSarvamConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "agents.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { disconnectSarvam } = await import("@/lib/sarvam-mcp.server");
    await disconnectSarvam(supabaseAdmin);
    await writeAudit(admin, {
      action: "SARVAM_MCP_DISCONNECTED",
      entityType: "sarvam_mcp_connection",
      newValue: { connected: false },
      reason: "Disconnect Sarvam",
    });
    return { connected: false };
  });

export const getLatestAgentBuilds = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { runIds: string[] }) => {
    if (!Array.isArray(input?.runIds) || input.runIds.some((r) => typeof r !== "string"))
      throw new Error("runIds must be a list of job ids");
    return input;
  })
  .handler(async ({ data, context }) => {
    await assertPlatformAdmin(context.supabase, context.userId, "agents.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { latestAgentBuilds } = await import("@/lib/sarvam-agent-builder.server");
    return latestAgentBuilds(supabaseAdmin, data.runIds);
  });

export const buildSarvamAgent = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { runId: string; reason: string }) => {
    if (!input?.runId) throw new Error("runId is required");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "agents.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const [
      { sarvamAccessToken, sarvamMcpClient },
      { buildCustomerAgent },
      { defaultWorkOrderDeps },
    ] = await Promise.all([
      import("@/lib/sarvam-mcp.server"),
      import("@/lib/sarvam-agent-builder.server"),
      import("@/lib/operator-bridge.server"),
    ]);
    const deps = await defaultWorkOrderDeps();
    let mcp;
    try {
      mcp = sarvamMcpClient({ accessToken: await sarvamAccessToken(supabaseAdmin) });
    } catch (e) {
      return {
        outcome: "needs_sarvam_sign_in" as const,
        agentId: null,
        version: null,
        steps: [{ key: "sarvam", status: "needs_action" as const, detail: (e as Error).message }],
        nextAction: "Connect Sarvam on this page, then build again.",
      };
    }
    const result = await buildCustomerAgent(supabaseAdmin, {
      runId: data.runId,
      actor: context.userId,
      mcp,
      deps,
    });
    await writeAudit(admin, {
      action: "SARVAM_AGENT_BUILD_RUN",
      entityType: "provisioning_run",
      entityId: data.runId,
      newValue: { outcome: result.outcome, agentId: result.agentId, version: result.version },
      reason: data.reason,
    });
    return result;
  });
